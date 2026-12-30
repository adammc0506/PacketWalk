// Networks to start from: the labs' broken ones, and their finished versions for the sandbox's gallery.
// Written out with fixed ids, so a lab's steps can link to a resource and recognise the marks a test leaves.
import { aws } from "@packetwalk/engine";
import { CENTRAL_NETWORK, NETWORK_ROLE, NO_WAY_IN, NOTHING_AT_ALL, STAY_IN_ORGANIZATION } from "./policyExamples";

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

/** `publicAndPrivate` with a zonal NAT gateway in the public subnet, and the private subnet's default route to it. */
function withNat(n: string, net: string, t: aws.AwsTopology): aws.AwsTopology {
  const nat: aws.NatGateway = { ...named("nat", `${n}1`, "nat-a"), vpcId: t.vpcs[0].id, availabilityMode: "zonal", subnetId: t.subnets[0].id, networkInterfaceId: id("eni", `${n}3`), privateIp: `${net}.0.20` };
  return {
    ...t, natGateways: [nat], elasticIps: [{ ...named("eipalloc", `${n}1`, "nat-a"), publicIp: "203.0.113.20", natGatewayId: nat.id }],
    routeTables: t.routeTables.map((r) => (r.id === id("rtb", `${n}2`) ? { ...r, routes: [{ destination: everywhere, target: { type: "nat-gateway", id: nat.id } }] } : r)),
  };
}

/** The same network, finished. */
export const publicPrivateTemplate = () => withNat("a", "10.0", natLab());

/** Ids in the lab "S3 traffic still goes through the NAT", and its bucket. */
export const S3_LAB_IDS = { vpc: id("vpc", "f0"), nat: id("nat", "f1"), worker: id("i", "f2"), privateSubnet: id("subnet", "f2"), publicTable: id("rtb", "f1"), privateTable: id("rtb", "f2"), bucket: "packetwalk-reports" };

/** Everything works, the long way round: worker-1 reaches the bucket through the NAT gateway. DNS hostnames are off, as in any VPC you create. */
export function s3Lab(): aws.AwsTopology {
  return { ...withNat("f", "10.2", publicAndPrivate("f", "10.2", { vpc: "reports", server: "worker-1" })), buckets: [{ id: S3_LAB_IDS.bucket, tags: [] }] };
}

/** The same network, finished: a gateway endpoint in the private subnet's route table, and the DNS settings AWS asks for (https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html). */
export function s3Template(): aws.AwsTopology {
  const t = s3Lab(), L = S3_LAB_IDS;
  return {
    ...t, vpcs: t.vpcs.map((v) => ({ ...v, enableDnsHostnames: true })),
    vpcEndpoints: [{ ...named("vpce", "f1", "s3-endpoint"), type: "gateway", vpcId: L.vpc, service: "s3", routeTableIds: [L.privateTable] }],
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

/** Ids and names in the lab "The VPC can't resolve on-premises names". */
export const RESOLVER_LAB_IDS = {
  appVpc: id("vpc", "2a0"), app: id("i", "2a1"), endpoint: id("rslvr-out", "2a1"), group: id("sg", "2a2"), dns: id("i", "2b2"),
  domain: "corp.example", name: "files.corp.example", dnsIp: "192.168.1.53", filesIp: "192.168.1.10",
};

/**
 * app has an outbound Resolver endpoint in two zones, and no rule that uses it. The VPC office stands for an on-premises network until there's a VPN: outbound endpoints "allow DNS queries from your
 * VPC to your on-premises network or another VPC" (https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver.html).
 */
function appAndOffice(dnsOut: aws.SecurityGroupRule[], rules: aws.ResolverRule[]): aws.AwsTopology {
  const L = RESOLVER_LAB_IDS;
  const pcx = id("pcx", "2ab");
  const fromApp = (end: string, protocol: "tcp" | "udp", port: number): aws.SecurityGroupRule => ({ id: id("sgr", end), protocol, from: port, to: port, peer: { cidr: "10.70.0.0/16" } });
  const app = smallVpc("2a", "10.70", "app", "app-1", 8080, []);
  const office = smallVpc("2b", "192.168", "office", "files-1", 443, [fromApp("2b11", "tcp", 443)]);
  const [files] = office.instances;
  const dnsGroup: aws.SecurityGroup = { ...office.securityGroups[1], id: id("sg", "2b2"), name: "dns", description: "DNS queries from app", inbound: [fromApp("2b21", "tcp", 53), fromApp("2b23", "udp", 53)], outbound: allOut("2b22") };
  const subnetB: aws.Subnet = { ...app.subnets[0], ...named("subnet", "2a2", "app-b"), az: "eu-west-2b", cidr: "10.70.2.0/24" };
  const to = (cidr: string): aws.Route[] => [{ destination: cidr, target: { type: "vpc-peering-connection", id: pcx } }];
  return {
    ...aws.emptyTopology(), vpcs: [...app.vpcs, ...office.vpcs], subnets: [...app.subnets, subnetB, ...office.subnets], networkAcls: [...app.networkAcls, ...office.networkAcls],
    routeTables: [...app.routeTables.map((r) => ({ ...r, routes: to("192.168.0.0/16") })), ...office.routeTables.map((r) => ({ ...r, routes: to("10.70.0.0/16") }))],
    securityGroups: [...app.securityGroups, { ...app.securityGroups[1], id: L.group, name: "resolver", description: "For the outbound Resolver endpoint", inbound: [], outbound: dnsOut }, ...office.securityGroups, dnsGroup],
    instances: [...app.instances, files, {
      ...files, ...named("i", "2b2", "dns-1"), listening: [{ protocol: "udp", port: 53 }, { protocol: "tcp", port: 53 }], networkInterface: { ...files.networkInterface, id: id("eni", "2b2"), privateIp: L.dnsIp, securityGroupIds: [dnsGroup.id] },
      dnsServer: { domain: L.domain, records: [{ name: L.name, address: L.filesIp }] },
    }],
    peeringConnections: [{ ...named("pcx", "2ab", "app-office"), requesterVpcId: L.appVpc, accepterVpcId: office.vpcs[0].id, status: "active" }],
    resolverEndpoints: [{
      id: L.endpoint, tags: [], name: "to-office", direction: "OUTBOUND", vpcId: L.appVpc, securityGroupIds: [L.group],
      interfaces: [{ subnetId: app.subnets[0].id, id: id("eni", "2a3"), privateIp: "10.70.1.20" }, { subnetId: subnetB.id, id: id("eni", "2a4"), privateIp: "10.70.2.20" }],
    }],
    resolverRules: rules,
  };
}
const dnsRule = (end: string, protocol: "tcp" | "udp"): aws.SecurityGroupRule => ({ id: id("sgr", end), protocol, from: 53, to: 53, peer: { cidr: `${RESOLVER_LAB_IDS.dnsIp}/32` } });

/** Two things are missing: a rule, and the endpoint's way out over UDP. */
export const resolverLab = () => appAndOffice([dnsRule("2a21", "tcp")], []);

/** The same network, finished. "Outbound rules must allow TCP and UDP access": https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-forwarding-outbound-queries-endpoint-values.html */
export const resolverTemplate = () => appAndOffice([dnsRule("2a21", "tcp"), dnsRule("2a22", "udp")], [{
  id: id("rslvr-rr", "2a1"), tags: [], name: "corp", domain: RESOLVER_LAB_IDS.domain, type: "FORWARD", resolverEndpointId: RESOLVER_LAB_IDS.endpoint,
  targets: [{ ip: RESOLVER_LAB_IDS.dnsIp, port: 53 }], vpcIds: [RESOLVER_LAB_IDS.appVpc],
}]);

/** Ids in the lab "Every target is unhealthy behind the ALB". Those of the load balancer and the target group are the last part of an ARN, so they look different. */
export const ALB_LAB_IDS = { alb: "00000000000003a1", targets: "00000000000003a2", albGroup: id("sg", "3a2"), webGroup: id("sg", "3a1"), web1: id("i", "3a1"), web2: id("i", "3a2") };

/**
 * An internet-facing Application Load Balancer in two public subnets, and a web server in a private subnet of each zone. The servers answer / with 200 and have no page at /health.
 */
function shopBehindAlb(webFrom: aws.SecurityGroupRule["peer"], healthCheckPath: string): aws.AwsTopology {
  const L = ALB_LAB_IDS;
  const http = (end: string, peer: aws.SecurityGroupRule["peer"]): aws.SecurityGroupRule[] => [{ id: id("sgr", end), protocol: "tcp", from: 80, to: 80, peer }];
  const t = smallVpc("3a", "10.90", "shop", "web-1", 80, http("3a11", webFrom));
  const [webA] = t.subnets, [web1] = t.instances, vpcId = t.vpcs[0].id;
  const igw = { ...named("igw", "3a0", "shop-igw"), vpcId };
  const publicTable: aws.RouteTable = { ...named("rtb", "3a1", "public-routes"), vpcId, routes: [{ destination: everywhere, target: { type: "internet-gateway", id: igw.id } }] };
  const subnet = (end: string, name: string, zone: "a" | "b", cidr: string, routeTableId?: string): aws.Subnet => ({ ...webA, ...named("subnet", end, name), az: `eu-west-2${zone}`, cidr, ...(routeTableId ? { routeTableId } : {}) });
  const publicA = subnet("3a3", "public-a", "a", "10.90.11.0/24", publicTable.id), publicB = subnet("3a4", "public-b", "b", "10.90.12.0/24", publicTable.id);
  const webB = subnet("3a2", "web-b", "b", "10.90.2.0/24");
  const webPaths = [{ path: "/health", status: 404 }];
  return {
    ...t, internetGateways: [igw], routeTables: [...t.routeTables, publicTable], subnets: [publicA, publicB, subnet("3a1", "web-a", "a", webA.cidr), webB],
    securityGroups: [
      ...t.securityGroups.map((g) => (g.id === L.webGroup ? { ...g, description: "For the web servers" } : g)),
      { id: L.albGroup, tags: [], vpcId, name: "alb", description: "HTTP from anywhere, for the load balancer", inbound: http("3a21", { cidr: everywhere }), outbound: allOut("3a22") },
    ],
    instances: [{ ...web1, webPaths }, { ...web1, ...named("i", "3a2", "web-2"), subnetId: webB.id, webPaths, networkInterface: { ...web1.networkInterface, id: id("eni", "3a2"), privateIp: "10.90.2.10" } }],
    targetGroups: [{
      id: L.targets, tags: [], name: "web", vpcId, targetType: "instance", protocol: "HTTP", port: 80, healthCheck: { ...aws.DEFAULT_HEALTH_CHECK, path: healthCheckPath },
      targets: [L.web1, L.web2].map((target) => ({ id: target, port: 80 })),
    }],
    loadBalancers: [{
      id: L.alb, tags: [], name: "shop", type: "application", scheme: "internet-facing", vpcId, securityGroupIds: [L.albGroup],
      interfaces: [{ subnetId: publicA.id, id: id("eni", "3a3"), privateIp: "10.90.11.20", publicIp: "203.0.113.31" }, { subnetId: publicB.id, id: id("eni", "3a4"), privateIp: "10.90.12.20", publicIp: "203.0.113.32" }],
      listeners: [{ id: "00000000000003a3", protocol: "HTTP", port: 80, defaultAction: { type: "forward", targetGroupId: L.targets }, rules: [] }],
    }],
  };
}

/** Two faults: the web servers let in the customers' network and not the load balancer, and the health check asks for a page they don't have. */
export const albLab = () => shopBehindAlb({ cidr: "198.51.100.0/24" }, "/health");

/** The same network, finished. The source is the "load balancer security group", as in the recommended rules: https://docs.aws.amazon.com/elasticloadbalancing/latest/application/target-group-register-targets.html */
export const albTemplate = () => shopBehindAlb({ groupId: ALB_LAB_IDS.albGroup }, "/");

/** Ids in the lab "Keep dev apart from prod". */
export const TGW_LAB_IDS = {
  hub: id("tgw", "a0"), hubTable: id("tgw-rtb", "a0"), devVpc: id("vpc", "1a0"), prodVpc: id("vpc", "1b0"), sharedVpc: id("vpc", "1c0"),
  dev: id("i", "1a1"), prod: id("i", "1b1"), repo: id("i", "1c1"),
};

/**
 * dev, prod and shared on one transit gateway that still has its defaults: every attachment is associated with the default route table and propagates to it, so
 * "all attachments can route packets to each other" (its centralized router): https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html
 */
export function tgwLab(): aws.AwsTopology {
  const L = TGW_LAB_IDS;
  const fromVpcs = (end: string, port: number): aws.SecurityGroupRule[] => [{ id: id("sgr", end), protocol: "tcp", from: port, to: port, peer: { cidr: "10.0.0.0/8" } }];
  const parts = [
    smallVpc("1a", "10.40", "dev", "dev-1", 8080, fromVpcs("1a11", 8080)),
    smallVpc("1b", "10.50", "prod", "prod-1", 443, fromVpcs("1b11", 443)),
    smallVpc("1c", "10.60", "shared", "repo-1", 443, fromVpcs("1c11", 443)),
  ];
  const attachments = parts.map(({ vpcs: [vpc], subnets: [subnet] }, i): aws.TransitGatewayAttachment => ({
    ...named("tgw-attach", ["1a0", "1b0", "1c0"][i], `${aws.nameOf(vpc)}-attachment`), transitGatewayId: L.hub, vpcId: vpc.id, applianceMode: false, routeTableId: L.hubTable,
    interfaces: [{ subnetId: subnet.id, id: id("eni", ["1a2", "1b2", "1c2"][i]), privateIp: subnet.cidr.replace(/0\/24$/, "20") }],
  }));
  return {
    ...aws.emptyTopology(), vpcs: parts.flatMap((t) => t.vpcs), subnets: parts.flatMap((t) => t.subnets), securityGroups: parts.flatMap((t) => t.securityGroups),
    networkAcls: parts.flatMap((t) => t.networkAcls), instances: parts.flatMap((t) => t.instances),
    routeTables: parts.flatMap((t) => t.routeTables).map((r) => ({ ...r, routes: [{ destination: "10.0.0.0/8", target: { type: "transit-gateway", id: L.hub } }] })),
    transitGateways: [{ ...named("tgw", "a0", "hub"), associationDefaultRouteTableId: L.hubTable, propagationDefaultRouteTableId: L.hubTable }],
    transitGatewayAttachments: attachments,
    transitGatewayRouteTables: [{ ...named("tgw-rtb", "a0", "hub-routes"), transitGatewayId: L.hub, propagatingIds: attachments.map((a) => a.id), routes: [] }],
  };
}

/**
 * The same network, finished. "Each isolated VPC is associated with the isolated route table and propagated to the shared route table. Each shared services VPC is
 * associated with the shared route table and propagated to both route tables" (its example of isolated VPCs with a shared service, same page).
 */
export function tgwTemplate(): aws.AwsTopology {
  const t = tgwLab(), L = TGW_LAB_IDS;
  const isolated = id("tgw-rtb", "a1");
  return {
    ...t,
    transitGatewayAttachments: t.transitGatewayAttachments.map((a) => (a.vpcId === L.sharedVpc ? a : { ...a, routeTableId: isolated })),
    transitGatewayRouteTables: [...t.transitGatewayRouteTables, { ...named("tgw-rtb", "a1", "isolated"), transitGatewayId: L.hub, propagatingIds: t.transitGatewayAttachments.filter((a) => a.vpcId === L.sharedVpc).map((a) => a.id), routes: [] }],
  };
}

/** Ids and addresses in the lab "Inspect traffic between VPCs". Firewalls, their policies and rule groups have ids of another form. */
export const INSPECT_LAB_IDS = {
  hub: id("tgw", "4a0"), spokesTable: id("tgw-rtb", "4a1"), inspectionTable: id("tgw-rtb", "4a2"), inspectionAttachment: id("tgw-attach", "4c0"),
  appVpc: id("vpc", "4a0"), dataVpc: id("vpc", "4b0"), inspectionVpc: id("vpc", "4c0"), app: id("i", "4a1"), db: id("i", "4b1"), appIp: "10.110.1.10", dbIp: "10.120.1.10",
  firewall: "00000000-0000-0000-0000-0000000004c1", policy: "00000000-0000-0000-0000-0000000004c2", rules: "00000000-0000-0000-0000-0000000004c3",
  endpointA: id("vpce", "4c1"), endpointB: id("vpce", "4c2"),
};

/**
 * app-1 in zone a, db-1 in zone b, and an inspection VPC with a firewall in both zones, all on one transit gateway. "One subnet is ... dedicated to AWS Transit Gateway attachment and the other subnet is dedicated to the
 * firewall endpoint", and "the Transit Gateway subnets require a separate VPC route table to ensure the traffic is forwarded to firewall endpoint within the same Availability Zone":
 * https://docs.aws.amazon.com/whitepapers/latest/building-scalable-secure-multi-vpc-network-infrastructure/centralized-network-security-for-vpc-to-vpc-and-on-premises-to-vpc-traffic.html
 * The arguments are what the lab changes: the transit gateway route table that app and data use, appliance mode, and the firewall's rules.
 */
function throughInspection(spokes: Pick<aws.TransitGatewayRouteTable, "propagatingIds" | "routes">, applianceMode: boolean, more: aws.StatefulRule[]): aws.AwsTopology {
  const L = INSPECT_LAB_IDS;
  const fromVpcs = (end: string, port: number): aws.SecurityGroupRule => ({ id: id("sgr", end), protocol: "tcp", from: port, to: port, peer: { cidr: "10.0.0.0/8" } });
  const app = smallVpc("4a", "10.110", "app", "app-1", 8080, []);
  const dataA = smallVpc("4b", "10.120", "data", "db-1", 5432, [fromVpcs("4b11", 5432), fromVpcs("4b13", 22)]);
  const data: aws.AwsTopology = {
    ...dataA, subnets: dataA.subnets.map((s) => ({ ...s, ...named("subnet", "4b1", "data-b"), az: "eu-west-2b" })),
    instances: dataA.instances.map((i) => ({ ...i, listening: [{ protocol: "tcp", port: 5432 }, { protocol: "tcp", port: 22 }] })),
  };
  // Only what a new VPC comes with: nothing but the firewall belongs in here.
  const bare = smallVpc("4c", "10.100", "inspection", "none", 0, []);
  const toHub: aws.RouteTarget = { type: "transit-gateway", id: L.hub };
  const zones = ([["a", "0", L.endpointA], ["b", "16", L.endpointB]] as const).map(([zone, start, endpoint], i) => {
    const door: aws.RouteTable = { ...named("rtb", `4c${i + 1}`, `tgw-${zone}-routes`), vpcId: L.inspectionVpc, routes: [{ destination: everywhere, target: { type: "firewall-endpoint", id: endpoint } }] };
    const subnet = (end: string, name: string, third: number, routeTableId: string): aws.Subnet => ({ ...named("subnet", end, `${name}-${zone}`), vpcId: L.inspectionVpc, az: `eu-west-2${zone}`, cidr: `10.100.${third}.${start}/28`, routeTableId });
    return { door, endpoint, tgw: subnet(`4c${i + 1}`, "tgw", 0, door.id), firewall: subnet(`4c${i + 3}`, "firewall", 1, id("rtb", "4c3")) };
  });
  const back: aws.RouteTable = { ...named("rtb", "4c3", "firewall-routes"), vpcId: L.inspectionVpc, routes: [{ destination: everywhere, target: toHub }] };
  const address = (s: aws.Subnet, last: number) => s.cidr.replace(/\d+\/\d+$/, (x) => String(parseInt(x) + last));
  const attachment = (end: string, name: string, vpcId: string, table: string, subnets: aws.Subnet[]): aws.TransitGatewayAttachment => ({
    ...named("tgw-attach", end, `${name}-attachment`), transitGatewayId: L.hub, vpcId, applianceMode: vpcId === L.inspectionVpc && applianceMode, routeTableId: table,
    interfaces: subnets.map((s, i) => ({ subnetId: s.id, id: id("eni", `${end.slice(0, 2)}${i + 2}`), privateIp: address(s, s.cidr.endsWith("/28") ? 4 : 20) })),
  });
  return {
    ...aws.emptyTopology(), vpcs: [app, data, bare].flatMap((t) => t.vpcs), networkAcls: [app, data, bare].flatMap((t) => t.networkAcls), instances: [...app.instances, ...data.instances],
    securityGroups: [...app.securityGroups, ...data.securityGroups, ...bare.securityGroups.filter((g) => g.name === "default")],
    subnets: [...app.subnets, ...data.subnets, ...zones.flatMap((z) => [z.tgw, z.firewall])],
    routeTables: [...[app, data].flatMap((t) => t.routeTables).map((r) => ({ ...r, routes: [{ destination: "10.0.0.0/8", target: toHub }] })), ...bare.routeTables, ...zones.map((z) => z.door), back],
    // Without default association and propagation: a new VPC would otherwise join by itself, with a direct way to the others.
    transitGateways: [named("tgw", "4a0", "hub")],
    transitGatewayAttachments: [
      attachment("4a0", "app", L.appVpc, L.spokesTable, app.subnets), attachment("4b0", "data", L.dataVpc, L.spokesTable, data.subnets),
      attachment("4c0", "inspection", L.inspectionVpc, L.inspectionTable, zones.map((z) => z.tgw)),
    ],
    transitGatewayRouteTables: [
      { ...named("tgw-rtb", "4a1", "spokes"), transitGatewayId: L.hub, ...spokes },
      { ...named("tgw-rtb", "4a2", "after-inspection"), transitGatewayId: L.hub, propagatingIds: [id("tgw-attach", "4a0"), id("tgw-attach", "4b0")], routes: [] },
    ],
    networkFirewalls: [{
      id: L.firewall, tags: [], name: "between-vpcs", vpcId: L.inspectionVpc, policyId: L.policy, deleteProtection: true, subnetChangeProtection: true, policyChangeProtection: true,
      interfaces: zones.map((z, i) => ({ subnetId: z.firewall.id, id: id("eni", `4c${i + 4}`), privateIp: address(z.firewall, 4), endpointId: z.endpoint })),
    }],
    firewallPolicies: [{ id: L.policy, tags: [], name: "between-vpcs-policy", ruleOrder: "DEFAULT_ACTION_ORDER", statelessDefaultAction: "forward", statelessGroups: [], statefulGroups: [{ id: L.rules, priority: 1 }] }],
    firewallRuleGroups: [{
      id: L.rules, tags: [], name: "app-to-data", type: "STATEFUL", ruleOrder: "DEFAULT_ACTION_ORDER", capacity: 100,
      rules: [{ sid: 1, action: "PASS", protocol: "TCP", source: "10.110.0.0/16", sourcePort: "ANY", direction: "FORWARD", destination: "10.120.0.0/16", destinationPort: "5432" }, ...more],
    }],
  };
}

/** The firewall is ready, and nothing goes through it: app and data propagate to the table they both use, so each has a direct way to the other. */
export const inspectLab = () => throughInspection({ propagatingIds: [id("tgw-attach", "4a0"), id("tgw-attach", "4b0")], routes: [] }, false, []);

/**
 * The same network, finished. The table of app and data "sends all the traffic (0.0.0.0/0) to the Inspection VPC" (https://docs.aws.amazon.com/reference-architecture-diagrams/latest/network-firewall-inspection-models/nwfw-combined.html),
 * and "you must enable appliance mode on the transit gateway VPC attachment for any VPC where Network Firewall endpoints reside" (https://docs.aws.amazon.com/network-firewall/latest/developerguide/vpc-config-tgw-multi-az.html).
 */
export const inspectTemplate = () => throughInspection({ propagatingIds: [], routes: [{ destination: everywhere, attachmentId: INSPECT_LAB_IDS.inspectionAttachment }] }, true, [
  { sid: 2, action: "DROP", protocol: "TCP", source: "10.110.0.0/16", sourcePort: "ANY", direction: "FORWARD", destination: "10.120.0.0/16", destinationPort: "22" },
]);

/** Ids and addresses in the lab "The branch can't reach the VPC". The two hosts are on premises, so their ids are PacketWalk's own. */
export const VPN_LAB_IDS = {
  vpc: id("vpc", "5a0"), subnet: id("subnet", "5a1"), mainTable: id("rtb", "5a0"), privateTable: id("rtb", "5a1"), vgw: id("vgw", "5a0"), cgw: id("cgw", "5a0"), vpn: id("vpn", "5a0"),
  orders: id("i", "5a1"), office: id("host", "5a1"), till: id("host", "5a2"), ordersIp: "10.130.1.10", officeIp: "192.168.10.20", tillIp: "192.168.20.20",
};

/**
 * A VPC and a branch with two networks, joined by a VPN connection with static routing. Everything on the way in is right: both tunnels are up, the branch's device knows the VPC and the security group lets the branch in.
 * orders-1's subnet is associated with a route table of its own, not with the main one, "explicitly associate each new subnet that you create with one of the custom route tables you've created":
 * https://docs.aws.amazon.com/vpc/latest/userguide/subnet-route-tables.html
 * The arguments are what the lab changes: the route tables with route propagation, and the connection's static IP prefixes.
 */
function branchOverVpn(propagatingTables: string[], staticRoutes: string[]): aws.AwsTopology {
  const L = VPN_LAB_IDS;
  const t = smallVpc("5a", "10.130", "orders", "orders-1", 443, [{ id: id("sgr", "5a11"), protocol: "tcp", from: 443, to: 443, peer: { cidr: "192.168.0.0/16" } }]);
  const table = (end: string, name: string): aws.RouteTable => ({ ...named("rtb", end, name), vpcId: L.vpc, routes: [], ...(propagatingTables.includes(id("rtb", end)) ? { propagatingVgwIds: [L.vgw] } : {}) });
  return {
    ...t, routeTables: [table("5a0", "orders-main"), table("5a1", "orders-private")], subnets: t.subnets.map((s) => ({ ...s, routeTableId: L.privateTable })),
    vpnGateways: [{ ...named("vgw", "5a0", "orders-vgw"), amazonSideAsn: aws.DEFAULT_AMAZON_ASN, vpcId: L.vpc }],
    customerGateways: [{
      ...named("cgw", "5a0", "branch"), ipAddress: "198.51.100.77", bgpAsn: aws.DEFAULT_CUSTOMER_ASN,
      site: { cidrs: ["192.168.10.0/24", "192.168.20.0/24"], hosts: [{ id: L.office, name: "office-1", ip: L.officeIp, listening: [] }, { id: L.till, name: "till-1", ip: L.tillIp, listening: [] }] },
    }],
    vpnConnections: [{
      ...named("vpn", "5a0", "to-branch"), customerGatewayId: L.cgw, vpnGatewayId: L.vgw, staticRoutesOnly: true, staticRoutes, deviceRoutes: ["10.130.0.0/16"],
      tunnels: [{ outsideIp: "203.0.113.30", insideCidr: "169.254.10.0/30", up: true }, { outsideIp: "203.0.113.31", insideCidr: "169.254.10.4/30", up: true }],
    }],
  };
}

/** Route propagation is on in the main route table, which orders-1's subnet doesn't use, and the connection has one of the branch's two blocks. */
export const vpnLab = () => branchOverVpn([VPN_LAB_IDS.mainTable], ["192.168.10.0/24"]);

/** The same network, finished: "Select the route table that's associated with the subnet", and "specify each IP prefix for the private network of your VPN connection" (https://docs.aws.amazon.com/vpn/latest/s2svpn/SetUpVPNConnections.html). */
export const vpnTemplate = () => branchOverVpn([VPN_LAB_IDS.mainTable, VPN_LAB_IDS.privateTable], ["192.168.10.0/24", "192.168.20.0/24"]);

/** Ids and addresses in the gallery network "Direct Connect with a VPN as backup". */
export const DX_IDS = {
  vpc: id("vpc", "6a0"), table: id("rtb", "6a0"), vgw: id("vgw", "6a0"), cgw: id("cgw", "6a0"), vpn: id("vpn", "6a0"), line: "dxcon-pwalk001", vif: "dxvif-pwalk001", gateway: "6a000000-0000-4000-8000-000000000001",
  orders: id("i", "6a1"), files: id("host", "6a1"), ordersIp: "10.140.1.10", filesIp: "192.168.1.20",
};

/**
 * A VPC and a data centre with two ways between them. The router advertises the same prefix over both, and the virtual private gateway puts "BGP propagated routes from an Direct Connect connection" before those from a VPN connection:
 * https://docs.aws.amazon.com/vpn/latest/s2svpn/vpn-route-priority.html
 */
export function dxTemplate(): aws.AwsTopology {
  const L = DX_IDS;
  const t = smallVpc("6a", "10.140", "orders", "orders-1", 443, [{ id: id("sgr", "6a11"), protocol: "tcp", from: 443, to: 443, peer: { cidr: "192.168.0.0/16" } }]);
  return {
    ...t, routeTables: t.routeTables.map((r) => ({ ...r, propagatingVgwIds: [L.vgw] })),
    vpnGateways: [{ ...named("vgw", "6a0", "orders-vgw"), amazonSideAsn: aws.DEFAULT_AMAZON_ASN, vpcId: L.vpc }],
    customerGateways: [{ ...named("cgw", "6a0", "data-centre"), ipAddress: "198.51.100.77", bgpAsn: aws.DEFAULT_CUSTOMER_ASN, site: { cidrs: ["192.168.0.0/16"], hosts: [{ id: L.files, name: "files-1", ip: L.filesIp, listening: [{ protocol: "tcp", port: 445 }] }] } }],
    vpnConnections: [{
      ...named("vpn", "6a0", "backup"), customerGatewayId: L.cgw, vpnGatewayId: L.vgw, staticRoutesOnly: false, staticRoutes: [], deviceRoutes: [],
      tunnels: [{ outsideIp: "203.0.113.30", insideCidr: "169.254.10.0/30", up: true }, { outsideIp: "203.0.113.31", insideCidr: "169.254.10.4/30", up: true }],
    }],
    dxConnections: [{ id: L.line, tags: [], name: "london-1", location: aws.DX_LOCATION, bandwidth: "1Gbps", linkUp: true }],
    dxGateways: [{ id: L.gateway, tags: [], name: "to-vpcs", amazonSideAsn: aws.DEFAULT_AMAZON_ASN, associations: [{ vpnGatewayId: L.vgw, allowedPrefixes: ["10.140.0.0/16"] }] }],
    virtualInterfaces: [{ id: L.vif, tags: [], name: "data-centre", connectionId: L.line, vlan: 101, bgpAsn: aws.DEFAULT_CUSTOMER_ASN, dxGatewayId: L.gateway, amazonAddress: "169.254.100.1/29", customerAddress: "169.254.100.2/29", customerGatewayId: L.cgw, bgpUp: true }],
  };
}

/** Ids and addresses in the gallery network "Direct Connect to many VPCs". Everything else has the ids of the two VPCs, 7a and 7b. */
export const DX_TGW_IDS = {
  hub: id("tgw", "7a0"), table: id("tgw-rtb", "7a0"), onPremises: id("tgw-rtb", "7a1"), dxAttachment: id("tgw-attach", "7c0"), cgw: id("cgw", "7a0"), line: "dxcon-pwalk002", vif: "dxvif-pwalk002", gateway: "7a000000-0000-4000-8000-000000000001",
  orders: id("i", "7a1"), stock: id("i", "7b1"), files: id("host", "7a1"), ordersIp: "10.150.1.10", stockIp: "10.160.1.10", filesIp: "192.168.1.20",
};

/**
 * Two VPCs on one transit gateway, and a data centre that reaches both over one transit virtual interface. The Direct Connect gateway has an ASN of its own, because the transit gateway's "must be different"
 * (https://docs.aws.amazon.com/directconnect/latest/UserGuide/create-transit-vif-for-gateway.html), and one wide allowed prefix for both VPCs, as in the example at the end of
 * https://docs.aws.amazon.com/directconnect/latest/UserGuide/allowed-to-prefixes.html. What comes from on premises has a route table of its own.
 */
export function dxTransitTemplate(): aws.AwsTopology {
  const L = DX_TGW_IDS;
  const place = (n: string, net: string, name: string) => smallVpc(n, net, name, `${name}-1`, 443, [{ id: id("sgr", `${n}11`), protocol: "tcp", from: 443, to: 443, peer: { cidr: "192.168.0.0/16" } }]);
  const [a, b] = [place("7a", "10.150", "orders"), place("7b", "10.160", "stock")];
  const attach = (n: string, net: string, name: string, t: aws.AwsTopology): aws.TransitGatewayAttachment => ({ ...named("tgw-attach", `${n}0`, `${name}-attachment`), transitGatewayId: L.hub, vpcId: t.vpcs[0].id, applianceMode: false, routeTableId: L.table, interfaces: [{ subnetId: t.subnets[0].id, id: id("eni", `${n}2`), privateIp: `${net}.1.20` }] });
  const vpcs = [attach("7a", "10.150", "orders", a), attach("7b", "10.160", "stock", b)];
  return {
    ...a, vpcs: [...a.vpcs, ...b.vpcs], networkAcls: [...a.networkAcls, ...b.networkAcls], subnets: [...a.subnets, ...b.subnets], securityGroups: [...a.securityGroups, ...b.securityGroups], instances: [...a.instances, ...b.instances],
    routeTables: [...a.routeTables, ...b.routeTables].map((r) => ({ ...r, routes: [{ destination: "192.168.0.0/16", target: { type: "transit-gateway", id: L.hub } }] })),
    transitGateways: [named("tgw", "7a0", "hub")], transitGatewayAttachments: vpcs,
    transitGatewayDxAttachments: [{ ...named("tgw-attach", "7c0", "data-centre"), transitGatewayId: L.hub, dxGatewayId: L.gateway, allowedPrefixes: ["10.0.0.0/8"], routeTableId: L.onPremises }],
    transitGatewayRouteTables: [
      { ...named("tgw-rtb", "7a0", "vpcs"), transitGatewayId: L.hub, propagatingIds: [L.dxAttachment], routes: [] },
      { ...named("tgw-rtb", "7a1", "on-premises"), transitGatewayId: L.hub, propagatingIds: vpcs.map((x) => x.id), routes: [] },
    ],
    customerGateways: [{ ...named("cgw", "7a0", "data-centre"), ipAddress: "198.51.100.77", bgpAsn: aws.DEFAULT_CUSTOMER_ASN, site: { cidrs: ["192.168.0.0/16"], hosts: [{ id: L.files, name: "files-1", ip: L.filesIp, listening: [{ protocol: "tcp", port: 445 }] }] } }],
    dxConnections: [{ id: L.line, tags: [], name: "london-1", location: aws.DX_LOCATION, bandwidth: "1Gbps", linkUp: true }],
    dxGateways: [{ id: L.gateway, tags: [], name: "to-hub", amazonSideAsn: 64513, associations: [] }],
    virtualInterfaces: [{ id: L.vif, tags: [], type: "transit", name: "data-centre", connectionId: L.line, vlan: 101, bgpAsn: aws.DEFAULT_CUSTOMER_ASN, dxGatewayId: L.gateway, amazonAddress: "169.254.100.1/29", customerAddress: "169.254.100.2/29", customerGatewayId: L.cgw, bgpUp: true }],
  };
}

/** Ids and addresses in the landing zone, and in the lab "An SCP blocks the new VPC". The accounts' networks are 8a (production), 8b (test) and 8e (the way out). */
export const LANDING_ZONE_IDS = {
  root: "r-lz01", security: "ou-lz01-security1", infrastructure: "ou-lz01-infra001", workloads: "ou-lz01-workload", prod: "ou-lz01-prod0001", test: "ou-lz01-test0001", sandbox: "ou-lz01-sandbox1", suspended: "ou-lz01-suspend1",
  logArchive: "111111111111", securityTooling: "222222222222", network: "333333333333", shopProd: "444444444444", shopTest: "555555555555", sandboxAccount: "666666666666",
  stay: "p-stay0001", central: "p-central1", noWayIn: "p-sandbox1", nothing: "p-suspend1",
  sam: "AIDALANDINGZONESAM234", networkAdmin: "AROALANDINGZONENET234", shopProdAdmin: "AROALANDINGZONEPRD234",
  hub: id("tgw", "8e0"), egressVpc: id("vpc", "8e0"), prodVpc: id("vpc", "8a0"), testVpc: id("vpc", "8b0"), shop: id("i", "8a1"), shopTestServer: id("i", "8b1"), shopIp: "10.10.1.10", shopTestIp: "10.20.1.10",
};

/** The same network in a member account: see `ownerId`. */
function ownedBy(account: string, t: aws.AwsTopology): aws.AwsTopology {
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Array.isArray(v) ? v.map((r) => ({ ...r, ownerId: account })) : v])) as unknown as aws.AwsTopology;
}

/**
 * An organization as AWS recommends to begin one, with a network account that the workloads share. Accounts and OUs: https://docs.aws.amazon.com/whitepapers/latest/organizing-your-aws-environment/recommended-ous-and-accounts.html,
 * foundational-ous.html ("Log Archive", "Security Tooling (Audit)", "Create an AWS Transit Gateway resource in the networking account and share it across the accounts [...] using AWS Resource Access Manager") and application-ous.html (Prod and Test).
 * The way out: "you create a separate egress VPC in the network services account, deploy NAT gateways in the egress VPC, and route all egress traffic from the spoke VPCs to the NAT gateways", with a static route to it and a blackhole
 * route that keeps the workloads apart: https://docs.aws.amazon.com/whitepapers/latest/building-scalable-secure-multi-vpc-network-infrastructure/using-nat-gateway-for-centralized-egress.html. One zone here, where AWS advises a NAT gateway in each.
 * `centralAt` is what the lab changes: where the policy is attached that keeps the networks with one role.
 */
function landingZone(centralAt: string): aws.AwsTopology {
  const L = LANDING_ZONE_IDS, hubTable = id("tgw-rtb", "8e1"), backTable = id("tgw-rtb", "8e2");
  const toHub = (destination: string): aws.Route => ({ destination, target: { type: "transit-gateway", id: L.hub } });
  const workload = (n: string, net: string, name: string, server: string, account: string) => {
    const t = smallVpc(n, net, name, server, 443, [{ id: id("sgr", `${n}11`), protocol: "tcp", from: 443, to: 443, peer: { cidr: "10.0.0.0/8" } }]);
    const attachment: aws.TransitGatewayAttachment = { ...named("tgw-attach", `${n}0`, `${name}-attachment`), accepterTags: [{ key: "Name", value: name }], transitGatewayId: L.hub, vpcId: t.vpcs[0].id, applianceMode: false, routeTableId: hubTable, accepterOwnerId: L.network, interfaces: [{ subnetId: t.subnets[0].id, id: id("eni", `${n}2`), privateIp: `${net}.1.20` }] };
    return ownedBy(account, { ...t, routeTables: t.routeTables.map((r) => ({ ...r, routes: [toHub(everywhere)] })), transitGatewayAttachments: [attachment] });
  };
  const prod = workload("8a", "10.10", "shop-prod", "shop-1", L.shopProd), test = workload("8b", "10.20", "shop-test", "shop-test-1", L.shopTest);
  const door = withNat("8e", "10.0", publicAndPrivate("8e", "10.0", { vpc: "egress", server: "none" }));
  const out = ownedBy(L.network, {
    ...door, instances: [], securityGroups: door.securityGroups.filter((g) => g.name === "default"),
    subnets: door.subnets.map((s, i) => (i ? { ...s, ...named("subnet", "8e2", "tgw-a") } : s)),
    routeTables: door.routeTables.map((r) => (r.id === id("rtb", "8e1") ? { ...r, routes: [...r.routes, toHub("10.0.0.0/8")] } : r.id === id("rtb", "8e2") ? { ...r, ...named("rtb", "8e2", "tgw-routes") } : r)),
    transitGateways: [named("tgw", "8e0", "core")],
    transitGatewayAttachments: [{ ...named("tgw-attach", "8e0", "egress"), transitGatewayId: L.hub, vpcId: L.egressVpc, applianceMode: false, routeTableId: backTable, interfaces: [{ subnetId: id("subnet", "8e2"), id: id("eni", "8e4"), privateIp: "10.0.1.20" }] }],
    transitGatewayRouteTables: [
      { ...named("tgw-rtb", "8e1", "workloads"), transitGatewayId: L.hub, propagatingIds: [], routes: [{ destination: everywhere, attachmentId: id("tgw-attach", "8e0") }, { destination: "10.0.0.0/8" }] },
      { ...named("tgw-rtb", "8e2", "egress"), transitGatewayId: L.hub, propagatingIds: [id("tgw-attach", "8a0"), id("tgw-attach", "8b0")], routes: [] },
    ],
    resourceShares: [{ id: "8e000000-0000-4000-8000-000000000001", tags: [], name: "core network", transitGatewayIds: [L.hub], principals: [L.workloads] }],
  });
  const units = ([[L.security, "Security"], [L.infrastructure, "Infrastructure"], [L.workloads, "Workloads"], [L.prod, "Prod", L.workloads], [L.test, "Test", L.workloads], [L.sandbox, "Sandbox"], [L.suspended, "Suspended"]] as const).map(([unit, name, parentId = L.root]) => ({ id: unit, name, parentId }));
  const accounts = ([[aws.ACCOUNT_ID, "management", L.root], [L.logArchive, "log-archive", L.security], [L.securityTooling, "security-tooling", L.security], [L.network, "network", L.infrastructure], [L.shopProd, "shop-prod", L.prod], [L.shopTest, "shop-test", L.test], [L.sandboxAccount, "sandbox-01", L.sandbox]] as const)
    .map(([account, name, parentId]) => ({ id: account, name, email: `${name}@example.com`, parentId }));
  const admin = "arn:aws:iam::aws:policy/AdministratorAccess", trustPolicy = aws.accountTrustPolicy();
  // The unique ids of roles nobody links to are their account's number, in letters.
  const unique = (account: string, last: string) => `AROA${account.replace(/\d/g, (d) => "ABCDEFGHIJ"[Number(d)])}${last}2345`.slice(0, 21);
  const roles: aws.IamRole[] = [
    ...accounts.slice(1).map((a) => ({ id: a.id === L.network ? L.networkAdmin : a.id === L.shopProd ? L.shopProdAdmin : unique(a.id, "A"), tags: [], ownerId: a.id, name: aws.MEMBER_ROLE, trustPolicy, policyArns: [admin] })),
    ...[L.shopProd, L.shopTest].map((ownerId) => ({ id: unique(ownerId, "N"), tags: [], ownerId, name: NETWORK_ROLE, description: "The platform team builds a workload's network with it", trustPolicy, policyArns: ["arn:aws:iam::aws:policy/job-function/NetworkAdministrator"] })),
  ];
  const parts = [out, prod, test], lists = Object.keys(aws.emptyTopology()).filter((k) => Array.isArray(aws.emptyTopology()[k as keyof aws.AwsTopology]));
  const joined = Object.fromEntries(lists.map((k) => [k, parts.flatMap((t) => t[k as keyof aws.AwsTopology] as unknown as aws.Resource[])]));
  return {
    ...aws.emptyTopology(), ...joined, iamRoles: roles, iamUsers: [{ id: L.sam, tags: [], name: "sam", policyArns: [admin] }], signedInAs: L.sam,
    organization: {
      id: "o-landingzone1", rootId: L.root, scpsEnabled: true, ramSharing: true, units, accounts,
      policies: [
        { id: L.stay, name: "stay-in-organization", description: "Accounts can't leave the organization or close themselves", document: STAY_IN_ORGANIZATION },
        { id: L.central, name: "central-network", description: `Networks are built with the role ${NETWORK_ROLE} only`, document: CENTRAL_NETWORK },
        { id: L.noWayIn, name: "no-way-in", description: "Sandboxes don't connect to other networks", document: NO_WAY_IN },
        { id: L.nothing, name: "nothing-at-all", description: "For closed accounts, until they're gone", document: NOTHING_AT_ALL },
      ],
      attachments: [
        ...[L.root, ...units.map((u) => u.id), ...accounts.map((a) => a.id)].map((targetId) => ({ policyId: aws.FULL_AWS_ACCESS.id, targetId })),
        { policyId: L.stay, targetId: L.root }, { policyId: L.central, targetId: centralAt }, { policyId: L.noWayIn, targetId: L.sandbox }, { policyId: L.nothing, targetId: L.suspended },
      ],
    },
  };
}

/** The policy is attached to the root, so it also stops the account whose job it is to build networks. */
export const scpLab = () => landingZone(LANDING_ZONE_IDS.root);
export const landingZoneTemplate = () => landingZone(LANDING_ZONE_IDS.workloads);

// ---- A stack that needs more room

/** Two subnets fill the whole VPC. The parameter is how someone thinks the VPC can grow. */
const ORDERS_STACK = `AWSTemplateFormatVersion: "2010-09-09"
Description: The network of the orders service
Parameters:
  VpcCidr:
    Type: String
    Default: 10.50.0.0/24
    Description: The addresses of the VPC
Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: !Ref VpcCidr
      Tags:
        - { Key: Name, Value: orders }
  AppSubnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      AvailabilityZone: eu-west-2a
      CidrBlock: 10.50.0.0/25
      Tags:
        - { Key: Name, Value: orders-app }
  DataSubnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      AvailabilityZone: eu-west-2b
      CidrBlock: 10.50.0.128/25
      Tags:
        - { Key: Name, Value: orders-data }
  AppGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupName: orders-app
      GroupDescription: HTTPS from our own networks
      VpcId: !Ref Vpc
      SecurityGroupIngress:
        - { IpProtocol: tcp, FromPort: 443, ToPort: 443, CidrIp: 10.0.0.0/8 }
  AppServer:
    Type: AWS::EC2::Instance
    Properties:
      ImageId: "{{resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64}}"
      InstanceType: t3.micro
      SubnetId: !Ref AppSubnet
      SecurityGroupIds: [!Ref AppGroup]
      Tags:
        - { Key: Name, Value: orders-1 }
  DataGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupName: orders-data
      GroupDescription: PostgreSQL from orders-app
      VpcId: !Ref Vpc
      SecurityGroupIngress:
        - { IpProtocol: tcp, FromPort: 5432, ToPort: 5432, SourceSecurityGroupId: !Ref AppGroup }
  DataServer:
    Type: AWS::EC2::Instance
    Properties:
      ImageId: "{{resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64}}"
      InstanceType: t3.micro
      SubnetId: !Ref DataSubnet
      PrivateIpAddress: 10.50.0.140
      SecurityGroupIds: [!Ref DataGroup]
      Tags:
        - { Key: Name, Value: orders-db-1 }
`;
/** What the lab asks for: a second block, and a subnet in it. */
export const MORE_ROOM = [
  "MoreRoom: { Type: AWS::EC2::VPCCidrBlock, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.50.1.0/24 } }",
  "BatchSubnet: { Type: AWS::EC2::Subnet, DependsOn: MoreRoom, Properties: { VpcId: !Ref Vpc, AvailabilityZone: eu-west-2a, CidrBlock: 10.50.1.0/25 } }",
] as const;
export const ORDERS_WITH_ROOM = `${ORDERS_STACK}${MORE_ROOM.map((x) => `  ${x}\n`).join("")}`;

/** A stack makes up the ids of its resources. With the same luck each time they're the same ones, so links and saves keep working. */
function sameIds<T>(make: () => T): T {
  const real = Math.random;
  let seed = 20261230;
  // The generator called mulberry32.
  Math.random = () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
  try { return make(); } finally { Math.random = real; }
}
const done = (r: aws.Result): aws.AwsTopology => { if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); return r.topology; };

/** The stack `orders`, a rule that somebody added by hand, and a change set that makes room by replacing the VPC. */
export const changeSetLab = (): aws.AwsTopology => sameIds(() => {
  let t = done(aws.createStack(aws.emptyTopology(), { name: "orders", template: ORDERS_STACK }));
  t = { ...t, instances: t.instances.map((i) => ({ ...i, listening: [{ protocol: "tcp" as const, port: aws.nameOf(i) === "orders-1" ? 443 : 5432 }] })) };
  const stack = t.stacks[0].id, group = t.securityGroups.find((g) => g.name === "orders-app")!.id;
  t = done(aws.addSecurityGroupRule(t, group, "inbound", { protocol: "tcp", from: 22, to: 22, peer: { cidr: "0.0.0.0/0" }, description: "temporary" }));
  return done(aws.createChangeSet(t, stack, { name: "make-room", description: "A bigger VPC, for the batch jobs", template: `${ORDERS_STACK}  ${MORE_ROOM[1].replace("DependsOn: MoreRoom, ", "")}\n`, parameters: { VpcCidr: "10.50.0.0/16" } }));
});
/** The same stack with a second block, and without the rule. */
export const changeSetTemplate = (): aws.AwsTopology => sameIds(() => {
  let t = changeSetLab();
  const stack = t.stacks[0].id, group = t.securityGroups.find((g) => g.name === "orders-app")!;
  t = done(aws.updateStack(t, stack, { template: ORDERS_WITH_ROOM }));
  t = done(aws.deleteSecurityGroupRule(t, group.id, "inbound", group.inbound.find((r) => r.from === 22)!.id));
  return done(aws.detectDrift(t, stack));
});
export const CHANGE_SET_LAB_IDS = (() => {
  const t = changeSetLab(), of = (name: string) => t.stacks[0].resources.find((r) => r.logicalId === name)!.id!;
  return { stack: t.stacks[0].id, vpc: of("Vpc"), app: of("AppSubnet"), group: of("AppGroup"), server: of("AppServer"), dbIp: "10.50.0.140" };
})();

const SHOP_TEMPLATE = `AWSTemplateFormatVersion: "2010-09-09"
Description: The shop's network
Parameters:
  VpcCidr: { Type: String, Default: 10.60.0.0/16 }
  AppCidr: { Type: String, Default: 10.60.1.0/24 }
Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: !Ref VpcCidr
      Tags:
        - { Key: Name, Value: shop }
  AppSubnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      CidrBlock: !Ref AppCidr
      AvailabilityZone: eu-west-2a
      Tags:
        - { Key: Name, Value: shop-app }
  AppGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: HTTPS from inside the VPC
      VpcId: !Ref Vpc
      SecurityGroupIngress:
        - { IpProtocol: tcp, FromPort: 443, ToPort: 443, CidrIp: !Ref VpcCidr }
`;
const DATA_SUBNET = `  DataSubnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      CidrBlock: 10.60.2.0/24
      AvailabilityZone: eu-west-2b
      Tags:
        - { Key: Name, Value: shop-data }
`;
/**
 * A pipeline that deployed the shop's network once, and has a second commit waiting for its approval. dana may only change the repository, and omar only answer the approval:
 * the resource of codepipeline:PutApprovalResult is one action, as on https://docs.aws.amazon.com/codepipeline/latest/userguide/approvals-iam-permissions.html
 */
export const pipelineTemplate = (): aws.AwsTopology => sameIds(() => {
  const policy = (Action: string, Resource: string) => JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action, Resource }] }, null, 2), account = `eu-west-2:${aws.ACCOUNT_ID}`;
  let t = done(aws.createRole(aws.emptyTopology(), {
    name: "shop-cloudformation", description: "What CloudFormation may do for the pipeline", policyArns: ["arn:aws:iam::aws:policy/AmazonVPCFullAccess"],
    trustPolicy: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: aws.CLOUDFORMATION }, Action: "sts:AssumeRole" }] }, null, 2),
  }));
  t = done(aws.createPolicy(t, { name: "shop-developer", document: policy("codecommit:*", `arn:aws:codecommit:${account}:shop-network`) }));
  t = done(aws.createPolicy(t, { name: "shop-approver", document: policy("codepipeline:PutApprovalResult", `arn:aws:codepipeline:${account}:shop-network/Deploy/ApproveChangeSet`) }));
  t = done(aws.createUser(t, { name: "dana", policyArns: [aws.policyArn("shop-developer")] }));
  t = done(aws.createUser(t, { name: "omar", policyArns: [aws.policyArn("shop-approver")] }));
  t = done(aws.createRepository(t, { name: "shop-network", description: "The shop's network, as a CloudFormation template" }));
  const repository = t.repositories[0].id, commit = (path: string, content: string, message: string) => { t = done(aws.putFile(t, repository, { path, content, message, author: "dana" })); };
  commit("prod.json", `${JSON.stringify({ Parameters: { VpcCidr: "10.60.0.0/16", AppCidr: "10.60.1.0/24" } }, null, 2)}\n`, "Parameters for production");
  commit("template.yaml", SHOP_TEMPLATE, "The shop's network");
  t = done(aws.createPipeline(t, { name: "shop-network", stages: aws.standardStages({ repositoryName: "shop-network", stackName: "shop", templatePath: "template.yaml", configurationPath: "prod.json", roleArn: aws.roleArn("shop-cloudformation"), approval: { comments: "Look for replacements in the change set." } }) }));
  const [p] = t.pipelines, [e] = p.executions;
  t = done(aws.answerApproval(t, p.id, { executionId: e.id, stage: "Deploy", action: "ApproveChangeSet", token: e.stages[1].actions[1].token!, result: "Approved", summary: "First deployment" }));
  commit("template.yaml", SHOP_TEMPLATE + DATA_SUBNET, "A subnet for the database");
  return t;
});
