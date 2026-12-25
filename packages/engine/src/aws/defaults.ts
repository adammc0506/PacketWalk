// The security group and network ACL that come with every VPC. PacketWalk has no IPv6, so their IPv6 rules are left out.
import type { NetworkAcl, SecurityGroup } from "./topology";

/**
 * Inbound: everything from resources in the same group. Outbound: everything.
 * https://docs.aws.amazon.com/vpc/latest/userguide/default-security-group.html
 * Its description: https://docs.aws.amazon.com/powershell/v5/reference/items/Get-EC2SecurityGroup.html (example 1)
 */
export const newDefaultSecurityGroup = (vpcId: string, id: string, ruleIds: [string, string]): SecurityGroup => ({
  id, tags: [], vpcId, name: "default", description: "default VPC security group",
  inbound: [{ id: ruleIds[0], protocol: "-1", peer: { groupId: id } }],
  outbound: [{ id: ruleIds[1], protocol: "-1", peer: { cidr: "0.0.0.0/0" } }],
});

/** Rule 100 allows everything, in both directions: https://docs.aws.amazon.com/vpc/latest/userguide/default-network-acl.html */
export const newDefaultNetworkAcl = (vpcId: string, id: string): NetworkAcl => ({
  id, tags: [], vpcId,
  inbound: [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }],
  outbound: [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }],
});
