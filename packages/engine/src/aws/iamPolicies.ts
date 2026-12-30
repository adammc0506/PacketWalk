// The IAM policy language: reading and checking a policy document, and deciding a request with it.
// Grammar: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_grammar.html
import { QUOTAS } from "./common";
import type { AwsError } from "./errors";
import type { Tag } from "./topology";

type OneOrMore = string | string[];
/** Kinds of principal and their values: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_principal.html */
export type IamPrincipal = Record<string, OneOrMore>;
export interface IamStatement {
  Sid?: string;
  Effect: "Allow" | "Deny";
  /** In a role's trust policy only. */
  Principal?: IamPrincipal;
  Action?: OneOrMore;
  NotAction?: OneOrMore;
  Resource?: OneOrMore;
  NotResource?: OneOrMore;
  Condition?: Record<string, Record<string, OneOrMore>>;
}
export interface IamDocument { Version?: string; Statement: IamStatement | IamStatement[] }

export const listOf = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

/**
 * The condition operators that are simulated, each also with IfExists at the end:
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_condition_operators.html
 */
export const CONDITION_OPERATORS = ["StringEquals", "StringNotEquals", "StringEqualsIgnoreCase", "StringNotEqualsIgnoreCase", "StringLike", "StringNotLike", "ArnEquals", "ArnNotEquals", "ArnLike", "ArnNotLike"] as const;
/** The condition keys that are simulated. A tag's key comes after the slash: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html, and for ec2: ones the EC2 page of the Service Authorization Reference. iam:PassedToService "applies to only the PassRole action": https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html */
export const CONDITION_KEYS = ["aws:RequestedRegion", "aws:ResourceTag/", "aws:RequestTag/", "aws:username", "aws:PrincipalArn", "ec2:Region", "ec2:ResourceTag/", "ec2:CreateAction", "iam:PassedToService"] as const;

const malformed = (message: string): AwsError => ({ code: "MalformedPolicyDocument", message });

/** "Individual elements must not contain multiple instances of the same key" (the grammar page). JSON.parse keeps the last one without a word, so this looks at the text, which has to be valid JSON. */
function repeatedKey(text: string): string | undefined {
  const open: (Set<string> | null)[] = [];
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:,]/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const x = tokens[i];
    if (x === "{") open.push(new Set());
    else if (x === "[") open.push(null);
    else if (x === "}" || x === "]") open.pop();
    else if (x[0] === '"' && tokens[i + 1] === ":") {
      const key = JSON.parse(x) as string, keys = open[open.length - 1]!;
      if (keys.has(key)) return key;
      keys.add(key);
    }
  }
  return undefined;
}

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const isText = (x: unknown): x is OneOrMore => typeof x === "string" || (Array.isArray(x) && x.length > 0 && x.every((v) => typeof v === "string"));

/** A policy that's attached to users and roles, the policy of a role that says who may assume it, or a service control policy of an organization. */
type PolicyKind = "permissions" | "trust" | "scp";

/** The principals of a trust policy. Whether the users and roles are there is for `trustPolicyProblem` in iamRoles.ts. */
function principalProblem(p: unknown): string {
  // `"Principal:" "*" is not supported in the principal element of a role trust policy`: https://docs.aws.amazon.com/IAM/latest/UserGuide/access-analyzer-reference-policy-checks.html. The principal page says { "AWS": "*" } is equivalent.
  if (p === "*") return "A trust policy can't have * as its Principal. Name an account, a user or a role.";
  if (!isObject(p) || !Object.keys(p).length) return 'Principal is an object, such as { "AWS": "arn:aws:iam::123456789012:root" }.';
  for (const [kind, values] of Object.entries(p)) {
    if (kind === "Federated") return "PacketWalk doesn't simulate federated principals.";
    if (kind !== "AWS" && kind !== "Service") return `A Principal has no '${kind}'. Use AWS for accounts, users and roles, or Service for an AWS service.`;
    if (!isText(values)) return `The values of ${kind} are text, or a list of at least one text.`;
    for (const v of listOf(values)) {
      if (v === "*") return `A trust policy can't have * as its Principal. Name ${kind === "AWS" ? "an account, a user or a role" : "the service"}.`;
      // "You cannot use a wildcard to match part of a principal name or ARN" (the principal page).
      if (/[*?]/.test(v)) return `'${v}': you can't use a wildcard for part of a principal.`;
    }
  }
  return "";
}

/** What's wrong with one statement, or "". */
function statementProblem(s: unknown, variables: boolean, policy: PolicyKind): string {
  if (!isObject(s)) return "A statement is an object, in braces.";
  // The grammar page: the principal block belongs in resource-based policies and trust policies, and not in identity-based ones. The same goes for Id.
  if (policy === "trust") {
    // Both are errors on https://docs.aws.amazon.com/IAM/latest/UserGuide/access-analyzer-reference-policy-checks.html: "Role trust policies do not support NotPrincipal", and "You cannot specify a Resource or NotResource element in a role trust policy".
    if ("NotPrincipal" in s) return "A trust policy can't have NotPrincipal. Use Principal.";
    if ("Resource" in s || "NotResource" in s) return "A trust policy can't have a Resource: it's about the role it's attached to.";
    if (!("Principal" in s)) return "A trust policy needs a Principal: who may assume the role.";
    const why = principalProblem(s.Principal);
    if (why) return why;
  } else if ("Principal" in s || "NotPrincipal" in s) return policy === "scp" ? "A service control policy can't have a Principal: it's about every user and role in the accounts it applies to." : "A policy for users and roles can't have a Principal: it's about whoever it's attached to.";
  const strange = Object.keys(s).find((k) => !["Sid", "Effect", "Principal", "Action", "NotAction", "Resource", "NotResource", "Condition"].includes(k));
  if (strange) return `A statement has no element '${strange}'. Element names are written with a capital letter, such as Effect.`;
  // Letters and numbers only: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_sid.html
  if (s.Sid !== undefined && (typeof s.Sid !== "string" || !/^[A-Za-z0-9]*$/.test(s.Sid))) return "A Sid has only letters (A-Z, a-z) and numbers.";
  if (s.Effect !== "Allow" && s.Effect !== "Deny") return "Effect has to be Allow or Deny.";
  for (const [one, other] of [["Action", "NotAction"], ["Resource", "NotResource"]] as const) {
    if (one === "Resource" && policy === "trust") continue;
    if ((one in s) === (other in s)) return `A statement needs either ${one} or ${other}${one in s ? ", not both" : ""}.`;
    if (!isText(s[one] ?? s[other])) return `${one in s ? one : other} is text, or a list of at least one text.`;
  }
  for (const a of listOf((s.Action ?? s.NotAction) as OneOrMore)) {
    // "You specify a value using a service namespace as an action prefix [...] followed by the name of the action": https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_action.html
    if (a !== "*" && !/^[A-Za-z0-9-]+:[A-Za-z0-9*?]+$/.test(a)) return `'${a}' isn't an action. Write a service, a colon and a name, such as ec2:CreateVpc or ec2:Describe*.`;
  }
  for (const r of listOf((s.Resource ?? s.NotResource) as OneOrMore)) {
    if (variables && r.includes("${")) return `'${r}': PacketWalk doesn't simulate policy variables.`;
    if (r === "*") continue;
    const [start, partition, service] = r.split(":");
    if (start !== "arn" || !partition || !service) return `'${r}' isn't a resource. Write * or an ARN, such as arn:aws:ec2:*:*:vpc/*.`;
    // https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_resource.html
    if (/[*?]/.test(service)) return `'${r}': you can't use a wildcard in the service segment of an ARN.`;
  }
  // "In statements where the Effect element has a value of Allow, you can specify only "*" in the Resource element of an SCP": https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_scps_syntax.html
  // The table on that page lists NotResource for Allow as well, which doesn't fit with it, so that's left out here.
  if (policy === "scp" && s.Effect === "Allow") {
    if ("NotResource" in s) return "PacketWalk doesn't simulate NotResource in an Allow statement of a service control policy.";
    if (listOf(s.Resource as OneOrMore).some((r) => r !== "*")) return "An Allow statement of a service control policy can only have * as its Resource. Name ARNs in a Deny statement.";
  }
  return s.Condition === undefined ? "" : conditionProblem(s.Condition, variables);
}

function conditionProblem(c: unknown, variables: boolean): string {
  if (!isObject(c)) return "Condition is an object: an operator, then a key and its values.";
  for (const [operator, tests] of Object.entries(c)) {
    if (!(CONDITION_OPERATORS as readonly string[]).includes(operator.replace(/IfExists$/, ""))) return `PacketWalk doesn't simulate the condition operator '${operator}'. It has ${CONDITION_OPERATORS.join(", ")}, each also with IfExists at the end.`;
    if (!isObject(tests)) return `${operator} needs an object with a condition key and its values.`;
    for (const [key, values] of Object.entries(tests)) {
      const k = key.toLowerCase();
      if (!CONDITION_KEYS.some((x) => (x.endsWith("/") ? k.startsWith(x.toLowerCase()) && k.length > x.length : k === x.toLowerCase()))) return `PacketWalk doesn't simulate the condition key '${key}'. It has ${CONDITION_KEYS.map((x) => (x.endsWith("/") ? `${x}tag-key` : x)).join(", ")}.`;
      if (!isText(values)) return `The values of '${key}' are text, or a list of at least one text.`;
      if (operator.startsWith("Arn")) {
        if (k !== "aws:principalarn") return `${operator} compares ARNs, and '${key}' isn't one.`;
        const short = listOf(values).find((v) => v.split(":").length < 6);
        if (short !== undefined) return `${operator}: '${short}' isn't an ARN with all six parts, such as arn:aws:iam::*:role/name.`;
      }
      if (variables && listOf(values).some((v) => v.includes("${"))) return `'${key}': PacketWalk doesn't simulate policy variables.`;
    }
  }
  return "";
}

/** Why IAM wouldn't take this document, or null. What IAM would take but PacketWalk doesn't simulate is refused too, and says so. */
export function policyDocumentProblem(text: string, policy: PolicyKind = "permissions"): AwsError | null {
  // Name requirements in https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html
  const strange = [...text].find((c) => !/[\t\n\r\u0020-\u00ff]/.test(c));
  if (strange) return malformed(`A policy can't have the character '${strange}'.`);
  let d: unknown;
  try { d = JSON.parse(text); } catch (e) { return malformed(`This isn't valid JSON. ${(e as Error).message}`); }
  if (!isObject(d)) return malformed("A policy is one JSON object, in braces.");
  const twice = repeatedKey(text);
  if (twice !== undefined) return malformed(`'${twice}' is there twice in one element.`);
  if ("Id" in d && policy !== "trust") return malformed(`A ${policy === "scp" ? "service control policy" : "policy for users and roles"} can't have an Id.`);
  if ("Id" in d && typeof d.Id !== "string") return malformed("Id is text.");
  const other = Object.keys(d).find((k) => k !== "Version" && k !== "Statement" && k !== "Id");
  if (other) return malformed(`A policy has no element '${other}'.`);
  if (d.Version !== undefined && d.Version !== "2012-10-17" && d.Version !== "2008-10-17") return malformed("Version has to be 2012-10-17 (or 2008-10-17, the older one). It's the version of the policy language, not of your policy.");
  // The same page about SCPs: "2012-10-17" is the only version there.
  if (policy === "scp" && d.Version !== "2012-10-17") return malformed("A service control policy needs the Version 2012-10-17.");
  const statements = listOf(d.Statement);
  if (!statements.length) return malformed("A policy needs a Statement.");
  // "If you don't include the Version element and set it to an appropriate version date, variables [...] are treated as literal strings": https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_variables.html
  for (const [i, s] of statements.entries()) { const why = statementProblem(s, d.Version === "2012-10-17", policy); if (why) return malformed(`Statement ${i + 1}: ${why}`); }
  // "In IAM, the Sid value must be unique within a JSON policy" (reference_policies_elements_sid.html).
  const sids = statements.map((s) => (s as IamStatement).Sid).filter(Boolean);
  const same = sids.find((s, i) => sids.indexOf(s) !== i);
  if (same) return malformed(`Two statements have the Sid '${same}'. Each needs its own.`);
  if (policy === "trust") {
    // "Role trust policy length: 2048 characters" (reference_iam-quotas.html). That page says for other policies that white space isn't counted, and not for this one.
    const most = QUOTAS.charactersPerTrustPolicy;
    return text.length > most ? { code: "LimitExceeded", message: `Cannot exceed quota for ACLSizePerRole: ${most}. This policy has ${text.length} characters.` } : null;
  }
  if (policy === "scp") {
    // The console removes "extra white space (such as spaces and line breaks) between JSON elements and outside of quotation marks" and doesn't count it: https://docs.aws.amazon.com/organizations/latest/userguide/orgs_reference_limits.html
    const most = QUOTAS.charactersPerScp, size = JSON.stringify(d).length;
    return size > most ? { code: "ConstraintViolationException", message: `POLICY_CONTENT_LIMIT_EXCEEDED: a service control policy has at most ${most} characters. This one has ${size} without extra white space.` } : null;
  }
  // "The size of each managed policy can't exceed 6,144 characters", and "IAM doesn't count white space" (reference_iam-quotas.html).
  const size = text.replace(/\s/g, "").length;
  return size > QUOTAS.charactersPerManagedPolicy ? { code: "LimitExceeded", message: `Cannot exceed quota for PolicySize: ${QUOTAS.charactersPerManagedPolicy}. This policy has ${size} characters without white space.` } : null;
}

const literal = (s: string) => s.replace(/[\\^$.|+()[\]{}*?]/g, "\\$&");
const glob = (pattern: string, any = "[\\s\\S]*", one = "[\\s\\S]") => pattern.split(/([*?])/).map((p) => (p === "*" ? any : p === "?" ? one : literal(p))).join("");

/** "The prefix and the action name are case insensitive", with * for any characters and ? for one (reference_policies_elements_action.html). */
export const actionMatches = (pattern: string, action: string): boolean => new RegExp(`^${glob(pattern)}$`, "i").test(action);

/**
 * Wildcards work "within the individual segments of an ARN (the parts separated by colons)", but "if the * wildcard is the last character of a resource ARN segment, it can expand to match beyond the colon boundaries":
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_resource.html
 * A short ARN is completed: "arn:aws:sqs" becomes "arn:aws:sqs:*:*:*" (the grammar page). `resource` is "*" for an action that isn't about one resource: "you use the wildcard character (*) in the Resource element" then, so an ARN doesn't match it.
 */
export function resourceMatches(pattern: string, resource: string): boolean {
  if (pattern === "*") return true;
  const segments = pattern.split(":");
  while (segments.length < 6) segments.push("*");
  return new RegExp(`^${segments.map((s) => (s.endsWith("*") ? `${glob(s.slice(0, -1), "[^:]*", "[^:]")}[\\s\\S]*` : glob(s, "[^:]*", "[^:]"))).join(":")}$`).test(resource);
}

/** One action on one resource, with what conditions can ask about. */
export interface IamRequest {
  action: string;
  /** Its ARN, or "*" for an action that isn't about one resource. */
  resource: string;
  region: string;
  userName?: string;
  /**
   * The user or role that asks. "For IAM roles, the request context returns the ARN of the role, not the ARN of the user that assumed the role", nor that of the session:
   * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html
   */
  principalArn?: string;
  /** Tags the resource has, or gets as it's created. */
  resourceTags?: Tag[];
  /** Tags in the request. */
  requestTags?: Tag[];
  /** For ec2:CreateTags while something is created: the action that creates it. */
  createAction?: string;
  /** For iam:PassRole: the service principal of the service that gets the role. */
  passedToService?: string;
}

/** The request context, by key in lower case. "Tag keys are not case-sensitive" (reference_policies_condition-keys.html), and tag values are. */
function contextOf(r: IamRequest): Map<string, string> {
  const context = new Map([["aws:requestedregion", r.region]]);
  if (r.userName) context.set("aws:username", r.userName);
  if (r.principalArn) context.set("aws:principalarn", r.principalArn);
  const ec2 = r.action.startsWith("ec2:");
  if (ec2) context.set("ec2:region", r.region);
  if (r.createAction) context.set("ec2:createaction", r.createAction);
  if (r.passedToService) context.set("iam:passedtoservice", r.passedToService);
  for (const g of r.resourceTags ?? []) for (const k of ec2 ? ["aws", "ec2"] : ["aws"]) context.set(`${k}:resourcetag/${g.key.toLowerCase()}`, g.value);
  for (const g of r.requestTags ?? []) context.set(`aws:requesttag/${g.key.toLowerCase()}`, g.value);
  return context;
}

/**
 * "Case-sensitive matching of the ARN. Each of the six colon-delimited components of the ARN is checked separately and each can include multi-character match wildcards (*) or single-character match wildcards (?)."
 * ArnEquals and ArnLike "behave identically", and so do ArnNotEquals and ArnNotLike: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_condition_operators.html
 */
function arnLike(pattern: string, arn: string): boolean {
  const six = (x: string) => { const parts = x.split(":"); return [...parts.slice(0, 5), parts.slice(5).join(":")]; };
  const have = six(arn);
  return six(pattern).every((p, i) => new RegExp(`^${glob(p)}$`).test(have[i]));
}

/**
 * Operators and keys are joined with AND, the values of one key with OR, and with NOR for a negated operator:
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-logic-multiple-context-keys-or-values.html
 * Without the key in the request the condition is false, for a negated operator it's true, and with IfExists it's true either way (reference_policies_elements_condition_operators.html).
 */
function conditionsMet(s: IamStatement, context: Map<string, string>): boolean {
  return Object.entries(s.Condition ?? {}).every(([name, tests]) => Object.entries(tests).every(([key, values]) => {
    const operator = name.replace(/IfExists$/, ""), negated = operator.includes("Not");
    const value = context.get(key.toLowerCase());
    if (value === undefined) return negated || name !== operator;
    const same = (v: string) => (operator.startsWith("Arn") ? arnLike(v, value) : operator.endsWith("Like") ? new RegExp(`^${glob(v)}$`).test(value) : operator.endsWith("IgnoreCase") ? v.toLowerCase() === value.toLowerCase() : v === value);
    return listOf(values).some(same) !== negated;
  }));
}

export function statementApplies(s: IamStatement, r: IamRequest): boolean {
  const action = s.NotAction ? !listOf(s.NotAction).some((a) => actionMatches(a, r.action)) : listOf(s.Action).some((a) => actionMatches(a, r.action));
  // A trust policy's statements have neither: they're about the role itself.
  const resource = () => (!s.Resource && !s.NotResource ? true : s.NotResource ? !listOf(s.NotResource).some((x) => resourceMatches(x, r.resource)) : listOf(s.Resource).some((x) => resourceMatches(x, r.resource)));
  return action && resource() && conditionsMet(s, contextOf(r));
}

export interface NamedPolicy { name: string; arn: string; document: IamDocument }
/** `policy` and `statement` (counted from 1) decided it. An implicit deny has neither. */
export interface IamDecision { decision: "allow" | "explicit-deny" | "implicit-deny"; policy?: NamedPolicy; statement?: number; sid?: string }

/**
 * "By default, all requests are denied. This is called an implicit deny", "even one explicit deny that applies" decides at once, and otherwise one Allow is enough, in whichever policy it is:
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic_policy-eval-denyallow.html
 */
export function evaluatePolicies(policies: NamedPolicy[], r: IamRequest): IamDecision {
  const applying = policies.flatMap((policy) => listOf(policy.document.Statement).map((s, i) => ({ s, policy, statement: i + 1, sid: s.Sid }))).filter(({ s }) => statementApplies(s, r));
  const found = applying.find(({ s }) => s.Effect === "Deny") ?? applying[0];
  if (!found) return { decision: "implicit-deny" };
  const { s, ...where } = found;
  return { decision: s.Effect === "Deny" ? "explicit-deny" : "allow", ...where };
}
