// CloudFormation stacks: create one from a template, with a rollback when something fails, and delete it. What the resources become is in cloudformationImport.ts, how they're deleted in stackDeletion.ts.
// Pages named below without an address are in https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/
// Updates and change sets are in changeSets.ts, and drift in drift.ts. Service roles: serviceRoles.ts. Not simulated: stack-level tags, stack policies, rollback alarms, nested stacks, values from other stacks.
import { accountView, currentAccountId, mergeAccount } from "./accounts";
import { isListType, readTemplate, type Template, type TemplateParameter } from "./cfnTemplate";
import { deploy, generated, type StackSettings } from "./cloudformationImport";
import { startNew } from "./codePipeline";
import { newUuid } from "./common";
import { Refused, Stack, Waiting, type ImportIssue, type Made } from "./deployment";
import { refuse, type AwsError, type Result } from "./errors";
import { authorize } from "./iam";
import { idsByArn } from "./iamActions";
import { attributesNow } from "./inPlace";
import { entry, isEmpty, LeftOut, TemplateError, toJson } from "./properties";
import { actingAs, asBefore, CLOUDFORMATION, mayDo, mayPass, roleByArn, trustsService } from "./serviceRoles";
import { canDelete, deleteResource } from "./stackDeletion";
import { AVAILABILITY_ZONES, REGION, type AwsTopology, type CfnStack, type StackEvent, type StackResource } from "./topology";
import { validate } from "./vpc";
import type { YamlNode } from "../shared/yaml";

/** cloudformation-limits.html. The template's size is for one that's passed in the request, as here: a bigger one has to come from a bucket. Its quota of 300,000 stacks is out of reach. */
export const STACK_LIMITS = { templateBytes: 51_200, bucketTemplateBytes: 1_048_576, resources: 500, parameters: 200, outputs: 200, mappings: 200, descriptionBytes: 1024, logicalName: 255, parameterBytes: 4096, nameLength: 128 } as const;
/** "Deleted stacks are retained and viewable for 90 days" (view-stack-events.html). PacketWalk has no days, and keeps the last ones. */
const DELETED_KEPT = 10;

const bytes = (s: string) => new TextEncoder().encode(s).length;
/** "ValidationError: The input doesn't meet the required format or constraints": https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/CommonErrors.html */
export const invalid = (message: string) => refuse("ValidationError", message);
export const noStack = (id: string) => invalid(`There's no stack with the ID ${id}.`);

export const isDeleted = (s: CfnStack): boolean => s.status === "DELETE_COMPLETE";
/** The stack ID, an ARN. */
export const stackId = (s: CfnStack, account: string): string => `arn:aws:cloudformation:${REGION.code}:${account}:stack/${s.name}/${s.id}`;

/** Whether whoever is signed in may do this to a stack. CloudFormation's own calls are checked apart: "you not only need permissions to use CloudFormation, you must also have permission to use the underlying services" (troubleshooting.html). */
export function mayI(t: AwsTopology, action: string, name: string, id: string): AwsError | null {
  return mayDo(t, action, `arn:aws:cloudformation:${REGION.code}:${currentAccountId(t)}:stack/${name}/${id}`);
}

/**
 * The network with a stack's service role as the one who acts: "If you specify a service role, CloudFormation uses that role's credentials", and "CloudFormation always uses that role for all operations that are performed on that stack":
 * https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-iam-servicerole.html. Without one it's whoever makes the change: "a temporary session that it generates from your user credentials".
 * PacketWalk: the pages don't say what the session is called, or how AWS words a role that it can't assume.
 */
export function withStackRole(t: AwsTopology, roleArn: string | undefined): AwsTopology | { error: AwsError } {
  if (!roleArn) return t;
  const role = roleByArn(t, roleArn);
  if (!role) return invalid(`CloudFormation can't assume the role ${roleArn}: there's no such role.`);
  if (!trustsService(role, CLOUDFORMATION)) return invalid(`CloudFormation can't assume the role ${roleArn}: its trust policy doesn't let ${CLOUDFORMATION} do that.`);
  return actingAs(t, role, "AWSCloudFormation");
}
/** For a role that's named in a request: "ensure that you have permission to pass it" (same page). One that the stack has already needs no permission. */
export function roleProblem(t: AwsTopology, roleArn: string | undefined): AwsError | null {
  if (!roleArn) return null;
  const as = withStackRole(t, roleArn);
  return "error" in as ? as.error : mayPass(t, roleArn, CLOUDFORMATION);
}

// ---- Parameters

export interface ParameterInfo { key: string; type: string; description: string; default?: string; allowed: string[]; noEcho: boolean; /** What's there to choose from, for the types that name something in the account. */ existing?: { id: string; list: ExistingList }[]; isList: boolean }
type ExistingList = "vpcs" | "subnets" | "securityGroups" | "instances" | "hostedZones" | "zones";
/** cloudformation-supplied-parameter-types.html: "anyone who uses your template must specify valid values from the AWS account and Region they're creating the stack in". */
const EXISTING: Record<string, ExistingList> = { "AWS::EC2::VPC::Id": "vpcs", "AWS::EC2::Subnet::Id": "subnets", "AWS::EC2::SecurityGroup::Id": "securityGroups", "AWS::EC2::Instance::Id": "instances", "AWS::Route53::HostedZone::Id": "hostedZones", "AWS::EC2::AvailabilityZone::Name": "zones" };
/** The page's other types, for things that PacketWalk doesn't have. AWS::EC2::Image::Id isn't among them: any image will do (see `systemOf`). */
const ABSENT: Record<string, string> = { "AWS::EC2::KeyPair::KeyName": "key pairs", "AWS::EC2::Volume::Id": "volumes", "AWS::EC2::SecurityGroup::GroupName": "a default VPC, whose security groups this type is for" };
const itemType = (type: string): string => /^List<(.*)>$/.exec(type)?.[1] ?? type;
const existingOf = (t: AwsTopology, type: string): ParameterInfo["existing"] => { const list = EXISTING[itemType(type)]; return list && (list === "zones" ? AVAILABILITY_ZONES : t[list].map((x) => x.id)).map((id) => ({ id, list })); };

export const plain = (n: YamlNode | undefined): string | undefined => (n?.kind === "scalar" ? n.value : undefined);
const constraint = (p: TemplateParameter, key: string): string | undefined => plain(entry(p.node, key));
const allowedOf = (p: TemplateParameter): string[] => { const n = entry(p.node, "AllowedValues"); return n?.kind === "seq" ? n.items.flatMap((x) => plain(x) ?? []) : []; };

/** The rules of parameters-section-structure.html. "Malformed input-Parameter MyParameter must match pattern [A-Za-z0-9]+" is its wording, with a ConstraintDescription in the place of the reason. */
function parameterProblem(t: AwsTopology, p: TemplateParameter, value: string): string | null {
  const bad = (why: string) => `Malformed input-Parameter ${p.id} ${constraint(p, "ConstraintDescription") ?? why}`;
  if (bytes(value) > STACK_LIMITS.parameterBytes) return `The value of the parameter ${p.id} is longer than ${STACK_LIMITS.parameterBytes} bytes.`;
  const kind = itemType(p.type), values = isListType(p.type) ? value.split(",").map((x) => x.trim()) : [value];
  if (ABSENT[kind]) return `The parameter ${p.id} has the type ${p.type}, and PacketWalk has no ${ABSENT[kind]}.`;
  if (kind === "Number") {
    const wrong = values.find((v) => !/^-?\d+(\.\d+)?$/.test(v));
    if (wrong !== undefined) return `The parameter ${p.id} has to be a number, not '${wrong}'.`;
  } else if (!["String", "CommaDelimitedList", "AWS::EC2::Image::Id"].includes(kind) && !EXISTING[kind] && !kind.startsWith("AWS::SSM::Parameter::")) return `The parameter ${p.id} has the type ${p.type}, which isn't one of CloudFormation's.`;
  const there = existingOf(t, p.type), missing = there && values.find((v) => !there.some((x) => x.id === v));
  if (missing !== undefined) return `The parameter ${p.id} has to be an existing value of the type ${p.type} in this account and Region, and '${missing}' isn't.`;
  const allowed = allowedOf(p), pattern = constraint(p, "AllowedPattern"), [min, max] = [constraint(p, "MinLength"), constraint(p, "MaxLength")].map((x) => (x === undefined ? undefined : Number(x))), [least, most] = [constraint(p, "MinValue"), constraint(p, "MaxValue")].map((x) => (x === undefined ? undefined : Number(x)));
  if (allowed.length && values.some((v) => !allowed.includes(v))) return bad(`must be one of [${allowed.join(", ")}]`);
  if (pattern !== undefined && ["String", "CommaDelimitedList"].includes(kind)) {
    let match: RegExp;
    // "the pattern must match the entire parameter value provided", and for a list "each value in the list".
    try { match = new RegExp(`^(?:${pattern})$`); } catch { return `PacketWalk can't read the AllowedPattern of ${p.id}: ${pattern}`; }
    if (values.some((v) => !match.test(v))) return bad(`must match pattern ${pattern}`);
  }
  if (kind === "String" && min !== undefined && value.length < min) return bad(`must have at least ${min} characters`);
  if (kind === "String" && max !== undefined && value.length > max) return bad(`must have at most ${max} characters`);
  if (kind === "Number" && least !== undefined && values.some((v) => Number(v) < least)) return bad(`must be at least ${least}`);
  if (kind === "Number" && most !== undefined && values.some((v) => Number(v) > most)) return bad(`must be at most ${most}`);
  return null;
}

// ---- Reading a template before there's a stack

/** The types on https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_CreateStack.html (Capabilities), which "can affect permissions in your AWS account". */
const IAM_TYPES = /^AWS::IAM::(AccessKey|Group|InstanceProfile|ManagedPolicy|Policy|Role|User|UserToGroupAddition)$/;
export interface TemplatePreview { error?: ImportIssue; parameters: ParameterInfo[]; /** It has to be acknowledged that the template makes IAM resources. */ iam: boolean; description?: string; resources: number }

/** What the console finds out when it validates the template: what to ask for. */
export function previewTemplate(t: AwsTopology, source: string): TemplatePreview {
  let template: Template;
  try { template = readTemplate(source); } catch (e) { if (e instanceof TemplateError) return { error: { line: e.line, message: e.message }, parameters: [], iam: false, resources: 0 }; throw e; }
  return {
    description: template.description, iam: template.resources.some((r) => IAM_TYPES.test(r.type)), resources: template.resources.length,
    parameters: [...template.parameters.values()].map((p) => ({ key: p.id, type: p.type, description: p.description, default: plain(p.default), allowed: allowedOf(p), noEcho: constraint(p, "NoEcho")?.toLowerCase() === "true", existing: existingOf(t, p.type), isList: isListType(p.type) })),
  };
}

export type Policy = "Delete" | "Retain" | "RetainExceptOnCreate";
/**
 * "If a resource has no DeletionPolicy attribute, CloudFormation deletes the resource by default": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-deletionpolicy.html.
 * "The default DeletionPolicy for resource AWS::Organizations::Account is Retain": aws-resource-organizations-account.html, same reference. None of the types that support Snapshot is here.
 */
function policyOf(type: string, node: YamlNode): Policy {
  const n = entry(node, "DeletionPolicy");
  if (!n) return type === "AWS::Organizations::Account" ? "Retain" : "Delete";
  const v = plain(n);
  if (v === "Snapshot") throw new TemplateError(`The DeletionPolicy Snapshot is for resources that have snapshots, such as volumes and databases, and ${type} has none.`, n.line);
  if (v !== "Delete" && v !== "Retain" && v !== "RetainExceptOnCreate") throw new TemplateError("A DeletionPolicy is Delete, Retain, RetainExceptOnCreate or Snapshot.", n.line);
  return v;
}

/** "By default, if you don't specify an UpdateReplacePolicy, CloudFormation deletes your resources", and Snapshot for a resource without snapshots "reverts to the default option, which is Delete": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-updatereplacepolicy.html */
function replacePolicyOf(node: YamlNode): "Delete" | "Retain" {
  const n = entry(node, "UpdateReplacePolicy"), v = plain(n);
  if (n && v !== "Delete" && v !== "Retain" && v !== "Snapshot") throw new TemplateError("An UpdateReplacePolicy is Delete, Retain or Snapshot.", n.line);
  return v === "Retain" ? "Retain" : "Delete";
}
const at = (e: TemplateError) => invalid(`Line ${e.line}: ${e.message}`);

/** What's sent to CreateStack, UpdateStack and CreateChangeSet alike. */
export interface TemplateInput {
  template: string;
  parameters?: Record<string, string>;
  /** "I acknowledge that this template may create IAM resources". */
  acknowledgeIam?: boolean;
  /** The ARN of a service role. It stays with the stack: "It is not possible to remove a service role attached to a stack after the stack is created" (using-iam-servicerole.html). */
  roleArn?: string;
  /** It comes from a bucket, as a pipeline's does, and not in the request: then it can be bigger. */
  fromBucket?: boolean;
}
export interface ReadInput { template: Template; policies: Map<string, Policy>; /** UpdateReplacePolicy. */ replacePolicies: Map<string, "Delete" | "Retain">; values: Record<string, string>; secret: Set<string> }

/** The template and its parameters, or what's wrong with them. `previous`: the values that a stack has, for the parameters that aren't given. */
export function readInput(t: AwsTopology, input: TemplateInput, previous: Record<string, string> = {}): ReadInput | { error: AwsError } {
  if (input.fromBucket && bytes(input.template) > STACK_LIMITS.bucketTemplateBytes) return invalid(`The template is ${bytes(input.template)} bytes. It can be 1 MB at most.`);
  if (!input.fromBucket && bytes(input.template) > STACK_LIMITS.templateBytes) return invalid(`The template is ${bytes(input.template)} bytes. One that's passed in the request can be ${STACK_LIMITS.templateBytes} at most: on AWS a bigger one goes into an S3 bucket first.`);
    let template: Template;
  const policies = new Map<string, Policy>(), replacePolicies: ReadInput["replacePolicies"] = new Map(), values: Record<string, string> = {}, secret = new Set<string>();
  try {
    template = readTemplate(input.template);
    // What PacketWalk's own export says in comments is for the import: here it's a template like any other.
    template = { ...template, ours: false, resources: template.resources.map((r) => ({ ...r, comment: "" })) };
    for (const r of template.resources) { policies.set(r.id, policyOf(r.type, r.node)); replacePolicies.set(r.id, replacePolicyOf(r.node)); }
  } catch (e) { if (e instanceof TemplateError) return at(e); throw e; }
  const outputs = template.outputs?.kind === "map" ? template.outputs.entries : [], mappings = template.mappings?.kind === "map" ? template.mappings.entries : [];
  if (bytes(template.description ?? "") > STACK_LIMITS.descriptionBytes) return invalid(`The Description of the template is ${bytes(template.description!)} bytes. It can be ${STACK_LIMITS.descriptionBytes} at most.`);
  const long = [...template.resources.map((r) => r.id), ...template.parameters.keys(), ...outputs.map((o) => o.key), ...mappings.map((m) => m.key)].find((x) => x.length > STACK_LIMITS.logicalName);
  if (long) return invalid(`The name ${long.slice(0, 40)}... has ${long.length} characters. A name in a template can have ${STACK_LIMITS.logicalName} at most.`);
  for (const [what, n, most] of [["resources", template.resources.length, STACK_LIMITS.resources], ["parameters", template.parameters.size, STACK_LIMITS.parameters], ["outputs", outputs.length, STACK_LIMITS.outputs], ["mappings", mappings.length, STACK_LIMITS.mappings]] as const) if (n > most) return invalid(`A template can have at most ${most} ${what}. This one has ${n}.`);
  if (!template.resources.length) return invalid("The template has no resources. At least one has to be declared.");

  const given = input.parameters ?? {}, strange = Object.keys(given).filter((k) => !template.parameters.has(k));
  if (strange.length) return invalid(`The template has no parameters called ${strange.join(", ")}.`);
  for (const p of template.parameters.values()) { const v = given[p.id] ?? previous[p.id] ?? plain(p.default); if (v !== undefined) values[p.id] = v; if (constraint(p, "NoEcho")?.toLowerCase() === "true") secret.add(p.id); }
  const empty = [...template.parameters.keys()].filter((k) => values[k] === undefined);
  // The page's own words: "Parameters: [KeyName] must have values".
  if (empty.length) return invalid(`Parameters: [${empty.join(", ")}] must have values`);
  for (const p of template.parameters.values()) { const problem = parameterProblem(t, p, values[p.id]); if (problem) return invalid(problem); }

  const iam = template.resources.filter((r) => IAM_TYPES.test(r.type));
  if (iam.length && !input.acknowledgeIam) return refuse("InsufficientCapabilities", `The template contains resources with capabilities that weren't specified in the Capabilities parameter: ${iam.map((r) => r.id).join(", ")}. IAM resources can change who may do what in your account, so you have to acknowledge them first.`);
  return { template, policies, replacePolicies, values, secret };
}

// ---- Deleting what a stack has

export interface Removal { topology: AwsTopology; resources: StackResource[]; events: StackEvent[]; /** Why something is still there, or nothing. */ problem?: string }
/**
 * Deletes a stack's resources. "if the properties of resource A use a !Ref to resource B [...] Resource A is deleted before resource B": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-dependson.html.
 * What's refused is tried again once something else is gone, because a template needn't say everything that depends on something else.
 * `keep`: what stays, as DELETE_SKIPPED. `force`: "retains all resources that failed to delete, and retains dependencies of those resources" (cfn-console-delete-stack.html).
 */
export function remove(start: AwsTopology, all: StackResource[], keep: (r: StackResource) => boolean, force = false): Removal {
  let t = start;
  const events: StackEvent[] = [], after = new Map(all.map((r) => [r.logicalId, r])), why = new Map<string, string>();
  const event = (r: StackResource, status: string, reason?: string) => events.push({ logicalId: r.logicalId, type: r.type, physicalId: r.physicalId, status, ...(reason ? { reason } : {}) });
  const settle = (r: StackResource, status: StackResource["status"], reason?: string) => { const { reason: _was, ...rest } = r; after.set(r.logicalId, { ...rest, status, ...(reason ? { reason } : {}) }); };
  let left = all.filter((r) => r.status === "CREATE_COMPLETE" || r.status === "UPDATE_COMPLETE" || r.status === "DELETE_FAILED").reverse();
  for (const r of left.filter(keep)) { settle(r, "DELETE_SKIPPED"); event(r, "DELETE_SKIPPED"); }
  left = left.filter((r) => !keep(r));
  for (let again = true; again;) {
    again = false;
    for (const r of left) {
      // Not before what depends on it.
      if (left.some((x) => x !== r && x.needs.includes(r.logicalId))) continue;
      const done = deleteResource(t, r), error = done.error ?? authorize(t, done.topology, done.apiAction);
      if (error || done.error) { why.set(r.logicalId, `${error!.code}: ${error!.message}`); continue; }
      t = done.topology; left = left.filter((x) => x !== r); why.delete(r.logicalId); again = true;
      settle(r, "DELETE_COMPLETE"); event(r, "DELETE_IN_PROGRESS"); event(r, "DELETE_COMPLETE");
      break;
    }
  }
  for (const r of left) {
    const reason = why.get(r.logicalId);
    if (reason) { event(r, "DELETE_IN_PROGRESS"); event(r, "DELETE_FAILED", reason); }
    if (force) { settle(r, "DELETE_SKIPPED"); event(r, "DELETE_SKIPPED"); }
    else if (reason) settle(r, "DELETE_FAILED", reason);
  }
  const names = (tried: boolean) => left.filter((r) => why.has(r.logicalId) === tried).map((r) => r.logicalId).join(", ");
  return { topology: t, resources: [...after.values()], events, ...(force || !left.length ? {} : { problem: `Couldn't delete: ${names(true)}.${names(false) ? ` Not tried, because of that: ${names(false)}.` : ""}` }) };
}

// ---- Creating

export interface CreateStackInput extends TemplateInput {
  name: string;
  /** "Preserve successfully provisioned resources" instead of "Roll back all stack resources". */
  preserve?: boolean;
  terminationProtection?: boolean;
}

/** Where a stack's resources are made: on top of the network that's there, with whoever is signed in checked for each. */
export function workOn(t: AwsTopology, name: string, id: string, parameters: Record<string, string>): { s: Stack; settings: StackSettings } {
  const s = new Stack("a template", (p, key, r, most) => p.text(key) ?? generated(r, most, name)), account = currentAccountId(t);
  Object.assign(s, { t, live: true, account, byArn: idsByArn(t) });
  const made = (before: AwsTopology) => {
    const error = authorize(before, s.t);
    if (error) throw new Refused(`${error.code}: ${error.message}`);
    // In a member account: what's new gets its number, as `ownerId`.
    if (s.t.whole) s.t = accountView(mergeAccount(s.t.whole, s.t), account);
  };
  return { s, settings: { parameters, made, pseudo: pseudoOf(name, id, account) } };
}
export const pseudoOf = (name: string, id: string, account: string): Record<string, string> => ({ "AWS::StackName": name, "AWS::StackId": `arn:aws:cloudformation:${REGION.code}:${account}:stack/${name}/${id}`, "AWS::AccountId": account });
export type Deployed = ReturnType<typeof deploy>;
/** Half a stack would teach the wrong thing. */
export function cannotMake({ order, leftOut }: Deployed, errors: ImportIssue[]): { error: AwsError } | undefined {
  const absent = order.filter((x) => !canDelete(x.item.type)).map((x) => x.item.type);
  if (!errors.length && leftOut.length) return invalid(`PacketWalk can't make this stack, because it doesn't simulate everything in it. ${leftOut.join(" ")}`);
  return absent.length ? invalid(`PacketWalk can't make stacks with ${absent.join(", ")}.`) : undefined;
}
/** What a stack keeps about something that was made. */
export const madeAs = (s: Stack, m: Made): Pick<StackResource, "physicalId" | "id" | "attributes"> => ({ physicalId: s.here(m.ref), ...(m.id ? { id: m.id } : {}), attributes: Object.fromEntries(Object.entries(attributesNow(m)).map(([k, v]) => [k, typeof v === "string" ? s.here(v) : v])) });
/** The properties, without what can't be worked out: that was left out with a note already. */
export const settledProperties = (n: YamlNode | undefined, evaluate: Deployed["evaluate"]): Record<string, unknown> => (n?.kind !== "map" ? {} : Object.fromEntries(n.entries.flatMap((e) => { try { const v = evaluate(e.value); return v ? [[e.key, toJson(v)]] : []; } catch { return []; } })));
/** What a stack keeps about a resource of its template. */
export function describer({ policies }: ReadInput, { evaluate }: Deployed, ids: Set<string>) {
  const policy = (logicalId: string) => { const p = policies.get(logicalId)!; return p === "Delete" ? {} : { deletionPolicy: p }; };
  return (r: { id: string; type: string; needs: string[]; waits: string[]; properties?: YamlNode }) => ({ logicalId: r.id, type: r.type, needs: [...new Set([...r.needs, ...r.waits])].filter((x) => ids.has(x) && x !== r.id), properties: settledProperties(r.properties, evaluate), ...policy(r.id) });
}
/** outputs-section-structure.html */
export function outputsOf(s: Stack, template: Template, { evaluate, condition }: Deployed, errors: ImportIssue[]): CfnStack["outputs"] {
  const outputs = template.outputs?.kind === "map" ? template.outputs.entries : [];
  const written: CfnStack["outputs"] = [];
  for (const o of outputs) {
    try {
      // outputs-section-structure.html: a logical ID, a Value, and maybe a Description, a Condition and the name of an Export.
      if (!/^[A-Za-z0-9]+$/.test(o.key)) throw new TemplateError(`The name of the output ${o.key} can only have letters and digits.`, o.line);
      const when = plain(entry(o.value, "Condition"));
      if (when !== undefined && !condition(when, o.line)) continue;
      const value = entry(o.value, "Value"), v = value && evaluate(value), name = entry(entry(o.value, "Export"), "Name"), exported = name && evaluate(name), about = entry(o.value, "Description"), description = plain(about);
      // "a literal string that's between 0 and 1024 bytes in length. You can't use a parameter or function to specify the description" (same page).
      if (about && description === undefined) throw new TemplateError(`The Description of the output ${o.key} has to be plain text, without functions.`, about.line);
      if (description && bytes(description) > STACK_LIMITS.descriptionBytes) throw new TemplateError(`The Description of the output ${o.key} is ${bytes(description)} bytes. It can be ${STACK_LIMITS.descriptionBytes} at most.`, about!.line);
      if (!value || (v && isEmpty(v))) throw new TemplateError(`The output ${o.key} has no Value.`, o.line);
      if (v?.kind !== "scalar") throw new TemplateError(`The Value of the output ${o.key} has to be a single value.`, o.line);
      if (exported?.kind === "scalar") s.notes.add(`The output ${o.key} is exported as ${exported.value}. Importing it in another stack (Fn::ImportValue) isn't simulated.`);
      written.push({ key: o.key, value: v.value, ...(description ? { description } : {}), ...(exported?.kind === "scalar" ? { exportName: exported.value } : {}) });
    } catch (e) {
      if (e instanceof TemplateError) errors.push({ line: e.line, message: e.message });
      else if (e instanceof LeftOut) s.notes.add(`The output ${o.key} is left out. Not here: ${e.message}.`);
      else if (!(e instanceof Waiting)) throw e;
    }
  }
  return written;
}

/** "A stack name can contain only alphanumeric characters (case sensitive) and hyphens. It must start with an alphabetical character and can't be longer than 128 characters" (API_CreateStack.html). */
export const nameProblem = (name: string): string | null => (/^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(name) ? null : `'${name.slice(0, 40)}' can't be the name of a stack. It has only letters, digits and hyphens, starts with a letter, and is at most ${STACK_LIMITS.nameLength} characters long.`);

/**
 * CreateStack: https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_CreateStack.html. The outcome can be a stack that failed: that's no refusal. By default everything it made is deleted again then: OnFailure is "Default: ROLLBACK".
 * Refused at once, without a stack: what's wrong with the template, its parameters or a property. AWS finds those before it makes anything too, "the operation fails and the stack status reflects the validation failure" (validate-stack-deployments.html), and leaves a stack behind for wrong properties.
 * A template with something PacketWalk doesn't have is refused as well: half a stack would teach the wrong thing.
 * "CloudFormation stops at the first failure in each independent provisioning path" (stack-failure-options.html): what doesn't depend on what failed is made all the same.
 */
export function createStack(t: AwsTopology, input: CreateStackInput): Result {
  const name = input.name.trim(), wrongName = nameProblem(name);
  if (wrongName) return invalid(wrongName);
  const no = mayI(t, "cloudformation:CreateStack", name, "*");
  if (no) return { error: no };
  if (t.stacks.some((s) => s.name === name && !isDeleted(s))) return refuse("AlreadyExists", `The resource with the name requested already exists: there's a stack called ${name}. A stack whose creation was rolled back has to be deleted before its name can be used again.`);
  const role = roleProblem(t, input.roleArn);
  return role ? { error: role } : make(t, { ...input, name });
}
/** What CreateStack does once it's allowed, and executing a change set for a new stack (`review`: that stack, in REVIEW_IN_PROGRESS). */
export function make(before: AwsTopology, input: CreateStackInput, review?: CfnStack): Result {
  const { name } = input, id = review?.id ?? newUuid(), account = currentAccountId(before), t = withStackRole(before, input.roleArn);
  if ("error" in t) return t;
  const read = readInput(t, input);
  if ("error" in read) return read;
  const { template, policies, values, secret } = read, errors: ImportIssue[] = [];

  const { s, settings } = workOn(t, name, id, values);
  let result: ReturnType<typeof deploy>;
  try {
    result = deploy(s, template, false, (line, message, refused) => { if (!refused) errors.push({ line, message }); }, settings);
  } catch (e) { if (e instanceof TemplateError) return at(e); throw e; }
  const { order, refused } = result;
  const unable = cannotMake(result, errors);
  if (unable) return unable;

  const failed = [...refused.keys()], ids = new Set(template.resources.map((r) => r.id));
  const written = failed.length ? [] : outputsOf(s, template, result, errors);
  if (!errors.length) { const known = new Set(validate(t).map((e) => e.message)); for (const e of validate(s.t)) if (!known.has(e.message)) return { error: e }; }
  if (errors.length) return invalid(errors.sort((a, b) => a.line - b.line).map((e) => `Line ${e.line}: ${e.message}`).join(" "));

  const base = describer(read, result, ids);
  let resources: StackResource[] = [
    ...order.map(({ item, made: m }): StackResource => ({ ...base(item), ...madeAs(s, m), status: "CREATE_COMPLETE" })),
    ...template.resources.filter((r) => refused.has(r.id)).map((r): StackResource => ({ ...base({ ...r, needs: [], waits: [] }), physicalId: "", status: "CREATE_FAILED", reason: refused.get(r.id)! })),
  ];
  const own = (status: string, reason?: string): StackEvent => ({ logicalId: name, type: "AWS::CloudFormation::Stack", physicalId: `arn:aws:cloudformation:${REGION.code}:${account}:stack/${name}/${id}`, status, ...(reason ? { reason } : {}) });
  const events: StackEvent[] = [...(review?.events ?? []), own("CREATE_IN_PROGRESS"), ...resources.flatMap((r): StackEvent[] => [
    { logicalId: r.logicalId, type: r.type, status: "CREATE_IN_PROGRESS" }, { logicalId: r.logicalId, type: r.type, ...(r.physicalId ? { physicalId: r.physicalId } : {}), status: r.status, ...(r.reason ? { reason: r.reason } : {}) },
  ])];
  let topology = s.t, status: CfnStack["status"] = "CREATE_COMPLETE", reason: string | undefined;
  if (failed.length) {
    reason = `Failed to create: ${failed.join(", ")}.`;
    if (input.preserve) { status = "CREATE_FAILED"; events.push(own(status, reason)); }
    else {
      events.push(own("ROLLBACK_IN_PROGRESS", `${reason} Everything that was created is deleted again.`));
      // RetainExceptOnCreate "behaves like Retain for stack operations, except for the stack operation that initially created the resource. If the stack operation that created the resource is rolled back, CloudFormation deletes the resource". So Retain keeps it here too.
      const undone = remove(topology, resources, (r) => r.deletionPolicy === "Retain");
      topology = undone.topology; resources = undone.resources; events.push(...undone.events);
      status = undone.problem ? "ROLLBACK_FAILED" : "ROLLBACK_COMPLETE";
      events.push(own(status, undone.problem));
    }
  } else events.push(own("CREATE_COMPLETE"));
  const stack: CfnStack = {
    id, tags: [], name, ...(template.description ? { description: template.description } : {}), template: input.template, parameters: [...template.parameters.keys()].map((key) => ({ key, value: values[key], ...(secret.has(key) ? { noEcho: true as const } : {}) })),
    outputs: written, status, ...(reason ? { reason } : {}), resources, events, ...(input.terminationProtection || review?.terminationProtection ? { terminationProtection: true as const } : {}), ...(input.roleArn ? { roleArn: input.roleArn } : {}), notes: [...s.notes],
  };
  return { topology: asBefore(startNew({ ...topology, stacks: review ? topology.stacks.map((x) => (x.id === id ? stack : x)) : [...topology.stacks, stack] }), before), id, authorized: true };
}

// ---- Deleting

/** `retain`: logical ids of what may stay. Only for a stack in DELETE_FAILED: "a list of resource logical IDs that are associated with the resources you want to retain" (API_DeleteStack.html). `force`: FORCE_DELETE_STACK, "Delete the stack if it's stuck in a DELETE_FAILED state" (same page). */
export interface DeleteStackInput { retain?: string[]; force?: boolean }

/** DeleteStack: https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_DeleteStack.html and cfn-console-delete-stack.html. A resource that can't be deleted leaves the stack in DELETE_FAILED, and the rest gone. */
export function deleteStack(t: AwsTopology, id: string, { retain = [], force = false }: DeleteStackInput = {}): Result {
  const s = t.stacks.find((x) => x.id === id);
  if (!s || isDeleted(s)) return noStack(id);
  const no = mayI(t, "cloudformation:DeleteStack", s.name, s.id);
  if (no) return { error: no };
  // "If a user attempts to delete a stack with termination protection enabled, the deletion fails and the stack, including its status, remains unchanged" (cfn-console-create-stack.html).
  if (s.terminationProtection) return invalid(`The stack ${s.name} has termination protection, so it can't be deleted. Turn that off first.`);
  if ((retain.length || force) && s.status !== "DELETE_FAILED") return invalid(`Resources can only be kept this way when deleting the stack has failed, and ${s.name} is in ${s.status}. A DeletionPolicy in the template keeps them the first time.`);
  const strange = retain.filter((x) => !s.resources.some((r) => r.logicalId === x && r.status === "DELETE_FAILED"));
  if (strange.length) return invalid(`${strange.join(", ")}: only resources that failed to delete can be kept.`);
  const own = (status: string, reason?: string): StackEvent => ({ logicalId: s.name, type: "AWS::CloudFormation::Stack", physicalId: stackId(s, currentAccountId(t)), status, ...(reason ? { reason } : {}) });
  const as = withStackRole(t, s.roleArn);
  if ("error" in as) return as;
  const done = remove(as, s.resources, (r) => !!r.deletionPolicy || retain.includes(r.logicalId), force);
  const reason = done.problem, status = reason ? "DELETE_FAILED" as const : "DELETE_COMPLETE" as const;
  // Its change sets are for a stack that's there.
  const { reason: _was, changeSets: _gone, drift: _old, ...rest } = s;
  const stacks = done.topology.stacks.map((x) => (x.id === id ? { ...rest, status, ...(reason ? { reason } : {}), resources: done.resources, events: [...s.events, own("DELETE_IN_PROGRESS"), ...done.events, own(status, reason)] } : x));
  // The one that was deleted last is kept longest.
  const deleted = [...stacks.filter((x) => isDeleted(x) && x.id !== id), ...stacks.filter((x) => isDeleted(x) && x.id === id)].map((x) => x.id), drop = new Set(deleted.slice(0, Math.max(0, deleted.length - DELETED_KEPT)));
  return { topology: asBefore({ ...done.topology, stacks: stacks.filter((x) => !drop.has(x.id)) }, t), id, authorized: true };
}

/** UpdateTerminationProtection: https://docs.aws.amazon.com/cli/latest/reference/cloudformation/update-termination-protection.html */
export function setTerminationProtection(t: AwsTopology, id: string, on: boolean): Result {
  const s = t.stacks.find((x) => x.id === id);
  if (!s || isDeleted(s)) return noStack(id);
  const { terminationProtection: _was, ...rest } = s;
  return { topology: { ...t, stacks: t.stacks.map((x) => (x.id === id ? { ...rest, ...(on ? { terminationProtection: true as const } : {}) } : x)) }, id };
}
