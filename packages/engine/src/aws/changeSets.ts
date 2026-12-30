// Updating a CloudFormation stack, directly or through a change set. What a changed property needs is in updateBehaviors.ts, how a resource is changed in place in inPlace.ts.
// Pages named below without an address are in https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/, and API_ ones in https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/
// Not simulated: updates of a stack in CREATE_FAILED and "Preserve successfully provisioned resources" for an update (stack-failure-options.html), stack policies, nested stacks.
import { currentAccountId } from "./accounts";
import { evaluator, readTemplate, referencesIn, type TemplateResource } from "./cfnTemplate";
import { deploy, IMPORTED_TYPES } from "./cloudformationImport";
import { startNew } from "./codePipeline";
import { newUuid } from "./common";
import type { ImportIssue, Made } from "./deployment";
import { refuse, type AwsError, type Result } from "./errors";
import { fromJson, refFollows, updateInPlace } from "./inPlace";
import { publicDnsName } from "./dns";
import { publicIpOf } from "./instances";
import { entry, LeftOut, TemplateError, toJson } from "./properties";
import { asBefore } from "./serviceRoles";
import { cannotMake, describer, invalid, isDeleted, madeAs, make, mayI, nameProblem, noStack, outputsOf, pseudoOf, readInput, remove, roleProblem, stackId, withStackRole, workOn, type ReadInput, type TemplateInput } from "./stacks";
import type { AwsTopology, CfnStack, ChangeDetail, ChangeSet, ResourceChange, StackEvent, StackResource } from "./topology";
import { recreation, refusedChange } from "./updateBehaviors";
import { validate } from "./vpc";
import type { YamlNode } from "../shared/yaml";

/** The same value, also when it's written another way: 80 and "80", or keys in another order. */
export const written = (x: unknown): string => (Array.isArray(x) ? `[${x.map(written).join()}]` : x && typeof x === "object" ? `{${Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${written(v)}`).join()}}` : JSON.stringify(String(x)));
const raw = (n: YamlNode | undefined): string => (n ? written(toJson(n)) : "");
const metadata = (r: TemplateResource | undefined): YamlNode | undefined => entry(r?.node, "Metadata");
const oldValues = (s: CfnStack): Record<string, string> => Object.fromEntries(s.parameters.map((p) => [p.key, p.value]));

// ---- What would change

const impact = { False: 0, Conditional: 1, True: 2 } as const;
/** A record's Ref is its name, which can change without a replacement: see `updateInPlace`. */
const renames = (r: StackResource, c: ResourceChange): boolean => refFollows(r.type) && c.details.some((d) => d.target.name === (r.type === "AWS::Route53::RecordSet" ? "Name" : "VpnGatewayId"));
/** API_ResourceChange.html, Replacement: Always and Static is True, Always and Dynamic is Conditional, and "the Replacement value depends on the change with the most impact". */
export function replacementOf(details: ChangeDetail[]): NonNullable<ResourceChange["replacement"]> {
  const each = details.map(({ target, evaluation }) => (target.requiresRecreation === "Never" ? "False" : target.requiresRecreation === "Always" && evaluation === "Static" ? "True" : "Conditional") as keyof typeof impact);
  return each.reduce((a, b) => (impact[b] > impact[a] ? b : a), "False");
}

/**
 * Compares a stack with a template and its parameters, as CreateChangeSet does, without making anything.
 * "CloudFormation won't recognize some template changes as an update, such as changes to a deletion policy, update policy, condition declaration, or output declaration" (troubleshooting.html): those alone change nothing, and a resource's metadata does.
 */
function changesOf(t: AwsTopology, s: CfnStack, { template, values, replacePolicies }: ReadInput): ResourceChange[] | { error: AwsError } {
  const before = new Map((s.template ? readTemplate(s.template, true).resources : []).map((r) => [r.id, r])), had = new Map(s.resources.map((r) => [r.logicalId, r])), was = oldValues(s), items = new Map(template.resources.map((r) => [r.id, r]));
  const settled = new Map<string, ResourceChange | undefined>(), busy = new Set<string>();
  /** What the value that's being worked out can't be known without. */
  let causes = new Map<string, Pick<ChangeDetail, "changeSource" | "causingEntity">>();
  const { evaluate, condition } = evaluator(template, {
    isResource: (id) => items.has(id), given: (p) => values[p.id], pseudo: pseudoOf(s.name, s.id, currentAccountId(t)),
    resource(id, attribute) {
      const own = had.get(id), change = changeOf(id);
      // "If the resource is recreated, it will have a new physical ID, so all references to that resource will also be updated" (API_ResourceChangeDetail.html, Evaluation). An attribute may change with anything about the resource: "it depends on the result of an intrinsic function, such as a Ref or Fn::GetAtt".
      if (own && own.type === items.get(id)!.type && (!change || (attribute === undefined && change.replacement === "False" && !renames(own, change)))) { const v = attribute === undefined ? own.physicalId : own.attributes?.[attribute]; if (v !== undefined) return v; }
      causes.set(`${id}.${attribute ?? ""}`, attribute === undefined ? { changeSource: "ResourceReference", causingEntity: id } : { changeSource: "ResourceAttribute", causingEntity: `${id}.${attribute}` });
      return "unknown";
    },
  });
  const made = (r: TemplateResource) => r.condition === undefined || condition(r.condition, r.line);

  /** The reasons why one property changes, or none. */
  function detailsOf(r: TemplateResource, own: StackResource, key: string): ChangeDetail[] {
    const node = entry(r.properties, key), old = own.properties[key], outer = causes;
    causes = new Map();
    let value: YamlNode | undefined;
    try { value = node && evaluate(node); } catch (e) { if (!causes.size && !(e instanceof LeftOut)) throw e; }
    const found = causes;
    causes = outer;
    const target = { ...(key === "Tags" ? { attribute: "Tags" as const } : { attribute: "Properties" as const, name: key }), requiresRecreation: recreation(r.type, key), ...(old === undefined ? {} : { before: JSON.stringify(old) }) };
    const edited = raw(node) !== raw(entry(before.get(r.id)?.properties, key));
    if (found.size) return [...(edited ? [{ target, evaluation: "Dynamic", changeSource: "DirectModification" } as const] : []), ...[...found.values()].map((c) => ({ target, evaluation: "Dynamic" as const, ...c }))];
    const next = value && toJson(value);
    if ((old === undefined ? "" : written(old)) === (next === undefined ? "" : written(next))) return [];
    const known = { ...target, ...(next === undefined ? {} : { after: JSON.stringify(next) }) }, parameters = [...new Set(referencesIn(node))].filter((x) => template.parameters.has(x) && values[x] !== was[x]);
    // "Resources that reference a changed parameter value (using the Ref intrinsic function) always result in two changes: one with a Dynamic evaluation and another with a Static evaluation": using-cfn-updating-stacks-changesets-samples.html
    return [
      ...(parameters.length ? [{ target: known, evaluation: "Dynamic", changeSource: "DirectModification" } as const] : []),
      ...parameters.map((causingEntity) => ({ target: known, evaluation: "Static", changeSource: "ParameterReference", causingEntity }) as const),
      ...(edited || !parameters.length ? [{ target: known, evaluation: "Static", changeSource: "DirectModification" } as const] : []),
    ];
  }

  function changeOf(id: string): ResourceChange | undefined {
    if (settled.has(id) || busy.has(id)) return settled.get(id);
    busy.add(id);
    const r = items.get(id)!, own = had.get(id);
    let change: ResourceChange | undefined;
    if (!made(r)) change = undefined;
    else if (!own) change = { action: "Add", logicalId: id, type: r.type, scope: [], details: [] };
    else {
      if (own.type !== r.type) throw new TemplateError(`${id} was ${own.type}, and changing the type of a resource isn't simulated. Give the new resource a logical ID of its own.`, r.line);
      const keys = [...new Set([...Object.keys(own.properties), ...(r.properties?.kind === "map" ? r.properties.entries.map((e) => e.key) : [])])];
      const details = keys.flatMap((key) => detailsOf(r, own, key)), meta = [metadata(before.get(id)), metadata(r)].map(raw);
      if (meta[0] !== meta[1]) details.push({ target: { attribute: "Metadata", requiresRecreation: "Never" }, evaluation: "Static", changeSource: "DirectModification" });
      for (const { target } of details) { const why = target.name && refusedChange(r.type, target.name); if (why) throw new TemplateError(`${target.name} of ${id} can't be changed here. ${why}.`, entry(r.properties, target.name!)?.line ?? r.line); }
      if (details.length) {
        const replacement = replacementOf(details);
        change = { action: "Modify", logicalId: id, type: r.type, physicalId: own.physicalId, replacement, scope: [...new Set(details.map((d) => d.target.attribute))], details, ...(replacement === "True" ? { policyAction: replacePolicies.get(id) === "Retain" ? "ReplaceAndRetain" : "ReplaceAndDelete" } : {}) };
      }
    }
    settled.set(id, change);
    busy.delete(id);
    return change;
  }

  try {
    const absent = template.resources.filter((r) => made(r) && !IMPORTED_TYPES.includes(r.type));
    if (absent.length) return invalid(`PacketWalk can't make this stack, because it doesn't simulate everything in it: ${absent.map((r) => `${r.id} (${r.type}, line ${r.line})`).join(", ")}.`);
    return [
      ...template.resources.flatMap((r) => changeOf(r.id) ?? []),
      // DeletionPolicy is for "when the resource definition itself is deleted from the template as part of a stack update" (aws-attribute-updatereplacepolicy.html): what the stack knows of it, because the new template has nothing on it.
      ...s.resources.filter((r) => { const x = items.get(r.logicalId); return !x || !made(x); }).map((r): ResourceChange => ({ action: "Remove", logicalId: r.logicalId, type: r.type, physicalId: r.physicalId, scope: [], details: [], policyAction: r.deletionPolicy ? "Retain" : "Delete" })),
    ];
  } catch (e) { if (e instanceof TemplateError) return invalid(`Line ${e.line}: ${e.message}`); throw e; }
}

// ---- Updating

const READY: CfnStack["status"][] = ["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"];
export const canUpdate = (s: CfnStack): boolean => READY.includes(s.status);
/** The stack, if it's in a state that can be updated. */
function readyStack(t: AwsTopology, id: string, action: string): { s: CfnStack } | { error: AwsError } {
  const s = t.stacks.find((x) => x.id === id);
  if (!s || isDeleted(s)) return noStack(id);
  const no = mayI(t, `cloudformation:${action}`, s.name, s.id);
  if (no) return { error: no };
  // One that's new can have more change sets, and any of them can be executed.
  if (s.status === "REVIEW_IN_PROGRESS" && action !== "UpdateStack") return { s };
  if (!canUpdate(s)) return invalid(s.status === "REVIEW_IN_PROGRESS" ? `The stack ${s.name} has no resources yet. Execute one of its change sets first.` : `The stack ${s.name} is in ${s.status}, and can't be updated. ${s.status === "CREATE_FAILED" ? "Retrying what failed isn't simulated: delete" : "Delete"} the stack, and create it again.`);
  if (s.resources.some((r) => !r.attributes)) return invalid(`The stack ${s.name} was created before PacketWalk could update stacks, and lacks what that needs. Delete it, and create it again.`);
  return { s };
}
/** Of a resource that's there. An instance's public address comes and goes, so that's asked for. */
function known(t: AwsTopology, r: StackResource): Made {
  const attributes: Made["attributes"] = Object.fromEntries(Object.entries(r.attributes ?? {}).map(([k, v]) => [k, () => v]));
  const i = r.type === "AWS::EC2::Instance" ? t.instances.find((x) => x.id === r.id) : undefined;
  return { ref: r.physicalId, ...(r.id ? { id: r.id } : {}), attributes: i ? { ...attributes, PublicIp: () => publicIpOf(t, i), PublicDnsName: () => publicDnsName(t, i) } : attributes };
}

/**
 * "CloudFormation creates the replacement resource first, and then changes references from other dependent resources to point to the replacement resource. By default, CloudFormation then deletes the old resource" (aws-attribute-updatereplacepolicy.html). The same goes for what left the template.
 * "If a resource update fails, CloudFormation rolls back any resources that it has updated during the upgrade to their configurations before the update": using-cfn-updating-stacks-monitor-stack.html, which has the events too.
 */
function update(before: AwsTopology, stack: CfnStack, read: ReadInput, source: string, roleArn = stack.roleArn): Result {
  const as = withStackRole(before, roleArn);
  return "error" in as ? as : asCaller(applyUpdate(as, roleArn ? { ...stack, roleArn } : stack, read, source), before);
}
const asCaller = (r: Result, before: AwsTopology): Result => (r.error ? r : { ...r, topology: asBefore(r.topology, before) });
function applyUpdate(t: AwsTopology, stack: CfnStack, read: ReadInput, source: string): Result {
  const { template, policies, replacePolicies, values, secret } = read, errors: ImportIssue[] = [], before = new Map(readTemplate(stack.template, true).resources.map((r) => [r.id, r]));
  const { s, settings } = workOn(t, stack.name, stack.id, values), had = new Map(stack.resources.map((r) => [r.logicalId, r])), acts = new Map<string, "update" | "replace">(), attributes = new Map<string, StackResource["attributes"]>(), refs = new Map<string, string>();
  for (const r of stack.resources) if (r.type === "AWS::CloudFront::OriginAccessControl") s.controls.add(r.physicalId);
  settings.existing = (r, handler, evaluate) => {
    const own = had.get(r.id);
    if (!own) return undefined;
    acts.delete(r.id);
    const properties: Record<string, unknown> = {};
    for (const e of r.properties?.kind === "map" ? r.properties.entries : []) {
      try { const v = evaluate(e.value); if (v) properties[e.key] = toJson(v); } catch (x) { if (!(x instanceof LeftOut) || e.key in own.properties) throw x; }
    }
    const changed = [...new Set([...Object.keys(own.properties), ...Object.keys(properties)])].filter((k) => !(k in own.properties && k in properties && written(own.properties[k]) === written(properties[k])));
    if (!changed.length) { if (raw(metadata(before.get(r.id))) !== raw(metadata(r))) acts.set(r.id, "update"); return { made: known(s.t, own), unread: [] }; }
    if (changed.some((k) => recreation(r.type, k) === "Always")) { acts.set(r.id, "replace"); return undefined; }
    acts.set(r.id, "update");
    const done = updateInPlace(s, own, r, handler, fromJson(properties, r.line), changed);
    attributes.set(r.id, done.attributes); refs.set(r.id, done.ref);
    // "If the root volume is an EBS volume and you update user data, CloudFormation restarts the instance", and for the type "instance restart or replacement behavior depends on the instance type compatibility": aws-resource-ec2-instance.html
    if (r.type === "AWS::EC2::Instance" && changed.some((k) => k === "InstanceType" || k === "UserData")) s.notes.add(`${r.id}: AWS restarts the instance for this change${changed.includes("InstanceType") ? ", or replaces it when the new type isn't compatible with the old one" : ""}. PacketWalk changes nothing about it.`);
    return { made: known(s.t, { ...own, physicalId: done.ref, attributes: done.attributes }), unread: done.unread };
  };
  let result: ReturnType<typeof deploy>;
  try { result = deploy(s, template, false, (line, message, refused) => { if (!refused) errors.push({ line, message }); }, settings); } catch (e) { if (e instanceof TemplateError) return invalid(`Line ${e.line}: ${e.message}`); throw e; }
  const { order, refused } = result, unable = cannotMake(result, errors);
  if (unable) return unable;
  const outputs = refused.size ? [] : outputsOf(s, template, result, errors);
  if (errors.length) return invalid(errors.sort((a, b) => a.line - b.line).map((e) => `Line ${e.line}: ${e.message}`).join(" "));

  const describe = describer(read, result, new Set(template.resources.map((r) => r.id)));
  const resources = order.map(({ item, made }): StackResource => {
    const own = had.get(item.id), act = acts.get(item.id);
    if (!own || act === "replace") return { ...describe(item), ...madeAs(s, made), status: own ? "UPDATE_COMPLETE" : "CREATE_COMPLETE" };
    return { ...describe(item), physicalId: (act && refs.get(item.id)) ?? own.physicalId, ...(own.id ? { id: own.id } : {}), attributes: attributes.get(item.id) ?? own.attributes, status: act ? "UPDATE_COMPLETE" : own.status };
  });
  const own = (status: string, reason?: string): StackEvent => ({ logicalId: stack.name, type: "AWS::CloudFormation::Stack", physicalId: stackId(stack, currentAccountId(t)), status, ...(reason ? { reason } : {}) });
  const event = (r: StackResource, status: string, reason?: string): StackEvent => ({ logicalId: r.logicalId, type: r.type, ...(r.physicalId ? { physicalId: r.physicalId } : {}), status, ...(reason ? { reason } : {}) });
  const events: StackEvent[] = [own("UPDATE_IN_PROGRESS")];
  for (const r of resources) {
    const act = acts.get(r.logicalId), kind = act ? "UPDATE" : "CREATE";
    if (!act && had.has(r.logicalId)) continue;
    events.push(event(act ? had.get(r.logicalId)! : { ...r, physicalId: "" }, `${kind}_IN_PROGRESS`, act === "replace" ? "This change needs a new resource, which is made first." : undefined), event(r, `${kind}_COMPLETE`));
  }
  // "Unless you delete them, CloudFormation retains all change sets until you update the stack" (using-cfn-updating-stacks-changesets-delete.html).
  // What drift detection found was about the stack before. PacketWalk: no page says what AWS shows until it's run again.
  const { reason: _was, changeSets: _gone, drift: _old, ...rest } = stack;
  const finish = (topology: AwsTopology, to: Partial<CfnStack>): Result => ({ topology: { ...topology, stacks: topology.stacks.map((x) => (x.id === stack.id ? { ...rest, ...to, events: [...stack.events, ...events] } : x)) }, id: stack.id, authorized: true });

  if (refused.size) {
    for (const [id, why] of refused) { const r = template.resources.find((x) => x.id === id)!, was = had.get(id), kind = was ? "UPDATE" : "CREATE", x = was ?? ({ logicalId: id, type: r.type, physicalId: "" } as StackResource); events.push(event(x, `${kind}_IN_PROGRESS`), event(x, `${kind}_FAILED`, why)); }
    const failed = (is: boolean, what: string) => { const ids = [...refused.keys()].filter((id) => had.has(id) === is); return ids.length ? [`The following resource(s) failed to ${what}: [${ids.join(", ")}].`] : []; };
    const reason = [...failed(false, "create"), ...failed(true, "update")].join(" ");
    events.push(own("UPDATE_ROLLBACK_IN_PROGRESS", reason));
    for (const r of stack.resources) if (acts.has(r.logicalId) && !refused.has(r.logicalId)) events.push(event(r, "UPDATE_IN_PROGRESS"), event(r, "UPDATE_COMPLETE"));
    events.push(own("UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS"));
    // What's new goes again, unless its DeletionPolicy is Retain: only with RetainExceptOnCreate "newly created resources are deleted when the operation rolls back. This includes newly created resources marked with a deletion policy of Retain" (API_UpdateStack.html; "Default: false").
    const fresh = resources.filter((r) => !had.has(r.logicalId) || acts.get(r.logicalId) === "replace"), undone = remove(s.t, fresh, (r) => !had.has(r.logicalId) && policies.get(r.logicalId) === "Retain");
    events.push(...undone.events, own("UPDATE_ROLLBACK_COMPLETE"));
    // Everything that was there is as it was. PacketWalk: so a rollback never fails, as it can on AWS when something was changed outside the stack.
    const back = { ...t } as Record<string, unknown>;
    if (undone.resources.some((r) => r.status === "DELETE_SKIPPED")) for (const [k, v] of Object.entries(undone.topology)) if (Array.isArray(v)) { const old = t[k as keyof AwsTopology] as { id: string }[], ids = new Set(old.map((x) => x.id)); back[k] = [...old, ...(v as { id: string }[]).filter((x) => !ids.has(x.id))]; }
    return finish(back as unknown as AwsTopology, { status: "UPDATE_ROLLBACK_COMPLETE", reason, resources: stack.resources.map((r) => (acts.has(r.logicalId) ? { ...r, status: "UPDATE_COMPLETE" } : r)) });
  }

  const wrong = new Set(validate(t).map((e) => e.message));
  for (const e of validate(s.t)) if (!wrong.has(e.message)) return { error: e };
  const now = new Set(resources.map((r) => r.logicalId)), old = stack.resources.filter((r) => !now.has(r.logicalId) || acts.get(r.logicalId) === "replace");
  let topology = s.t, reason: string | undefined;
  if (old.length) {
    events.push(own("UPDATE_COMPLETE_CLEANUP_IN_PROGRESS"));
    // DeletionPolicy "doesn't apply to resources whose physical instance is replaced during stack update operations" (aws-attribute-deletionpolicy.html), and UpdateReplacePolicy "only applies to resources replaced".
    const done = remove(topology, old, (r) => (now.has(r.logicalId) ? replacePolicies.get(r.logicalId) === "Retain" : !!r.deletionPolicy));
    topology = done.topology;
    events.push(...done.events);
    // "If CloudFormation can't delete the old resource, it removes the old resource from the stack and continues updating the stack. [...] CloudFormation issues an UPDATE_COMPLETE stack event, but includes a StatusReason that states that one or more resources couldn't be deleted" (using-cfn-updating-stacks-monitor-stack.html).
    if (done.problem) reason = `${done.problem} ${done.resources.length > 1 ? "What couldn't be deleted isn't" : "It isn't"} part of the stack any more, and still exists.`;
  }
  events.push(own("UPDATE_COMPLETE", reason));
  // What was left out of a resource that didn't change is still left out.
  const stays = stack.notes.filter((n) => { const id = /^([A-Za-z0-9]+)(?: \(line \d+\))?: /.exec(n)?.[1]; return !id || (now.has(id) && !acts.has(id)); });
  const complete = finish(topology, {
    ...(template.description ? { description: template.description } : { description: undefined }), template: source, parameters: [...template.parameters.keys()].map((key) => ({ key, value: values[key], ...(secret.has(key) ? { noEcho: true as const } : {}) })),
    outputs, status: "UPDATE_COMPLETE", ...(reason ? { reason } : {}), resources, notes: [...new Set([...stays, ...s.notes])],
  });
  return complete.error ? complete : { ...complete, topology: startNew(complete.topology) };
}

/** Without a template, the stack's own is used again (UsePreviousTemplate). A parameter that isn't given keeps the value it has (UsePreviousValue), or with `defaults` gets its default from the template, as in a request that says nothing about it: https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_Parameter.html */
export type UpdateStackInput = Omit<TemplateInput, "template"> & { template?: string; defaults?: boolean };

/** The template, the parameters and what changes, for an update and a change set alike. */
function compared(t: AwsTopology, s: CfnStack, input: UpdateStackInput): { source: string; read: ReadInput; changes: ResourceChange[] } | { error: AwsError } {
  const source = input.template ?? s.template, read = readInput(t, { ...input, template: source }, input.defaults ? {} : oldValues(s));
  if ("error" in read) return read;
  const changes = changesOf(t, s, read);
  return "error" in changes ? changes : { source, read, changes };
}

/** UpdateStack: API_UpdateStack.html. "To update a CloudFormation stack, you must submit template or parameter value changes" (troubleshooting.html, "No updates to perform"). */
export function updateStack(t: AwsTopology, id: string, input: UpdateStackInput): Result {
  const ready = readyStack(t, id, "UpdateStack");
  if ("error" in ready) return ready;
  const role = roleProblem(t, input.roleArn);
  if (role) return { error: role };
  const c = compared(t, ready.s, input);
  if ("error" in c) return c;
  return c.changes.length ? update(t, ready.s, c.read, c.source, input.roleArn) : invalid("No updates are to be performed. Change something about a resource or a parameter: a deletion policy, a condition or an output alone doesn't count.");
}

// ---- Change sets

export interface CreateChangeSetInput extends UpdateStackInput { name: string; description?: string }
const withStack = (t: AwsTopology, id: string, change: (s: CfnStack) => CfnStack): AwsTopology => ({ ...t, stacks: t.stacks.map((x) => (x.id === id ? change(x) : x)) });
const withSets = (s: CfnStack, sets: ChangeSet[]): CfnStack => { const { changeSets: _was, ...rest } = s; return sets.length ? { ...rest, changeSets: sets } : rest; };
const noChangeSet = (id: string) => refuse("ChangeSetNotFound", `The specified change set name or ID doesn't exist: ${id}.`);

/**
 * CreateChangeSet, for a stack that's there: API_CreateChangeSet.html. "CloudFormation doesn't change the stack": what's wrong with the template or the parameters is refused, and one without changes is FAILED.
 * It doesn't say whether the update will succeed: a quota or a name that's taken can still make it fail (using-cfn-updating-stacks-changesets.html).
 */
export function createChangeSet(t: AwsTopology, id: string, input: CreateChangeSetInput): Result {
  const ready = readyStack(t, id, "CreateChangeSet");
  if ("error" in ready) return ready;
  const { s } = ready, name = input.name.trim(), description = input.description?.trim(), sets = s.changeSets ?? [];
  if (!/^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(name)) return invalid(`'${name.slice(0, 40)}' can't be the name of a change set. It has only letters, digits and hyphens, starts with a letter, and is at most 128 characters long.`);
  if ((description?.length ?? 0) > 1024) return invalid("The description of a change set is at most 1024 characters long.");
  if (sets.some((x) => x.name === name)) return refuse("AlreadyExists", `The resource with the name requested already exists: ${s.name} has a change set called ${name}.`);
  const role = roleProblem(t, input.roleArn);
  if (role) return { error: role };
  const c = compared(t, s, input);
  if ("error" in c) return c;
  const none = !c.changes.length;
  const set: ChangeSet = {
    id: newUuid(), name, ...(description ? { description } : {}), status: none ? "FAILED" : "CREATE_COMPLETE", executionStatus: none ? "UNAVAILABLE" : "AVAILABLE",
    ...(none ? { reason: "What was submitted doesn't change anything. Change something about a resource or a parameter: a deletion policy, a condition or an output alone doesn't count." } : {}), template: c.source, parameters: c.read.values, ...(input.roleArn ? { roleArn: input.roleArn } : {}), changes: c.changes,
  };
  return { topology: withStack(t, id, (x) => withSets(x, [...sets, set])), id: set.id, authorized: true };
}

/**
 * CreateChangeSet with the type CREATE: "CloudFormation creates a stack with a unique stack ID, but no template or resources. The stack will be in the REVIEW_IN_PROGRESS state until you execute the change set" (API_CreateChangeSet.html).
 * The id it gives is the stack's.
 */
export function createNewStackChangeSet(t: AwsTopology, input: CreateChangeSetInput & { stackName: string; template: string }): Result {
  const name = input.stackName.trim(), wrong = nameProblem(name);
  if (wrong) return invalid(wrong);
  if (t.stacks.some((s) => s.name === name && !isDeleted(s))) return refuse("AlreadyExists", `The resource with the name requested already exists: there's a stack called ${name}.`);
  // Its ARN has no ID yet.
  const no = mayI(t, "cloudformation:CreateChangeSet", name, "*");
  if (no) return { error: no };
  const s: CfnStack = { id: newUuid(), tags: [], name, template: "", parameters: [], outputs: [], status: "REVIEW_IN_PROGRESS", resources: [], events: [], notes: [] };
  s.events.push({ logicalId: name, type: "AWS::CloudFormation::Stack", physicalId: stackId(s, currentAccountId(t)), status: "REVIEW_IN_PROGRESS" });
  const made = createChangeSet({ ...t, stacks: [...t.stacks, s] }, s.id, input);
  return made.error ? made : { ...made, id: s.id };
}

/** ExecuteChangeSet: API_ExecuteChangeSet.html. "When you execute a change set, CloudFormation deletes all other change sets associated with the stack because they aren't valid for the updated stack." This one goes as well: using-cfn-updating-stacks-changesets.html. */
export function executeChangeSet(t: AwsTopology, id: string, changeSetId: string): Result {
  const ready = readyStack(t, id, "ExecuteChangeSet");
  if ("error" in ready) return ready;
  const set = ready.s.changeSets?.find((x) => x.id === changeSetId);
  if (!set) return noChangeSet(changeSetId);
  if (set.executionStatus !== "AVAILABLE") return refuse("InvalidChangeSetStatus", `The change set ${set.name} can't be used to update the stack: it's ${set.status}.`);
  // The size was checked, and the IAM resources were acknowledged, when it was created.
  const c = compared(t, ready.s, { template: set.template, parameters: set.parameters, acknowledgeIam: true, fromBucket: true });
  if ("error" in c) return c;
  // RoleARN is the role "that CloudFormation assumes when executing the change set", and "uses this role for all future operations on the stack": API_CreateChangeSet.html
  if (ready.s.status !== "REVIEW_IN_PROGRESS") return update(t, ready.s, c.read, c.source, set.roleArn);
  return make(t, { name: ready.s.name, template: set.template, parameters: set.parameters, acknowledgeIam: true, fromBucket: true, ...(set.roleArn ? { roleArn: set.roleArn } : {}) }, ready.s);
}

/** DeleteChangeSet: using-cfn-updating-stacks-changesets-delete.html */
export function deleteChangeSet(t: AwsTopology, id: string, changeSetId: string): Result {
  const s = t.stacks.find((x) => x.id === id);
  if (!s || isDeleted(s)) return noStack(id);
  const no = mayI(t, "cloudformation:DeleteChangeSet", s.name, s.id);
  if (no) return { error: no };
  return s.changeSets?.some((x) => x.id === changeSetId) ? { topology: withStack(t, id, (x) => withSets(x, x.changeSets!.filter((c) => c.id !== changeSetId))), id, authorized: true } : noChangeSet(changeSetId);
}
