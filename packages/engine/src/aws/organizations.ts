// AWS Organizations: accounts in a tree of organizational units, and service control policies (SCPs) that limit what the member accounts may do.
// Every organization here has all features. Invitations, delegated administrators, resource control policies and the other policy types aren't simulated.
import { ACCOUNT_ID, currentAccountId, wholeOf } from "./accounts";
import { QUOTAS } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { organizationArn } from "./iamActions";
import { nameProblem, uniqueId } from "./iam";
import { evaluatePolicies, policyDocumentProblem, type IamDecision, type IamDocument, type IamRequest, type NamedPolicy } from "./iamPolicies";
import { accountTrustPolicy } from "./iamRoles";
import type { AwsTopology, IamRole, Organization, OrganizationAccount, OrganizationalUnit, ServiceControlPolicy } from "./topology";

const random = (length: number, from = "0123456789abcdefghijklmnopqrstuvwxyz") => Array.from({ length }, () => from[Math.floor(Math.random() * from.length)]).join("");

/** The AWS managed SCP "which allows all services and actions", attached "to every root, OU and account when it's created": https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_scps_evaluation.html */
export const FULL_AWS_ACCESS: ServiceControlPolicy = {
  id: "p-FullAWSAccess", name: "FullAWSAccess", description: "Allows all services and actions",
  document: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "*", Resource: "*" }] }, null, 2),
};
export const MEMBER_ROLE = "OrganizationAccountAccessRole";

/** Reasons that go with ConstraintViolationException are on https://docs.aws.amazon.com/organizations/latest/APIReference/API_AttachPolicy.html, like most codes here. */
const constraint = (reason: string, text: string) => refuse("ConstraintViolationException", `${reason}: ${text}`);

export const scpsOf = (o: Organization): ServiceControlPolicy[] => [FULL_AWS_ACCESS, ...o.policies];
/** What's attached directly. */
export const attachedScps = (o: Organization, targetId: string): ServiceControlPolicy[] => { const all = scpsOf(o); return o.attachments.filter((a) => a.targetId === targetId).flatMap((a) => all.filter((p) => p.id === a.policyId)); };
/** The name of the root, an OU or an account. */
export const targetName = (o: Organization, id: string): string => (id === o.rootId ? "Root" : (o.units.find((u) => u.id === id) ?? o.accounts.find((a) => a.id === id))?.name ?? id);
const parentOf = (o: Organization, id: string): string | undefined => (o.units.find((u) => u.id === id) ?? o.accounts.find((a) => a.id === id))?.parentId;
/** From the root down to this root, OU or account, itself included. */
export function pathTo(o: Organization, id: string): string[] {
  const path = [id];
  for (let up = parentOf(o, id); up && !path.includes(up); up = parentOf(o, up)) path.unshift(up);
  return path;
}

// ---- Evaluation

export interface ScpDecision extends IamDecision {
  /** Where it's decided: the root, OU or account with the deny, or the first from the top without an Allow. */
  targetId?: string;
}
/**
 * "For a permission to be allowed for a specific account, there must be an explicit Allow statement at every level from the root through each OU in the direct path to the account (including the target account itself)", and
 * "any SCP from the root through each OU in the direct path to the account (including the target account itself) can deny that permission" (orgs_manage_policies_scps_evaluation.html).
 * "SCPs don't affect users or roles in the management account": https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_scps.html
 * "allow" only means that no SCP is in the way: "an SCP never grants permissions" (same page).
 */
export function evaluateScps(o: Organization | undefined, accountId: string, request: IamRequest): ScpDecision {
  if (!o?.scpsEnabled || accountId === ACCOUNT_ID || !o.accounts.some((a) => a.id === accountId)) return { decision: "allow" };
  const levels = pathTo(o, accountId).map((targetId) => ({ targetId, ...evaluatePolicies(attachedScps(o, targetId).map((p) => named(o, p)), request) }));
  return levels.find((l) => l.decision === "explicit-deny") ?? levels.find((l) => l.decision === "implicit-deny") ?? { decision: "allow" };
}
const named = (o: Organization, p: ServiceControlPolicy): NamedPolicy => ({ name: p.name, arn: organizationArn(o, p.id), document: JSON.parse(p.document) as IamDocument });

// ---- The organization

const notInUse = () => refuse("AWSOrganizationsNotInUseException", "Your account isn't a member of an organization. To make this request, you must use the credentials of an account that belongs to an organization.");
/** "You can only call this operation from the management account": https://docs.aws.amazon.com/organizations/latest/APIReference/API_CreateOrganizationalUnit.html, and the same on the pages of the other operations. */
function managed(t: AwsTopology): { o: Organization; error?: undefined } | { error: AwsError } {
  if (!t.organization) return notInUse();
  if (currentAccountId(t) !== ACCOUNT_ID) return refuse("AccessDeniedException", "You don't have permissions to perform the requested operation. You can only call this operation from the management account.");
  return { o: t.organization };
}
const change = (t: AwsTopology, now: Partial<Organization>, id?: string): Result => ({ topology: { ...t, organization: { ...t.organization!, ...now } }, id });
const withFullAccess = (o: Organization, targetId: string) => (o.scpsEnabled ? [...o.attachments, { policyId: FULL_AWS_ACCESS.id, targetId }] : o.attachments);

/**
 * "The account whose user is calling the CreateOrganization operation automatically becomes the management account of the new organization", which "is created with all features enabled and service control policies automatically enabled in the root":
 * https://docs.aws.amazon.com/organizations/latest/APIReference/API_CreateOrganization.html
 */
export function createOrganization(t: AwsTopology): Result {
  if (t.organization) return refuse("AlreadyInOrganizationException", "This account is already a member of an organization. An account can belong to only one organization at a time.");
  const rootId = `r-${random(4)}`;
  const organization: Organization = {
    id: `o-${random(10)}`, rootId, scpsEnabled: true, units: [], policies: [],
    accounts: [{ id: ACCOUNT_ID, name: "management", email: "management@example.com", parentId: rootId }],
    attachments: [rootId, ACCOUNT_ID].map((targetId) => ({ policyId: FULL_AWS_ACCESS.id, targetId })),
  };
  return { topology: { ...t, organization }, id: organization.id };
}

/** "You can delete an organization only after you remove all member accounts", and a closed one stays for up to 90 days: https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_org_delete.html. Code: https://docs.aws.amazon.com/organizations/latest/APIReference/API_DeleteOrganization.html */
export function deleteOrganization(t: AwsTopology): Result {
  const m = managed(t);
  if (m.error) return m;
  if (m.o.accounts.length > 1) return refuse("OrganizationNotEmptyException", "The organization isn't empty. To delete an organization, you must first remove all accounts except the management account. A closed account counts until it's permanently closed.");
  const { organization: _gone, ...rest } = t;
  return { topology: rest };
}

const isParent = (o: Organization, id: string) => id === o.rootId || o.units.some((u) => u.id === id);

/** Names, codes and "from 8 to 32 additional lowercase letters or digits": https://docs.aws.amazon.com/organizations/latest/APIReference/API_CreateOrganizationalUnit.html. The page doesn't say where a name has to be unique: here it's within one parent. "Five levels of OUs deep under a root" is on the page of the quotas. */
export function createOrganizationalUnit(t: AwsTopology, input: { name: string; parentId: string }): Result {
  const m = managed(t);
  if (m.error) return m;
  const { o } = m, name = input.name.trim();
  if (!isParent(o, input.parentId)) return refuse("ParentNotFoundException", "We can't find a root or OU with the ParentId that you specified.");
  if (!name || name.length > 128) return refuse("InvalidInputException", "The name of an organizational unit is 1 to 128 characters long.");
  if (o.units.some((u) => u.parentId === input.parentId && u.name === name)) return refuse("DuplicateOrganizationalUnitException", "An OU with the same name already exists.");
  if (o.units.length >= QUOTAS.unitsPerOrganization) return constraint("OU_NUMBER_LIMIT_EXCEEDED", "You attempted to exceed the number of OUs that you can have in an organization.");
  // The path has the root in it, which isn't a level of OUs.
  if (pathTo(o, input.parentId).length > QUOTAS.unitLevels) return constraint("OU_DEPTH_LIMIT_EXCEEDED", `You attempted to create an OU tree that is too many levels deep. The most is ${QUOTAS.unitLevels}.`);
  const u: OrganizationalUnit = { id: `ou-${o.rootId.slice(2)}-${random(8)}`, name, parentId: input.parentId };
  return change(t, { units: [...o.units, u], attachments: withFullAccess(o, u.id) }, u.id);
}

/** https://docs.aws.amazon.com/organizations/latest/APIReference/API_DeleteOrganizationalUnit.html */
export function deleteOrganizationalUnit(t: AwsTopology, id: string): Result {
  const m = managed(t);
  if (m.error) return m;
  const { o } = m;
  if (!o.units.some((u) => u.id === id)) return refuse("OrganizationalUnitNotFoundException", "We can't find an OU with the OrganizationalUnitId that you specified.");
  if ([...o.units, ...o.accounts].some((x) => x.parentId === id)) return refuse("OrganizationalUnitNotEmptyException", "The specified OU is not empty. Move all accounts to another root or to other OUs, remove all child OUs, and try the operation again.");
  return change(t, { units: o.units.filter((u) => u.id !== id), attachments: o.attachments.filter((a) => a.targetId !== id) });
}

// ---- Accounts

/** The rules in the description of Email: https://docs.aws.amazon.com/organizations/latest/APIReference/API_CreateAccount.html */
function emailProblem(email: string): string {
  if (email.length < 6 || email.length > 64) return "The address is 6 to 64 characters long.";
  if (!/^[\x00-\x7f]*$/.test(email)) return "All characters are 7-bit ASCII characters.";
  const [local, domain, ...more] = email.split("@");
  if (domain === undefined || more.length || !local) return "There's one @, between a local name and a domain name.";
  if (/[\s"'()<>[\]:;,\\|%&]/.test(local)) return "The local name can't have white space or any of \" ' ( ) < > [ ] : ; , \\ | % &";
  if (local.startsWith(".")) return "The local name can't begin with a dot.";
  if (!/^[A-Za-z0-9.-]+$/.test(domain) || /^[-.]|[-.]$/.test(domain) || !domain.includes(".")) return "The domain name has letters, numbers, hyphens and at least one dot, and doesn't begin or end with a hyphen or dot.";
  return "";
}

/**
 * Same page, also for the lengths. The account comes with "an IAM role that AWS Organizations automatically preconfigures in the new member account. This role trusts the management account [...]. The role has administrator permissions in the new member account."
 * It "can only be created in the root": https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_accounts_create.html
 * On AWS it takes a few minutes, and an address that's in use only shows up as the reason of a failure then (https://docs.aws.amazon.com/organizations/latest/APIReference/API_CreateAccountStatus.html). Here it's there at once.
 */
export function createAccount(t: AwsTopology, input: { name: string; email: string; roleName?: string }): Result {
  const m = managed(t);
  if (m.error) return m;
  const { o } = m, name = input.name.trim(), email = input.email.trim(), roleName = input.roleName?.trim() || MEMBER_ROLE;
  if (!/^[\x20-\x7e]{1,50}$/.test(name)) return refuse("InvalidInputException", "An account name is 1 to 50 characters long, without accents or other special letters.");
  const wrong = emailProblem(email);
  if (wrong) return refuse("InvalidInputException", `The email address isn't valid. ${wrong}`);
  if (o.accounts.some((a) => a.email.toLowerCase() === email.toLowerCase())) return refuse("EMAIL_ALREADY_EXISTS", "The account could not be created because another AWS account with that email address already exists.");
  const roleProblem = nameProblem("A role name", roleName, 64) ?? (roleName.startsWith("AWSServiceRoleFor") ? refuse("InvalidInputException", "INVALID_ROLE_NAME: The role name can't begin with the reserved prefix AWSServiceRoleFor.").error : null);
  if (roleProblem) return { error: { ...roleProblem, code: "InvalidInputException" } };
  if (o.accounts.length >= QUOTAS.accountsPerOrganization) return constraint("ACCOUNT_NUMBER_LIMIT_EXCEEDED", `You attempted to exceed the limit on the number of accounts in an organization, which is ${QUOTAS.accountsPerOrganization} by default. Closed accounts still count.`);
  let id: string;
  do id = String(1 + Math.floor(Math.random() * 9)) + random(11, "0123456789"); while (o.accounts.some((a) => a.id === id));
  const a: OrganizationAccount = { id, name, email, parentId: o.rootId };
  const role: IamRole = { id: uniqueId("AROA"), tags: [], ownerId: id, name: roleName, trustPolicy: accountTrustPolicy(), policyArns: ["arn:aws:iam::aws:policy/AdministratorAccess"] };
  return { topology: { ...t, iamRoles: [...t.iamRoles, role], organization: { ...o, accounts: [...o.accounts, a], attachments: withFullAccess(o, id) } }, id };
}

/** "You can move accounts in your organization from the root to an OU, from one OU to another, or back to the root from an OU": https://docs.aws.amazon.com/organizations/latest/userguide/move_account_to_ou.html. Codes: https://docs.aws.amazon.com/organizations/latest/APIReference/API_MoveAccount.html */
export function moveAccount(t: AwsTopology, id: string, parentId: string): Result {
  const m = managed(t);
  if (m.error) return m;
  const { o } = m, a = o.accounts.find((x) => x.id === id);
  if (!a) return noAccount();
  if (!isParent(o, parentId)) return refuse("DestinationParentNotFoundException", "We can't find the destination container (a root or OU) with the ParentId that you specified.");
  if (a.parentId === parentId) return refuse("DuplicateAccountException", "That account is already present in the specified destination.");
  return change(t, { accounts: o.accounts.map((x) => (x.id === id ? { ...x, parentId } : x)) }, id);
}
const noAccount = () => refuse("AccountNotFoundException", "We can't find an AWS account with the AccountId that you specified, or the account whose credentials you used to make this request isn't a member of an organization.");

/**
 * https://docs.aws.amazon.com/organizations/latest/APIReference/API_CloseAccount.html. What's in it "will be automatically deleted after 90 days", and can't be used until then. Here it goes at once (`mergeAccount`): reopening isn't simulated.
 */
export function closeAccount(t: AwsTopology, id: string): Result {
  const m = managed(t);
  if (m.error) return m;
  const { o } = m, a = o.accounts.find((x) => x.id === id);
  if (!a) return noAccount();
  if (id === ACCOUNT_ID) return constraint("CANNOT_CLOSE_MANAGEMENT_ACCOUNT", "You attempted to close the management account. To close the management account for the organization, you must first either remove or close all member accounts in the organization.");
  if (a.closed) return refuse("AccountAlreadyClosedException", "You attempted to close an account that is already closed.");
  return change(t, { accounts: o.accounts.map((x) => (x.id === id ? { ...x, closed: true } : x)) }, id);
}

/** Not an AWS action: the 90 days go by, after which the account "will no longer be displayed": https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_accounts_close.html */
export function skipClosurePeriod(t: AwsTopology, id: string): Result {
  const o = t.organization;
  if (!o?.accounts.some((a) => a.id === id && a.closed)) return noAccount();
  return change(t, { accounts: o.accounts.filter((a) => a.id !== id), attachments: o.attachments.filter((a) => a.targetId !== id) });
}

// ---- Service control policies

/**
 * "When you disable the SCP policy type in a root, all SCPs are automatically detached from all AWS Organizations entities in that root", and with it on again "that root reverts to only the default FullAWSAccess policy automatically attached to all entities in the root" (orgs_manage_policies_scps.html). Codes: https://docs.aws.amazon.com/organizations/latest/APIReference/API_EnablePolicyType.html
 */
export function setScpsEnabled(t: AwsTopology, on: boolean): Result {
  const m = managed(t);
  if (m.error) return m;
  const { o } = m;
  if (o.scpsEnabled === on) return on ? refuse("PolicyTypeAlreadyEnabledException", "The specified policy type is already enabled in the specified root.") : notEnabled();
  return change(t, { scpsEnabled: on, attachments: on ? [o.rootId, ...o.units.map((u) => u.id), ...o.accounts.map((a) => a.id)].map((targetId) => ({ policyId: FULL_AWS_ACCESS.id, targetId })) : [] });
}
const notEnabled = () => refuse("PolicyTypeNotEnabledException", "The specified policy type isn't currently enabled in this root. You must enable that type in the root before attaching policies of that type to entities in it.");

const scpDocumentProblem = (text: string): AwsError | null => { const e = policyDocumentProblem(text, "scp"); return e?.code === "MalformedPolicyDocument" ? { ...e, code: "MalformedPolicyDocumentException" } : e; };
/** Names, lengths and codes: https://docs.aws.amazon.com/organizations/latest/APIReference/API_CreatePolicy.html */
function scpProblem(p: Omit<ServiceControlPolicy, "id">, others: ServiceControlPolicy[]): AwsError | null {
  if (!/^[\x20-\x7e]{1,128}$/.test(p.name)) return refuse("InvalidInputException", "A policy name is 1 to 128 characters long, without accents or other special letters.").error;
  if ((p.description?.length ?? 0) > 512) return refuse("InvalidInputException", "A description is 512 characters long at most.").error;
  if ([FULL_AWS_ACCESS, ...others].some((x) => x.name === p.name)) return refuse("DuplicatePolicyException", "A policy with the same name already exists.").error;
  return scpDocumentProblem(p.document);
}
export function createScp(t: AwsTopology, input: { name: string; description?: string; document: string }): Result {
  const m = managed(t);
  if (m.error) return m;
  const { o } = m, description = input.description?.trim();
  // The console offers it only once the type is enabled: https://docs.aws.amazon.com/organizations/latest/userguide/orgs_tutorials_basic.html
  if (!o.scpsEnabled) return notEnabled();
  const p: ServiceControlPolicy = { id: `p-${random(8)}`, name: input.name.trim(), ...(description ? { description } : {}), document: input.document.trim() };
  if (o.policies.length >= QUOTAS.scpsPerOrganization) return constraint("POLICY_NUMBER_LIMIT_EXCEEDED", "You attempted to exceed the number of policies that you can have in an organization.");
  const problem = scpProblem(p, o.policies);
  return problem ? { error: problem } : change(t, { policies: [...o.policies, p] }, p.id);
}

const noScp = () => refuse("PolicyNotFoundException", "We can't find a policy with the PolicyId that you specified.");
const immutable = () => refuse("InvalidInputException", "IMMUTABLE_POLICY: You specified a policy that is managed by AWS and can't be modified.");

/** It counts at once wherever it's attached. */
export function updateScp(t: AwsTopology, id: string, text: string): Result {
  const m = managed(t);
  if (m.error) return m;
  if (id === FULL_AWS_ACCESS.id) return immutable();
  const { o } = m, document = text.trim();
  if (!o.policies.some((p) => p.id === id)) return noScp();
  const problem = scpDocumentProblem(document);
  return problem ? { error: problem } : change(t, { policies: o.policies.map((p) => (p.id === id ? { ...p, document } : p)) }, id);
}

/** "You must first detach the policy from all organizational units (OUs), roots, and accounts": https://docs.aws.amazon.com/organizations/latest/APIReference/API_DeletePolicy.html */
export function deleteScp(t: AwsTopology, id: string): Result {
  const m = managed(t);
  if (m.error) return m;
  if (id === FULL_AWS_ACCESS.id) return immutable();
  const { o } = m;
  if (!o.policies.some((p) => p.id === id)) return noScp();
  const at = o.attachments.filter((a) => a.policyId === id).map((a) => targetName(o, a.targetId));
  if (at.length) return refuse("PolicyInUseException", `The policy is attached to one or more entities. You must detach it from all roots, OUs, and accounts before performing this operation: ${at.join(", ")}.`);
  return change(t, { policies: o.policies.filter((p) => p.id !== id) });
}

const isTarget = (o: Organization, id: string) => isParent(o, id) || o.accounts.some((a) => a.id === id);
const noTarget = () => refuse("TargetNotFoundException", "We can't find a root, OU, account, or policy with the TargetId that you specified.");

export function attachScp(t: AwsTopology, policyId: string, targetId: string): Result {
  const m = managed(t);
  if (m.error) return m;
  const { o } = m;
  if (!o.scpsEnabled) return notEnabled();
  if (!scpsOf(o).some((p) => p.id === policyId)) return noScp();
  if (!isTarget(o, targetId)) return noTarget();
  const there = o.attachments.filter((a) => a.targetId === targetId);
  if (there.some((a) => a.policyId === policyId)) return refuse("DuplicatePolicyAttachmentException", "The selected policy is already attached to the specified target.");
  if (there.length >= QUOTAS.scpsPerTarget) return constraint("MAX_POLICY_TYPE_ATTACHMENT_LIMIT_EXCEEDED", `You attempted to exceed the number of policies of a certain type that can be attached to an entity at one time, which is ${QUOTAS.scpsPerTarget}.`);
  return change(t, { attachments: [...o.attachments, { policyId, targetId }] });
}

/** "Every root, OU, and account must have at least one SCP attached", so attach the one that replaces it first: https://docs.aws.amazon.com/organizations/latest/APIReference/API_DetachPolicy.html */
export function detachScp(t: AwsTopology, policyId: string, targetId: string): Result {
  const m = managed(t);
  if (m.error) return m;
  const { o } = m, there = o.attachments.filter((a) => a.targetId === targetId);
  if (!scpsOf(o).some((p) => p.id === policyId)) return noScp();
  if (!isTarget(o, targetId)) return noTarget();
  if (!there.some((a) => a.policyId === policyId)) return refuse("PolicyNotAttachedException", "The policy isn't attached to the specified target in the specified root.");
  if (there.length === 1) return constraint("MIN_POLICY_TYPE_ATTACHMENT_LIMIT_EXCEEDED", "You attempted to detach a policy from an entity that would cause the entity to have fewer than the minimum number of policies of a certain type required. Attach another service control policy first.");
  return change(t, { attachments: o.attachments.filter((a) => a.targetId !== targetId || a.policyId !== policyId) });
}

/** For `validate`. */
export function organizationProblems(t: AwsTopology): (AwsError | null)[] {
  const o = t.organization;
  const lost = Object.values(wholeOf(t)).flatMap((v) => (Array.isArray(v) ? (v as { id: string; ownerId?: string }[]) : [])).filter((r) => r.ownerId && !o?.accounts.some((a) => a.id === r.ownerId && !a.closed));
  const problems: (AwsError | null)[] = lost.map((r) => refuse("AccountNotFoundException", `${r.id} belongs to the account ${r.ownerId}, which isn't there.`).error);
  if (!o) return problems;
  const orphans = [...o.units, ...o.accounts].filter((x) => pathTo(o, x.id)[0] !== o.rootId);
  return [
    ...problems, ...orphans.map((x) => refuse("ParentNotFoundException", `${x.name} isn't in the root or an OU.`).error), ...o.policies.map((p, i) => scpProblem(p, o.policies.slice(0, i))),
    ...(o.scpsEnabled ? [o.rootId, ...o.units.map((u) => u.id), ...o.accounts.map((a) => a.id)].map((id) => (attachedScps(o, id).length ? null : refuse("ConstraintViolationException", `${targetName(o, id)} has no service control policy.`).error)) : []),
    ...o.accounts.map((a) => { const why = emailProblem(a.email); return why ? refuse("InvalidInputException", `${a.name}: ${why}`).error : null; }),
  ];
}
