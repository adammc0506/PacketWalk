// Service roles: a role that an AWS service assumes to act for you, instead of using your own permissions. CloudFormation (stacks.ts) and CodePipeline (codePipeline.ts) have them.
// "You must have permission to pass the role to the service", and the role has to trust it: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-iam-servicerole.html
import { wholeOf } from "./accounts";
import type { AwsError } from "./errors";
import { actorOf, arnOfIdentity, denied, judge } from "./iam";
import { regionOf } from "./iamActions";
import { listOf, statementApplies, type IamDocument } from "./iamPolicies";
import type { AwsTopology, IamRole, Tag } from "./topology";

export const CLOUDFORMATION = "cloudformation.amazonaws.com", CODEPIPELINE = "codepipeline.amazonaws.com";

export const roleByArn = (t: AwsTopology, arn: string): IamRole | undefined => wholeOf(t).iamRoles.find((r) => arnOfIdentity(r) === arn);

/** Whether the role's trust policy lets a service assume it: a statement with the service as its Principal, and no Deny. The service signs its request itself, so nothing else counts. */
export function trustsService(r: IamRole, service: string): boolean {
  const request = { action: "sts:AssumeRole", resource: arnOfIdentity(r), region: regionOf("sts:AssumeRole") };
  const applying = listOf((JSON.parse(r.trustPolicy) as IamDocument).Statement).filter((s) => listOf(s.Principal?.Service).includes(service) && statementApplies(s, request));
  return applying.some((s) => s.Effect === "Allow") && !applying.some((s) => s.Effect === "Deny");
}

/** The network with a service's session of the role as the one who acts, until `asBefore`. */
export const actingAs = (t: AwsTopology, role: IamRole, session: string): AwsTopology => ({ ...t, acting: { roleId: role.id, session } });
/** What came of it, with whoever acted before acting again. */
export function asBefore(after: AwsTopology, before: AwsTopology): AwsTopology {
  const { acting: _was, ...rest } = after;
  return before.acting ? { ...rest, acting: before.acting } : rest;
}

/** Whether whoever acts may do something, or the refusal. For what isn't a change of the network, or is refused in another way than an edit. */
export function mayDo(t: AwsTopology, action: string, arn: string, more: { passedToService?: string; tags?: Tag[] } = {}): AwsError | null {
  const actor = actorOf(t);
  if (!actor) return null;
  const d = judge(t, actor.identity, { action, region: regionOf(action), ...(more.passedToService ? { passedToService: more.passedToService } : {}) }, { arn, ...(more.tags ? { tags: more.tags } : {}) });
  return d.decision === "allow" ? null : denied(actor, action, arn, d);
}
/** iam:PassRole, with the service as iam:PassedToService: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html */
export const mayPass = (t: AwsTopology, roleArn: string, service: string): AwsError | null => mayDo(t, "iam:PassRole", roleArn, { passedToService: service, tags: roleByArn(t, roleArn)?.tags });
