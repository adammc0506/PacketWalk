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
  // The Regions are those of the example under aws:RequestedRegion, NotAction keeps IAM out of it, as that page advises: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html
  { id: "region", label: "Deny everything outside Europe, except IAM", document: text(
    { Sid: "EuropeOnly", Effect: "Deny", NotAction: "iam:*", Resource: "*", Condition: { StringNotEquals: { "aws:RequestedRegion": ["eu-west-1", "eu-west-2", "eu-west-3"] } } },
  ) },
];
