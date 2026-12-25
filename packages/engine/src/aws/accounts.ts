// Which account something is in, and the part of the network that one account sees.
// Everything is in one AwsTopology. What a member account has carries its number as `ownerId`, and what the first account has carries nothing, so a network without an organization is as it always was.
import { emptyTopology, type AwsTopology, type Resource } from "./topology";

/** The first account's number, which AWS's own examples use. It's the management account once there's an organization. */
export const ACCOUNT_ID = "123456789012";

export const ownerOf = (r: Pick<Resource, "ownerId">): string => r.ownerId ?? ACCOUNT_ID;
/** The network with everything of every account, also when given one account's part. */
export const wholeOf = (t: AwsTopology): AwsTopology => t.whole ?? t;

/** The account whose permissions count: that of the role that was switched to, or else that of the user. "Now all actions that you perform are done with the permissions granted to the role that you switched to": https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_accounts_access-cross-account-role.html */
export function currentAccountId(t: AwsTopology): string {
  const { iamUsers, iamRoles } = wholeOf(t), user = iamUsers.find((u) => u.id === t.signedInAs);
  return user ? ownerOf(iamRoles.find((r) => r.id === t.assumedRole) ?? user) : ACCOUNT_ID;
}
export const accountIds = (t: AwsTopology): string[] => t.organization?.accounts.map((a) => a.id) ?? [ACCOUNT_ID];
/** "dev (111122223333)", or the number alone without an organization. */
export const accountLabel = (t: AwsTopology, id: string): string => { const a = t.organization?.accounts.find((x) => x.id === id); return a ? `${a.name} (${id})` : id; };

/** An ARN written with the first account's number, for another account. The number is the fifth part: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference-arns.html */
export const inAccount = (arn: string, account: string): string => (account === ACCOUNT_ID ? arn : arn.replace(new RegExp(`^((?:[^:]*:){4})${ACCOUNT_ID}:`), `$1${account}:`));

type Lists = { [K in keyof AwsTopology as NonNullable<AwsTopology[K]> extends Resource[] ? K : never]: AwsTopology[K] };
const LISTS = Object.entries(emptyTopology()).filter(([, v]) => Array.isArray(v)).map(([k]) => k) as (keyof Lists)[];
const eachList = (change: (key: keyof Lists) => Resource[]) => Object.fromEntries(LISTS.map((k) => [k, change(k)])) as unknown as Lists;

/**
 * One account's part of the network: by default the part of whoever is signed in. Pages show it and actions run on it, so quotas, names and overlapping addresses count per account, as on AWS.
 * With one account that's the network itself.
 */
export function accountView(t: AwsTopology, account = currentAccountId(t)): AwsTopology {
  if ((t.organization?.accounts.length ?? 1) === 1) return t;
  return { ...t, ...eachList((k) => t[k].filter((r) => ownerOf(r) === account)), whole: t };
}

/** Puts what an action made of one account's part back into the whole network. What's new belongs to that account, and what was in an account that's closed goes. */
export function mergeAccount(whole: AwsTopology, after: AwsTopology, account = currentAccountId(whole)): AwsTopology {
  const { whole: view, ...rest } = after;
  const merged: AwsTopology = !view ? after : {
    ...rest,
    ...eachList((k) => [...whole[k].filter((r) => ownerOf(r) !== account), ...after[k].map((r) => (account === ACCOUNT_ID || r.ownerId ? r : { ...r, ownerId: account }))]),
  };
  const open = merged.organization?.accounts.filter((a) => !a.closed).map((a) => a.id);
  const left = (r: Resource) => !!r.ownerId && !open?.includes(r.ownerId);
  return LISTS.some((k) => merged[k].some(left)) ? { ...merged, ...eachList((k) => merged[k].filter((r) => !left(r))) } : merged;
}
