// IAM users and customer managed policies, who is signed in, and whether they may make an edit.
// Roles, groups, inline policies, permissions boundaries and passwords aren't here. Only edits are checked: everyone can look at everything.
import { QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { ACCOUNT_ID, policyArn, requiredActions, userArn, type ActionTarget, type RequiredAction } from "./iamActions";
import { AWS_MANAGED_POLICIES } from "./iamManaged";
import { evaluatePolicies, policyDocumentProblem, type IamDecision, type IamDocument, type NamedPolicy } from "./iamPolicies";
import { labelOf, type AwsTopology, type IamPolicy, type IamUser } from "./topology";

/** "AIDAJQABLZS4A3QDU576Q": https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html, with the prefix of each kind. */
const uniqueId = (prefix: "AIDA" | "ANPA") => prefix + Array.from({ length: 17 }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[Math.floor(Math.random() * 32)]).join("");

const noEntity = (what: string, id: string) => refuse("NoSuchEntity", `The ${what} with name ${id} cannot be found.`);

/** Letters, numbers and +=,.@_- : https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html, with the lengths of each. */
function nameProblem(what: string, name: string, most: number): AwsError | null {
  if (!name || name.length > most) return refuse("InvalidInput", `${what} is 1 to ${most} characters long.`).error;
  return /^[A-Za-z0-9+=,.@_-]+$/.test(name) ? null : refuse("InvalidInput", `${what} has only letters, numbers and + = , . @ _ -`).error;
}

// ---- Policies

const documentOf = (p: IamPolicy): string => p.versions.find((v) => v.id === p.defaultVersion)?.document ?? "";
const parsed = (text: string): IamDocument => { try { return JSON.parse(text) as IamDocument; } catch { return { Statement: [] }; } };

/** Every managed policy that can be attached: the account's own first, then AWS's. */
export const managedPolicies = (t: AwsTopology): NamedPolicy[] => [...t.iamPolicies.map((p) => ({ name: p.name, arn: policyArn(p.name), document: parsed(documentOf(p)) })), ...AWS_MANAGED_POLICIES];
export const policiesOf = (t: AwsTopology, u: IamUser): NamedPolicy[] => { const all = managedPolicies(t); return u.policyArns.flatMap((arn) => all.filter((p) => p.arn === arn)); };
export const usersWithPolicy = (t: AwsTopology, arn: string): IamUser[] => t.iamUsers.filter((u) => u.policyArns.includes(arn));

/** Names are "not case-sensitive": https://docs.aws.amazon.com/IAM/latest/APIReference/API_CreatePolicy.html, with the length of the description and the codes. */
export function createPolicy(t: AwsTopology, input: { name: string; description?: string; document: string }): Result {
  const name = input.name.trim(), description = input.description?.trim(), document = input.document.trim();
  if (t.iamPolicies.length >= QUOTAS.customerManagedPoliciesPerAccount) return refuse("LimitExceeded", `Cannot exceed quota for PoliciesPerAccount: ${QUOTAS.customerManagedPoliciesPerAccount}.`);
  const problem = nameProblem("A policy name", name, 128)
    ?? (t.iamPolicies.some((p) => p.name.toLowerCase() === name.toLowerCase()) ? refuse("EntityAlreadyExists", `A policy called ${name} already exists. Names that differ only in case count as the same.`).error : null)
    ?? ((description?.length ?? 0) > 1000 ? refuse("InvalidInput", "A description is 1,000 characters long at most.").error : null)
    ?? policyDocumentProblem(document);
  if (problem) return { error: problem };
  const p: IamPolicy = { id: uniqueId("ANPA"), tags: [], name, ...(description ? { description } : {}), versions: [{ id: 1, document }], defaultVersion: 1 };
  return { topology: { ...t, iamPolicies: [...t.iamPolicies, p] }, id: p.id };
}

/**
 * "Edit" on the Permissions tab: the new version is the default at once. "If the managed policy already has the maximum of five versions [...] the oldest non-default version of the policy is removed and replaced with this new version":
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_manage-edit-console.html
 */
export function editPolicy(t: AwsTopology, id: string, text: string): Result {
  const p = t.iamPolicies.find((x) => x.id === id);
  if (!p) return noEntity("policy", id);
  const document = text.trim();
  const problem = policyDocumentProblem(document);
  if (problem) return { error: problem };
  const next = Math.max(...p.versions.map((v) => v.id)) + 1;
  const oldest = p.versions.length >= QUOTAS.versionsPerManagedPolicy ? p.versions.find((v) => v.id !== p.defaultVersion) : undefined;
  return { topology: { ...t, iamPolicies: replace(t.iamPolicies, id, { versions: [...p.versions.filter((v) => v !== oldest), { id: next, document }], defaultVersion: next }) } };
}

/** "Set as default" on the Policy versions tab (same page). */
export function setDefaultPolicyVersion(t: AwsTopology, id: string, version: number): Result {
  const p = t.iamPolicies.find((x) => x.id === id);
  if (!p) return noEntity("policy", id);
  if (!p.versions.some((v) => v.id === version)) return refuse("NoSuchEntity", `Policy ${policyArn(p.name)} version v${version} does not exist or is not attachable.`);
  return { topology: { ...t, iamPolicies: replace(t.iamPolicies, id, { defaultVersion: version }) } };
}

/** "Detach the policy from all users, groups, and roles" first: https://docs.aws.amazon.com/IAM/latest/APIReference/API_DeletePolicy.html */
export function deletePolicy(t: AwsTopology, id: string): Result {
  const p = t.iamPolicies.find((x) => x.id === id);
  if (!p) return noEntity("policy", id);
  const users = usersWithPolicy(t, policyArn(p.name));
  if (users.length) return refuse("DeleteConflict", `Cannot delete a policy attached to entities. Detach it from ${users.map((u) => u.name).join(", ")} first.`);
  return { topology: { ...t, iamPolicies: t.iamPolicies.filter((x) => x.id !== id) } };
}

// ---- Users

function attachable(t: AwsTopology, arns: string[]): AwsError | null {
  const missing = arns.find((a) => !managedPolicies(t).some((p) => p.arn === a));
  if (missing) return refuse("NoSuchEntity", `Policy ${missing} does not exist or is not attachable.`).error;
  return arns.length > QUOTAS.managedPoliciesPerUser ? refuse("LimitExceeded", `Cannot exceed quota for PoliciesPerUser: ${QUOTAS.managedPoliciesPerUser}.`).error : null;
}

/** Names "aren't distinguished by case, for example, you can't create groups named both ADMINS and admins" (reference_iam-quotas.html). */
const userProblem = (t: AwsTopology, u: Pick<IamUser, "name" | "policyArns">, others: IamUser[]): AwsError | null => nameProblem("A user name", u.name, 64)
  ?? (others.some((x) => x.name.toLowerCase() === u.name.toLowerCase()) ? refuse("EntityAlreadyExists", `User with name ${u.name} already exists. Names that differ only in case count as the same.`).error : null)
  ?? attachable(t, u.policyArns);

/** A new user can do nothing until a policy says so. */
export function createUser(t: AwsTopology, input: { name: string; policyArns?: string[] }): Result {
  const u: IamUser = { id: uniqueId("AIDA"), tags: [], name: input.name.trim(), policyArns: [...new Set(input.policyArns ?? [])] };
  const problem = userProblem(t, u, t.iamUsers);
  return problem ? { error: problem } : { topology: { ...t, iamUsers: [...t.iamUsers, u] }, id: u.id };
}

/** Attaching one that's there already changes nothing. */
export function attachUserPolicy(t: AwsTopology, id: string, arn: string): Result {
  const u = t.iamUsers.find((x) => x.id === id);
  if (!u) return noEntity("user", id);
  const policyArns = [...new Set([...u.policyArns, arn])];
  const problem = attachable(t, policyArns);
  return problem ? { error: problem } : { topology: { ...t, iamUsers: replace(t.iamUsers, id, { policyArns }) } };
}

export function detachUserPolicy(t: AwsTopology, id: string, arn: string): Result {
  const u = t.iamUsers.find((x) => x.id === id);
  if (!u) return noEntity("user", id);
  if (!u.policyArns.includes(arn)) return refuse("NoSuchEntity", `Policy ${arn} was not found.`);
  return { topology: { ...t, iamUsers: replace(t.iamUsers, id, { policyArns: u.policyArns.filter((a) => a !== arn) }) } };
}

/** As the console does it: "IAM removes any managed policies attached to the IAM user when you delete the user" (https://docs.aws.amazon.com/IAM/latest/UserGuide/id_users_remove.html). Someone who deletes themselves is the root user again here. */
export function deleteUser(t: AwsTopology, id: string): Result {
  if (!t.iamUsers.some((u) => u.id === id)) return noEntity("user", id);
  const { signedInAs, ...rest } = t;
  return { topology: { ...rest, ...(signedInAs && signedInAs !== id ? { signedInAs } : {}), iamUsers: t.iamUsers.filter((u) => u.id !== id) } };
}

// ---- Who is signed in, and what they may do

/** Not an AWS action: which user of the account the edits come from. `undefined` is the root user. */
export function signIn(t: AwsTopology, userId: string | undefined): Result {
  if (userId && !t.iamUsers.some((u) => u.id === userId)) return noEntity("user", userId);
  const { signedInAs: _was, ...rest } = t;
  return { topology: userId ? { ...rest, signedInAs: userId } : rest };
}
export const signedInUser = (t: AwsTopology): IamUser | undefined => t.iamUsers.find((u) => u.id === t.signedInAs);

export const ROOT_ARN = `arn:aws:iam::${ACCOUNT_ID}:root`;
export { ACCOUNT_ID, policyArn, requiredActions, userArn };
export type { ActionTarget, RequiredAction };

/** What the user's policies say about one action, on one of its resources. */
export function decide(t: AwsTopology, u: IamUser, a: Pick<RequiredAction, "action" | "region" | "createAction">, target?: ActionTarget): IamDecision {
  return evaluatePolicies(policiesOf(t, u), { action: a.action, region: a.region, resource: target?.arn ?? "*", userName: u.name, resourceTags: target?.tags, requestTags: target?.requestTags, createAction: a.createAction });
}

/**
 * The refusal, as on https://docs.aws.amazon.com/IAM/latest/UserGuide/troubleshoot_access-denied.html: "User: user is not authorized to perform: action on resource: resource because context".
 * EC2 has a code of its own, UnauthorizedOperation, and its sentence in front (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/errors-overview.html). AWS may add an encoded message with the details there.
 * The services with a JSON API say AccessDeniedException (Direct Connect's is on https://docs.aws.amazon.com/directconnect/latest/APIReference/CommonErrors.html), the others AccessDenied.
 */
function denied(u: IamUser, action: string, resource: string | undefined, d: IamDecision): AwsError {
  const service = action.split(":")[0];
  const code = service === "ec2" ? "UnauthorizedOperation" : ["wafv2", "network-firewall", "route53resolver", "directconnect"].includes(service) ? "AccessDeniedException" : "AccessDenied";
  const why = d.decision === "explicit-deny" ? `with an explicit deny in an identity-based policy: ${d.policy!.arn}` : `because no identity-based policy allows the ${action} action`;
  return { code, message: `${service === "ec2" ? "You are not authorized to perform this operation. " : ""}User: ${userArn(u.name)} is not authorized to perform: ${action}${resource ? ` on resource: ${resource}` : ""} ${why}` };
}

/**
 * Whether whoever is signed in may turn `before` into `after`, or the refusal of the first call that fails. An edit that takes several calls is all or nothing here; on AWS the calls before it would have gone through.
 * "By default, all requests are implicitly denied with the exception of the AWS account root user, which has full access" (reference_policies_evaluation-logic_policy-eval-denyallow.html).
 */
export function authorize(before: AwsTopology, after: AwsTopology, apiAction?: string): AwsError | null {
  const u = signedInUser(before);
  if (!u) return null;
  for (const a of requiredActions(before, after, apiAction)) for (const target of a.resources.length ? a.resources : [undefined]) {
    const d = decide(before, u, a, target);
    if (d.decision !== "allow") return denied(u, a.action, target?.arn, d);
  }
  return null;
}

/** For `validate`. */
export const iamProblems = (t: AwsTopology): (AwsError | null)[] => [
  ...t.iamPolicies.flatMap((p, i) => [
    nameProblem("A policy name", p.name, 128), t.iamPolicies.slice(0, i).some((x) => x.name.toLowerCase() === p.name.toLowerCase()) ? refuse("EntityAlreadyExists", `Two policies are called ${p.name}.`).error : null,
    p.versions.some((v) => v.id === p.defaultVersion) ? null : refuse("NoSuchEntity", `${labelOf(p)} has no default version.`).error, ...p.versions.map((v) => policyDocumentProblem(v.document)), tagProblem(p.tags),
  ]),
  ...t.iamUsers.flatMap((u, i) => [userProblem(t, u, t.iamUsers.slice(0, i)), tagProblem(u.tags)]),
];
