// The AWS labs: their steps, and what ticks each one. No React here, so the engine's tests can play them.
import { aws } from "@packetwalk/engine";
import type { LabStepText, LabText } from "../shared/labSteps";
import { awsHref } from "../shared/nav";
import { ACL_LAB_IDS as ACL, aclLab, NAT_LAB_IDS as NAT, natLab } from "./templates";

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

export const AWS_LABS: AwsLab[] = [NAT_LAB, ACL_LAB];
/** The first lab stands in for one that doesn't exist, such as one in a damaged save. */
export const awsLabById = (id: string | undefined): AwsLab => AWS_LABS.find((l) => l.id === id) ?? AWS_LABS[0];
