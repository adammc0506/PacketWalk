// Networks to start from: the labs' broken ones, and their finished versions for the sandbox's gallery.
// Written out with fixed ids, so a lab's steps can link to a resource and recognise the marks a test leaves.
import { aws } from "@packetwalk/engine";

/** An id in AWS's form, with a readable end: id("vpc", "a1") is "vpc-000000000000000a1". Hexadecimal only. */
const id = (prefix: string, end: string) => `${prefix}-${end.padStart(17, "0")}`;
const named = (prefix: string, end: string, name: string) => ({ id: id(prefix, end), tags: [{ key: "Name", value: name }] });
const everywhere = "0.0.0.0/0";
const allOut = (end: string): aws.SecurityGroupRule[] => [{ id: id("sgr", end), protocol: "-1", peer: { cidr: everywhere } }];

/**
 * A VPC with a public and a private subnet in one zone. The public subnet's table leads to the internet gateway and the private one's has the local
 * route only: https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-scenarios.html ("Access the internet from a private subnet", zone A).
 * `n` tells the ids of one network from another's.
 */
function publicAndPrivate(n: string, net: string, names: { vpc: string; server: string }): aws.AwsTopology {
  const vpcId = id("vpc", `${n}0`);
  const igw = { ...named("igw", `${n}0`, `${names.vpc}-igw`), vpcId };
  const defaultGroup = id("sg", `${n}0`);
  const web = id("sg", `${n}1`);
  const server = id("sg", `${n}2`);
  const acl = id("acl", `${n}0`);
  const eni = (end: string, privateIp: string, group: string) => ({ id: id("eni", end), privateIp, securityGroupIds: [group] });
  // What a new VPC comes with, from the engine, so it's the same as in one made by hand.
  const t = aws.normaliseTopology({ vpcs: [{ ...named("vpc", `${n}0`, names.vpc), cidrs: [`${net}.0.0/16`], mainRouteTableId: id("rtb", `${n}0`), defaultNetworkAclId: "" }] });
  return {
    ...t,
    vpcs: t.vpcs.map((v) => ({ ...v, defaultNetworkAclId: acl })),
    networkAcls: t.networkAcls.map((a) => ({ ...a, id: acl })),
    routeTables: [
      { id: id("rtb", `${n}0`), tags: [], vpcId, routes: [] },
      { ...named("rtb", `${n}1`, "public-routes"), vpcId, routes: [{ destination: everywhere, target: { type: "internet-gateway", id: igw.id } }] },
      { ...named("rtb", `${n}2`, "private-routes"), vpcId, routes: [] },
    ],
    subnets: [
      { ...named("subnet", `${n}1`, "public-a"), vpcId, az: "eu-west-2a", cidr: `${net}.0.0/24`, routeTableId: id("rtb", `${n}1`), mapPublicIpOnLaunch: true },
      { ...named("subnet", `${n}2`, "private-a"), vpcId, az: "eu-west-2a", cidr: `${net}.1.0/24`, routeTableId: id("rtb", `${n}2`) },
    ],
    internetGateways: [igw],
    securityGroups: [
      ...t.securityGroups.map((g) => ({ ...g, id: defaultGroup, inbound: g.inbound.map((r) => ({ ...r, peer: { groupId: defaultGroup } })) })),
      { id: web, tags: [], vpcId, name: "web", description: "Web servers: HTTP from anywhere", inbound: [{ id: id("sgr", `${n}11`), protocol: "tcp", from: 80, to: 80, peer: { cidr: everywhere } }], outbound: allOut(`${n}12`) },
      { id: server, tags: [], vpcId, name: names.server.replace(/-\d+$/, ""), description: "TCP 8080 from the web servers", inbound: [{ id: id("sgr", `${n}21`), protocol: "tcp", from: 8080, to: 8080, peer: { groupId: web } }], outbound: allOut(`${n}22`) },
    ],
    instances: [
      { ...named("i", `${n}1`, "web-1"), subnetId: id("subnet", `${n}1`), state: "running", os: "Amazon Linux", listening: [{ protocol: "tcp", port: 80 }], networkInterface: { ...eni(`${n}1`, `${net}.0.10`, web), autoAssignPublicIp: true, autoPublicIp: "203.0.113.10" } },
      { ...named("i", `${n}2`, names.server), subnetId: id("subnet", `${n}2`), state: "running", os: "Amazon Linux", listening: [{ protocol: "tcp", port: 8080 }], networkInterface: { ...eni(`${n}2`, `${net}.1.10`, server), autoAssignPublicIp: false } },
    ],
  };
}

/** Ids in the lab "Give a private subnet internet access". */
export const NAT_LAB_IDS = { igw: id("igw", "a0"), privateTable: id("rtb", "a2"), privateSubnet: id("subnet", "a2"), app: id("i", "a2") };

/** app-1's subnet has no route out of the VPC. */
export const natLab = () => publicAndPrivate("a", "10.0", { vpc: "app", server: "app-1" });

/** The same network, finished: a zonal NAT gateway in the public subnet, and the private subnet's default route to it. */
export function publicPrivateTemplate(): aws.AwsTopology {
  const t = natLab();
  const nat: aws.NatGateway = { ...named("nat", "a1", "nat-a"), vpcId: t.vpcs[0].id, availabilityMode: "zonal", subnetId: t.subnets[0].id, networkInterfaceId: id("eni", "a3"), privateIp: "10.0.0.20" };
  return {
    ...t, natGateways: [nat], elasticIps: [{ ...named("eipalloc", "a1", "nat-a"), publicIp: "203.0.113.20", natGatewayId: nat.id }],
    routeTables: t.routeTables.map((r) => (r.id === NAT_LAB_IDS.privateTable ? { ...r, routes: [{ destination: everywhere, target: { type: "nat-gateway", id: nat.id } }] } : r)),
  };
}

/** Ids in the lab "The network ACL forgot the return traffic". */
export const ACL_LAB_IDS = { web: id("i", "b1"), api: id("i", "b2"), apiGroup: id("sg", "b2"), acl: id("acl", "b2"), privateSubnet: id("subnet", "b2") };

function shopWithAcl(outbound: aws.NetworkAclEntry[]): aws.AwsTopology {
  const t = publicAndPrivate("b", "10.1", { vpc: "shop", server: "api-1" });
  const acl: aws.NetworkAcl = { ...named("acl", "b2", "private-acl"), vpcId: t.vpcs[0].id, inbound: [{ number: 100, protocol: "tcp", from: 8080, to: 8080, cidr: "10.1.0.0/24", action: "allow" }], outbound };
  return { ...t, networkAcls: [...t.networkAcls, acl], subnets: t.subnets.map((s) => (s.id === ACL_LAB_IDS.privateSubnet ? { ...s, networkAclId: acl.id } : s)) };
}

/** Nobody added an outbound rule, so the final `*` rule denies every reply. */
export const aclLab = () => shopWithAcl([]);

/**
 * The same network, finished. A rule for replies to ports 1024-65535 of the clients' own block, as in AWS's example:
 * https://docs.aws.amazon.com/vpc/latest/userguide/nacl-examples.html ("Allows outbound responses to the remote computer")
 */
export const aclTemplate = () => shopWithAcl([{ number: 100, protocol: "tcp", from: 1024, to: 65535, cidr: "10.1.0.0/24", action: "allow" }]);
