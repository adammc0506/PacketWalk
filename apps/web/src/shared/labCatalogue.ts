/**
 * How the labs are grouped and described on the Labs page and the welcome page. Ids only and no imports, so the
 * engine tests can check that every lab in labs.ts is listed exactly once. Order = the suggested order.
 */
export type LabLevel = "Starter" | "Intermediate" | "Advanced";
export const LAB_LEVELS: LabLevel[] = ["Starter", "Intermediate", "Advanced"];

export interface CatalogueEntry {
  id: string;
  level: LabLevel;
  /** What you practise, in one short line. */
  skill: string;
  /** On an AWS lab: the id of the Azure lab that teaches the same idea. The link works both ways. */
  pair?: string;
}

export interface LabGroup {
  id: string;
  title: string;
  icon: string;
  blurb: string;
  labs: CatalogueEntry[];
}

export const LAB_GROUPS: LabGroup[] = [
  {
    id: "basics", title: "Networking basics", icon: "i-vnet",
    blurb: "Peering, routes, security rules and the way out to the internet. Start here.",
    labs: [
      { id: "peer-two-vnets", level: "Starter", skill: "VNet peering, and why it isn't transitive" },
      { id: "nsg-troubleshoot", level: "Starter", skill: "Rule priority across a subnet and a NIC security group" },
      { id: "nat-gateway-outbound", level: "Intermediate", skill: "Outbound access: NAT gateway, firewall, and which one wins" },
      { id: "hub-spoke-nva", level: "Intermediate", skill: "Route tables and forwarded traffic in both directions" },
    ],
  },
  {
    id: "firewall", title: "Azure Firewall", icon: "i-fw",
    blurb: "Send traffic through a central firewall and allow only what's needed.",
    labs: [
      { id: "force-through-firewall", level: "Starter", skill: "Default routes to the firewall and a first network rule" },
      { id: "firewall-vs-nva", level: "Intermediate", skill: "Replace an appliance, then publish an app with DNAT" },
      { id: "firewall-fqdn-rule", level: "Advanced", skill: "Rules by server name, and DNS views that disagree" },
    ],
  },
  {
    id: "dns", title: "Private endpoints and DNS", icon: "i-dns",
    blurb: "Most private endpoint problems are DNS problems. Learn to spot which one.",
    labs: [
      { id: "private-endpoint-scratch", level: "Starter", skill: "Create a private endpoint and close the public one" },
      { id: "private-endpoint-dns", level: "Starter", skill: "Private DNS zone links" },
      { id: "custom-dns-forwarder", level: "Intermediate", skill: "Conditional forwarders on your own DNS server" },
      { id: "firewall-dns-proxy", level: "Intermediate", skill: "One DNS answer for every spoke, through the firewall" },
      { id: "dns-private-resolver", level: "Advanced", skill: "Inbound and outbound endpoints, forwarding rulesets" },
    ],
  },
  {
    id: "delivery", title: "Load balancing and web apps", icon: "i-lb",
    blurb: "Get users to healthy servers, and work out what a 502 or 504 is telling you.",
    labs: [
      { id: "lb-health-probe", level: "Starter", skill: "Health probes and the rule that blocks them" },
      { id: "app-gateway-502", level: "Intermediate", skill: "Backend health behind an application gateway" },
      { id: "waf-detection", level: "Intermediate", skill: "WAF Detection and Prevention, and tuning a false positive" },
      { id: "front-door-504", level: "Intermediate", skill: "Front Door origins, locked down to Front Door only" },
    ],
  },
  {
    id: "hybrid", title: "Hybrid connectivity", icon: "i-vgw",
    blurb: "Join offices and data centres to Azure with VPN, ExpressRoute and BGP.",
    labs: [
      { id: "vpn-branch", level: "Intermediate", skill: "Site-to-site VPN and gateway transit to a spoke" },
      { id: "expressroute", level: "Advanced", skill: "Circuit, private peering and reaching the spokes" },
      { id: "route-server", level: "Advanced", skill: "BGP sessions between an appliance and Route Server" },
      { id: "route-server-vpn", level: "Advanced", skill: "Branch-to-branch: swapping routes with a VPN gateway" },
    ],
  },
  {
    id: "identity", title: "Identity and access", icon: "i-dir",
    blurb: "When the network is fine and it's the permissions that say no.",
    labs: [
      { id: "rbac-peering", level: "Starter", skill: "Azure roles and scopes, granting just enough" },
      { id: "ca-compliant-device", level: "Starter", skill: "Conditional Access and device compliance" },
      { id: "entra-roles-delegate", level: "Intermediate", skill: "Microsoft Entra roles, delegated through a group" },
    ],
  },
  {
    id: "governance", title: "Landing zones and governance", icon: "i-mg",
    blurb: "Build inside the guardrails a platform team sets for the whole organisation.",
    labs: [
      { id: "landing-zone-corp", level: "Intermediate", skill: "Inherited policies, and a spoke in the Corp landing zone" },
    ],
  },
  {
    id: "devops", title: "Deploying with pipelines", icon: "i-devops",
    blurb: "Change the network through a repo and a pipeline instead of the portal.",
    labs: [
      { id: "devops-deploy-change", level: "Starter", skill: "Commit a Bicep change, read the what-if, deploy it" },
      { id: "devops-pipeline-access", level: "Intermediate", skill: "What a pipeline's identity is allowed to do" },
      { id: "devops-complete-mode", level: "Advanced", skill: "Complete mode, drift and approvals" },
    ],
  },
];

/** AWS labs, in the same shape. Lab ids are unique across both clouds. */
export const AWS_LAB_GROUPS: LabGroup[] = [
  {
    id: "aws-basics", title: "VPC basics", icon: "i-vnet",
    blurb: "Routes, the way out to the internet, peering, and the two kinds of firewall rules. Start here.",
    labs: [
      { id: "aws-private-subnet-internet", level: "Starter", skill: "NAT gateways and route tables", pair: "nat-gateway-outbound" },
      { id: "aws-peer-two-vpcs", level: "Starter", skill: "VPC peering, routes on both sides, and why it isn't transitive", pair: "peer-two-vnets" },
      { id: "aws-nacl-return-traffic", level: "Starter", skill: "Network ACLs are stateless, security groups aren't", pair: "nsg-troubleshoot" },
    ],
  },
  {
    id: "aws-endpoints-dns", title: "VPC endpoints and DNS", icon: "i-vpce",
    blurb: "Reach services such as Amazon S3 without a NAT gateway in between, and look up names on other networks.",
    labs: [
      { id: "aws-s3-gateway-endpoint", level: "Starter", skill: "Gateway endpoints, prefix lists and the more specific route" },
      { id: "aws-resolver-on-premises", level: "Intermediate", skill: "Outbound Resolver endpoints, forward rules and their VPCs", pair: "dns-private-resolver" },
    ],
  },
  {
    id: "aws-delivery", title: "Load balancing and web apps", icon: "i-lb",
    blurb: "Get requests to healthy servers, and work out what the load balancer's errors are telling you.",
    labs: [
      { id: "aws-alb-unhealthy-targets", level: "Intermediate", skill: "Target health, the targets' security group and health check paths", pair: "app-gateway-502" },
    ],
  },
  {
    id: "aws-many-vpcs", title: "Connecting many VPCs", icon: "i-tgw",
    blurb: "One transit gateway for all of them, a say in who can talk to whom, and a firewall in between.",
    labs: [
      { id: "aws-tgw-isolate-dev", level: "Intermediate", skill: "Transit gateway route tables: associations and propagations" },
      { id: "aws-inspect-between-vpcs", level: "Advanced", skill: "A central firewall, routes in both directions, and appliance mode", pair: "force-through-firewall" },
    ],
  },
  {
    id: "aws-hybrid", title: "Connecting your own sites", icon: "i-vgw",
    blurb: "Join offices and data centres to your VPCs, and find out which direction is missing a route.",
    labs: [
      { id: "aws-vpn-branch", level: "Intermediate", skill: "Site-to-Site VPN: route propagation and static IP prefixes", pair: "vpn-branch" },
    ],
  },
  {
    id: "aws-governance", title: "Many accounts", icon: "i-org",
    blurb: "Accounts, organizational units and the policies on them: who may build what, and where.",
    labs: [
      { id: "aws-scp-blocks-vpc", level: "Intermediate", skill: "Service control policies, where they're attached, and working across accounts", pair: "landing-zone-corp" },
    ],
  },
  {
    id: "aws-code", title: "Infrastructure as code", icon: "i-code",
    blurb: "Networks from templates: see what a change will do before you make it, and what was changed by hand.",
    labs: [
      { id: "aws-change-set-replaces-vpc", level: "Intermediate", skill: "CloudFormation change sets, replacement and drift", pair: "devops-complete-mode" },
    ],
  },
];

/** The lab in the other cloud that teaches the same idea, whichever side is asked. */
export function pairedLab(id: string, azure: LabGroup[] = LAB_GROUPS, aws: LabGroup[] = AWS_LAB_GROUPS): { cloud: "azure" | "aws"; id: string } | undefined {
  const labs = aws.flatMap((g) => g.labs);
  const mine = labs.find((l) => l.id === id);
  if (mine) return mine.pair && azure.some((g) => g.labs.some((l) => l.id === mine.pair)) ? { cloud: "azure", id: mine.pair } : undefined;
  const other = labs.find((l) => l.pair === id);
  return other && { cloud: "aws", id: other.id };
}

export const LAB_ORDER: string[] = LAB_GROUPS.flatMap((g) => g.labs.map((l) => l.id));
export const AWS_LAB_ORDER: string[] = AWS_LAB_GROUPS.flatMap((g) => g.labs.map((l) => l.id));
export const groupIn = (groups: LabGroup[], id: string) => groups.find((g) => g.labs.some((l) => l.id === id));
/** The next lab in the suggested order that isn't done yet (looking after `id` first, then from the top). */
export function nextLab(id: string, done: string[], order: string[] = LAB_ORDER): string | undefined {
  const i = order.indexOf(id);
  return [...order.slice(i + 1), ...order.slice(0, Math.max(i, 0))].find((x) => !done.includes(x));
}
