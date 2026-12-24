/**
 * Data for the "Landing zones explained" page. No imports, so the engine tests can check it.
 *
 * The tree is the management group hierarchy from Learn (cloud-adoption-framework/ready/landing-zone/design-area/
 * resource-org-management-groups, table "Management groups in the Azure landing zone architecture"), including the
 * newer Security and Local groups. The example subscriptions under it are made up. The rules are the ones the
 * landing zone starter assigns (landingZoneTemplate in templates.ts, which cites the Azure landing zones library).
 */
export interface LzNode {
  id: string;
  name: string;
  kind: "root" | "group" | "subscription";
  parent?: string;
  /** Who looks after it. */
  owner: "Platform team" | "Workload team" | "Anyone experimenting" | "Nobody by default";
  what: string;
  holds: string[];
  tip?: string;
}

export const LZ_NODES: LzNode[] = [
  { id: "tenant", name: "Tenant root group", kind: "root", owner: "Nobody by default",
    what: "The top of the tree. Every management group and subscription in the organisation's Microsoft Entra tenant sits under it.",
    holds: ["One child: the organisation's own top group"],
    tip: "Keep it almost empty. Anything assigned here reaches everything, which makes problems hard to trace." },
  { id: "org", name: "Contoso", kind: "group", parent: "tenant", owner: "Platform team",
    what: "The organisation's own top group (the \"intermediate root\"). It means the real root never has to be used, and existing subscriptions can be moved in when they're ready.",
    holds: ["All the groups below"],
    tip: "The platform team's access is assigned here, so it reaches every subscription. Learn recommends making that access temporary with Privileged Identity Management." },

  { id: "platform", name: "Platform", kind: "group", parent: "org", owner: "Platform team",
    what: "The shared services every workload relies on. Built once, run by one central team.",
    holds: ["Security", "Management", "Connectivity", "Identity"] },
  { id: "security", name: "Security", kind: "group", parent: "platform", owner: "Platform team",
    what: "Tools for the security team, kept apart from day-to-day operations.",
    holds: ["Microsoft Sentinel", "Syslog collectors"] },
  { id: "management", name: "Management", kind: "group", parent: "platform", owner: "Platform team",
    what: "Central monitoring and operations.",
    holds: ["Azure Monitor Logs workspace"] },
  { id: "connectivity", name: "Connectivity", kind: "group", parent: "platform", owner: "Platform team",
    what: "The network hub that everything internal passes through.",
    holds: ["Hub virtual network or Virtual WAN", "Azure Firewall", "VPN and ExpressRoute gateways", "Private DNS zones"] },
  { id: "identity", name: "Identity", kind: "group", parent: "platform", owner: "Platform team",
    what: "Domain services that workloads sign in against.",
    holds: ["Domain controllers (AD DS)", "Microsoft Entra Domain Services"] },

  { id: "landingzones", name: "Landing zones", kind: "group", parent: "org", owner: "Platform team",
    what: "The parent of every workload. The rules here are the ones all workloads share, whatever they do.",
    holds: ["Corp", "Online", "Local"],
    tip: "Groups below it are split by what a workload needs, not by department or environment." },
  { id: "corp", name: "Corp", kind: "group", parent: "landingzones", owner: "Platform team",
    what: "For internal workloads that need the corporate network. They reach it through the hub, never by their own gateway.",
    holds: ["Subscriptions for internal apps", "Spoke networks peered to the hub"] },
  { id: "online", name: "Online", kind: "group", parent: "landingzones", owner: "Platform team",
    what: "For workloads that face the internet directly, or don't need a virtual network at all.",
    holds: ["Subscriptions for public websites and APIs"] },
  { id: "local", name: "Local", kind: "group", parent: "landingzones", owner: "Platform team",
    what: "For Azure Local clusters and the workloads that run on them. They need a different set of policies.",
    holds: ["Subscriptions for Azure Local clusters and their apps"] },

  { id: "sandbox", name: "Sandboxes", kind: "group", parent: "org", owner: "Platform team",
    what: "A place to try things. The rules are looser, but it's cut off from Corp and Online.",
    holds: ["Test subscriptions"],
    tip: "A good default home for new subscriptions, so none land under the tenant root group by accident." },
  { id: "decommissioned", name: "Decommissioned", kind: "group", parent: "org", owner: "Platform team",
    what: "Where cancelled subscriptions wait. Azure deletes them after 30 to 60 days.",
    holds: ["Cancelled subscriptions"] },

  { id: "sub-security", name: "Security", kind: "subscription", parent: "security", owner: "Platform team", what: "The security team's subscription.", holds: ["Microsoft Sentinel"] },
  { id: "sub-management", name: "Management", kind: "subscription", parent: "management", owner: "Platform team", what: "The monitoring subscription.", holds: ["Logs workspace"] },
  { id: "sub-connectivity", name: "Connectivity", kind: "subscription", parent: "connectivity", owner: "Platform team", what: "The hub network's subscription.", holds: ["Hub VNet", "Azure Firewall", "Gateways"] },
  { id: "sub-identity", name: "Identity", kind: "subscription", parent: "identity", owner: "Platform team", what: "The domain controllers' subscription.", holds: ["Domain controllers", "Their VNet, peered to the hub"] },
  { id: "sub-hr-prod", name: "HR app, production", kind: "subscription", parent: "corp", owner: "Workload team",
    what: "One environment of one workload. The HR app team owns what's inside it, within the rules it inherits.", holds: ["Spoke VNet peered to the hub", "App servers", "Database"],
    tip: "Development and production are separate subscriptions in the same group, so both follow the same rules." },
  { id: "sub-hr-dev", name: "HR app, development", kind: "subscription", parent: "corp", owner: "Workload team",
    what: "The same workload's development environment: its own subscription, next to production rather than in a \"dev\" management group.", holds: ["The same resources, smaller"] },
  { id: "sub-shop", name: "Web shop", kind: "subscription", parent: "online", owner: "Workload team",
    what: "A public website. It publishes itself and doesn't need the hub.", holds: ["Front Door", "Load balancer", "Web servers"] },
  { id: "sub-factory", name: "Factory cluster", kind: "subscription", parent: "local", owner: "Workload team",
    what: "An Azure Local cluster on the factory floor, managed from Azure.", holds: ["Azure Local cluster", "Its virtual machines"] },
  { id: "sub-sandbox", name: "Sandbox 01", kind: "subscription", parent: "sandbox", owner: "Anyone experimenting",
    what: "Somewhere to try a service without touching anything real.", holds: ["Whatever you're testing"] },
  { id: "sub-old", name: "Old intranet", kind: "subscription", parent: "decommissioned", owner: "Platform team",
    what: "A cancelled subscription waiting to be deleted.", holds: ["Nothing in use"] },
];

export const lzNode = (id: string) => LZ_NODES.find((n) => n.id === id)!;
export const lzChildren = (id: string) => LZ_NODES.filter((n) => n.parent === id);
/** The node's parents, nearest first. */
export function lzAncestors(id: string): string[] {
  const out: string[] = [];
  for (let n = lzNode(id); n.parent; n = lzNode(n.parent)) out.push(n.parent);
  return out;
}
/** Does something assigned at `scope` reach `id`? (Assignments apply at the scope and everything below it.) */
export const lzReaches = (scope: string, id: string) => scope === id || lzAncestors(id).includes(scope);

/** Things assigned at one or more scopes, to show inheritance. */
export interface LzAssignment { id: string; kind: "Policy" | "Access"; label: string; scopes: string[]; effect: string; why: string }
export const LZ_ASSIGNMENTS: LzAssignment[] = [
  { id: "nsg", kind: "Policy", label: "Subnets need a security group", scopes: ["landingzones", "identity"], effect: "A subnet without a network security group is refused.",
    why: "Assigned once at Landing zones, so Corp, Online and Local all get it, and so will every subscription added later. Identity sits under Platform, out of its reach, so it needs its own assignment." },
  { id: "hybrid", kind: "Policy", label: "No gateways of your own", scopes: ["corp"], effect: "VPN, ExpressRoute and Virtual WAN gateways are refused.",
    why: "Assigned at Corp only. Corp workloads have to reach the office through the hub, where the platform team's firewall can see the traffic." },
  { id: "public-ip", kind: "Policy", label: "No public IP addresses", scopes: ["identity"], effect: "Creating a public IP address is refused.",
    why: "Assigned at Identity. Domain controllers should never be reachable from the internet." },
  { id: "sandbox", kind: "Policy", label: "Sandbox isolation", scopes: ["sandbox"], effect: "Gateways, and peering to another subscription, are refused.",
    why: "Assigned at Sandboxes. People can try almost anything, but they can't connect an experiment to the real network." },
  { id: "platform-owner", kind: "Access", label: "Platform team's access", scopes: ["org"], effect: "The platform team can work in every subscription.",
    why: "Roles are inherited the same way policies are. One assignment near the top reaches everything, which is why it should be rare and time-limited." },
  { id: "hr-access", kind: "Access", label: "HR app team's access", scopes: ["sub-hr-prod", "sub-hr-dev"], effect: "The HR app team can work in its own two subscriptions.",
    why: "Workload teams get roles on their own subscriptions, not on a management group. On Corp, they'd get everyone else's internal apps too." },
];
/** What applies at a node, and where each one is assigned. */
export const lzRulesAt = (id: string) => LZ_ASSIGNMENTS.flatMap((a) => a.scopes.filter((s) => lzReaches(s, id)).map((s) => ({ assignment: a, from: s })));

/** "Where does it go?": each answer is a management group that holds subscriptions. */
export const LZ_SCENARIOS: { text: string; answer: string; why: string }[] = [
  { text: "A payroll app for staff. It has to reach a database in the head office.", answer: "corp", why: "It's internal and needs the corporate network, so it belongs in Corp and connects through the hub." },
  { text: "A public online shop. It never talks to the office network.", answer: "online", why: "Its users come from the internet and it doesn't need the hub, so Online fits." },
  { text: "The firewall that all internal traffic passes through.", answer: "connectivity", why: "It's a shared network service, so the platform team runs it in Connectivity." },
  { text: "Two new domain controllers.", answer: "identity", why: "Domain services that other workloads rely on live in Identity, where public IP addresses are refused." },
  { text: "A developer wants to try a new Azure service this afternoon.", answer: "sandbox", why: "Sandboxes have looser rules and are cut off from the real network, so nothing can go badly wrong." },
  { text: "The central workspace that collects everyone's logs.", answer: "management", why: "Monitoring is shared by everyone, so it sits in Management." },
  { text: "A development copy of the payroll app.", answer: "corp", why: "Same workload, same rules. It gets its own subscription next to production in Corp, not a \"development\" group." },
  { text: "Microsoft Sentinel for the security team.", answer: "security", why: "Security tooling has its own group, separate from day-to-day monitoring." },
];

/** The levels a deployment passes through, widest first. */
export const LZ_LEVELS: { name: string; example: string; what: string; use: string; remember: string }[] = [
  { name: "Tenant", example: "contoso.com", what: "The organisation's Microsoft Entra directory: its users, groups and devices.", use: "Sign-in and identity for everything below.", remember: "A subscription trusts one tenant at a time." },
  { name: "Management group", example: "Corp", what: "A folder for subscriptions, and for other management groups.", use: "Rules that many subscriptions share.", remember: "Up to six levels deep below the root. Aim for three or four." },
  { name: "Subscription", example: "HR app, production", what: "The unit you hand to a team, and the one you get billed by.", use: "One environment of one workload, with its own limits and access.", remember: "It has exactly one parent management group." },
  { name: "Resource group", example: "rg-hr-network", what: "A container for resources that live and die together.", use: "Deploying, updating and deleting a set of resources as one.", remember: "A resource is in exactly one group, and deleting the group deletes what's in it." },
  { name: "Resource", example: "vnet-hr", what: "The thing itself: a virtual network, a VM, a database.", use: "The actual work.", remember: "It inherits every policy and role from all the levels above." },
];

/** How it gets built. Learn design-area/subscription-vending: platform subscriptions, platform, subscription vending, workloads. */
export const LZ_BUILD: { title: string; who: string; text: string }[] = [
  { title: "Create the platform subscriptions", who: "Platform team", text: "Subscriptions for connectivity, identity, management and security." },
  { title: "Build the platform", who: "Platform team", text: "The management groups, their policies, and the shared services such as the hub network." },
  { title: "Set up subscription vending", who: "Platform team", text: "A standard way for teams to ask for a subscription. It arrives in the right group with networking, access and a budget in place." },
  { title: "Deploy workloads", who: "Workload teams", text: "Teams deploy into their own subscriptions, usually with a pipeline. The inherited policies check every change." },
];

export type LzPlace = "onprem" | "hub" | "identity" | "corp" | "internet" | "online" | "sandbox";
export const LZ_JOURNEYS: { id: string; label: string; path: LzPlace[]; blocked?: boolean; steps: string[]; lab?: { id: string; label: string } }[] = [
  { id: "office", label: "Internal app to the office", path: ["corp", "hub", "onprem"],
    steps: ["The app's network is a spoke, peered to the hub.", "Its route table sends everything to the hub's firewall, which decides what's allowed.", "The hub's VPN or ExpressRoute gateway carries it to the office."], lab: { id: "vpn-branch", label: "Lab: reach a spoke from a branch office" } },
  { id: "signin", label: "Internal app to a domain controller", path: ["corp", "hub", "identity"],
    steps: ["Corp and Identity aren't peered with each other, only with the hub.", "So the traffic goes up to the hub's firewall and back down.", "The firewall allows just the ports sign-in needs."], lab: { id: "landing-zone-corp", label: "Lab: build a spoke in Corp" } },
  { id: "customer", label: "Customer to the web shop", path: ["internet", "online"],
    steps: ["Online workloads publish themselves, for example with Front Door or a public load balancer.", "The hub isn't involved, so a busy shop doesn't load the corporate network."], lab: { id: "front-door-504", label: "Lab: publish a site with Front Door" } },
  { id: "sandbox", label: "Sandbox to an internal app", path: ["sandbox", "corp"], blocked: true,
    steps: ["Someone tries to peer a sandbox network with Corp.", "The Sandboxes policy refuses peering to another subscription, so the connection is never created."] },
];
