/**
 * Data for AWS's "Landing zones explained" page. No React here, so the engine's tests can check it.
 *
 * Pages, all in https://docs.aws.amazon.com/. For the tree, the whitepaper "Organizing Your AWS Environment Using Multiple Accounts" (whitepapers/latest/organizing-your-aws-environment/):
 * recommended-ous-and-accounts.html, foundational-ous.html (Log Archive, Security Tooling, Network, Shared Services), application-ous.html (Prod and Test), experimental-ous.html (Sandbox), procedural-ous.html (Suspended) and
 * design-principles-for-your-multi-account-strategy.html. The same accounts are in the AWS Security Reference Architecture: prescriptive-guidance/latest/security-reference-architecture/account-structure.html and network.html.
 * For the levels: organizations/latest/userguide/orgs_getting-started_concepts.html. For the management account and closed accounts: orgs_best-practices_mgmt-acct.html and orgs_manage_ous_best_practices.html, same guide.
 * The words "landing zone", "control" and "Account Factory": controltower/latest/userguide/what-is-control-tower.html.
 * The rules are the ones that the landing zone starter has (`landingZoneTemplate` in templates.ts), which cites the pages for each. The names of the company's accounts are made up.
 */
import { lzMap, type LzAssignment, type LzJourney, type LzLevel, type LzNode, type LzScenario, type LzStep } from "../shared/landingZoneMap";

const PLATFORM = "Platform team", TEAM = "Workload team";

export const LZ_NODES: LzNode[] = [
  { id: "root", name: "Root", kind: "root", owner: PLATFORM,
    what: "The top of the tree. AWS makes it together with the organization, and there's exactly one. Every account sits somewhere under it.",
    holds: ["The management account", "The organizational units (OUs) below"],
    tip: "A policy attached here counts for every member account, so AWS strongly recommends testing it on a few accounts first." },

  { id: "management", name: "Management account", kind: "subscription", parent: "root", owner: PLATFORM,
    what: "The account that the organization was created from. It creates accounts, attaches policies and pays the bill.",
    holds: ["The organization itself", "As little else as possible"],
    tip: "Service control policies don't limit it, wherever they're attached. That's why AWS says to keep workloads out of it and to let few people in." },

  { id: "security", name: "Security", kind: "group", parent: "root", owner: "Security team",
    what: "Accounts for security, governance and compliance, apart from everything they watch over.",
    holds: ["Log archive", "Security tooling"] },
  { id: "infrastructure", name: "Infrastructure", kind: "group", parent: "root", owner: PLATFORM,
    what: "What everyone shares: the network, and central IT services. No applications belong in here.",
    holds: ["Network", "Shared services"] },
  { id: "workloads", name: "Workloads", kind: "group", parent: "root", owner: PLATFORM,
    what: "The parent of every application. The rules all workloads share are attached here.",
    holds: ["Prod", "Test"],
    tip: "AWS recommends grouping by function or by the controls that accounts need, not by the company's departments." },
  { id: "prod", name: "Prod", kind: "group", parent: "workloads", owner: PLATFORM,
    what: "Workloads that customers or staff depend on.", holds: ["An account for each workload, or for a few that belong together"] },
  { id: "test", name: "Test", kind: "group", parent: "workloads", owner: PLATFORM,
    what: "The same workloads before they go live. AWS recommends keeping production and non-production in separate accounts.", holds: ["Test accounts of the workloads"] },
  { id: "sandbox", name: "Sandbox", kind: "group", parent: "root", owner: PLATFORM,
    what: "Where people try things. The rules are looser, and it's cut off from the company's networks.",
    holds: ["An account per person or small team"],
    tip: "AWS suggests a spending budget for each sandbox, and clearing them out regularly." },
  { id: "suspended", name: "Suspended", kind: "group", parent: "root", owner: PLATFORM,
    what: "Where closed accounts wait until they're deleted. A policy here denies every action.",
    holds: ["Closed accounts"],
    tip: "Moving an account here doesn't close it. That's a separate step." },

  { id: "log-archive", name: "Log archive", kind: "subscription", parent: "security", owner: "Security team",
    what: "One place for the logs of all accounts. Tools elsewhere read them through read-only roles.", holds: ["Logs from every account"] },
  { id: "security-tooling", name: "Security tooling", kind: "subscription", parent: "security", owner: "Security team",
    what: "Where the security team works from. Also called the audit account.", holds: ["Administration of AWS's security services", "View-only access to all accounts, for investigations"] },
  { id: "network", name: "Network", kind: "subscription", parent: "infrastructure", owner: PLATFORM,
    what: "The hub of the network. Traffic between accounts, to your own sites and to the internet goes through here.", holds: ["A transit gateway, shared with other accounts", "A VPC with NAT gateways for the way out", "VPN and Direct Connect", "Often a firewall in an inspection VPC"] },
  { id: "shared-services", name: "Shared services", kind: "subscription", parent: "infrastructure", owner: PLATFORM,
    what: "Central IT services that many accounts use.", holds: ["For example a directory, or tools for deployments"] },
  { id: "shop-prod", name: "shop-prod", kind: "subscription", parent: "prod", owner: TEAM,
    what: "The web shop that customers use. Its team owns what's in it, within the rules from above.", holds: ["A VPC attached to the shared transit gateway", "Servers and databases"] },
  { id: "shop-test", name: "shop-test", kind: "subscription", parent: "test", owner: TEAM,
    what: "The next version of the shop. Whatever goes wrong here can't touch shop-prod.", holds: ["The same, smaller"] },
  { id: "sandbox-01", name: "sandbox-01", kind: "subscription", parent: "sandbox", owner: "Anyone experimenting",
    what: "Somewhere to try a service without touching anything real.", holds: ["Whatever is being tried out"] },
  { id: "old-intranet", name: "old-intranet", kind: "subscription", parent: "suspended", owner: PLATFORM,
    what: "An account that was closed. For 90 days it could still be reopened.", holds: ["Nothing in use"] },
];

export const LZ_RULES: LzAssignment[] = [
  { id: "central", kind: "SCP", label: "No networks of your own", scopes: ["workloads"], effect: "Creating a VPC, subnet, route or internet gateway is refused, except for one role that the platform team uses.",
    why: "Attached once at Workloads, so Prod and Test both have it, and so will every account that's added. The network account isn't under it, and has to stay free to build." },
  { id: "stay", kind: "SCP", label: "Nobody leaves", scopes: ["root"], except: ["management"], effect: "A member account can't leave the organization or close itself.",
    why: "One of the few policies AWS recommends attaching to the root. It reaches every member account, but not the management account: no service control policy does." },
  { id: "apart", kind: "SCP", label: "Sandboxes stay apart", scopes: ["sandbox"], effect: "Attaching a VPC to a transit gateway, peering and VPN connections are refused.",
    why: "People can try almost anything in a sandbox, but they can't connect it to the real network." },
  { id: "nothing", kind: "SCP", label: "Closed for everything", scopes: ["suspended"], effect: "Every action is refused.",
    why: "AWS recommends this for accounts that are waiting to be deleted." },
  { id: "share", kind: "Share", label: "The shared transit gateway", scopes: ["workloads"], effect: "Accounts can attach their VPCs to the network account's transit gateway.",
    why: "AWS Resource Access Manager shares it with the whole OU, so an account has access as soon as it's moved in. Sandboxes don't get it." },
];

/** "Where does it go?": each answer is an OU that holds accounts. */
export const LZ_QUESTIONS: LzScenario[] = [
  { text: "The online shop that customers buy from.", answer: "prod", why: "People depend on it, so it's production, in an account of its own under Workloads." },
  { text: "The transit gateway that every workload attaches to.", answer: "infrastructure", why: "It's shared, so it lives in the network account, under Infrastructure." },
  { text: "The next release of the shop, before customers see it.", answer: "test", why: "Same workload, but not production. A separate account under Test keeps mistakes away from the real shop." },
  { text: "The logs of all accounts, kept for auditors.", answer: "security", why: "They go to the log archive account, where the people who are being logged can't change them." },
  { text: "A developer wants to try a new AWS service this afternoon.", answer: "sandbox", why: "Sandbox accounts are for experiments, and aren't connected to anything real." },
  { text: "The account of a product that was closed down last week.", answer: "suspended", why: "It waits in Suspended until AWS deletes it, and until then nobody can do anything in it." },
  { text: "A firewall that inspects traffic between all VPCs.", answer: "infrastructure", why: "AWS puts the inspection VPC in the network account, and nothing else in that VPC." },
  { text: "The tools with which the security team investigates incidents.", answer: "security", why: "They have an account of their own, security tooling, that only the security team gets into." },
];

export const LZ = lzMap(LZ_NODES, LZ_RULES, LZ_QUESTIONS);

export const LZ_LEVELS: LzLevel[] = [
  { name: "Organization", example: "o-landingzone1", what: "All of a company's AWS accounts, managed together from one of them, the management account.", use: "One bill, and one place for rules.", remember: "An account belongs to one organization at a time." },
  { name: "Root", example: "Root", what: "The top container of the tree. AWS creates it with the organization.", use: "The few rules that every member account needs.", remember: "There's only one. It isn't the root user, which is an account's first sign-in." },
  { name: "Organizational unit (OU)", example: "Workloads", what: "A group of accounts, and of other OUs.", use: "Rules that many accounts share.", remember: "Up to five levels deep. AWS advises using only as many as really help." },
  { name: "Account", example: "shop-prod", what: "A boundary for security, access and cost, and the unit you hand to a team.", use: "One workload, or a few that belong together.", remember: "Most quotas count per account, and it sits in one OU, or right under the root." },
  { name: "Resource", example: "vpc-0a1b2c3d", what: "The thing itself: a VPC, an instance, a bucket.", use: "The actual work.", remember: "A policy above can stop you creating it, even with administrator access." },
];

export const LZ_BUILD: LzStep[] = [
  { title: "Create the first accounts", who: PLATFORM, text: "The organization, its OUs, and accounts for logs, security tooling and the network." },
  { title: "Attach the guardrails", who: PLATFORM, text: "Service control policies on the OUs, tested on a few accounts before they reach many." },
  { title: "Build the shared network", who: PLATFORM, text: "A transit gateway in the network account, shared with the workloads, and one way out to the internet." },
  { title: "Hand out accounts", who: "Platform and workload teams", text: "Each workload gets an account in the right OU, with its network ready. AWS Control Tower has Account Factory for this." },
];

export type AwsLzPlace = "onprem" | "hub" | "egress" | "prod" | "test" | "internet" | "sandbox";
export const LZ_JOURNEYS: LzJourney[] = [
  { id: "out", label: "Workload to the internet", path: ["prod", "hub", "egress", "internet"],
    steps: ["shop-prod has no internet gateway. Its VPC sends everything to the transit gateway that the network account shares.", "The transit gateway sends it on to the egress VPC, also in the network account.", "A NAT gateway there passes it to the internet, with its own public address."], lab: { id: "aws-scp-blocks-vpc", label: "Lab: an SCP blocks the new VPC" } },
  { id: "office", label: "Office to a workload", path: ["onprem", "hub", "prod"],
    steps: ["The office has one VPN or Direct Connect link, to the network account.", "It ends at the transit gateway, which knows the way to each workload.", "So a new account needs no link of its own."], lab: { id: "aws-vpn-branch", label: "Lab: the branch can't reach the VPC" } },
  { id: "apart", label: "Test to production", path: ["test", "hub", "prod"], blocked: true, stop: [286, 195],
    steps: ["Both are attached to the same transit gateway, so there could be a way.", "Its route table for workloads has a blackhole route for the company's own addresses, and drops this traffic."], lab: { id: "aws-tgw-isolate-dev", label: "Lab: keep dev apart from prod" } },
  { id: "sandbox", label: "Sandbox to a workload", path: ["sandbox", "hub"], blocked: true,
    steps: ["Someone tries to attach a sandbox VPC to the transit gateway.", "It isn't shared with the OU Sandbox, and the policy there refuses the attachment as well."] },
];
