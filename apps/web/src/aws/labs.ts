// The AWS labs: their steps, and what ticks each one. No React here, so the engine's tests can play them.
import { aws, cidrContains } from "@packetwalk/engine";
import type { LabStepText, LabText } from "../shared/labSteps";
import { awsHref } from "../shared/nav";
import { ACL_LAB_IDS as ACL, aclLab, ALB_LAB_IDS as ALB, albLab, CHANGE_SET_LAB_IDS as CS, changeSetLab, MORE_ROOM, INSPECT_LAB_IDS as FW, inspectLab, LANDING_ZONE_IDS as LZ, scpLab, NAT_LAB_IDS as NAT, natLab, PEERING_LAB_IDS as PCX, peeringLab, RESOLVER_LAB_IDS as RES, resolverLab, S3_LAB_IDS as S3, s3Lab, TGW_LAB_IDS as TGW, tgwLab, VPN_LAB_IDS as VPN, vpnLab } from "./templates";

export interface AwsLabContext {
  t: aws.AwsTopology;
  /** Pages opened and tests run since the lab started: routes without `aws/`, and the marks in lastTest.ts and `aws.analysisMarks`. */
  visited: string[];
}
export interface AwsLabStep extends LabStepText { done: (c: AwsLabContext) => boolean }
export interface AwsLab extends LabText<AwsLabStep> { template: () => aws.AwsTopology }

const CHECK_URL = `https://${aws.CHECK_IP}`;
const CHECK_ADDRESS = aws.INTERNET_HOSTS[aws.CHECK_IP];

/** The public addresses of the NAT gateways that have a way out to the internet. */
const natAddresses = (t: aws.AwsTopology): string[] => t.natGateways.filter((n) => aws.natWayOut(t, n))
  .flatMap((n) => (n.availabilityMode === "zonal" ? [aws.natElasticIp(t, n)?.publicIp ?? ""] : aws.coveredZones(t, n).map((z) => z.publicIp))).filter(Boolean);

/** Internet traffic from app-1's subnet goes to a NAT gateway that works. */
function routedToNat(t: aws.AwsTopology): boolean {
  const subnet = t.subnets.find((s) => s.id === NAT.privateSubnet);
  const effective = subnet && aws.effectiveRoutes(t, subnet);
  const target = effective && aws.matchRoute(effective.routes, CHECK_ADDRESS)?.target;
  return target?.type === "nat-gateway" && t.natGateways.some((n) => n.id === target.id && !!aws.natWayOut(t, n));
}

/*
 * What the steps say comes from these pages in https://docs.aws.amazon.com/vpc/latest/userguide/:
 * nat-gateway-scenarios.html (the two route tables, and testing with a tool that shows the source address, which "should be the Elastic IP address of the
 * NAT gateway"), vpc-nat-gateway.html (in a public subnet, with an Elastic IP address; "can't receive unsolicited inbound connections") and
 * configure-subnets.html (public and private). The code in the last step: https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html
 */
export const NAT_LAB: AwsLab = {
  id: "aws-private-subnet-internet",
  title: "Give a private subnet internet access",
  goal: "app-1 (10.0.1.10) sits in the private subnet private-a and can't download updates. Give it a way out to the internet without giving it a public address, and check that nothing on the internet can start a connection to it.",
  hint: `web-1 gets out through the internet gateway because it has a public address. An instance without one needs something in a public subnet to stand in for it, and a route that leads there. curl ${CHECK_URL} shows the address you leave from.`,
  doneText: "app-1 reaches the internet from the NAT gateway's public address, and the internet can't reach app-1. The private subnet is still private: its default route goes to a NAT gateway, not to the internet gateway.",
  template: natLab,
  steps: [
    {
      id: "see-failure", title: "See app-1 fail to get out",
      todo: `Open app-1's Terminal and run curl ${CHECK_URL}.`,
      why: "Start from evidence. The explanation under the timeout says there's no route to the address: the packet is dropped before it leaves the subnet.",
      link: awsHref("instances", NAT.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => c.visited.includes(`test:${NAT.app}:${CHECK_ADDRESS}`),
    },
    {
      id: "read-routes", title: "Read the private subnet's routes",
      todo: "Open the Routes tab of private-routes, the route table private-a uses. Type 198.51.100.20 in the box under the table to see which route it would take.",
      why: "The only route is the local one, which covers the VPC's own addresses. The public subnet's table also has 0.0.0.0/0 to the internet gateway, and that route is what makes a subnet public.",
      link: awsHref("routetables", NAT.privateTable, "routes"), linkLabel: "Open private-routes",
      done: (c) => c.visited.includes(`routetables/${NAT.privateTable}/routes`),
    },
    {
      id: "create-nat", title: "Create a NAT gateway in the public subnet",
      todo: "Create a zonal NAT gateway in public-a. It needs an Elastic IP address: use Allocate Elastic IP in the form.",
      why: "The NAT gateway needs the internet itself, so it goes in the public subnet, not beside app-1. One in a private subnet shows as available and still can't reach anything.",
      link: awsHref("natgateways"), linkLabel: "Open NAT gateways",
      done: (c) => natAddresses(c.t).length > 0,
    },
    {
      id: "add-route", title: "Send the private subnet's internet traffic to it",
      todo: "In private-routes, add a route for 0.0.0.0/0 with the NAT gateway as its target. Don't pick the internet gateway.",
      why: "A NAT gateway does nothing until a route leads to it. With the internet gateway as the target app-1 would still fail: it has no public address, so the gateway couldn't translate its traffic.",
      link: awsHref("routetables", NAT.privateTable, "routes"), linkLabel: "Open private-routes",
      done: (c) => routedToNat(c.t),
    },
    {
      id: "prove-it", title: "Check the address app-1 leaves from",
      todo: `Run curl ${CHECK_URL} on app-1 again.`,
      why: "The answer is the NAT gateway's Elastic IP address. Everything that uses this NAT gateway shows that address, so it's the one to give a partner who only lets known addresses in.",
      link: awsHref("instances", NAT.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => natAddresses(c.t).some((ip) => c.visited.includes(`egress:${NAT.app}:${ip}`)),
    },
    {
      id: "no-way-in", title: "Check that the internet can't get in",
      todo: "In Reachability Analyzer, analyze a path with source type Internet gateways and destination app-1, TCP port 8080.",
      why: "It isn't reachable: IGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS. The internet gateway only passes traffic in for public addresses it knows, and app-1 has none. A NAT gateway only carries connections that start inside.",
      link: awsHref("reachability"), linkLabel: "Open Reachability Analyzer",
      done: (c) => c.visited.some((m) => m.startsWith(`analyzed:${NAT.igw}:${NAT.app}:`) && !m.endsWith(":reachable")),
    },
  ],
};

const instanceIp = (t: aws.AwsTopology, id: string) => t.instances.find((i) => i.id === id)?.networkInterface.privateIp ?? "";
const API_IP = "10.1.1.10";
const API_TCP = `${ACL.web}:${API_IP}:tcp-8080`;

/** The network ACL is still private-a's own, and lets a reply to web-1 out on every port web-1 may have picked. */
function repliesAllowed(t: aws.AwsTopology): boolean {
  const subnet = t.subnets.find((s) => s.id === ACL.privateSubnet);
  const acl = subnet && aws.networkAclFor(t, subnet);
  if (!acl || acl.id !== ACL.acl) return false;
  const ports = aws.EPHEMERAL_PORTS.linux;
  return aws.portEdges(acl.outbound, ports).every((port) => aws.networkAclVerdict(acl, "outbound", { protocol: "tcp", port, remoteIp: instanceIp(t, ACL.web) }).allowed);
}

/*
 * From https://docs.aws.amazon.com/vpc/latest/userguide/: vpc-network-acls.html ("responses to that traffic are not automatically allowed. This is in contrast to
 * how security groups work"), custom-network-acl.html ("Ephemeral ports"), nacl-examples.html (the outbound rule for ports 1024-65535) and vpc-security-groups.html.
 * SUBNET_ACL_RESTRICTION: https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html
 */
export const ACL_LAB: AwsLab = {
  id: "aws-nacl-return-traffic",
  title: "The network ACL forgot the return traffic",
  goal: `web-1 can't open TCP 8080 on api-1 (${API_IP}): the connection times out. The security group allows it, and so does the inbound rule of private-acl, the network ACL of api-1's subnet. Find out what is dropped, and fix it without opening more than you need.`,
  hint: "A security group remembers a connection and lets its replies through. A network ACL remembers nothing, so it judges the reply on its own. Which port does the reply go to?",
  doneText: "web-1 reaches api-1, and the network ACL still keeps out what it doesn't list. When a connection times out behind a custom network ACL, check both directions: the request goes to the server's port, and the reply goes to the port the client picked.",
  template: aclLab,
  steps: [
    {
      id: "see-timeout", title: "See the connection time out",
      todo: `Open web-1's Terminal and run nc -zv ${API_IP} 8080.`,
      why: "It times out, it isn't refused. A refusal would mean the reply got back. Silence means something drops packets on the way, there or back.",
      link: awsHref("instances", ACL.web, "terminal"), linkLabel: "Open web-1's terminal",
      done: (c) => c.visited.includes(`test:${ACL.web}:${API_IP}`),
    },
    {
      id: "rule-out-group", title: "Rule out the security group",
      todo: "Open the inbound rules of api, api-1's security group.",
      why: "It allows TCP 8080 from the group web, which web-1 uses. Security groups are stateful: the reply to allowed inbound traffic may leave whatever the outbound rules say. So the security group isn't the problem.",
      link: awsHref("securitygroups", ACL.apiGroup, "inbound"), linkLabel: "Open the security group",
      done: (c) => c.visited.includes(`securitygroups/${ACL.apiGroup}/inbound`),
    },
    {
      id: "analyze", title: "Let Reachability Analyzer name the blocker",
      todo: "Analyze the path from web-1 to api-1, TCP port 8080 (change the port from 80).",
      why: "SUBNET_ACL_RESTRICTION, on the way back. The request gets to api-1, and the reply is denied as it leaves api-1's subnet.",
      link: awsHref("reachability"), linkLabel: "Open Reachability Analyzer",
      done: (c) => c.visited.some((m) => m.startsWith("analyzed:") && m.endsWith(":tcp-8080:SUBNET_ACL_RESTRICTION")),
    },
    {
      id: "fix-rule", title: "Allow the replies out",
      todo: "In private-acl's outbound rules, add rule 100: Custom TCP, ports 1024-65535, destination 10.1.0.0/24, allow.",
      why: "Without a rule of its own the reply meets the final * rule, which denies it. A reply doesn't go to port 8080 but to the port the client picked, so a copy of the inbound rule wouldn't help. Amazon Linux picks from 32768-61000, and other clients use other ranges, so 1024-65535 covers them. The destination keeps it to the web servers' subnet.",
      link: awsHref("networkacls", ACL.acl, "outbound"), linkLabel: "Open private-acl's outbound rules",
      done: (c) => repliesAllowed(c.t),
    },
    {
      id: "prove-it", title: "Prove it works",
      todo: `Run nc -zv ${API_IP} 8080 on web-1 again.`,
      why: "Request and reply each found a rule of their own. The network map draws the path both ways.",
      link: awsHref("instances", ACL.web, "terminal"), linkLabel: "Open web-1's terminal",
      done: (c) => c.visited.includes(`pass:${API_TCP}`),
    },
    {
      id: "still-closed", title: "Check what is still kept out",
      todo: `On web-1, run ping ${API_IP}.`,
      why: "It fails, as it should. No inbound rule of private-acl mentions ICMP, so the final * rule denies it. If the ping works, a rule is wider than it needs to be: narrow it and try again.",
      link: awsHref("instances", ACL.web, "terminal"), linkLabel: "Open web-1's terminal",
      done: (c) => c.visited.includes(`fail-at:network-acl:${ACL.web}:${API_IP}:icmp`),
    },
  ],
};

const DB_IP = "10.20.1.10";
const MON_IP = "10.30.1.10";
/** The request between app and data, whoever sent it. */
const appData = (t: aws.AwsTopology) => aws.peeringsOf(t, PCX.appVpc).find((p) => p.status !== "failed" && aws.otherVpcId(p, PCX.appVpc) === PCX.dataVpc);
/** The subnet of an instance sends traffic for `ip` over that connection, and it's active. */
function overPeering(t: aws.AwsTopology, instanceId: string, ip: string): boolean {
  const subnet = t.subnets.find((s) => s.id === t.instances.find((i) => i.id === instanceId)?.subnetId);
  const used = subnet && aws.effectiveRoutes(t, subnet);
  const route = used && aws.matchRoute(used.routes, ip);
  const p = appData(t);
  return !!p && !!route && route.target.type === "vpc-peering-connection" && route.target.id === p.id && aws.routeState(t, used.table, route) === "active";
}
function dbAllowsApp(t: aws.AwsTopology): boolean {
  const eni = (id: string) => t.instances.find((i) => i.id === id)?.networkInterface;
  const app = eni(PCX.app), db = eni(PCX.db);
  const groups = t.securityGroups.filter((g) => db?.securityGroupIds.includes(g.id));
  return !!app && !!aws.activePeering(t, PCX.appVpc, PCX.dataVpc) && aws.securityGroupVerdict(t, groups, "inbound", { protocol: "tcp", port: 5432, remoteIp: app.privateIp, remoteGroups: app.securityGroupIds }).allowed;
}

/*
 * From https://docs.aws.amazon.com/vpc/latest/peering/: vpc-peering-basics.html (the steps, "transitive peering relationships are not supported"),
 * accept-vpc-peering-connection.html ("you can both create and accept the request yourself"), vpc-peering-routing.html and vpc-peering-security-groups.html.
 */
export const PEERING_LAB: AwsLab = {
  id: "aws-peer-two-vpcs",
  title: "Peer two VPCs",
  goal: `app-1 (10.10.1.10) in the VPC app needs the database db-1 (${DB_IP}, TCP 5432) in the VPC data. Connect the two VPCs, then find out whether app-1 can also reach mon-1 (${MON_IP}) in the VPC tools, which is already peered with data.`,
  hint: "A peering connection is only a link. Each VPC needs a route that leads to it, one for the request and one for the reply, and security groups still decide who gets in.",
  doneText: "app-1 reaches db-1 over the peering connection, and nothing else in tools. A peering connection links exactly two VPCs: for many VPCs that all have to talk, a transit gateway saves you a connection per pair.",
  template: peeringLab,
  steps: [
    {
      id: "see-failure", title: "See app-1 fail to reach the database",
      todo: `Open app-1's Terminal and run nc -zv ${DB_IP} 5432.`,
      why: "VPCs are separate networks. app's route table only has the local route, so nothing in it leads to 10.20.0.0/16.",
      link: awsHref("instances", PCX.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => c.visited.includes(`test:${PCX.app}:${DB_IP}`),
    },
    {
      id: "request", title: "Request a peering connection",
      todo: "Create a peering connection with app as the requester and data as the accepter.",
      why: "It works because 10.10.0.0/16 and 10.20.0.0/16 don't overlap. With overlapping blocks the request would fail at once, and no setting gets around that.",
      link: awsHref("peerings"), linkLabel: "Open Peering connections",
      done: (c) => !!appData(c.t),
    },
    {
      id: "accept", title: "Accept it",
      todo: "Open the new connection and choose Accept request.",
      why: "The accepter's owner has to agree. Here you own both VPCs, so you accept your own request. Until then the connection is pending and carries nothing.",
      link: awsHref("peerings"), linkLabel: "Open Peering connections",
      done: (c) => appData(c.t)?.status === "active",
    },
    {
      id: "route-there", title: "Add the route there",
      todo: "In app-routes, add a route for 10.20.0.0/16 with the peering connection as its target.",
      why: "Azure adds peering routes for you. AWS doesn't, in either VPC. Without this one app-1's request never leaves its own VPC.",
      link: awsHref("routetables", PCX.appTable, "routes"), linkLabel: "Open app-routes",
      done: (c) => overPeering(c.t, PCX.app, DB_IP),
    },
    {
      id: "route-back", title: "Add the route back",
      todo: "In data-routes, add a route for 10.10.0.0/16 to the same peering connection. The table already has one to tools: leave it.",
      why: "The reply needs a route of its own. If you forget it, the request arrives and the answer is lost, which looks exactly like a blocked request from app-1's side.",
      link: awsHref("routetables", PCX.dataTable, "routes"), linkLabel: "Open data-routes",
      done: (c) => overPeering(c.t, PCX.db, "10.10.1.10"),
    },
    {
      id: "allow-group", title: "Let app-1's security group in",
      todo: `In the inbound rules of db, db-1's security group, add a rule: Custom TCP, port 5432, source type Security group. Choose the group in a peered VPC and type ${PCX.appGroup}, the ID of app-1's group.`,
      why: "Over an active peering connection in the same Region, a rule can name a group in the other VPC. It covers every instance that has that group, whatever its address, so it's tighter than allowing all of 10.10.0.0/16.",
      link: awsHref("securitygroups", PCX.dbGroup, "inbound"), linkLabel: "Open db's inbound rules",
      done: (c) => dbAllowsApp(c.t),
    },
    {
      id: "prove-it", title: "Prove it works",
      todo: `Run nc -zv ${DB_IP} 5432 on app-1 again.`,
      why: "Private address to private address, with no internet gateway or NAT gateway involved. The network map draws the path across both VPCs.",
      link: awsHref("instances", PCX.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => c.visited.includes(`pass:${PCX.app}:${DB_IP}:tcp-5432`),
    },
    {
      id: "not-transitive", title: "Try to reach the VPC behind it",
      todo: `On app-1, run ping ${MON_IP}.`,
      why: "It fails, although data reaches both VPCs. You could add a route for 10.30.0.0/16 to app-routes, but the connection only carries traffic for data's own addresses. app and tools need a peering connection of their own, or a transit gateway.",
      link: awsHref("instances", PCX.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => c.visited.some((m) => m.startsWith("fail-at:") && m.includes(`:${PCX.app}:${MON_IP}:`)),
    },
  ],
};

const S3_IP = aws.serviceOf("s3").address;
const LS = `aws s3 ls s3://${S3.bucket}`;
/** The endpoint that S3 traffic from worker-1's subnet goes to, if it goes to one. */
function s3Endpoint(t: aws.AwsTopology): aws.VpcEndpoint | undefined {
  const subnet = t.subnets.find((s) => s.id === S3.privateSubnet);
  const effective = subnet && aws.effectiveRoutes(t, subnet);
  const target = effective && aws.matchRoute(effective.routes, S3_IP)?.target;
  return target?.type === "vpc-endpoint" ? t.vpcEndpoints.find((e) => e.id === target.id) : undefined;
}

/*
 * From https://docs.aws.amazon.com/vpc/latest/: privatelink/gateway-endpoints.html (the path through a NAT device "does not leave the AWS network"; "Each subnet route table must have a route";
 * "no additional charge"), privatelink/vpc-endpoints-s3.html ("you must enable both DNS hostnames and DNS resolution"; private addresses at S3; "disconnects open TCP connections"),
 * userguide/nat-gateway-pricing.html ("each hour that your NAT gateway is available and each gigabyte of data that it processes") and userguide/route-tables-priority.html (the most specific route).
 */
export const S3_LAB: AwsLab = {
  id: "aws-s3-gateway-endpoint",
  title: "S3 traffic still goes through the NAT",
  goal: `worker-1 (10.2.1.10) sits in a private subnet and copies large reports to the bucket ${S3.bucket}. It works, but every gigabyte passes through the NAT gateway, which charges for it. Give the traffic to Amazon S3 a way of its own, and leave the rest as it is.`,
  hint: "A gateway endpoint is a route, not a server. It only helps the subnets whose route table has that route. Which route table does worker-1's subnet use?",
  doneText: "worker-1 reaches S3 through the gateway endpoint, which AWS doesn't charge for, and the NAT gateway only carries what really goes to the internet. Nothing changed on worker-1: the same command, the same names, another route. An endpoint policy can also limit which buckets may be reached this way.",
  template: s3Lab,
  steps: [
    {
      id: "see-nat", title: "See which way the traffic goes",
      todo: `Open worker-1's Terminal and run ${LS}.`,
      why: "It works, over S3's public endpoint, and S3 sees the NAT gateway's public address. The traffic stays on AWS's network, but the NAT gateway still charges for each gigabyte it processes. The network map draws the path.",
      link: awsHref("instances", S3.worker, "terminal"), linkLabel: "Open worker-1's terminal",
      done: (c) => c.visited.includes(`pass-via:${S3.nat}:${S3.worker}:${S3_IP}`),
    },
    {
      id: "read-routes", title: "Find the route it takes",
      todo: `Open the Routes tab of private-routes, the route table private-a uses. Type ${S3_IP}, the address S3's name gives here, in the box under the table.`,
      why: "S3 has public addresses, so its traffic takes 0.0.0.0/0 to the NAT gateway like everything else outside the VPC. A more specific route would win.",
      link: awsHref("routetables", S3.privateTable, "routes"), linkLabel: "Open private-routes",
      done: (c) => c.visited.includes(`routetables/${S3.privateTable}/routes`),
    },
    {
      id: "dns-settings", title: "Turn on DNS hostnames",
      todo: "In the settings of the VPC reports, turn on DNS hostnames and save. Leave DNS resolution on.",
      why: "AWS says a VPC that uses the Amazon DNS server must have both settings on for a gateway endpoint to S3. DNS hostnames are off in a VPC you create, so this one is easy to miss.",
      link: awsHref("vpcs", S3.vpc, "dns"), linkLabel: "Open the VPC's DNS settings",
      done: (c) => c.t.vpcs.some((v) => v.id === S3.vpc && aws.dnsNamesOn(v)),
    },
    {
      id: "create-endpoint", title: "Create a gateway endpoint for S3",
      todo: "Create an endpoint in reports for com.amazonaws.eu-west-2.s3, and tick the route table private-routes.",
      why: "AWS adds a route to that table: from S3's prefix list, the list of its address ranges, to the endpoint. It's more specific than 0.0.0.0/0, so it wins. Without the tick, or with only another table ticked, worker-1 wouldn't use the endpoint. On a real network, do this in a quiet hour: it breaks open connections to S3.",
      link: awsHref("endpoints"), linkLabel: "Open Endpoints",
      done: (c) => !!s3Endpoint(c.t),
    },
    {
      id: "prove-it", title: "Prove the traffic moved",
      todo: `Run ${LS} on worker-1 again.`,
      why: "The answer is the same, and the way there isn't: through the endpoint, from worker-1's private address. The map now draws the line to the endpoint instead of the NAT gateway.",
      link: awsHref("instances", S3.worker, "terminal"), linkLabel: "Open worker-1's terminal",
      done: (c) => c.t.vpcEndpoints.some((e) => c.visited.includes(`pass-via:${e.id}:${S3.worker}:${S3_IP}`)),
    },
    {
      id: "still-nat", title: "Check what still needs the NAT gateway",
      todo: `On worker-1, run curl ${CHECK_URL}.`,
      why: "This still leaves from the NAT gateway's address. The endpoint only carries traffic to S3 in its own Region, so don't delete the NAT gateway while worker-1 needs anything else on the internet.",
      link: awsHref("instances", S3.worker, "terminal"), linkLabel: "Open worker-1's terminal",
      done: (c) => c.visited.includes(`pass-via:${S3.nat}:${S3.worker}:${CHECK_ADDRESS}`),
    },
  ],
};

/** The rule that decides what app's Resolver does with the file server's name, if it forwards it to the office's DNS server. */
function officeRule(rules: aws.ResolverRule[]): aws.ResolverRule | undefined {
  const [rule] = aws.rulesFor(rules, RES.name);
  return rule?.type === "FORWARD" && rule.targets.some((x) => x.ip === RES.dnsIp && x.port === 53) ? rule : undefined;
}
/** The groups of the endpoint the rule uses let DNS out to the office's DNS server, over both protocols. */
function dnsAllowedOut(t: aws.AwsTopology): boolean {
  const through = officeRule(t.resolverRules)?.resolverEndpointId ?? RES.endpoint;
  const e = t.resolverEndpoints.find((x) => x.id === through);
  const groups = t.securityGroups.filter((g) => e?.securityGroupIds.includes(g.id));
  return (["tcp", "udp"] as const).every((protocol) => aws.securityGroupVerdict(t, groups, "outbound", { protocol, port: 53, remoteIp: RES.dnsIp }).allowed);
}

/*
 * From https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/: resolver.html (what VPC Resolver answers by itself, and what an outbound endpoint is for), resolver-overview-forward-vpc-to-network.html (the
 * three steps: endpoint, rules, associating them), resolver-forwarding-outbound-queries-rule-values.html ("a domain name and all its subdomains"), resolver-rules-managing.html ("The rules will only work after
 * they are associated with a VPC") and resolver-forwarding-outbound-queries-endpoint-values.html ("Outbound rules must allow TCP and UDP access"; the choice of groups can't change afterwards).
 */
export const RESOLVER_LAB: AwsLab = {
  id: "aws-resolver-on-premises",
  title: "The VPC can't resolve on-premises names",
  goal: `app-1 in the VPC app needs the file server ${RES.name}. Only dns-1 (${RES.dnsIp}), the office's own DNS server, knows that name. The network between them works, and someone already created an outbound Resolver endpoint, to-office. Make the name resolve on app-1 without changing anything on app-1 itself.`,
  hint: "Forwarding takes three things: an outbound endpoint that can reach the other DNS server, a rule that says which domain goes there, and a VPC that uses the rule. The VPC office stands in for an on-premises network, joined by a peering connection where a real one would have a VPN or Direct Connect.",
  doneText: `app-1 still asks its VPC's own DNS server. That one forwards ${RES.domain}, and only that, through the outbound endpoint to dns-1. Other VPCs can use the same rule, without an endpoint of their own. For the other direction, office machines that look up names in the VPC, you'd add an inbound endpoint.`,
  template: resolverLab,
  steps: [
    {
      id: "see-failure", title: "See the name fail",
      todo: `Open app-1's Terminal and run nslookup ${RES.name}.`,
      why: "NXDOMAIN. The VPC's DNS server answers for private hosted zones, for instances' own names and for public DNS. The office's domain is in none of them.",
      link: awsHref("instances", RES.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => c.visited.includes(`dns:${RES.app}:${RES.name}:nx`),
    },
    {
      id: "read-endpoint", title: "Look at the endpoint that's already there",
      todo: "Open to-office and its Rules tab.",
      why: "It has an address in each of two zones, and no rules. An outbound endpoint is only a way out for DNS queries: without a rule, nothing is ever sent through it.",
      link: awsHref("resolverendpoints", RES.endpoint, "rules"), linkLabel: "Open to-office's rules",
      done: (c) => c.visited.includes(`resolverendpoints/${RES.endpoint}/rules`),
    },
    {
      id: "create-rule", title: "Create a rule for the office's domain",
      todo: `Create a Forward rule for ${RES.domain} through to-office, with the target IP address ${RES.dnsIp}. Leave the VPCs for the next step.`,
      why: "The rule covers the domain and every name below it. All other names are still answered as before. The target is the DNS server to ask, not the file server you're looking for.",
      link: awsHref("resolverrules"), linkLabel: "Open Resolver rules",
      done: (c) => !!officeRule(c.t.resolverRules),
    },
    {
      id: "associate", title: "Let the VPC use it",
      todo: "On the rule's VPCs tab, associate the VPC app.",
      why: "A rule does nothing until a VPC is associated with it, not even in the VPC its endpoint is in. This is easy to miss, because the rule looks finished.",
      link: awsHref("resolverrules"), linkLabel: "Open Resolver rules",
      done: (c) => !!officeRule(aws.rulesOfVpc(c.t, RES.appVpc)),
    },
    {
      id: "ask-again", title: "Ask again, and read the new error",
      todo: `Run nslookup ${RES.name} on app-1 again.`,
      why: "SERVFAIL instead of NXDOMAIN is progress: the query is forwarded now, but no answer comes back. The explanation under it names what stops it, on the way out of the endpoint.",
      link: awsHref("instances", RES.app, "terminal"), linkLabel: "Open app-1's terminal",
      // The endpoint's own test, not app-1's. It may also have worked at once, if the security group was fixed first.
      done: (c) => c.visited.some((m) => m.startsWith("test:eni-") && m.endsWith(`:${RES.dnsIp}`)),
    },
    {
      id: "allow-udp", title: "Let the endpoint send DNS queries",
      todo: `In the outbound rules of resolver, the endpoint's security group, add a rule: Custom UDP, port 53, destination ${RES.dnsIp}/32. Keep the TCP rule.`,
      why: "The group only allows TCP. AWS asks for both TCP and UDP on the DNS server's port. You can't give an endpoint other security groups after you create it, but you can change the rules of the ones it has.",
      link: awsHref("securitygroups", RES.group, "outbound"), linkLabel: "Open resolver's outbound rules",
      done: (c) => dnsAllowedOut(c.t),
    },
    {
      id: "resolve", title: "Resolve the name",
      todo: `Run nslookup ${RES.name} on app-1 once more.`,
      why: "app-1 asked the same server as before, the VPC's own. The network map draws the forwarded query, from the endpoint to dns-1 and not from app-1.",
      link: awsHref("instances", RES.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => c.visited.includes(`dns:${RES.app}:${RES.name}:${RES.filesIp}`),
    },
    {
      id: "use-it", title: "Reach the file server by its name",
      todo: `On app-1, run nc -zv ${RES.name} 443.`,
      why: "Now the traffic goes from app-1 straight to files-1, not through the Resolver endpoint. DNS only gives the address: routes and security groups still have to let the connection through, and here they do.",
      link: awsHref("instances", RES.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => c.visited.includes(`dns:${RES.app}:${RES.name}:${RES.filesIp}`) && c.visited.includes(`pass:${RES.app}:${RES.filesIp}:tcp-443`),
    },
  ],
};

/** Both nodes can open a connection to both web servers. */
const nodesReachWeb = (t: aws.AwsTopology): boolean => {
  const nodes = t.loadBalancers.find((l) => l.id === ALB.alb)?.interfaces ?? [];
  const servers = t.instances.filter((i) => i.id === ALB.web1 || i.id === ALB.web2);
  return nodes.length > 0 && servers.length === 2 && nodes.every((n) => servers.every((i) => aws.walk(t, { source: n.id, destinationIp: i.networkInterface.privateIp, protocol: "tcp", port: 80 }).ok));
};
/** Both web servers pass, on a page that works: letting 404 count as a success isn't a fix. */
function bothHealthy(t: aws.AwsTopology): boolean {
  const g = t.targetGroups.find((x) => x.id === ALB.targets);
  const healthy = g ? aws.targetHealth(t, g).filter((h) => h.state === "healthy") : [];
  return [ALB.web1, ALB.web2].every((id) => { const i = t.instances.find((x) => x.id === id); return !!g && !!i && healthy.some((h) => h.target.id === id) && aws.webStatus(i, g.healthCheck.path) < 400; });
}

/*
 * From https://docs.aws.amazon.com/elasticloadbalancing/latest/application/: load-balancer-troubleshooting.html (504: "The load balancer failed to establish a connection to the target before the connection timeout expired (10 seconds)"; "A registered target is not in
 * service": the security group, and "The ping path does not exist"), target-group-health-checks.html (the reason codes; "If a target group contains only unhealthy registered targets, the load balancer routes requests to all those targets, regardless of their health
 * status"; the default success code is 200) and target-group-register-targets.html (the recommended rules name the "load balancer security group").
 */
export const ALB_LAB: AwsLab = {
  id: "aws-alb-unhealthy-targets",
  title: "Every target is unhealthy behind the ALB",
  goal: "The Application Load Balancer shop should publish web-1 and web-2 on HTTP port 80. Both web servers run and listen, and their security group lets the customers' network in, yet the load balancer answers 504 and calls both targets unhealthy. Get the shop working, and both targets healthy.",
  hint: "An Application Load Balancer ends the client's connection and opens one of its own to a target. So who does the web server see as its client? And a target is only healthy when it answers the health check with an expected code.",
  doneText: "Both targets are healthy. The web servers let in the load balancer's security group, so it doesn't matter which addresses its nodes have, and the health check asks for a page that exists. Now a server that fails is left out by itself, as long as another one is healthy.",
  template: albLab,
  steps: [
    {
      id: "see-504", title: "See the 504",
      todo: "Open shop's Test tab and send a request from a browser on the internet.",
      why: "The browser reaches the load balancer, or there would be no answer at all. 504 Gateway Timeout is the load balancer's own answer: it tried to connect to a target, and nothing came back in time.",
      link: awsHref("loadbalancers", ALB.alb, "test"), linkLabel: "Open shop's Test tab",
      done: (c) => c.visited.includes(`http:internet:${ALB.alb}:504`),
    },
    {
      id: "read-health", title: "Read why the targets are unhealthy",
      todo: "Open the Targets tab of the target group web and read the health status details.",
      why: "Target.Timeout means a health check got no answer at all. The details name what drops it: the web servers' security group. A server that's up but refuses the connection would give another reason.",
      link: awsHref("targetgroups", ALB.targets, "targets"), linkLabel: "Open web's targets",
      done: (c) => c.visited.includes(`targetgroups/${ALB.targets}/targets`),
    },
    {
      id: "allow-alb", title: "Let the load balancer in",
      todo: "In the inbound rules of web, the servers' security group, add a rule: HTTP (TCP 80) with the security group alb as its source.",
      why: "The rule that's there names the customers' addresses. The servers never see those: their client is a node of the load balancer, with a private address in public-a or public-b. Naming its security group covers every node, also when addresses change.",
      link: awsHref("securitygroups", ALB.webGroup, "inbound"), linkLabel: "Open web's inbound rules",
      done: (c) => nodesReachWeb(c.t),
    },
    {
      id: "fail-open", title: "Send the request again",
      todo: "Send another request from shop's Test tab, and read the explanation next to the answer.",
      why: "200, although both targets are still unhealthy. With no healthy target left, the load balancer sends requests to all of them anyway. So the shop works, but nothing would keep requests away from a broken server.",
      link: awsHref("loadbalancers", ALB.alb, "test"), linkLabel: "Open shop's Test tab",
      done: (c) => c.visited.includes(`http:internet:${ALB.alb}:200`),
    },
    {
      id: "read-check", title: "Look at what the health check asks for",
      todo: "Open the Health checks tab of the target group web. Its Targets tab shows the new reason.",
      why: "The reason is now Target.ResponseCodeMismatch, with code 404. The checks arrive, but ask for /health, a page these servers don't have. Only 200 counts as a success here.",
      link: awsHref("targetgroups", ALB.targets, "healthchecks"), linkLabel: "Open web's health checks",
      done: (c) => c.visited.includes(`targetgroups/${ALB.targets}/healthchecks`),
    },
    {
      id: "fix-check", title: "Check a page that exists",
      todo: "Change the health check path to / and save.",
      why: "Adding 404 to the success codes would turn the targets healthy too, but then the check says nothing about the application. Creating a page at /health on both servers is the other good fix.",
      link: awsHref("targetgroups", ALB.targets, "healthchecks"), linkLabel: "Open web's health checks",
      done: (c) => bothHealthy(c.t),
    },
  ],
};

const DEV_IP = "10.40.1.10", PROD_IP = "10.50.1.10", REPO_IP = "10.60.1.10";
/** The VPC a transit gateway route table sends an address to, if any. */
function leadsTo(t: aws.AwsTopology, table: aws.TransitGatewayRouteTable | undefined, ip: string): string | undefined {
  const route = table && aws.matchTgwRoute(aws.tgwRoutesOf(t, table), ip);
  return route?.state === "active" ? t.transitGatewayAttachments.find((a) => a.id === route.attachmentId)?.vpcId : undefined;
}
/** A route table that reaches shared, and neither dev nor prod. */
const onlyShared = (t: aws.AwsTopology, table: aws.TransitGatewayRouteTable | undefined) => leadsTo(t, table, REPO_IP) === TGW.sharedVpc && !leadsTo(t, table, DEV_IP) && !leadsTo(t, table, PROD_IP);
const newTables = (t: aws.AwsTopology) => t.transitGatewayRouteTables.filter((r) => r.transitGatewayId === TGW.hub && r.id !== TGW.hubTable);
/** The VPC's attachment is associated with a new table like that. */
const isolated = (t: aws.AwsTopology, vpcId: string) => newTables(t).some((r) => r.id === aws.attachmentBetween(t, TGW.hub, vpcId)?.routeTableId && onlyShared(t, r));

/*
 * From https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html: its example of isolated VPCs with a shared service (which VPC is associated with
 * and propagates to which table), its centralized router (the start), and "Route table association" ("a single route table"). Moving an association means deleting the old one first:
 * https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-transitgatewayroutetableassociation.html
 */
export const TGW_LAB: AwsLab = {
  id: "aws-tgw-isolate-dev",
  title: "Keep dev apart from prod",
  goal: `The VPCs dev, prod and shared are attached to the transit gateway hub, and today all three can talk. Keep dev and prod apart in both directions, while dev-1 (${DEV_IP}) and prod-1 (${PROD_IP}) can still use repo-1 (${REPO_IP}, TCP 443), the package repository in shared.`,
  hint: "A transit gateway route table answers two separate questions. Associations: whose traffic does it route? Propagations: which VPCs does it know a way to? Leave the VPCs' own route tables and security groups alone.",
  doneText: "dev and prod both reach shared, and not each other. No security group or VPC route table changed: two transit gateway route tables did it. A VPC you attach later still joins hub-routes, the default table, so move it on purpose.",
  template: tgwLab,
  steps: [
    {
      id: "see-problem", title: "See dev reach prod",
      todo: `Open dev-1's Terminal and run nc -zv ${PROD_IP} 443.`,
      why: "It succeeds. prod-1's security group allows all of 10.0.0.0/8, but the transit gateway didn't have to bring the traffic there in the first place.",
      link: awsHref("instances", TGW.dev, "terminal"), linkLabel: "Open dev-1's terminal",
      done: (c) => c.visited.includes(`pass:${TGW.dev}:${PROD_IP}:tcp-443`),
    },
    {
      id: "read-table", title: "Find out why",
      todo: "Open the Routes tab of hub-routes, the transit gateway's default route table.",
      why: "It has a route to each VPC. A new transit gateway associates every attachment with its default table and lets each one propagate its CIDR block to it, so everyone gets a way to everyone.",
      link: awsHref("tgwroutetables", TGW.hubTable, "routes"), linkLabel: "Open hub-routes",
      done: (c) => c.visited.includes(`tgwroutetables/${TGW.hubTable}/routes`),
    },
    {
      id: "create-table", title: "Create a second route table",
      todo: "Create a transit gateway route table on hub and name it isolated.",
      why: "It starts empty: no associations, no propagations, no routes. hub-routes stays as it is, and will serve shared only.",
      link: awsHref("tgwroutetables"), linkLabel: "Open Transit gateway route tables",
      done: (c) => newTables(c.t).length > 0,
    },
    {
      id: "propagate-shared", title: "Give it a route to shared, and nothing else",
      todo: "Open the new table's Propagations tab and create a propagation for shared.",
      why: "This adds 10.60.0.0/16. Do it before you move anyone here, or they lose shared for a while. An attachment can propagate to several tables, so shared stays in hub-routes too.",
      link: awsHref("tgwroutetables"), linkLabel: "Open Transit gateway route tables",
      done: (c) => newTables(c.t).some((r) => onlyShared(c.t, r)),
    },
    {
      id: "move-dev", title: "Move dev to it",
      todo: "In hub-routes, on the Associations tab, delete the association of dev. Then create one for dev on the new table's Associations tab.",
      why: "An attachment has one association at a time, so the old one goes first. In between, the transit gateway drops what dev sends: do this in a quiet hour on a real network. Leave dev's propagation to hub-routes: shared needs that route to answer.",
      link: awsHref("tgwroutetables", TGW.hubTable, "associations"), linkLabel: "Open hub-routes' associations",
      done: (c) => isolated(c.t, TGW.devVpc),
    },
    {
      id: "move-prod", title: "Move prod too",
      todo: "Do the same for prod.",
      why: "With only dev moved, connections between them already fail, but prod still has a route to dev, so its packets arrive and only the replies are lost. Apart means neither one has a route to the other.",
      link: awsHref("tgwroutetables", TGW.hubTable, "associations"), linkLabel: "Open hub-routes' associations",
      done: (c) => isolated(c.t, TGW.prodVpc),
    },
    {
      id: "prove-apart", title: "Prove dev can't reach prod",
      todo: `Run nc -zv ${PROD_IP} 443 on dev-1 again.`,
      why: "dev's own route table still sends all of 10.0.0.0/8 to the transit gateway. The packet gets that far and is dropped there: the table isolated has no route to prod.",
      link: awsHref("instances", TGW.dev, "terminal"), linkLabel: "Open dev-1's terminal",
      done: (c) => c.visited.includes(`fail-at:transit-gateway-route-table:${TGW.dev}:${PROD_IP}:tcp-443`),
    },
    {
      id: "prove-shared", title: "Prove both still reach shared",
      todo: `Run nc -zv ${REPO_IP} 443 on dev-1, then on prod-1.`,
      why: "Out by the table isolated, back by hub-routes. The reply is routed by the table shared is associated with, which knows both dev and prod.",
      link: awsHref("instances", TGW.dev, "terminal"), linkLabel: "Open dev-1's terminal",
      done: (c) => isolated(c.t, TGW.devVpc) && isolated(c.t, TGW.prodVpc) && [TGW.dev, TGW.prod].every((i) => c.visited.includes(`pass:${i}:${REPO_IP}:tcp-443`)),
    },
  ],
};

/** The address is routed to the inspection VPC by the table that the VPC's attachment is associated with. */
const sentToFirewall = (t: aws.AwsTopology, vpcId: string, ip: string) => leadsTo(t, tableOf(t, vpcId), ip) === FW.inspectionVpc;
const tableOf = (t: aws.AwsTopology, vpcId: string) => t.transitGatewayRouteTables.find((r) => r.id === aws.attachmentBetween(t, FW.hub, vpcId)?.routeTableId);
/** It has a static route of its own to the inspection VPC, whether or not a more specific one still wins from it. */
const knowsInspection = (t: aws.AwsTopology, vpcId: string, ip: string) => {
  const table = tableOf(t, vpcId);
  return !!table && aws.tgwRoutesOf(t, table).some((r) => r.type === "static" && r.state === "active" && r.attachmentId === FW.inspectionAttachment && !!aws.matchTgwRoute([r], ip));
};
const bothWays = (test: typeof sentToFirewall) => (t: aws.AwsTopology) => test(t, FW.appVpc, FW.dbIp) && test(t, FW.dataVpc, FW.appIp);
const applianceMode = (t: aws.AwsTopology) => !!t.transitGatewayAttachments.find((a) => a.id === FW.inspectionAttachment)?.applianceMode;
const wentThroughFirewall = (c: AwsLabContext) => [FW.endpointA, FW.endpointB].some((e) => c.visited.includes(`pass-via:${e}:${FW.app}:${FW.dbIp}`));
/** The firewall's policy lets a TCP connection from app-1 to this port of db-1 through. */
function policyLetsIn(t: aws.AwsTopology, port: number): boolean {
  const policy = t.firewallPolicies.find((p) => p.id === t.networkFirewalls.find((f) => f.id === FW.firewall)?.policyId);
  if (!policy) return false;
  const { request, reply } = aws.inspectConnection(t, policy, { protocol: "tcp", srcIp: FW.appIp, dstIp: FW.dbIp, srcPort: 50000, dstPort: port });
  return request.ok && reply.ok;
}

/*
 * What the steps say comes from these pages in https://docs.aws.amazon.com/:
 * reference-architecture-diagrams/latest/network-firewall-inspection-models/nwfw-combined.html (east-west traffic: which table sends what where),
 * vpc/latest/tgw/how-transit-gateways-work.html ("the most specific route"; without appliance mode the transit gateway "attempts to keep traffic ... in the originating Availability Zone"; with it, "the same network interface for the return traffic"),
 * network-firewall/latest/developerguide/asymmetric-routing.html ("the traffic must be routed to the Network Firewall endpoint in both directions"), vpc-config-tgw-multi-az.html ("you must enable appliance mode"),
 * suricata-rule-evaluation-order.html (pass, drop, reject, alert) and troubleshooting-rules.html ("The stateful default action for a policy configured to use action order is pass").
 */
export const INSPECT_LAB: AwsLab = {
  id: "aws-inspect-between-vpcs",
  title: "Inspect traffic between VPCs",
  goal: `The security team wants everything between the VPCs app and data to go through the firewall between-vpcs. It's ready, in a VPC of its own on the transit gateway hub, but nothing goes through it yet. Send the traffic there in both directions, keep app-1 (${FW.appIp}) working with the database on db-1 (${FW.dbIp}, TCP 5432), and have the firewall block SSH from app to data.`,
  hint: "Follow the packet, then follow the reply. A firewall that keeps track of connections has to see both, at the same endpoint. app-1 is in eu-west-2a and db-1 in eu-west-2b, and the firewall has an endpoint in each. The inspection VPC's own route tables are right.",
  doneText: "Everything between app and data goes through the firewall, both ways and by the same endpoint, and SSH from app to data is blocked there. Give the next VPC the same treatment: associate its attachment with spokes, and let it propagate to after-inspection only.",
  template: inspectLab,
  steps: [
    {
      id: "see-direct", title: "See app reach the database",
      todo: `Open app-1's Terminal and run nc -zv ${FW.dbIp} 5432. Then look at the path on the map.`,
      why: "It works, and the path goes from app straight to data. The inspection VPC isn't part of it, so the firewall never sees this connection.",
      link: awsHref("instances", FW.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => c.visited.includes(`pass:${FW.app}:${FW.dbIp}:tcp-5432`),
    },
    {
      id: "read-table", title: "Find the way around the firewall",
      todo: "Open the Routes tab of spokes, the transit gateway route table that app and data are both associated with.",
      why: "app and data propagate their CIDR blocks to it, so each has a direct route to the other. The inspection VPC uses the other table, after-inspection, which knows the way to both. That's what a packet needs once the firewall has let it through.",
      link: awsHref("tgwroutetables", FW.spokesTable, "routes"), linkLabel: "Open spokes",
      done: (c) => c.visited.includes(`tgwroutetables/${FW.spokesTable}/routes`),
    },
    {
      id: "add-default", title: "Give it a route to the firewall",
      todo: "In spokes, create a static route for 0.0.0.0/0 to the attachment of inspection.",
      why: "Nothing changes yet: the propagated routes are more specific, so they still win. That makes this a safe first move, because no address is without a route at any moment.",
      link: awsHref("tgwroutetables", FW.spokesTable, "routes"), linkLabel: "Open spokes' routes",
      done: (c) => bothWays(knowsInspection)(c.t),
    },
    {
      id: "close-direct", title: "Take the direct routes away",
      todo: "On the Propagations tab of spokes, delete the propagation of app and the one of data.",
      why: "Both, or the firewall sees one direction only and the connection breaks. With the direct routes gone, all that's left is 0.0.0.0/0, to the firewall. Leave the propagations to after-inspection alone.",
      link: awsHref("tgwroutetables", FW.spokesTable, "propagations"), linkLabel: "Open spokes' propagations",
      done: (c) => bothWays(sentToFirewall)(c.t),
    },
    {
      id: "see-zones", title: "See the database stop answering",
      todo: `Run nc -zv ${FW.dbIp} 5432 on app-1 again, and read the explanation.`,
      why: "The routes are right and it still times out. A transit gateway tries to keep traffic in the zone it came from: the request goes to the firewall endpoint in eu-west-2a, and the reply, from db-1's zone, to the one in eu-west-2b. That one never saw the request.",
      link: awsHref("instances", FW.app, "terminal"), linkLabel: "Open app-1's terminal",
      // Whoever turned on appliance mode first can't see this any more.
      done: (c) => c.visited.includes(`other-zone:${FW.app}:${FW.dbIp}:tcp-5432`) || (applianceMode(c.t) && wentThroughFirewall(c)),
    },
    {
      id: "appliance-mode", title: "Keep both directions in one zone",
      todo: "On the attachment of inspection, turn on Appliance mode support and save.",
      why: "The transit gateway now picks one zone of the inspection VPC for each connection and uses it for the reply too. AWS requires it on the attachment of a VPC with firewall endpoints in several zones. It's off unless you ask for it, and connections within one zone work without it, so it's easy to miss. app and data don't need it.",
      link: awsHref("tgwattachments", FW.inspectionAttachment, "subnets"), linkLabel: "Open inspection's attachment",
      done: (c) => applianceMode(c.t),
    },
    {
      id: "prove-it", title: "Prove it goes through the firewall",
      todo: `Run nc -zv ${FW.dbIp} 5432 on app-1 once more. The map now shows the detour.`,
      why: "The connection passes the transit gateway twice: once on the way to the firewall, by the table spokes, and once on the way from it, by after-inspection.",
      link: awsHref("instances", FW.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => applianceMode(c.t) && bothWays(sentToFirewall)(c.t) && wentThroughFirewall(c),
    },
    {
      id: "block-ssh", title: "Block SSH",
      todo: "In the rule group app-to-data, add a rule: Drop, TCP, source 10.110.0.0/16, destination 10.120.0.0/16, destination port 22. Leave the source port at ANY.",
      why: "The group already passes TCP 5432, but that never kept anything else out. This policy uses action order, where traffic that no rule matches passes too. Only a drop or reject rule blocks something.",
      link: awsHref("rulegroups", FW.rules, "rules"), linkLabel: "Open app-to-data's rules",
      done: (c) => !policyLetsIn(c.t, 22) && policyLetsIn(c.t, 5432),
    },
    {
      id: "prove-block", title: "Prove SSH is blocked",
      todo: `Run nc -zv ${FW.dbIp} 22 on app-1. Try 5432 again too: it still works.`,
      why: "db-1 listens on port 22 and its security group lets all of 10.0.0.0/8 in, so it's the firewall that stops this, as the explanation says.",
      link: awsHref("instances", FW.app, "terminal"), linkLabel: "Open app-1's terminal",
      done: (c) => c.visited.includes(`fail-at:network-firewall:${FW.app}:${FW.dbIp}:tcp-22`),
    },
  ],
};

/** orders-1's subnet sends this address to a virtual private gateway that knows a way there, by whichever kind of route. */
function overVpn(t: aws.AwsTopology, ip: string): boolean {
  const subnet = t.subnets.find((s) => s.id === VPN.subnet);
  const effective = subnet && aws.effectiveRoutes(t, subnet);
  const target = effective && aws.matchRoute(effective.routes, ip)?.target;
  return target?.type === "vpn-gateway" && aws.vpnGatewayRoutes(t, target.id).some((r) => cidrContains(r.destination, ip));
}
const reachedOrders = (c: AwsLabContext, host: string) => c.visited.includes(`pass:${host}:${VPN.ordersIp}:tcp-443`);

/*
 * What the steps say comes from these pages in https://docs.aws.amazon.com/:
 * vpn/latest/s2svpn/SetUpVPNConnections.html ("Select the route table that's associated with the subnet"; "the static IP prefixes that you specify for your VPN configuration are propagated to the route table when the status of the VPN connection is UP"; "specify each IP prefix"),
 * vpn/latest/s2svpn/vpn-route-priority.html ("Only IP prefixes that are known to the virtual private gateway, whether through BGP advertisements or a static route entry, can receive traffic from your VPC"),
 * vpn/latest/s2svpn/vpn-edit-static-routes.html, vpn/latest/s2svpn/vpn-static-dynamic.html ("the device uses BGP to advertise its routes to the virtual private gateway") and
 * vpc/latest/userguide/subnet-route-tables.html ("When a subnet does not have an explicit routing table associated with it, the main routing table is used by default").
 */
export const VPN_LAB: AwsLab = {
  id: "aws-vpn-branch",
  title: "The branch can't reach the VPC",
  goal: `A Site-to-Site VPN joins a branch to the VPC orders. Both tunnels are up, but nobody at the branch gets an answer from orders-1 (${VPN.ordersIp}, TCP 443). Make it work for office-1 (${VPN.officeIp}) in the office, and for till-1 (${VPN.tillIp}) on the shop floor.`,
  hint: "A tunnel that's up says nothing about routes. The request and the reply each need one, and in the VPC it's the route table of orders-1's own subnet that counts. With static routing, AWS only knows the branch's networks that somebody typed in.",
  doneText: "Both of the branch's networks reach orders-1. Route propagation is on in the route table that the subnet uses, and the connection lists every block at the branch. With dynamic routing (BGP) the branch's device would advertise its blocks by itself, so a new one there needs no change to the connection. Route propagation has to be on either way.",
  template: vpnLab,
  steps: [
    {
      id: "see-failure", title: "See the branch get no answer",
      todo: `On the customer gateway branch, open Test from on premises. Test from office-1 to ${VPN.ordersIp}, TCP 443, and read the steps.`,
      why: "The request goes through the tunnel and arrives at orders-1. It's the reply that gets lost, in the VPC. From the branch both look the same: no answer.",
      link: awsHref("customergateways", VPN.cgw, "test"), linkLabel: "Test from the branch",
      done: (c) => c.visited.includes(`test:${VPN.office}:${VPN.ordersIp}`),
    },
    {
      id: "read-tunnels", title: "Rule out the tunnels",
      todo: "Open the Tunnel details tab of the VPN connection to-branch.",
      why: "Both tunnels are up, so the VPN itself works. That's the first thing to check when a site can't connect, and here it isn't the cause.",
      link: awsHref("vpnconnections", VPN.vpn, "tunnels"), linkLabel: "Open to-branch's tunnels",
      done: (c) => c.visited.includes(`vpnconnections/${VPN.vpn}/tunnels`),
    },
    {
      id: "read-routes", title: "Read the routes orders-1 uses",
      todo: "Open the Routes tab of orders-private, the route table that orders-1's subnet is associated with.",
      why: `It has the local route only, so a reply to ${VPN.officeIp} has nowhere to go. Someone did turn on route propagation, but in orders-main, the VPC's main route table. A subnet with a route table of its own doesn't use that one.`,
      link: awsHref("routetables", VPN.privateTable, "routes"), linkLabel: "Open orders-private",
      done: (c) => c.visited.includes(`routetables/${VPN.privateTable}/routes`),
    },
    {
      id: "propagate", title: "Let the VPN's routes into that table",
      todo: "On the Route propagation tab of orders-private, turn on propagation from orders-vgw. Then look at its Routes tab.",
      why: "The connection's static IP prefixes now appear in the table by themselves while the connection is up. You could also add the route by hand, but then every later change has to be made twice.",
      link: awsHref("routetables", VPN.privateTable, "propagation"), linkLabel: "Open orders-private's propagation",
      done: (c) => overVpn(c.t, VPN.officeIp),
    },
    {
      id: "prove-office", title: "Test from the office again",
      todo: `Test from office-1 to ${VPN.ordersIp}, TCP 443, once more.`,
      why: "The reply now takes the propagated route for 192.168.10.0/24 to the virtual private gateway, and goes back through the tunnel.",
      link: awsHref("customergateways", VPN.cgw, "test"), linkLabel: "Test from the branch",
      done: (c) => reachedOrders(c, VPN.office),
    },
    {
      id: "see-till", title: "Now try the shop floor",
      todo: `On the same tab, choose till-1 under From and test ${VPN.ordersIp}, TCP 443.`,
      why: `Same branch, same tunnel, and still no answer. ${VPN.tillIp} isn't in 192.168.10.0/24, and that's the only block that was propagated.`,
      link: awsHref("customergateways", VPN.cgw, "test"), linkLabel: "Test from the branch",
      done: (c) => c.visited.includes(`test:${VPN.till}:${VPN.ordersIp}`),
    },
    {
      id: "add-prefix", title: "Tell AWS about the other network",
      todo: "On the Static routes tab of to-branch, add 192.168.20.0/24 on a line of its own, and save. Keep 192.168.10.0/24.",
      why: "With static routing the virtual private gateway only knows the prefixes listed here, and drops what's for any other. So a route in the route table alone wouldn't be enough. Because propagation is on, the new prefix gets there without another step.",
      link: awsHref("vpnconnections", VPN.vpn, "routes"), linkLabel: "Open to-branch's static routes",
      done: (c) => overVpn(c.t, VPN.officeIp) && overVpn(c.t, VPN.tillIp),
    },
    {
      id: "prove-it", title: "Prove the shop floor works too",
      todo: `Test from till-1 to ${VPN.ordersIp}, TCP 443, again. Then look at the path on the map.`,
      why: "The branch's device already sent all of 10.130.0.0/16 into the tunnel, and the security group already let in 192.168.0.0/16. Only the way back was missing.",
      link: awsHref("customergateways", VPN.cgw, "test"), linkLabel: "Test from the branch",
      done: (c) => reachedOrders(c, VPN.till),
    },
  ],
};

/** What the service control policies leave open to an account's administrator role. */
const leftOpen = (o: aws.Organization | undefined, account: string, action = "ec2:CreateVpc") =>
  aws.evaluateScps(o, account, { action, resource: "*", region: aws.regionOf(action), principalArn: `arn:aws:iam::${account}:role/${aws.MEMBER_ROLE}` }).decision === "allow";
/** Neither of the workloads' accounts can make a VPC of its own. */
const workloadsHeld = (o: aws.Organization | undefined) => [LZ.shopProd, LZ.shopTest].every((a) => !leftOpen(o, a));
const networkFree = (o: aws.Organization | undefined) => leftOpen(o, LZ.network);
/** The same organization with nothing but FullAWSAccess at the root. */
const withoutRoot = (o: aws.Organization | undefined) => o && { ...o, attachments: o.attachments.filter((a) => a.targetId !== o.rootId || a.policyId === aws.FULL_AWS_ACCESS.id) };

/*
 * What the steps say comes from these pages in https://docs.aws.amazon.com/:
 * IAM/latest/UserGuide/troubleshoot_access-denied.html (the refusal names the kind of policy), organizations/latest/userguide/orgs_manage_policies_scps.html ("No permissions are granted by an SCP"; "AWS strongly recommends that you don't
 * attach SCPs to the root of your organization without thoroughly testing the impact"; "SCPs don't affect users or roles in the management account"), orgs_manage_policies_scps_evaluation.html (a deny at any level counts for everything below),
 * whitepapers/latest/organizing-your-aws-environment/design-principles-for-your-multi-account-strategy.html ("apply security controls (for example, SCPs) to OUs instead of accounts") and
 * prescriptive-guidance/latest/security-reference-architecture/network.html (an inspection VPC in the Network account). The policy itself: `CENTRAL_NETWORK` in policyExamples.ts.
 */
export const SCP_LAB: AwsLab = {
  id: "aws-scp-blocks-vpc",
  title: "An SCP blocks the new VPC",
  goal: "The network team wants to build an inspection VPC in the account network, and AWS refuses, although its role has AdministratorAccess. Find out what's in the way and fix it, without letting the workload accounts shop-prod and shop-test build networks of their own.",
  hint: "The refusal says which kind of policy denied the request, and names it. A service control policy counts for everything below the place it's attached to, so ask who should be under this one.",
  doneText: "The network account builds VPCs again, and the workload accounts still can't. They don't need to: their traffic leaves through the network account's transit gateway and NAT gateway. The policy itself was fine. It was attached one level too high.",
  template: scpLab,
  steps: [
    {
      id: "see-refusal", title: "See AWS refuse the VPC",
      todo: "At the top of the page, switch from sam to OrganizationAccountAccessRole · network. Then create a VPC called inspection with the block 10.1.0.0/16, and read the refusal.",
      why: "It's long, and it says exactly what happened: who asked, for which action, and that there's an explicit deny in a service control policy. The ARN at the end is that policy.",
      link: awsHref("vpcs"), linkLabel: "Open Your VPCs",
      done: (c) => c.visited.includes(`scp-refused:${LZ.network}:ec2:CreateVpc`),
    },
    {
      id: "read-role", title: "Rule out the role's own permissions",
      todo: "Still in the account network, open the Permissions tab of OrganizationAccountAccessRole.",
      why: "It has AdministratorAccess, which allows everything. More permissions can't help: a service control policy sets the most that anyone in the account may do, and its deny beats every allow.",
      link: awsHref("iamroles", LZ.networkAdmin, "permissions"), linkLabel: "Open the role",
      done: (c) => c.visited.some((v) => v === `iamroles/${LZ.networkAdmin}` || v === `iamroles/${LZ.networkAdmin}/permissions`),
    },
    {
      id: "find-policy", title: "Find where the policy is attached",
      todo: "Open the Policies tab of the account network and look under From above.",
      why: "Nothing but FullAWSAccess is attached to the account or its organizational unit. central-network is attached to the root, and what's there counts for every member account.",
      link: awsHref("accounts", LZ.network, "policies"), linkLabel: "Open network's policies",
      done: (c) => c.visited.includes(`accounts/${LZ.network}/policies`),
    },
    {
      id: "attach-lower", title: "Attach it where it belongs",
      todo: "Switch back to sam at the top of the page, because only the management account can change policies. Then attach central-network to the organizational unit Workloads.",
      why: "The policy is meant for the teams that build applications. Attached to Workloads it covers Prod and Test, and every account that's added to them later. Doing this first means they're never without it.",
      link: awsHref("accounts", LZ.workloads, "policies"), linkLabel: "Open Workloads' policies",
      done: ({ t: { organization: o } }) => workloadsHeld(o) && (workloadsHeld(withoutRoot(o)) || networkFree(o)),
    },
    {
      id: "detach-root", title: "Take it off the root",
      todo: "The Targets tab of central-network lists both places now. Detach it from Root, and leave it on Workloads.",
      why: "AWS advises against attaching a policy to the root before you've tested what it does to every account. Another policy, stay-in-organization, does belong there: no member account should leave or close itself.",
      link: awsHref("scps", LZ.central, "targets"), linkLabel: "Open central-network's targets",
      done: ({ t: { organization: o } }) => networkFree(o) && workloadsHeld(o),
    },
    {
      id: "create-vpc", title: "Build the VPC",
      todo: "Switch to OrganizationAccountAccessRole · network again and create the VPC inspection, 10.1.0.0/16.",
      why: "Nothing changed in the account or its role. It's only that no policy above it denies this any more.",
      link: awsHref("vpcs"), linkLabel: "Open Your VPCs",
      done: ({ t }) => networkFree(t.organization) && t.vpcs.some((v) => v.ownerId === LZ.network && v.id !== LZ.egressVpc),
    },
    {
      id: "still-held", title: "Check that the guardrail still holds",
      todo: "Pick sam at the top of the page, then OrganizationAccountAccessRole · shop-prod. Try to create a VPC there, such as 10.30.0.0/16. It should be refused.",
      why: "Test both sides of a fix: what should work now, and what still shouldn't. (You go through sam because shop-prod's role trusts the management account, not the account network.) In shop-prod only the role NetworkProvisioning may build networks. The policy makes an exception for it by its ARN.",
      link: awsHref("vpcs"), linkLabel: "Open Your VPCs",
      done: (c) => networkFree(c.t.organization) && workloadsHeld(c.t.organization) && c.visited.includes(`scp-refused:${LZ.shopProd}:ec2:CreateVpc`),
    },
    {
      id: "way-out", title: "See how shop-prod gets out instead",
      todo: `Still in shop-prod, open shop-1's terminal and run curl ${CHECK_URL}.`,
      why: "The answer is the public address of a NAT gateway in the account network. shop-prod has no internet gateway: its traffic goes to the transit gateway that network shares with Workloads.",
      link: awsHref("instances", LZ.shop, "terminal"), linkLabel: "Open shop-1's terminal",
      done: (c) => networkFree(c.t.organization) && workloadsHeld(c.t.organization) && c.visited.some((v) => v.startsWith(`egress:${LZ.shop}:`)),
    },
  ],
};

/** Nothing that was there has been replaced. */
const ordersKept = (t: aws.AwsTopology): boolean => t.vpcs.some((v) => v.id === CS.vpc) && t.subnets.some((s) => s.id === CS.app) && t.instances.some((i) => i.id === CS.server);
const ordersStack = (t: aws.AwsTopology) => t.stacks.find((s) => s.id === CS.stack);
/** A second block in the VPC, and a subnet in it, both made by the stack. */
function roomMade(t: aws.AwsTopology): boolean {
  const mine = ordersStack(t)?.resources ?? [], blocks = t.vpcs.find((v) => v.id === CS.vpc)?.cidrs.slice(1) ?? [];
  return ordersKept(t) && mine.some((r) => r.type === "AWS::EC2::VPCCidrBlock") && t.subnets.some((s) => s.vpcId === CS.vpc && blocks.some((b) => cidrContains(b, s.cidr.split("/")[0])) && mine.some((r) => r.id === s.id));
}
/** A change set that adds both, and doesn't replace anything. */
const plansRoom = (t: aws.AwsTopology): boolean => !!ordersStack(t)?.changeSets?.some((c) => c.executionStatus === "AVAILABLE" && ["AWS::EC2::VPCCidrBlock", "AWS::EC2::Subnet"].every((type) => c.changes.some((x) => x.action === "Add" && x.type === type)) && c.changes.every((x) => x.action !== "Remove" && (x.replacement ?? "False") === "False"));
const sshOpen = (t: aws.AwsTopology): boolean => !!t.securityGroups.find((g) => g.id === CS.group)?.inbound.some((r) => "cidr" in r.peer && r.peer.cidr === "0.0.0.0/0");

/*
 * What the steps say comes from these pages in https://docs.aws.amazon.com/AWSCloudFormation/latest/: UserGuide/using-cfn-updating-stacks-changesets.html and using-cfn-updating-stacks-update-behaviors.html (what a change set shows, and replacement),
 * TemplateReference/aws-resource-ec2-vpc.html (CidrBlock: "Update requires: Replacement"), aws-resource-ec2-vpccidrblock.html, UserGuide/using-cfn-stack-drift.html and drift-aware-change-sets.html ("Traditional change sets [...] do not account for stack drift").
 * And https://docs.aws.amazon.com/vpc/latest/userguide/vpc-cidr-blocks.html: "You cannot increase or decrease the size of an existing CIDR block."
 */
export const CHANGE_SET_LAB: AwsLab = {
  id: "aws-change-set-replaces-vpc",
  title: "The change set wants to replace the VPC",
  goal: "The stack orders has a VPC, 10.50.0.0/24, that's full: two subnets use all of it. The batch team needs a subnet too, and a colleague left the change set make-room to give the VPC more addresses. Find out what it would really do, make room without touching what's running, and check whether the stack is still what its template says.",
  hint: "Look at the Replacement column of the change set. The size of a VPC's block can't be changed, but a VPC can have a second block. If you executed make-room already, reset the lab.",
  doneText: "The batch subnet is there, and orders-1 never noticed: the same VPC has a second block. You read the change set before you executed it, and drift detection found what no change set showed, a rule somebody had added by hand.",
  template: changeSetLab,
  steps: [
    {
      id: "read-change-set", title: "Read the change set",
      todo: "Open the Change sets tab of the stack orders and look at the Replacement column. Then open Property-level changes.",
      why: "The parameter VpcCidr changes the VPC's CidrBlock, and that property requires replacement: CloudFormation makes a new VPC and deletes the old one. Everything that refers to the VPC may be replaced with it, down to the instances orders-1 and orders-db-1.",
      link: awsHref("stacks", CS.stack, "changesets"), linkLabel: "Open the change sets of orders",
      done: (c) => c.visited.includes(`stacks/${CS.stack}/changesets`),
    },
    {
      id: "delete-change-set", title: "Don't execute it",
      todo: "Choose Delete change set on make-room.",
      why: "A change set changes nothing until somebody executes it, and this one is a trap for the next person who opens the page. Deleting it only deletes the plan.",
      link: awsHref("stacks", CS.stack, "changesets"), linkLabel: "Open the change sets of orders",
      done: ({ t }) => ordersKept(t) && !ordersStack(t)?.changeSets?.some((c) => c.changes.some((x) => x.logicalId === "Vpc" && x.replacement === "True")),
    },
    {
      id: "plan-room", title: "Plan a second block instead",
      todo: `Choose Update, leave VpcCidr as it is, and add these two lines at the end of the template, each with two spaces in front: ${MORE_ROOM[0]} and ${MORE_ROOM[1]} Then choose Create change set.`,
      why: "Both resources are new, so the change set has two times Add and no Modify at all. DependsOn is there because the subnet needs the second block, and only refers to the VPC.",
      link: awsHref("stacks", CS.stack, "template"), linkLabel: "Open orders",
      done: ({ t }) => plansRoom(t) || roomMade(t),
    },
    {
      id: "execute", title: "Execute it",
      todo: "Check that nothing is replaced, and choose Execute change set.",
      why: "The Events tab shows two resources being created and nothing being deleted. The VPC and orders-1 still have the same IDs.",
      link: awsHref("stacks", CS.stack, "changesets"), linkLabel: "Open the change sets of orders",
      done: ({ t }) => roomMade(t),
    },
    {
      id: "still-works", title: "See that nothing else changed",
      todo: `Open orders-1's Terminal and run nc -zv ${CS.dbIp} 5432.`,
      why: "orders-1 still reaches its database at the same address. With make-room both would have been new instances, without the data that was on the old ones.",
      link: awsHref("instances", CS.server, "terminal"), linkLabel: "Open orders-1's terminal",
      done: ({ t, visited }) => roomMade(t) && visited.includes(`pass:${CS.server}:${CS.dbIp}:tcp-5432`),
    },
    {
      id: "detect-drift", title: "Look for drift",
      todo: "Choose Detect drift. The stack is DRIFTED: read the drift details of AppGroup.",
      why: "Somebody opened TCP 22 to the whole internet by hand. The change set didn't mention it, because it compares the new template with the previous one and not with the real resources.",
      link: awsHref("stacks", CS.stack, "drifts"), linkLabel: "Open the drifts of orders",
      done: ({ t }) => roomMade(t) && !!ordersStack(t)?.drift && ordersStack(t)!.drift!.status !== "NOT_CHECKED",
    },
    {
      id: "resolve-drift", title: "Resolve it, and check again",
      todo: "Delete the inbound rule for TCP 22 from orders-app. Then go back to the stack and choose Detect drift once more.",
      why: "The template was right and the group was wrong, so the group changes. If the rule were needed, it would belong in the template. The stack is IN_SYNC once every property that the template sets has its value again.",
      link: awsHref("securitygroups", CS.group, "inbound"), linkLabel: "Open orders-app's inbound rules",
      done: ({ t }) => roomMade(t) && !sshOpen(t) && ordersStack(t)?.drift?.status === "IN_SYNC",
    },
  ],
};

export const AWS_LABS: AwsLab[] = [NAT_LAB, PEERING_LAB, ACL_LAB, S3_LAB, RESOLVER_LAB, ALB_LAB, TGW_LAB, INSPECT_LAB, VPN_LAB, SCP_LAB, CHANGE_SET_LAB];
/** The first lab stands in for one that doesn't exist, such as one in a damaged save. */
export const awsLabById = (id: string | undefined): AwsLab => AWS_LABS.find((l) => l.id === id) ?? AWS_LABS[0];
