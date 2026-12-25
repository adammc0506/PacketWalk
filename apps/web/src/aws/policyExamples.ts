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
];
