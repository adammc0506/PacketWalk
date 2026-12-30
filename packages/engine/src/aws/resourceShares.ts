// AWS Resource Access Manager (RAM): resource shares, with which an account lets other accounts use what it owns. Only transit gateways here.
// Rules: https://docs.aws.amazon.com/ram/latest/userguide/getting-started-sharing.html, unless another page is named. Codes: https://docs.aws.amazon.com/ram/latest/APIReference/API_CreateResourceShare.html
// Only accounts of the organization can be given access. Invitations, which others get, aren't simulated, and neither are other resource types and customer managed permissions.
import { currentAccountId, ACCOUNT_ID, ownerOf, wholeOf } from "./accounts";
import { newUuid, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { pathTo } from "./organizations";
import { labelOf, type AwsTopology, type Organization, type ResourceShare, type TransitGateway } from "./topology";

const invalid = (message: string) => refuse("InvalidParameterException", message);
const unknown = (message: string) => refuse("UnknownResourceException", message);
const noShare = (id: string) => unknown(`The resource share '${id}' couldn't be found.`);

const isOpen = (o: Organization, account: string) => o.accounts.some((a) => a.id === account && !a.closed);
/**
 * "If you select the organization (the ID begins with `o-`), then principals in all AWS accounts in the organization can access the resource share"; with an OU those "in that OU and its child OUs"; with an account "only principals in that account".
 * Accounts that are moved gain or lose access with their place: "any changes to organization membership dynamically affect access to the resource share" (https://docs.aws.amazon.com/ram/latest/userguide/working-with-sharing-create.html).
 */
export function hasAccess(o: Organization | undefined, share: Pick<ResourceShare, "principals">, account: string): boolean {
  if (!o?.ramSharing || !isOpen(o, account)) return false;
  const path = pathTo(o, account);
  return share.principals.some((p) => p === account || p === o.id || (p.startsWith("ou-") && path.includes(p)));
}
/** Shares of other accounts that this one has access to. */
export const sharedWithMe = (t: AwsTopology): ResourceShare[] => { const me = currentAccountId(t), whole = wholeOf(t); return whole.resourceShares.filter((s) => ownerOf(s) !== me && hasAccess(whole.organization, s, me)); };
/**
 * The transit gateways other accounts share with this one, as it sees them: "Can run the DescribeTransitGateways API", but no route tables (https://docs.aws.amazon.com/vpc/latest/tgw/working-with-transit-gateways.html).
 * "When you tag public or shared resources, the tags you assign are available only to your AWS account": https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/Using_Tags.html
 */
export function sharedTransitGateways(t: AwsTopology): TransitGateway[] {
  const shares = sharedWithMe(t);
  return !shares.length ? [] : wholeOf(t).transitGateways.filter((g) => shares.some((s) => ownerOf(s) === ownerOf(g) && s.transitGatewayIds.includes(g.id)))
    .map(({ associationDefaultRouteTableId: _a, propagationDefaultRouteTableId: _p, ...g }) => ({ ...g, tags: [] }));
}

/** Settings, "Enable sharing with AWS Organizations": "You can perform these steps only while signed in as a principal in the organization's management account". The guide has no way to switch it off in AWS RAM itself, so that isn't here. */
export function enableOrganizationSharing(t: AwsTopology): Result {
  if (!t.organization) return refuse("OperationNotPermittedException", "The account isn't in an organization. Create one first.");
  if (currentAccountId(t) !== ACCOUNT_ID) return refuse("OperationNotPermittedException", "Only the organization's management account can enable sharing with AWS Organizations.");
  return { topology: { ...t, organization: { ...t.organization, ramSharing: true } } };
}

/** "The name can contain alphabetic characters, numbers, spaces, periods (.), and hyphens (-). It must be fewer than 256 characters." */
const nameError = (name: string): AwsError | null => (/^[A-Za-z0-9 .-]{1,255}$/.test(name) ? null : invalid("The name of a resource share has letters, numbers, spaces, periods and hyphens, and is 1 to 255 characters long.").error);
/** "You can share a resource only if you own it. You can't share a resource that's shared with you." */
const resourceError = (t: AwsTopology, id: string): AwsError | null => (t.transitGateways.some((g) => g.id === id) ? null
  : sharedTransitGateways(t).some((g) => g.id === id) ? refuse("OperationNotPermittedException", `${id} is shared with you by another account. You can only share what you own.`).error : unknown(`The transit gateway '${id}' couldn't be found.`).error);
/** A new principal. "To share resources within an organization, you must first [...] enable sharing with AWS Organizations." */
function principalError(t: AwsTopology, id: string): AwsError | null {
  const o = t.organization;
  if (!/^(\d{12}|o-[a-z0-9]{10,32}|ou-[a-z0-9]{4,32}-[a-z0-9]{8,32})$/.test(id)) return invalid(`'${id}' isn't the number of an account (12 digits), or the ID of an organization (o-...) or organizational unit (ou-...). A transit gateway can't be shared with IAM users and roles.`).error;
  // "This AWS account (resource owner) – All roles and users in the resource owning account automatically receive the access defined by the managed permissions": https://docs.aws.amazon.com/ram/latest/userguide/working-with-sharing-update.html. It changes nothing here: a transit gateway's owner may do more already.
  if (id === currentAccountId(t)) return null;
  // https://docs.aws.amazon.com/ram/latest/userguide/shareable.html: a transit gateway can be shared with any account, but one that isn't reached through the organization gets an invitation first.
  if (!o?.ramSharing) return refuse("OperationNotPermittedException", /^\d/.test(id) ? "Not simulated: without sharing with AWS Organizations the other account gets an invitation. Enable it first, in the management account." : "Sharing with AWS Organizations isn't enabled. The management account has to do that first.").error;
  // "You can add only the organization your account is a member of, and OUs from that organization."
  return id === o.id || o.units.some((u) => u.id === id) || isOpen(o, id) ? null : unknown(`${id} isn't in your organization. Sharing with others isn't simulated.`).error;
}

export interface ResourceShareInput { name: string; transitGatewayIds: string[]; principals: string[] }
const cleaned = (input: ResourceShareInput): ResourceShareInput => ({ name: input.name.trim(), transitGatewayIds: [...new Set(input.transitGatewayIds)], principals: [...new Set(input.principals.map((p) => p.trim()).filter(Boolean))] });
const firstError = (t: AwsTopology, x: ResourceShareInput, was?: ResourceShare): AwsError | null => nameError(x.name)
  ?? x.transitGatewayIds.filter((id) => !was?.transitGatewayIds.includes(id)).map((id) => resourceError(t, id)).find((e) => e) ?? x.principals.filter((p) => !was?.principals.includes(p)).map((p) => principalError(t, p)).find((e) => e) ?? null;

/** Both lists may be empty: they aren't required (API_CreateResourceShare.html). It takes a few minutes on AWS, and no time here. */
export function createResourceShare(t: AwsTopology, input: ResourceShareInput): Result {
  const x = cleaned(input), problem = firstError(t, x);
  if (problem) return { error: problem };
  if (t.resourceShares.length >= QUOTAS.resourceSharesPerRegion) return refuse("ResourceShareLimitExceededException", `The account has reached the quota of ${QUOTAS.resourceSharesPerRegion} resource shares.`);
  const share: ResourceShare = { id: newUuid(), tags: [], ...x };
  return { topology: { ...t, resourceShares: [...t.resourceShares, share] }, id: share.id };
}

/** "Only the resource owner can" update or delete a resource share (working-with-transit-gateways.html). */
const yours = (t: AwsTopology, id: string): { share: ResourceShare; error?: undefined } | { error: AwsError } => {
  const share = t.resourceShares.find((s) => s.id === id);
  return share ? { share } : sharedWithMe(t).some((s) => s.id === id) ? refuse("OperationNotPermittedException", `The resource share ${id} belongs to another account. Only its owner can change it.`) : noShare(id);
};
/**
 * "You can revoke access to shared resources by removing principals or resources from a resource share" (https://docs.aws.amazon.com/ram/latest/userguide/working-with-sharing-update.html). Attachments that are there stay:
 * "The transit gateway attachment remains functional. The shared account can not describe the transit gateway" (working-with-transit-gateways.html, "Unshare a transit gateway").
 */
export function updateResourceShare(t: AwsTopology, id: string, input: ResourceShareInput): Result {
  const found = yours(t, id);
  if (found.error) return { error: found.error };
  const x = cleaned(input), problem = firstError(t, x, found.share);
  return problem ? { error: problem } : { topology: { ...t, resourceShares: replace(t.resourceShares, id, x) } };
}
/** "all principals that were associated with the resource share lose access to the shared resources. Deleting a resource share doesn't delete the shared resources": https://docs.aws.amazon.com/ram/latest/userguide/working-with-sharing-delete.html. AWS shows it for two hours more. */
export function deleteResourceShare(t: AwsTopology, id: string): Result {
  const found = yours(t, id);
  return found.error ? { error: found.error } : { topology: { ...t, resourceShares: t.resourceShares.filter((s) => s.id !== id) } };
}

/** For `validate`. A principal can be gone: an OU that was deleted, or an account that left. */
export const resourceShareProblems = (t: AwsTopology): (AwsError | null)[] => t.resourceShares.flatMap((s) => [
  nameError(s.name), tagProblem(s.tags), ...s.transitGatewayIds.map((id) => (t.transitGateways.some((g) => g.id === id) ? null : unknown(`${labelOf(s)} shares ${id}, which its account doesn't have.`).error)),
]);
