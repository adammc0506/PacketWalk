// IAM roles: who may assume one (its trust policy), what it may do (the policies attached to it), and switching to one and back.
// Sessions don't end by themselves here. External IDs, MFA, session policies and session tags, federation, and services that assume a role aren't simulated.
import { accountIds, ownerOf, wholeOf } from "./accounts";
import { QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { ACCOUNT_ID, actorOf, arnOfIdentity, attachable, denied, isRole, judge, nameProblem, noEntity, sessionArn, signedInUser, uniqueId, type Actor } from "./iam";
import { regionOf } from "./iamActions";
import { listOf, policyDocumentProblem, statementApplies, type IamDocument, type IamStatement } from "./iamPolicies";
import type { AwsTopology, IamRole } from "./topology";

const ASSUME = "sts:AssumeRole";

// ---- Trust policies

/** Goes through the JSON strings of a text, whatever way they're written, and leaves the rest as it was typed. */
const mapStrings = (text: string, change: (s: string) => string | undefined): string => text.replace(/"(?:[^"\\]|\\.)*"/g, (x) => { const now = change(JSON.parse(x) as string); return now === undefined ? x : JSON.stringify(now); });
/** The ARN of every user and role, in every account, with its unique ID. */
const identities = (t: AwsTopology): [arn: string, id: string][] => [...wholeOf(t).iamUsers, ...wholeOf(t).iamRoles].map((x) => [arnOfIdentity(x), x.id]);

/**
 * "If your Principal element in a role trust policy contains an ARN that points to a specific IAM user, then IAM transforms the ARN to the user's unique principal ID when you save the policy", and a role's as well:
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_principal.html
 */
const withIds = (t: AwsTopology, text: string): string => { const ids = new Map(identities(t)); return mapStrings(text, (s) => ids.get(s)); };
/** "There is also a reverse transformation back to the user's ARN when the trust policy is displayed." Of one that was deleted, "the principal ID appears", also when there's a new one with its name (same page). */
export const trustPolicyText = (t: AwsTopology, r: IamRole): string => { const arns = new Map(identities(t).map(([arn, id]) => [id, arn])); return mapStrings(r.trustPolicy, (s) => arns.get(s)); };

const ACCOUNT_PRINCIPAL = /^(?:arn:aws:iam::)?(\d{12})(?::root)?$/;
/** The account a principal stands for: "the account ARN (arn:aws:iam::account-ID:root), or a shortened form", the number (same page). */
export const accountPrincipal = (p: string): string | undefined => (/^\d{12}$/.test(p) || p.endsWith(":root") ? ACCOUNT_PRINCIPAL.exec(p)?.[1] : undefined);
const SESSION_PRINCIPAL = /^arn:aws:sts::(\d{12}):assumed-role\/[A-Za-z0-9+=,.@_-]+\/[A-Za-z0-9+=,.@_-]{2,64}$/;
export const trustStatements = (text: string): IamStatement[] => listOf((JSON.parse(text) as IamDocument).Statement);

/**
 * "Invalid principal in policy": among its causes are a user or role that was deleted, a principal ID, and a format that isn't one of those on the principal page. From AWS's Knowledge Center, not its documentation: https://repost.aws/knowledge-center/iam-trust-policy-error
 */
function trustPolicyProblem(t: AwsTopology, text: string): AwsError | null {
  const problem = policyDocumentProblem(text, "trust");
  if (problem) return problem;
  const known = new Set(identities(t).map(([arn]) => arn)), accounts = accountIds(t);
  for (const s of trustStatements(text)) {
    const invalid = (kind: string, p: string, why: string) => refuse("MalformedPolicyDocument", `Invalid principal in policy: "${kind}":"${p}". ${why}`).error;
    for (const p of listOf(s.Principal?.AWS)) {
      if (known.has(p) || accountPrincipal(p) || accounts.includes(SESSION_PRINCIPAL.exec(p)?.[1] ?? "")) continue;
      const identity = /^arn:aws:iam::(\d{12}):(user|role)\/(.+)$/.exec(p);
      if (identity && !accounts.includes(identity[1])) return invalid("AWS", p, `PacketWalk ${t.organization ? "doesn't have that account" : "has one account"}, so it can't tell whether that's there. You can name the whole other account.`);
      return invalid("AWS", p, identity ? `There's no ${identity[2]} called ${identity[3]}. Upper and lower case matter here.` : "Name an account, or the ARN of a user or a role that exists. A group can't be a principal.");
    }
    // "service-name.amazonaws.com" (the principal page).
    for (const p of listOf(s.Principal?.Service)) if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.amazonaws\.com$/.test(p)) return invalid("Service", p, "A service looks like ec2.amazonaws.com.");
  }
  return null;
}

/** The trust policy for "This account" on the Create role page: the one of the CLI example without its condition on MFA, https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_create_for-user.html */
export const accountTrustPolicy = (account = ACCOUNT_ID): string => JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { AWS: `arn:aws:iam::${account}:root` }, Action: ASSUME }] }, null, 2);

// ---- Roles

/** Names, lengths and codes: https://docs.aws.amazon.com/IAM/latest/APIReference/API_CreateRole.html. "By default, a role has no permissions" (id_roles_create_for-user.html). */
export function createRole(t: AwsTopology, input: { name: string; description?: string; trustPolicy: string; policyArns?: string[] }): Result {
  const name = input.name.trim(), description = input.description?.trim(), trustPolicy = input.trustPolicy.trim(), policyArns = [...new Set(input.policyArns ?? [])];
  if (t.iamRoles.length >= QUOTAS.rolesPerAccount) return refuse("LimitExceeded", `Cannot exceed quota for RolesPerAccount: ${QUOTAS.rolesPerAccount}.`);
  const problem = nameProblem("A role name", name, 64)
    ?? (t.iamRoles.some((r) => r.name.toLowerCase() === name.toLowerCase()) ? refuse("EntityAlreadyExists", `Role with name ${name} already exists. Names that differ only in case count as the same.`).error : null)
    ?? ((description?.length ?? 0) > 1000 ? refuse("InvalidInput", "A description is 1,000 characters long at most.").error : null)
    ?? trustPolicyProblem(t, trustPolicy) ?? attachable(t, policyArns, "Role");
  if (problem) return { error: problem };
  const r: IamRole = { id: uniqueId("AROA"), tags: [], name, ...(description ? { description } : {}), trustPolicy: withIds(t, trustPolicy), policyArns };
  return { topology: { ...t, iamRoles: [...t.iamRoles, r] }, id: r.id };
}

/** "Edit trust policy" on the Trust relationships tab: https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_update-role-trust-policy.html */
export function updateTrustPolicy(t: AwsTopology, id: string, text: string): Result {
  if (!t.iamRoles.some((r) => r.id === id)) return noEntity("role", id);
  const trustPolicy = text.trim(), problem = trustPolicyProblem(t, trustPolicy);
  return problem ? { error: problem } : { topology: { ...t, iamRoles: replace(t.iamRoles, id, { trustPolicy: withIds(t, trustPolicy) }) } };
}

/** Attaching one that's there already changes nothing. */
export function attachRolePolicy(t: AwsTopology, id: string, arn: string): Result {
  const r = t.iamRoles.find((x) => x.id === id);
  if (!r) return noEntity("role", id);
  const policyArns = [...new Set([...r.policyArns, arn])], problem = attachable(t, policyArns, "Role");
  return problem ? { error: problem } : { topology: { ...t, iamRoles: replace(t.iamRoles, id, { policyArns }) } };
}

export function detachRolePolicy(t: AwsTopology, id: string, arn: string): Result {
  const r = t.iamRoles.find((x) => x.id === id);
  if (!r) return noEntity("role", id);
  if (!r.policyArns.includes(arn)) return refuse("NoSuchEntity", `Policy ${arn} was not found.`);
  return { topology: { ...t, iamRoles: replace(t.iamRoles, id, { policyArns: r.policyArns.filter((a) => a !== arn) }) } };
}

/** As the console does it: "IAM automatically detaches managed policies associated with the role" (https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_manage_delete.html). That page doesn't say what becomes of a session of the role: here its user has their own permissions back. */
export function deleteRole(t: AwsTopology, id: string): Result {
  if (!t.iamRoles.some((r) => r.id === id)) return noEntity("role", id);
  const { assumedRole: was, ...rest } = t;
  return { topology: { ...rest, ...(was && was !== id ? { assumedRole: was } : {}), iamRoles: t.iamRoles.filter((r) => r.id !== id) } };
}

// ---- Switching

/** Whether a statement of a trust policy names the actor, and how: itself, or the account it's in. */
function names(s: IamStatement, actor: Actor): "itself" | "account" | undefined {
  const principals = listOf(s.Principal?.AWS);
  // A role's session is meant by the role's ARN and by its own.
  if (principals.some((p) => p === actor.identity.id || (isRole(actor.identity) && p === actor.arn))) return "itself";
  return principals.some((p) => accountPrincipal(p) === ownerOf(actor.identity)) ? "account" : undefined;
}

/**
 * Why the actor can't assume the role, or null. Two policies count, https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRole.html:
 * "To allow a user to assume a role in the same account, you can do either of the following: Attach a policy to the user that allows the user to call AssumeRole (as long as the role's trust policy trusts the account). Add the user as a principal directly in the role's trust policy."
 * Trust policies are an exception to the rule that one of the two is enough, "because they must explicitly allow access for principals", and one explicit deny in either decides:
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic_policy-eval-denyallow.html
 * When the role is in another account, naming the user isn't enough: "the requester in the trusted AccountA must have an identity-based policy" that allows it, and the trust policy has to as well (https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic-cross-account.html).
 * The words are those of the examples for role trust policies on https://docs.aws.amazon.com/IAM/latest/UserGuide/troubleshoot_access-denied.html
 */
export function assumeRoleProblem(t: AwsTopology, actor: Actor, role: IamRole): AwsError | null {
  const target = { arn: arnOfIdentity(role), tags: role.tags }, region = regionOf(ASSUME);
  const own = judge(t, actor.identity, { action: ASSUME, region }, target);
  if (own.decision === "explicit-deny" || own.scp) return denied(actor, ASSUME, target.arn, own);
  const request = { action: ASSUME, resource: target.arn, region, userName: isRole(actor.identity) ? undefined : actor.identity.name, principalArn: arnOfIdentity(actor.identity), resourceTags: role.tags };
  const applying = trustStatements(role.trustPolicy).flatMap((s) => { const how = names(s, actor); return how && statementApplies(s, request) ? [{ effect: s.Effect, how }] : []; });
  const trust = (why: string) => refuse("AccessDenied", `User: ${actor.arn} is not authorized to perform: ${ASSUME} ${why}`).error;
  if (applying.some((x) => x.effect === "Deny")) return trust("with an explicit deny in the role trust policy");
  if (!applying.length) return trust(`because no role trust policy allows the ${ASSUME} action`);
  return (applying.some((x) => x.how === "itself") && ownerOf(role) === ownerOf(actor.identity)) || own.decision === "allow" ? null : denied(actor, ASSUME, target.arn, own);
}

/**
 * "Switch role" in the console. "When you switch to a role, you temporarily give up your user permissions and work with the permissions that are assigned to the role":
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_switch-role-console.html
 * From a role it's the role that asks: "You can perform role chaining through the AWS Management Console by switching roles" (https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles.html).
 */
export function assumeRole(t: AwsTopology, id: string): Result {
  const role = wholeOf(t).iamRoles.find((r) => r.id === id);
  if (!role) return noEntity("role", id);
  const actor = actorOf(t);
  if (!actor) return refuse("AccessDenied", "You can't switch roles if you sign in as the AWS account root user. Sign in as a user first.");
  const problem = assumeRoleProblem(t, actor, role);
  return problem ? { error: problem } : { topology: { ...t, assumedRole: id }, id };
}

/** "Switch back": "When you exit the role, your user permissions are automatically restored" (same page). It needs no permission. */
export function switchBack(t: AwsTopology): Result {
  const { assumedRole: _was, ...rest } = t;
  return { topology: rest };
}

/** Everyone who could ask for the role: each user, and each other role as the signed-in or first user would have it. With why not, or null. */
export function whoCanAssume(t: AwsTopology, role: IamRole): { actor: Actor; problem: AwsError | null }[] {
  const { iamUsers, iamRoles } = wholeOf(t), user = signedInUser(t) ?? iamUsers[0];
  const actors: Actor[] = [...iamUsers.map((u) => ({ identity: u, arn: arnOfIdentity(u) })), ...(user ? iamRoles.filter((r) => r.id !== role.id).map((r) => ({ identity: r, arn: sessionArn(r, user) })) : [])];
  return actors.map((actor) => ({ actor, problem: assumeRoleProblem(t, actor, role) }));
}

/** For `validate`. A principal that was deleted since is no problem. */
export const roleProblems = (t: AwsTopology): (AwsError | null)[] => t.iamRoles.flatMap((r, i) => [
  nameProblem("A role name", r.name, 64), t.iamRoles.slice(0, i).some((x) => x.name.toLowerCase() === r.name.toLowerCase()) ? refuse("EntityAlreadyExists", `Two roles are called ${r.name}.`).error : null,
  policyDocumentProblem(r.trustPolicy, "trust"), attachable(t, r.policyArns, "Role"), tagProblem(r.tags),
]);
