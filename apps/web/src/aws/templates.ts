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

/** One subnet with one instance, and no way to the internet. The subnet uses the main route table. */
function smallVpc(n: string, net: string, name: string, server: string, port: number, inbound: aws.SecurityGroupRule[]): aws.AwsTopology {
  const vpcId = id("vpc", `${n}0`);
  const t = aws.normaliseTopology({ vpcs: [{ ...named("vpc", `${n}0`, name), cidrs: [`${net}.0.0/16`], mainRouteTableId: id("rtb", `${n}0`), defaultNetworkAclId: "" }] });
  const acl = id("acl", `${n}0`), defaultGroup = id("sg", `${n}0`), group = id("sg", `${n}1`);
  return {
    ...t,
    vpcs: t.vpcs.map((v) => ({ ...v, defaultNetworkAclId: acl })),
    networkAcls: t.networkAcls.map((a) => ({ ...a, id: acl })),
    routeTables: [{ ...named("rtb", `${n}0`, `${name}-routes`), vpcId, routes: [] }],
    subnets: [{ ...named("subnet", `${n}1`, `${name}-a`), vpcId, az: "eu-west-2a", cidr: `${net}.1.0/24` }],
    securityGroups: [
      ...t.securityGroups.map((g) => ({ ...g, id: defaultGroup, inbound: g.inbound.map((r) => ({ ...r, id: id("sgr", `${n}1`), peer: { groupId: defaultGroup } })), outbound: allOut(`${n}2`) })),
      { id: group, tags: [], vpcId, name: server.replace(/-\d+$/, ""), description: `For ${server}`, inbound, outbound: allOut(`${n}12`) },
    ],
    instances: [{ ...named("i", `${n}1`, server), subnetId: id("subnet", `${n}1`), state: "running", os: "Amazon Linux", listening: [{ protocol: "tcp", port }], networkInterface: { id: id("eni", `${n}1`), privateIp: `${net}.1.10`, securityGroupIds: [group], autoAssignPublicIp: false } }],
  };
}

/** Ids in the lab "Peer two VPCs". */
export const PEERING_LAB_IDS = {
  appVpc: id("vpc", "c0"), dataVpc: id("vpc", "d0"), toolsVpc: id("vpc", "e0"), appTable: id("rtb", "c0"), dataTable: id("rtb", "d0"),
  app: id("i", "c1"), db: id("i", "d1"), mon: id("i", "e1"), appGroup: id("sg", "c1"), dbGroup: id("sg", "d1"), monGroup: id("sg", "e1"),
};

/**
 * Three VPCs. data and tools are peered, with a route on each side and a rule that names the other VPC's group. app is on its own.
 * One VPC peered with two others: https://docs.aws.amazon.com/vpc/latest/peering/peering-configurations-full-access.html
 */
export function peeringLab(): aws.AwsTopology {
  const L = PEERING_LAB_IDS;
  const pcx = id("pcx", "de");
  const app = smallVpc("c", "10.10", "app", "app-1", 8080, []);
  const data = smallVpc("d", "10.20", "data", "db-1", 5432, [{ id: id("sgr", "d11"), protocol: "tcp", from: 5432, to: 5432, peer: { groupId: L.monGroup, vpcId: L.toolsVpc } }]);
  const tools = smallVpc("e", "10.30", "tools", "mon-1", 9090, [{ id: id("sgr", "e11"), protocol: "icmp", from: 8, to: -1, peer: { cidr: "10.0.0.0/8" } }]);
  const all = <K extends "vpcs" | "subnets" | "routeTables" | "securityGroups" | "networkAcls" | "instances">(key: K) => [app, data, tools].flatMap((t) => t[key] as aws.Resource[]) as aws.AwsTopology[K];
  const to = (cidr: string): aws.Route => ({ destination: cidr, target: { type: "vpc-peering-connection", id: pcx } });
  return {
    ...aws.emptyTopology(), vpcs: all("vpcs"), subnets: all("subnets"), securityGroups: all("securityGroups"), networkAcls: all("networkAcls"), instances: all("instances"),
    routeTables: all("routeTables").map((r) => (r.vpcId === L.dataVpc ? { ...r, routes: [to("10.30.0.0/16")] } : r.vpcId === L.toolsVpc ? { ...r, routes: [to("10.20.0.0/16")] } : r)),
    peeringConnections: [{ ...named("pcx", "de", "data-tools"), requesterVpcId: L.toolsVpc, accepterVpcId: L.dataVpc, status: "active" }],
  };
}

/** The same network, finished: app and data are peered too. */
export function peeringTemplate(): aws.AwsTopology {
  const t = peeringLab(), L = PEERING_LAB_IDS;
  const pcx = id("pcx", "cd");
  const route = (tableId: string, destination: string) => (r: aws.RouteTable): aws.RouteTable => (r.id === tableId ? { ...r, routes: [...r.routes, { destination, target: { type: "vpc-peering-connection", id: pcx } }] } : r);
  return {
    ...t,
    peeringConnections: [...t.peeringConnections, { ...named("pcx", "cd", "app-data"), requesterVpcId: L.appVpc, accepterVpcId: L.dataVpc, status: "active" }],
    routeTables: t.routeTables.map(route(L.appTable, "10.20.0.0/16")).map(route(L.dataTable, "10.10.0.0/16")),
    securityGroups: t.securityGroups.map((g) => (g.id === L.dbGroup ? { ...g, inbound: [...g.inbound, { id: id("sgr", "d13"), protocol: "tcp", from: 5432, to: 5432, peer: { groupId: L.appGroup, vpcId: L.appVpc } }] } : g)),
  };
}
