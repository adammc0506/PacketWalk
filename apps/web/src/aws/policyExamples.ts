// Policies to start from on the Create policy form. No React here, so the engine's tests can check them.
import type { aws } from "@packetwalk/engine";

const text = (...Statement: aws.IamStatement[]) => JSON.stringify({ Version: "2012-10-17", Statement }, null, 2);

export const POLICY_EXAMPLES: { id: string; label: string; document: string }[] = [
  { id: "network", label: "Build VPCs, but never delete one", document: text(
    { Sid: "BuildNetworks", Effect: "Allow", Action: "ec2:*", Resource: "*" },
    { Sid: "NeverDeleteAVpc", Effect: "Deny", Action: "ec2:DeleteVpc", Resource: "*" },
  ) },
  // "Modify and delete VPC resources", without its first statement: https://docs.aws.amazon.com/vpc/latest/userguide/vpc-policy-examples.html
  { id: "tagged", label: "Only route tables tagged Purpose=Test", document: text(
    { Effect: "Allow", Action: ["ec2:DeleteRouteTable", "ec2:CreateRoute", "ec2:ReplaceRoute", "ec2:DeleteRoute"], Resource: "arn:aws:ec2:*:*:route-table/*", Condition: { StringEquals: { "ec2:ResourceTag/Purpose": "Test" } } },
  ) },
  { id: "rules", label: "Security group rules and nothing else", document: text(
    { Effect: "Allow", Action: ["ec2:AuthorizeSecurityGroup*", "ec2:RevokeSecurityGroup*", "ec2:ModifySecurityGroupRules"], Resource: "*" },
  ) },
  // "Allow", the action and the role's ARN: https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_permissions-to-switch.html
  { id: "switch", label: "Switch to roles whose name starts with Test", document: text(
    { Effect: "Allow", Action: "sts:AssumeRole", Resource: "arn:aws:iam::123456789012:role/Test*" },
  ) },
  // The role's ARN "in other accounts", with * for the account: https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_accounts_access-cross-account-role.html
  { id: "members", label: "Switch to the administrator role of every member account", document: text(
    { Effect: "Allow", Action: "sts:AssumeRole", Resource: "arn:aws:iam::*:role/OrganizationAccountAccessRole" },
  ) },
  // The Regions are those of the example under aws:RequestedRegion, NotAction keeps IAM out of it, as that page advises: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html
  { id: "region", label: "Deny everything outside Europe, except IAM", document: text(
    { Sid: "EuropeOnly", Effect: "Deny", NotAction: "iam:*", Resource: "*", Condition: { StringNotEquals: { "aws:RequestedRegion": ["eu-west-1", "eu-west-2", "eu-west-3"] } } },
  ) },
];

const trust = (Principal: aws.IamPrincipal, more: Partial<aws.IamStatement> = {}) => text({ Effect: "Allow", Principal, Action: "sts:AssumeRole", ...more });
/** Trust policies to start from on the Create role form. `user` is the ARN of a user that exists. */
export const trustExamples = (accountId: string, user?: string): { id: string; label: string; document: string }[] => [
  // The trust policy of the page's CLI example, without its condition on MFA: https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_create_for-user.html
  { id: "account", label: "This account: users also need a policy of their own", document: trust({ AWS: `arn:aws:iam::${accountId}:root` }) },
  ...(user ? [{ id: "user", label: "One user, who needs nothing else", document: trust({ AWS: user }) }] : []),
  // "Service": ["ec2.amazonaws.com"] is an example on https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_update-role-trust-policy.html
  { id: "service", label: "AWS service: EC2", document: trust({ Service: "ec2.amazonaws.com" }) },
  // https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-iam-servicerole.html and https://docs.aws.amazon.com/codepipeline/latest/userguide/pipelines-create-service-role-cli.html
  { id: "cloudformation", label: "AWS service: CloudFormation", document: trust({ Service: "cloudformation.amazonaws.com" }) },
  { id: "codepipeline", label: "AWS service: CodePipeline", document: trust({ Service: "codepipeline.amazonaws.com" }) },
];

/** The role that CENTRAL_NETWORK makes an exception for. */
export const NETWORK_ROLE = "NetworkProvisioning";
/**
 * The policy of https://docs.aws.amazon.com/prescriptive-guidance/latest/privacy-reference-architecture/restrict-changes-vpc-configurations.html, which "helps prevent VPC configuration drift or unintentional modification", with one role that may.
 * Without its actions of AWS Global Accelerator, which isn't simulated. The second statement isn't on that page: an administrator could otherwise make a role with that name. It has the ARN of a role as its Resource, as in the example on
 * https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_scps_syntax.html
 */
export const CENTRAL_NETWORK = text(
  { Sid: "NetworksAreCentral", Effect: "Deny", Action: ["ec2:AttachInternetGateway", "ec2:CreateInternetGateway", "ec2:CreateVpcPeeringConnection", "ec2:AcceptVpcPeeringConnection", "ec2:CreateVpc", "ec2:CreateSubnet", "ec2:CreateRouteTable", "ec2:CreateRoute", "ec2:AssociateRouteTable", "ec2:ModifyVpcAttribute", "ec2:*TransitGateway*"], Resource: "*",
    Condition: { ArnNotLike: { "aws:PrincipalArn": [`arn:aws:iam::*:role/${NETWORK_ROLE}`] } } },
  { Sid: "NobodyTouchesTheRole", Effect: "Deny", Action: ["iam:CreateRole", "iam:DeleteRole", "iam:UpdateAssumeRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy"], Resource: `arn:aws:iam::*:role/${NETWORK_ROLE}` },
);
/** "We recommend that you attach an SCP at the root of your organization that denies" these two: https://docs.aws.amazon.com/organizations/latest/userguide/orgs_best-practices_mgmt-acct.html */
export const STAY_IN_ORGANIZATION = text({ Sid: "NobodyLeaves", Effect: "Deny", Action: ["organizations:LeaveOrganization", "account:CloseAccount"], Resource: "*" });
/** Sandboxes are "typically disconnected from your internal networks": https://docs.aws.amazon.com/whitepapers/latest/organizing-your-aws-environment/experimental-ous.html. The choice of actions is ours. */
export const NO_WAY_IN = text({ Sid: "KeepSandboxesApart", Effect: "Deny", Action: ["ec2:CreateTransitGatewayVpcAttachment", "ec2:CreateVpcPeeringConnection", "ec2:AcceptVpcPeeringConnection", "ec2:CreateVpnConnection"], Resource: "*" });
/** For the OU Suspended: "Attach an SCP to this OU that denies all actions" (https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_ous_best_practices.html). */
export const NOTHING_AT_ALL = text({ Sid: "NothingAtAll", Effect: "Deny", Action: "*", Resource: "*" });

/** Service control policies to start from. The last one takes the place of FullAWSAccess. The others only deny, so FullAWSAccess stays beside them. */
export const SCP_EXAMPLES: { id: string; label: string; document: string }[] = [
  { id: "vpcs", label: "Deny: nobody makes or deletes a VPC", document: text(
    { Sid: "VpcsAreCentral", Effect: "Deny", Action: ["ec2:CreateVpc", "ec2:DeleteVpc"], Resource: "*" },
  ) },
  { id: "internet", label: "Deny: no internet gateways, no VPC peering", document: text(
    { Sid: "NoOwnWayOut", Effect: "Deny", Action: ["ec2:CreateInternetGateway", "ec2:AttachInternetGateway", "ec2:CreateVpcPeeringConnection", "ec2:AcceptVpcPeeringConnection"], Resource: "*" },
  ) },
  // A condition on aws:RequestedRegion with StringNotEquals, as on https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_scps_syntax.html. Services that answer from us-east-1 have to be left out (`regionOf` in iamActions.ts).
  { id: "region", label: "Deny: everything outside London, except global services", document: text(
    { Sid: "LondonOnly", Effect: "Deny", NotAction: ["iam:*", "organizations:*", "route53:*", "cloudfront:*", "sts:*"], Resource: "*", Condition: { StringNotEquals: { "aws:RequestedRegion": ["eu-west-2"] } } },
  ) },
  { id: "central", label: "Deny: only one role changes the networks", document: CENTRAL_NETWORK },
  // The form of the example on https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_scps_evaluation.html
  { id: "allow", label: "Allow list: only EC2, VPC, load balancing and IAM", document: text(
    { Effect: "Allow", Action: ["ec2:*", "elasticloadbalancing:*", "iam:*"], Resource: "*" },
  ) },
];
