# AWS build: implementation steps

Adam approved this on 2026-12-24. Design and reasons: "PacketWalk for AWS: roadmap and navigation plan"
(https://claude.ai/artifact/Uj4JMJaTtgrtHiRQ6gDe6V). Where that doc and this file differ, this file wins.

## Working now

Claim: 7.3 by 0b42a77c at 2026-12-25T22:42:52Z

## Claiming a step

Two scheduled tasks start runs 30 minutes apart, so runs can overlap. The claim line above is the lock.

1. `git pull`, then read the claim line. If it names a claim less than 90 minutes old (compare `date -u`), another run is
   working: change nothing, send no message, and end.
2. Otherwise replace it with `Claim: <step> by <random id> at <UTC ISO time>`, commit only this file and push to main.
   If the push is rejected, someone else got there first: `git fetch && git reset --hard origin/main` and go back to 1.
   Never force-push.
3. An older claim means a run died. Take over its step: check `git log` and this file for what it finished.
4. The commit that ships the step also ticks it, adds its notes, and sets `Claim: none`. Don't push half-built work. If a
   step can't be finished, push the part that works and passes the checks, write what's left under the step, release the claim.
5. Before pushing, fetch and check the claim is still yours. If it isn't, stop and leave the other run's work alone.
   Release the claim even when a run ends early.

## Working rules

- One step per run. A step too big for one run may be split: add 1.2a, 1.2b here.
- Azure must not change behaviour, apart from the navigation in milestone 0. Its tests always pass unmodified (import paths
  aside). Its saves (`packetwalk.topology.v1`, `.guide.v1`, `.sandbox.v1`) always load.
- Every AWS rule comes from docs.aws.amazon.com and is cited in a code comment. Lines below marked (verify) are from general
  knowledge. If AWS docs disagree with this file, follow the docs and correct this file.
- The two models stay separate: no Azure types in `src/aws`, no AWS types in `src/azure`. Code both need goes in `shared`.
- Use AWS console words on AWS pages (VPC, security group, Actions, Tags), never Azure ones. No AWS logos or icons: draw our own.
- Each feature step adds engine functions with unit tests, UI (list, create, detail, delete), validation, map and search
  entries, a crosswalk row, and export to CloudFormation and Terraform aws. Import comes in milestone 8.
- AWS actions refuse with the EC2 API's own error codes and wording where the docs give them.
- Labs: a template, guided steps ticked by marks, a `labCatalogue.ts` entry, an engine test of the broken state and the fix,
  and a finished gallery template. Pair each with its Azure lab where one exists.
- Never call real AWS. Everything is simulated.

## Never break what works; be right by vendor docs

Adam's two priorities (2026-12-24). They beat speed: a slower, correct step is better than a fast one.

Before every push that changes code:
1. Typecheck, all tests and the build pass. Never delete, skip or loosen a test to get there. If an existing test looks wrong, prove
   it from vendor docs and say so in the commit message.
2. Serve the built site locally (`npm run preview -w @packetwalk/web`, or `npx vite preview` in `apps/web`) and run
   `scripts/smoke-live.cjs <local url>` and `scripts/regression.cjs <local url>`. Any FAIL = don't push.

After the deploy, run both against the live site. If something is broken and not fixed within about 15 minutes, `git revert` the
step, push, confirm the site is healthy again, then fix it calmly.

Vendor docs, for every step:
1. Open the vendor page for each rule before coding it. A search snippet, memory or this file isn't a source.
2. Put the page URL in the code comment, and test the rule with the documented example or limit where there is one.
3. When the step works, compare each rule in the diff with its page again, trying to prove it wrong. Record in the step's notes the
   pages used and anything simplified.
4. If the docs don't settle a rule, don't guess: leave it out, or show "not simulated" on screen, and note it here.
5. Milestones 2, 4, 6 and 8 end with a correctness review of everything built so far. An Azure rule found wrong is fixed
   too, in its own commit, with the Microsoft Learn page cited.

## Decisions

- One site, an Azure | AWS switch, `#/azure/...` and `#/aws/...`; `#/welcome`, `#/labs` and `#/compare` are shared.
- Simulated Region eu-west-2 (London), Availability Zones eu-west-2a, b, c. One Region only.
- Milestones in the order below. The grouped Azure menu ships first.
- The AWS side said "Preview" in the switch until milestone 2 was done (step 2.4b).

## Rules already checked in AWS docs

- Subnets are /16 to /28; 5 addresses reserved: network, .1 router, .2 reserved (DNS is VPC base + 2), .3, broadcast.
  https://docs.aws.amazon.com/vpc/latest/userguide/subnet-sizing.html
- Security groups: allow rules only, all rules evaluated, stateful. Network ACLs: allow and deny, ascending order until a match,
  stateless. https://docs.aws.amazon.com/vpc/latest/userguide/infrastructure-security.html
- Network ACL rules are numbered 1-32766, evaluated as traffic enters or leaves the subnet and NOT within a subnet. They don't
  filter Amazon DNS, DHCP or instance metadata. https://docs.aws.amazon.com/vpc/latest/userguide/vpc-network-acls.html
- Every network ACL ends in an undeletable `*` deny in each direction; response traffic needs its own rule (ephemeral 1024-65535
  covers most clients). https://docs.aws.amazon.com/vpc/latest/userguide/custom-network-acl.html
- NAT gateways are zonal (hosted in a public subnet) or regional (no public subnet, its own route table).
  https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateways-regional.html
- Peering: no overlapping CIDRs (any block), not transitive, no use of the peer's IGW, NAT, VPN, Direct Connect or gateway
  endpoint. Same-Region peers can reference each other's security groups.
  https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-basics.html
- Transit Gateway: an attachment is associated with one TGW route table and can propagate to several; static beats propagated;
  TGW peering is static only; VPC route tables need a route to the TGW; the TGW needs an attachment subnet in the sender's AZ.
  https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html
- Gateway endpoints (S3, DynamoDB): a prefix-list route in chosen route tables, no charge.
  https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html
- Route 53 VPC Resolver: the most specific matching rule wins; rule types forward, system, delegation.
  https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-overview-DSN-queries-to-vpc.html
- Reachability Analyzer models configuration, sends no packets, ignores target health, reports the blocking component, and needs
  source and destination in one Region. https://docs.aws.amazon.com/vpc/latest/reachability/how-reachability-analyzer-works.html

## Steps

### Milestone 0: two-cloud shell

- [x] **0.0 Safety net.** Before any navigation change, add `scripts/regression.cjs` (Playwright, takes a base URL like smoke-live.cjs):
  opens every side-menu page and one detail page per resource kind, starts every Azure lab and gallery template, checks a heading and no
  console errors, completes "Peer two VNets" end to end, and loads fixture saves captured from today's site (lab half done, sandbox).
  Store the fixtures in `scripts/fixtures/`.
  Done when: it passes on the live site as it is today. AWS pages and labs are added to it as they ship.
- [x] **0.1 Grouped Azure menu.** Turn the flat `NAV` list in `main.tsx` into collapsible groups: Start, Networking, Security, DNS,
  Hybrid, Delivery, Governance, Identity, Code. The current page's group opens; opened groups are remembered (try/catch storage).
  Buttons with `aria-expanded`. Addresses don't change.
  Done when: all of today's links are still reachable by keyboard and on a phone; smoke check covers opening a group.
- [x] **0.2 Azure under `#/azure/`.** `href()` writes `#/azure/...`; a second helper writes shared addresses (`labs`, `welcome`,
  later `compare`). Every old address redirects with `location.replace`, tab and encoded ids kept. Page code and lab marks keep
  seeing the route without `azure/`, so half-finished labs still tick. Search splits addresses by position: fix it.
  Done when: tests cover the redirect function; smoke check opens five old addresses; a lab half done before the change completes.
- [x] **0.3 Engine folders.** `git mv` the engine into `src/azure` and `src/shared` (ip, yaml, hcl first; split others only when AWS
  needs them). `index.ts` exports the same names. Add empty `src/aws`, exported as the namespace `aws` because names such as
  Subnet and RouteTable clash. Same split in `apps/web/src`. No behaviour change.
  Done when: Azure tests pass with only import paths edited.
- [x] **0.4 Cloud switch and AWS shell.** Azure | AWS control in the top bar that returns to the last page in each cloud. AWS area with
  console home, Region label, its own menu list and search. Separate AWS store with keys `packetwalk.aws.topology.v1`,
  `.aws.guide.v1`, `.aws.sandbox.v1`. The Azure account switcher and its banners show in Azure only. Menu shows only built pages.
  Done when: switching both ways loses nothing in either cloud; the top bar fits an iPhone; smoke check covers the round trip.
- [x] **0.5 Shared pages.** Labs page Cloud filter (Azure, AWS, both) and paired-lab links; Welcome lets you pick a cloud; Compare page
  from `crosswalk.ts` (Azure page, AWS page, the difference that matters), with unbuilt AWS pages shown as "coming".
  "Equivalent in ..." link on list pages. Affiliation notes name Microsoft and Amazon Web Services.
  Done when: a test checks every crosswalk address exists. No AWS labs are listed yet.

### Milestone 1: VPC core

- [x] **1.1 VPCs, subnets, route tables.** `AwsTopology` types; primary and secondary CIDRs; subnets in an AZ; main and custom route
  tables with the `local` route and longest prefix; implicit association with the main table. Validation of sizes, overlap and
  reserved addresses. Lists, create, detail tabs. Map: VPC cards with an AZ column per subnet.
  Done when: a subnet's effective routes are right with and without an explicit association.
- [x] **1.2 Security groups and network ACLs.** Rules by CIDR, prefix list or another group; default group and default network ACL
  (initial rules verified); custom network ACL starts denying everything (verified). Rule editor for both.
  Done when: tests cover allow-only union, first-match order, and the final `*`.
- [x] **1.3a Instances and internet gateways.** (1.3 was split.) EC2 instances with a primary ENI, listening ports and an OS; internet gateway
  attach; Elastic and auto-assigned public IPs; adding routes; a route to a detached or deleted gateway becomes a blackhole.
  Done when: a subnet is labelled public only because its route table reaches an internet gateway.
- [x] **1.3b NAT gateways.** Zonal (public subnet, Elastic IP address) and regional, as route targets; a route to a deleted one becomes a blackhole;
  a route more specific than the local one, for a whole subnet's block, to a NAT gateway. Crosswalk row `nat-gateway`, map, search.
  Done when: tests cover both kinds, their quotas and refusals, and a private subnet's default route to each.
- [x] **1.4 Export.** CloudFormation YAML and Terraform aws for everything in 1.1-1.3b, on an Export page.
  Done when: our YAML and HCL readers parse both outputs; property names checked against the CloudFormation reference.

### Milestone 2: packet walk and Reachability Analyzer

- [x] **2.1 Walk.** Order: security group out, network ACL out (only when leaving the subnet), route table, target, network ACL in, security
  group in. The reply skips security groups (stateful) but meets both network ACLs again on its ephemeral port. Same `Trace`
  shape as Azure (move the type to `shared`). Covers same subnet, cross subnet, IGW both ways, NAT.
  Done when: tests cover a blocked reply, same-subnet traffic ignoring network ACLs, and an instance with no public IP.
- [x] **2.2 Terminal and map path.** Terminal on instances (ping, curl, nc, traceroute, nslookup, ip addr) using the shared shell; results
  recorded as marks; tested path drawn on the map.
  Done when: every example command shown on screen works.
- [x] **2.3 Reachability Analyzer.** Page to pick source, destination, protocol and port; result lists the path components or the blocking
  one, with the documented explanation codes (verify). It ignores target health, as AWS does.
  Done when: it agrees with the walk across all test networks, except where AWS documents a difference (see the notes: closed ports and source ports).
- [x] **2.4a Labs, sandbox and gallery.** (2.4 was split.) "Give a private subnet internet access" and "The network ACL forgot the return traffic". AWS
  sandbox and gallery (empty, public and private subnets, a network ACL).
  Done when: both labs are played through on the live site.
- [x] **2.4b Correctness review, then remove "Preview".** The review that ends milestone 2 (see "Vendor docs", point 5): compare every rule in
  `packages/engine/src/aws` with its page again. Fix what's wrong. Then remove "Preview" from `cloudSwitch.tsx`, `landing.tsx` and their styles.
  Done when: the notes list the pages compared. Tell Adam: this is the first useful AWS release.

### Milestone 3: peering and Transit Gateway

- [x] **3.1 VPC peering.** Request and accept, routes on both sides, overlap refusal, no transitive or edge-to-edge use, security group
  references across it. Lab "Peer two VPCs" (pairs with "Peer two VNets").
- [x] **3.2 Transit Gateway.** Attachments with one subnet per AZ, default association and propagation, several TGW route tables, static and
  blackhole routes, the AZ rule, appliance mode (verify). Walk goes through it. Private NAT gateways,
  left out of 1.3b, belong here: they only lead to a transit gateway or virtual private gateway.
- [x] **3.3 Lab.** "Keep dev apart from prod" with two TGW route tables and shared services both can reach.

### Milestone 4: DNS and endpoints

- [x] **4.1a VPC DNS.** (4.1 was split.) `enableDnsSupport` and `enableDnsHostnames`, private and public instance names, the base + 2 resolver, DHCP option
  sets, DNS resolution over peering. nslookup and every other command use them.
- [x] **4.1b Private hosted zones.** Route 53 private hosted zones associated with VPCs, with A and CNAME records at least, answered by the Amazon DNS server.
  Done when: tests cover both DNS attributes being needed, the most specific of overlapping zones, and a name the zone doesn't have (NXDOMAIN, not the public answer).
- [x] **4.2a Gateway endpoints.** (4.2 was split.) Gateway endpoints for S3 and DynamoDB as routes to AWS's prefix lists, simulated S3 buckets, endpoint policies kept to
  allow or deny a bucket, `aws s3 ls` in the terminal, AWS-managed prefix lists in security group rules.
- [x] **4.2b Lab.** "S3 traffic still goes through the NAT": a private subnet whose instance reaches a bucket through a NAT gateway, to be moved to a gateway endpoint.
- [x] **4.2c Interface endpoints.** With network interfaces, security groups and private DNS, for S3 and at least one service that has no gateway endpoint.
  Done when: tests cover a security group that blocks TCP 443, private DNS with the VPC's DNS attributes off, and use from a peered VPC and through a transit gateway.
- [x] **4.3a Resolver.** (4.3 was split.) Inbound and outbound endpoints, forward and system rules, rule associations with VPCs, and a DNS server on an instance for them to ask.
  Done when: tests cover the most specific rule, a rule against a private hosted zone, a blocked query, a VPC without any connection to the endpoint's, and a loop.
- [x] **4.3b Lab.** "The VPC can't resolve on-premises names" (pairs with the DNS Private Resolver lab).
- [x] **4.3c Correctness review.** The review that ends milestone 4 (see "Vendor docs", point 5): peering, transit gateways, DNS, endpoints and the Resolver.

### Milestone 5: load balancing and firewalls

- [x] **5.1a Target groups and Application Load Balancers.** (5.1 was split.) HTTP listeners with host and path rules, forward and fixed response, health checks with reasons,
  internet-facing and internal, a subnet per zone, 502, 503 and 504 as AWS documents them.
- [x] **5.1b Network Load Balancers.** TCP and UDP listeners, static addresses, cross-zone load balancing (off by default there: verify; and the target group setting for both kinds), client IP preservation (verify per target
  type), TCP and HTTP health checks. Set `built` on the `nlb` row of `crosswalk.ts`, and give it the page it ends up on.
  Done when: tests cover a target's security group with preservation on and off, and a zone without a healthy target.
- [x] **5.1c Lab.** "Every target is unhealthy behind the ALB", with a gallery network (pairs with "The application gateway returns 502").
- [x] **5.2a AWS WAF on load balancers.** (5.2 was split.) Regional web ACLs with priority, Allow, Block and Count, IP sets, part of two AWS managed rule groups with overrides, on an Application Load Balancer.
  Request parsing and attack patterns shared with the Azure WAF through `shared/http.ts`.
- [x] **5.2b CloudFront.** (Split again.) Distributions with origins (an ALB, an S3 bucket) and cache behaviours by path, the default domain name, 502 and 504 for an origin that can't be reached, and CloudFront's managed prefix list, so that an ALB can take requests from CloudFront only.
- [x] **5.2c CloudFront: web ACL and secret header.** A web ACL for CloudFront (its own scope, in us-east-1; IP sets have a scope too), and the other half of keeping people from going round it: a custom origin header (`CustomHeaders`) that a listener rule with an HTTP header condition or a web ACL checks.
  Done when: tests cover a request blocked at the edge, and an ALB that answers only requests with the header. Then update the text of `KeepOut` in `pages/distributions.tsx` and the hint on the Web ACLs page, which say this isn't simulated yet.
- [x] **5.3a Network Firewall in one VPC.** (5.3 was split.) Firewalls with an endpoint per zone, firewall policies, stateless and standard stateful rule groups, firewall endpoints as route targets, and symmetric routing: to the internet through a NAT gateway, and between subnets.
- [x] **5.3b Gateway route tables.** (Split again.) A route table associated with an internet gateway (edge association: gateway-route-tables.html in the VPC user guide has its rules), so that a firewall can inspect subnets with public addresses.
  Done when: tests cover a public subnet behind a firewall with and without the edge association.
- [x] **5.3b2 Domain lists.** Domain list rule groups (allow and deny, HTTP host and TLS SNI) for curl, with `HOME_NET`, which is the CIDR of the firewall's own VPC unless the policy overrides it.
  Done when: tests cover a domain that's on the list and one that isn't. Then update the hint on the rule groups page, which says "Not simulated yet: domain lists".
- [x] **5.3c Central inspection.** Traffic from a transit gateway through a firewall in an inspection VPC and back (`outOfTransit`), to another VPC and to the internet, with appliance mode and symmetric routing.
  Done when: tests cover appliance mode on and off for VPCs in different zones.
- [x] **5.3d Lab.** "Inspect traffic between VPCs", in the lab group `aws-many-vpcs`, with a gallery network.

### Milestone 6: hybrid

- [x] **6.1a Site-to-Site VPN on a virtual private gateway.** (6.1 was split.) Customer gateways with a simulated on-premises network, virtual private gateways, connections with two tunnels, static or BGP, route propagation into VPC
  route tables, tests both ways.
- [x] **6.1b VPN on a transit gateway.** A VPN connection as a transit gateway attachment: association, propagation (BGP only; static routes by hand), the walk in both directions between on premises and several VPCs, and ECMP.
- [x] **6.1c Lab.** "The branch can't reach the VPC" (pairs with the Azure lab `vpn-branch`), with a gallery network.
- [x] **6.2a Direct Connect to virtual private gateways.** (6.2 was split.) Dedicated connections, private virtual interfaces, Direct Connect gateways with allowed prefixes, preference over VPN, and a gallery template with VPN as backup.
- [x] **6.2b Direct Connect to transit gateways.** Transit virtual interfaces, a transit gateway associated with a Direct Connect gateway (an attachment of its own kind), allowed prefixes that are advertised as they are, and preference over VPN in the transit gateway's route tables (verify).
  Done when: tests cover the allowed-prefix examples for transit gateways in allowed-to-prefixes.html, the walk both ways to several VPCs, and VPN as backup. Then update the hints in `pages/directConnect.tsx` that say transit isn't simulated yet.
- [x] **6.2c Correctness review.** The review that ends milestone 6 (see "Vendor docs", point 5): load balancing, WAF, CloudFront, Network Firewall, VPN and Direct Connect.

### Milestone 7: identity and governance

- [x] **7.1a IAM users and policies.** (7.1 was split.) Users, customer managed policies in JSON with versions, six AWS managed policies, evaluation with explicit deny, a listed few conditions, and a switcher for who is signed in.
  Every edit in the AWS side is refused with AWS's own message when the user's policies don't allow its API actions.
- [x] **7.1b IAM roles and export.** Roles with a trust policy (Principal, sts:AssumeRole), switching to a role from the switcher, the role's permissions instead of the user's, and users, roles and policies in the CloudFormation and Terraform exports.
  Done when: a user who may assume a role gets its permissions and loses their own; both sides (the user's policy and the trust policy) are tested; the export hint about IAM on the export page is gone, and the crosswalk row says roles again.
- [x] **7.2a Organizations: accounts, OUs and SCPs.** (7.2 was split.) Accounts in a tree of OUs, service control policies that limit and never grant (the management account is exempt), resources that live in one account, and switching to `OrganizationAccountAccessRole` in a member account.
- [x] **7.2b Peering between accounts, and the organization in the exports.** A VPC peering connection requested from one account and accepted in the other, with `ownerId` on both sides; accounts, OUs and SCPs in CloudFormation and Terraform.
  Done when: tests cover the walk both ways between two accounts, who may accept, reject and delete, and security group references across accounts. Then update the hints in `pages/organization.tsx` ("Neither is anything shared") and `pages/export.tsx` ("The organization itself").
- [x] **7.2c Transit gateway sharing through RAM.** A resource share in the organization, attachments made by a member account, and which account may do what with the transit gateway.
  Done when: tests cover a shared and an unshared gateway, and what the participant can't change.
- [ ] **7.3 Landing zone.** Starter with security, network and workload accounts from AWS's published guidance, an explainer page like the Azure
  one, and the lab "An SCP blocks the new VPC".

### Milestone 8: code and pipelines

- [ ] **8.1 Import.** CloudFormation YAML and Terraform aws back into the sandbox, with line-numbered errors.
  Done when: every AWS template survives export and import in both formats.
- [ ] **8.2 Stacks and change sets.** Create, update and delete a stack; change sets with Add, Modify, Remove and replacement; drift; rollback
  on failure. Lab "The change set wants to replace the VPC".
- [ ] **8.3 Pipeline.** Simulated repository and pipeline with source, change set, manual approval and deploy stages, running under an IAM role.

### Finish

- [ ] **9.1 Final pass.** Keyboard, screen-reader and iPhone checks on every AWS page; play every AWS lab on the live site; README and
  welcome text; smoke checks cover both clouds. Then record the build as finished here and in CLAUDE.md, tell Adam, and turn off the
  scheduled tasks named "PacketWalk AWS build (A)" and "PacketWalk AWS build (B)".

## Notes from finished steps

Three to six lines per step: files, key functions, simplifications, anything the next step needs.

**0.0 Safety net (2026-12-24).** `scripts/regression.cjs [base url]`: about 1,600 checks in 45 s, six parts side by side, each in its own
browser profile: every menu link and address, every gallery template (one resource of each kind, all tabs, map, export page), every
lab started, "Peer two VNets" played in full, and two saves loaded. No app or engine code changed, so no vendor rules in this step.
- `scripts/fixtures/expected.json` lists what must exist. Add new pages, labs and templates to it; don't remove any. `save-*.json` were
  made on the live site on 2026-12-24: never regenerate them.
- It uses the old addresses on purpose, accepts links with or without `azure/`, and opens any `aria-expanded="false"` control inside
  `nav.sidenav`, so 0.1 and 0.2 should pass without editing it.
- Proven to fail on three builds broken on purpose: a menu entry removed, the storage keys renamed, a detail page unhooked.
- Only one `vite preview` runs per project (Vite's lock); serve a second build with `python3 -m http.server --directory <dir>`.
- Found, not fixed (Azure must not change here): an ExpressRoute connection's "Access control (IAM)" and "Tags" links do nothing, because
  `ErConnectionPage` in `expressRoute.tsx` ignores `tab`. Listed under `knownIssues` in expected.json; remove both entries when it's fixed.

**0.1 Grouped Azure menu (2026-12-24).** `apps/web/src/menu.ts` holds `AZURE_MENU` and the pure functions `groupOf`, `parseOpenGroups`, `withGroup`
(tests: `packages/engine/test/menu.test.ts`); `sideMenu.tsx` is the component, ready to take an AWS menu and its own storage key in 0.4.
- The nine groups start closed except the current page's. Groups the user opens are saved in `packetwalk.menu.v1`; one opened only because its
  page was visited stays open until a reload, and isn't saved. "About PacketWalk" stays below the groups, always visible.
- Smoke check covers opening, remembering, and reaching all 35 links with Tab and Enter. No addresses changed. No vendor rules in this step.
- For 0.2: menu links are built when `menu.ts` loads, through `href()` in `nav.ts`; the menu test already accepts `#/azure/`.

**0.2 Azure under `#/azure/` (2026-12-24).** `apps/web/src/nav.ts`, no imports: `href()` (Azure), `sharedHref()` (`labs`, `welcome`), `routeOf()` (the
route without `azure/`, used by `useRoute`) and `redirectFor()` (old address to new, or null). Tests: `packages/engine/test/nav.test.ts`.
- `App` in `main.tsx` does the redirect in an effect: the page shows at once, then `location.replace` corrects the address. `#/` goes to `#/azure`,
  also under the first-visit welcome page. Marks and saves hold routes without `azure/`, exactly as before.
- For 0.4: `redirectFor` already leaves `#/aws...` alone and `routeOf` returns it as `["aws", ...]`, which shows Azure Home until the AWS shell exists. Give
  AWS its own link helper. For 0.5: add `compare` to `SHARED` in `nav.ts`.
- Search results carry `kind` and `id` instead of reading them out of the address. `LastTest` moved to `lastTest.ts` so tests can import `labs.ts`.
- Smoke check adds six addresses, Back, search and a first visit; those address checks were seen to fail on the old build. `regression.cjs` unchanged. No vendor
  rules in this step.
- Seen twice in the first minutes after the deploy: a live page load stayed blank for 20 s before any app code ran (one `regression.cjs` part stopped on it). Not
  reproduced in 1,000 later live loads or 340 local ones, and `regression.cjs` then passed three times. Cause not proven; if it returns, log unfinished downloads.

**0.3 Engine folders (2026-12-24).** `packages/engine/src`: `shared` (ip, yaml, hcl), `azure` (everything else), `aws` (empty). `index.ts` exports the
same 780-odd names plus `aws`. `apps/web/src`: `shared` (nav, menu functions, `SideMenu`, `labCatalogue`), `azure` (pages, store, templates, labs, guide,
ui, `AZURE_MENU`), `main.tsx` and `styles.css` on top. No vendor rules in this step.
- Checked: an unminified build before and after has the same code; only the order of `types`/`yaml` and the module path comments differ. Tests changed
  in import paths only (plus the path `catalogue.test.ts` reads `labs.ts` from).
- Engine tests stay in `packages/engine/test`; put AWS ones in `test/aws`. Create `apps/web/src/aws` in 0.4 with its first file.
- `nextFreeIp` and `usableAddresses` in `shared/ip.ts` are written to Azure's rules. In 1.1 check them against the AWS subnet page before using them.
- `azure/ui.tsx` mixes generic parts (`Cmd`, `Empty`, `Toggle`, `Essentials`, `Status`) with Azure ones (`Blade` adds IAM and Tags, checks access). In 0.4
  move the generic ones to `shared`. The labs and welcome pages stay in `azure` until 0.5 because they use the Azure store.

**0.4 Cloud switch and AWS shell (2026-12-24).** `shared/frame.tsx` is the top bar, menu and main area for both clouds (one component, so focus stays on the
switch); `main.tsx` picks the parts with `cloudOf()`. `shared/cloudSwitch.tsx` links to the last page in each cloud, kept in `packetwalk.lastpages.v1`.
- `apps/web/src/aws`: `main.tsx` (page switch: add pages here), `menu.ts` (`AWS_MENU`), `search.ts`, `saves.ts` (the three keys and their readers), `store.tsx`.
  Links with `awsHref()`. AWS saves are written only once something changes. The lab network is null until a lab starts (2.4), so the mode is the sandbox.
- For 1.1: `AwsTopology` in `packages/engine/src/aws/topology.ts` holds only `region`. Add the collections there, and to `emptyTopology()`; `normaliseTopology()`
  then fills them into older saves. Add resources to `awsSearch`, and pages to `awsMenu` in expected.json.
- `shared/ui.tsx` has the generic parts (`BladeLayout`, `Breadcrumbs`, `Essentials`, `Status`, `Toggle`, `Cmd`, `Empty`); `azure/ui.tsx` re-exports them.
- For 0.5: `#/labs` still shows in Azure's frame, and counts as Azure's last page. The AWS menu has no Labs link until then.
- Azure changes: the "Preview" label moved from the site name to AWS in the switch; on a phone the site name is only its logo, and search fills the bar in use.
- AWS pages: global-infrastructure `aws-regions.html` (London, 3 zones) and `aws-availability-zones.html` (code = Region + letter); awsconsolehelpdocs
  `getting-started.html` ("Console Home") and `select-region-procedure.html`. The zones page lists four AZ IDs for London (euw2-az1 to az4), the Regions page
  says 3: we simulate three, as decided above, and show no AZ IDs. The shell can't open docs.aws.amazon.com; search for the page, then fetch the result.

**0.5 Shared pages (2026-12-24).** `shared/pages`: `labs.tsx`, `landing.tsx` (moved from `azure`) and `compare.tsx` (`#/compare`, or `#/compare/<row id>`). They import from neither
cloud: `main.tsx` passes each one a `LabSource` per cloud (`azure/labSource.ts`, `aws/labSource.ts`). A shared page shows in the frame of the cloud last used (`frameOf`,
`packetwalk.cloud.v1`), and can be either cloud's last page.
- `shared/crosswalk.ts` holds 33 rows: names, page in each cloud, the difference, and its vendor sources (shown on screen). **When an AWS page ships, set `built: true` on its
  rows**; `crosswalk.test.ts` fails until that and `AWS_MENU` agree. Compare, the welcome page's AWS plan and the links then update by themselves. If a page gets a different address
  from the planned `page`, change it there. Put `<Equivalent cloud="aws" page="..." />` on every AWS list page.
- For 2.4: fill `AWS_LAB_GROUPS` in `labCatalogue.ts` (with `pair: "<Azure lab id>"`), make `awsLabs` a hook like `useAzureLabs`, add the lab titles to `awsLabs` in expected.json. The
  welcome page starts only Azure labs so far, and its AWS text says there are no networks or labs: update it as pages ship.
- Labs and Compare sit below the AWS menu's groups (`links` on `Frame`), because `AWS_MENU` holds AWS addresses only. New AWS pages go in `awsMenu` in expected.json.
- Pages used: every URL in `crosswalk.ts` was opened, except two already listed under "Rules already checked in AWS docs" (nat-gateways-regional and
  resolver-overview). Microsoft's AWS comparison page says an AWS NAT gateway has one public IP; the AWS page says up to 8 addresses, so that claim was left out.
- Not simulated, and said so: VPC Route Server. No AWS equivalent is claimed for resource groups. WebFetch only opens addresses a search has returned: search first.

**1.1 VPCs, subnets, route tables (2026-12-25).** Engine, `packages/engine/src/aws`: `topology.ts` (types, `nameOf`, `labelOf`, `newId`), `cidr.ts` (what a VPC or subnet block may be), `routes.ts`
(`routeTableFor`, `effectiveRoutes`, `matchRoute`, `associationsOf`), `vpc.ts` (actions, `QUOTAS`, tags, `validate`), `errors.ts` (`Result`, `refuse`). Tests: `test/aws/vpc.test.ts`.
- Actions take a topology and return a new one or a refusal. Pages call them through `useAction()` in `aws/ui.tsx` and show `<Refusal>`; `AwsBlade` gives each resource its tabs, plus Tags. A name is only the `Name` tag.
- Local routes aren't stored: `routesOf` adds one per CIDR block. `RouteTable.routes` holds added routes only.
- For 1.3: no page can add a route yet, because no target exists. Add `createRoute`, `replaceRoute` and `deleteRoute` (`RouteAlreadyExists`; nothing inside 169.254.168.0/22; a route more specific than local must match a
  whole subnet's block and target a NAT gateway, network interface or Gateway Load Balancer endpoint: subnet-route-tables.html). Subtract interfaces from "Available IPv4 addresses", and refuse `deleteSubnet` and `deleteVpc` while they exist.
- For 1.2: `createVpc` must also make the default security group and network ACL, and `normaliseTopology` must give them to VPCs in saves made since this step.
- Pages used (docs.aws.amazon.com): vpc/userguide vpc-cidr-blocks, add-ipv4-cidr, subnet-sizing, create-subnets, subnet-deleting, configure-subnets, subnet-route-tables, create-vpc-route-table, WorkWithRouteTables,
  Route_Replacing_Main_Table, route-tables-priority, delete-vpc, default-vpc-components, amazon-vpc-limits; EC2 API errors-overview, CreateVpc, CreateSubnet, DeleteRouteTable, DisassociateRouteTable, ReplaceRouteTableAssociation;
  EC2 Using_Tags; CloudFormation SubnetRouteTableAssociation. Subnets row on Compare: Learn, design-guide/ip-planning.
- Error codes come from errors-overview, which has none for an overlapping or restricted VPC block, the CIDR quota, or deleting the main table: we use InvalidParameterValue, ResourceLimitExceeded and DependencyViolation. Messages are our wording.
- The restrictions table is applied to every block a VPC has, so once it has a 100.64.0.0/10 or public block, no more RFC 1918 blocks can be added. That is what the table says; not checked on real AWS.
- Simplified: default quotas are fixed; "No preference" always picks eu-west-2a; no default VPC, IPv6, IPAM, tenancy, or replacing a local route's target. The last is said on screen.
- `shell.test.ts` expected a loaded save to hold only `region`; it now also expects the three empty lists, as 0.4's notes planned. `regression.cjs` has a new part, "aws network", which builds and deletes a VPC.
- The blank load from 0.2's notes came back once, about a minute after this deploy: `smoke-live.cjs` stopped on its first page. Three more smoke runs and 150 logged loads were all fine. `smoke-live.cjs` now prints which
  downloads hadn't finished when a page stays blank: read that line first next time.

**1.2 Security groups, network ACLs and prefix lists (2026-12-25).** Engine, `packages/engine/src/aws`: `securityGroups.ts`, `networkAcls.ts`, `prefixLists.ts` (actions, verdicts, `...Problems` for `validate`), `rules.ts` (protocol and port matching,
labels, console types), `defaults.ts` (what every VPC comes with), `common.ts` (`QUOTAS`, tags, "not found" refusals, moved out of `vpc.ts`). Tests: `test/aws/security.test.ts`. Web: `securityGroups`, `networkAcls`, `prefixLists` and the shared `ruleForm.tsx`.
- For 2.1: `securityGroupVerdict(t, groups, direction, sample)` and `networkAclVerdict(acl, direction, sample)` say which rule decided. The caller passes `remoteGroups` only when the other end is reached by its private address, checks a reply against the network
  ACLs with a sample of its own, and skips network ACLs inside a subnet. Neither function knows the exemptions (Amazon DNS, DHCP, instance metadata: vpc-network-acls.html), nor that naming a group fails through a middlebox (security-group-rules.html): the walk must.
- For 1.3: instances need security groups (the default one if none is picked, 5 per interface). `deleteSecurityGroup` must refuse while an interface uses the group. The group page needs a list of its resources.
- For 3.1: a rule can name a group in the same VPC only (`checkRule`). Peering widens that and brings stale rules. For 4.2: AWS-managed prefix lists and routes to a prefix list; a list in a route table must then block `deletePrefixList` too.
- Saves from 1.1 get each VPC's default group and network ACL when read, with ids made from the VPC's id, so they don't change between loads. `shell.test.ts` expects the three new empty lists in a loaded save, as in 1.1. A subnet's `networkAclId` is empty when it uses the default one.
- Pages used (docs.aws.amazon.com): vpc/userguide security-group-rules, default-security-group, creating-, deleting- and working-with-security-group-rules, vpc-network-acls, nacl-rules, default-, custom-, create- and delete-network-acl, network-acl-associations, nacl-examples,
  managed-prefix-lists, work-with-cust-managed-prefix-lists, working-with-aws-managed-prefix-lists, amazon-vpc-limits, delete-vpc; EC2 API CreateSecurityGroup, AuthorizeSecurityGroupIngress, IpRange, CreateNetworkAcl, CreateNetworkAclEntry, IcmpTypeCode, CreateManagedPrefixList,
  ModifyManagedPrefixList, errors-overview; EC2 security-group-rules-reference. Compare row for prefix lists: Learn, firewall/ip-groups.
- Not settled by the docs: whether the `*` rule counts towards the 20 rules (we count numbered rules only), and the error codes for deleting the default network ACL (we use OperationNotPermitted) and for prefix list quotas and sizes. Messages are our wording.
- Not simulated: IPv6, `MaxRules`, a group associated with several VPCs, copying a group, restoring a prefix list version (said on screen).
- Fixed on the way: a refused action, such as Delete, showed nothing on the Tags tab of any AWS page. `regression.cjs` has a new part, "aws security", which starts from a 1.1 save.

**1.3a Instances and internet gateways (2026-12-25).** Engine, `packages/engine/src/aws`: `internetGateways.ts`, `routeActions.ts` (`createRoute`, `replaceRoute`, `deleteRoute`), `instances.ts` (`runInstance`, stop, start, terminate, `publicIpOf`,
`availableAddresses`), `elasticIps.ts`; `routeState` and `isPublicSubnet` in `routes.ts`. Tests: `test/aws/instances.test.ts`. Web: `internetGateways`, `instances`, `elasticIps`; Routes tab, subnet page and map extended.
- For 1.3b: `RouteTarget` has `nat-gateway` already, always a blackhole so far. Widen the `gatewayId` input of the route actions and `routeProblems`, let `destinationProblem` allow a whole subnet's block for a NAT gateway, add its private address to
  `usedIps`, give `ElasticIp` a `natGatewayId` beside `instanceId`, refuse `deleteSubnet`, `deleteVpc` and `detachInternetGateway` where the docs say so, and add the target to `RouteForm`.
- For 1.4: images and instance types aren't in the model, and an exported instance needs an image. For 2.1: use `matchRoute` (it never matches 169.254.168.0/22) with `routeState`; an instance's groups are in `networkInterface.securityGroupIds`; a stopped one answers nothing.
- Pages used (docs.aws.amazon.com): vpc/userguide working-with-igw, VPC_Internet_Gateway, configure-subnets, subnet-route-tables, WorkWithRouteTables, create-vpc-route-table, route-table-options, amazon-vpc-limits, delete-vpc, subnet-deleting, deleting-security-groups,
  vpc-eip-overview; EC2 UserGuide using-instance-addressing, ec2-instance-lifecycle, how-ec2-instance-stop-start-works, elastic-ip-addresses-eip, working-with-eips, changing-security-group, using-eni, ec2-instance-launch-parameters; EC2 API CreateRoute, ReplaceRoute, Route,
  DetachInternetGateway, DeleteInternetGateway, RunInstances, AssociateAddress, DisassociateAddress, ReleaseAddress, ModifySubnetAttribute, ModifyNetworkInterfaceAttribute, errors-overview. Compare row `public-ip`: Learn, ip-services/public-ip-addresses.
- The docs disagree: errors-overview says an Elastic IP address in use can't be associated again (Resource.AlreadyAssociated), API_AssociateAddress says "reassociation is automatic". We follow the API page.
- Not settled by the docs: a code for a VPC that already has a gateway, or for touching a local route (we use InvalidParameterValue); stopping a stopped instance (we change nothing, and the page doesn't offer it); whether a blackhole route still makes a subnet "public" (we say no).
- Detaching is refused for running instances with a public address only, as the API page says. Stopped ones with an Elastic IP address don't block it here; not checked on real AWS.
- Simplified, and said on screen: no pending, stopping or terminated states, images, instance types, key pairs or storage; primary interface only; no network interface targets or prefix list destinations. A free private address is the lowest one. Public addresses come from RFC 5737 ranges.
- `shell.test.ts` expects the three new empty lists, as in 1.1 and 1.2. `regression.cjs` has a new part, "aws internet", which starts from a 1.2 save.

**1.3b NAT gateways (2026-12-25).** Engine, `packages/engine/src/aws/natGateways.ts`: `createNatGateway`, `deleteNatGateway`, `coveredZones`, `natWayOut`, `natElasticIp`, `natGatewaysInVpc`. `createRoute` takes `gatewayId` or `natGatewayId`; `replaceRoute` takes either as
an object, or a plain string for an internet gateway. Tests: `test/aws/natGateways.test.ts`. Web: `natGateways.tsx`; route form, map, Elastic IP, subnet and VPC pages extended. `regression.cjs` has a new part, "aws nat", which starts from a 1.3a save.
- For 1.4: a zonal one exports `SubnetId` and `AllocationId`, a regional one `AvailabilityMode: regional` and `VpcId` (aws-resource-ec2-natgateway.html). Its zone addresses are AWS's own: don't export them.
- For 2.1: `natWayOut` says whether a NAT gateway reaches the internet. The source address is the Elastic IP address, or a regional one's `zoneIps` for the sender's zone. A zonal one is in its subnet, so network ACLs apply on both sides of it, and it uses ports 1024-65535; it has no security
  groups, doesn't answer ping, and only passes TCP, UDP and ICMP (nat-gateway-basics.html, nat-gateway-troubleshooting.html). A route for a subnet's own block can send traffic inside the VPC to it.
- Pages used (docs.aws.amazon.com): vpc/userguide vpc-nat-gateway, nat-gateway-basics, nat-gateway-working-with, nat-gateways-regional, nat-gateway-scenarios, nat-gateway-troubleshooting, nat-gateway-pricing, amazon-vpc-limits, subnet-route-tables, delete-igw, delete-vpc, subnet-deleting; EC2 API
  CreateNatGateway, NatGateway, AssociateNatGatewayAddress, CreateRoute, Address, errors-overview; CLI disassociate-nat-gateway-address; CloudFormation NatGateway.
- From AWS's launch post, not its docs (networking blog, "Introducing Amazon VPC Regional NAT Gateway"): five regional gateways per VPC, and the default route to the internet gateway in a regional one's own route table. The user guide only says that it has a table.
- The docs disagree: API_NatGateway says a regional one covers zones with subnets, while the user guide, API_CreateNatGateway and CloudFormation say zones with a network interface. We follow the latter, and count a zonal NAT gateway's interface too.
- AWS accepts a request that can't work and shows the gateway as `failed` for an hour. We refuse at once, with the documented failure code and message. No pending, deleting or deleted states.
- Not settled by the docs: whether a regional one's addresses count towards the five Elastic IP addresses (we don't count them); the code for taking a NAT gateway's address away (OperationNotPermitted, or Resource.AlreadyAssociated when moving it to an instance); a route to a NAT gateway in another VPC (refused
  with InvalidParameterValue, because connections must start in the gateway's own VPC); what happens to a route for a subnet's block when that subnet is deleted (it stays).
- Not simulated, and said on screen: private connectivity (see 3.2), secondary addresses, the regional manual method, adding routes to a regional one's table.
- `shell.test.ts` expects the new empty list, as in earlier steps.

**1.4 Export (2026-12-25).** Engine, `packages/engine/src/aws`: `cloudformation.ts` (`toCloudFormation`), `terraform.ts` (`toTerraform`), `exportCommon.ts` (names, images, "is this default unchanged?"). Tests: `test/aws/export.test.ts`. Web: `pages/export.tsx`, menu group "Code". `regression.cjs` has a new
part, "aws export", which starts from a 1.3b save.
- **When a later step adds a resource or property, add it to both exporters and to the `REFERENCE` and `ARGUMENTS` tables in the test**: the test fails for a type or property that isn't in them, and for a table entry nothing uses.
- What a VPC comes with: unchanged defaults are left to AWS. Changed ones become new resources in CloudFormation (it can't reach the main route table, and can't remove a default group's or ACL's first rules), and `aws_default_*` resources in Terraform.
- For 8.1: `Ref` and `Fn::GetAtt` are written in full because `shared/yaml.ts` refuses tags. Import has to read `!Ref` too, turn the CloudFormation replacements ("packetwalk-default", the extra main table) back into defaults, and drop the 127.0.0.1/32 egress rule, which stands for "no outbound rules".
- To check by hand: `EXPORT_DIR=<dir> npx vitest run test/aws/export.test.ts` in `packages/engine` writes both files. Then `cfn-lint main.yaml -r eu-west-2` (pip, AWS's own tool, checks against its schemas) gives only W3010, the zone names we write on purpose. No Terraform binary here, so `terraform validate` was not run.
- Pages used (docs.aws.amazon.com): CloudFormation TemplateReference aws-resource-ec2- vpc, vpccidrblock, subnet, routetable, route, subnetroutetableassociation, internetgateway, vpcgatewayattachment, eip, natgateway, securitygroup, securitygroupingress, securitygroupegress, networkaclentry, subnetnetworkaclassociation, prefixlist,
  instance; aws-properties-ec2-instance-networkinterface, aws-properties-ec2-networkaclentry-icmp, aws-attribute-dependson; UserGuide resources-section-structure, format-version-structure, systems-manager-parameter-types; EC2 finding-an-ami-parameter-store; CLI cloudformation deploy. Ubuntu's image: ubuntu.com tutorial, linked in the code.
  developer.hashicorp.com: expressions/strings, syntax/configuration.
- The Terraform registry needs JavaScript and the shell can't reach it. Its text was read in the npm package `@pulumi/aws` 7.58 (which carries the provider's docs) and argument names were compared with the 6.25 schema in `@cdktf/provider-aws` 21.22; hence `~> 6.25`.
- Not settled by the docs: port values in Terraform for a protocol without ports, such as 50. The page says they're required, AWS says it ignores them, so we write 0. Not checked on real AWS.
- Simplified, and said on screen: public addresses change, blackhole routes are left out, images and `t3.micro` are our choice, no key pair, listening ports aren't exported, and CloudFormation can't start an instance stopped (Terraform stops it after launch).

**2.1 Walk (2026-12-25).** Engine, `packages/engine/src/aws/walk.ts`: `walk(t, { source, destinationIp, protocol, port })` returns an `AwsTrace`. `source` is an instance's id or `INTERNET`. The shape is in `shared/trace.ts`, and Azure's `Trace` now extends it (types only, no behaviour
change). Tests: `test/aws/walk.test.ts`. No page uses it yet: that's 2.2.
- For 2.2: `summary` is the sentence for the terminal, `symptom` tells silence from a refused connection, `hops` holds the ids of the NAT gateways and internet gateways for the map, and `egressIp` is what the internet sees. Steps carry the `id` of the resource that decided, and `reply` on the way back.
  A name has to be resolved first: the walk takes IPv4 addresses only.
- For 2.3: the analyzer doesn't support a path that goes through an internet gateway and back in (IGW_NAT_REFLECTION on explanation-codes.html), while the walk follows it. That page also has the codes for each failure here, and names the reply's port range (REMAP_EPHEMERAL_PORT).
- Reply ports: a client picks one from its system's range (Linux 32768-61000, Windows 49152-65535, NAT gateway 1024-65535). The walk needs all of them allowed, and names the first one that isn't. If only some get through, AWS connections fail now and then; here they always fail, and the step says so.
- Pages used (docs.aws.amazon.com): vpc/userguide vpc-network-acls, custom-network-acl (its IPv4 example is a test), security-group-rules, vpc-security-groups, infrastructure-security, VPC_Internet_Gateway, nat-gateway-basics, nat-gateway-troubleshooting, vpc-nat-gateway, nat-gateways-regional, subnet-route-tables,
  route-table-options, AmazonDNS-concepts; EC2 UserGuide using-instance-addressing, security-group-connection-tracking; vpc/reachability explanation-codes. WebFetch refused them until a search had returned each address.
- Not settled by the docs, so the walk says "not simulated": traffic inside a VPC through a regional NAT gateway, and an instance connecting to its own public address. Also unsettled: whether the VPC router's address answers a ping (here nothing does).
- Not from AWS's docs: the ports of instance metadata, DNS and time sync (80, 53, 123: the protocols' standard ones), ICMP types 8 and 0 (RFC 792), and which addresses no internet host has (IANA).
- Simplified: every internet host answers everything, the internet client is a Linux one, instances' own firewalls let everything in, a closed UDP port is silence, and a regional NAT gateway covers a zone at once.

**2.2 Terminal and map path (2026-12-25).** Engine: `aws/terminal.ts` (`runAwsCommand`, `exampleCommands`, `shellPrompt`, `INTERNET_HOSTS`); `shared/shell.ts` has the command-line, curl and mask helpers moved out of Azure's terminal; `walk` also returns `path`, the ids the request
reached, with `INTERNET` for outside. Web: `shared/terminal.tsx` (`Shell`, used by both clouds) and `shared/testedPath.tsx` (the line and its cross, both maps); `aws/lastTest.ts` (`testMarks`), `aws/mapPath.ts` (the line's geometry), `aws/pages/terminal.tsx`. Tests: `test/aws/terminal.test.ts`. `regression.cjs` has a
new part, "aws terminal", which presses every example button on each operating system.
- For 2.3: `recordTest({ label, request, trace })` in the store puts a test on the map and leaves its marks. The map can already start a path at the internet, but shows its badge only when `request.source` is an instance on that map: widen `outside` in `map.tsx`.
- For 2.4: marks are listed in `lastTest.ts`. `fail-at:reply-network-acl:...` is a reply that was dropped. The last test and the terminals are in memory only, so starting a lab must clear them, as `reset` does. The last test stays on the map after later edits, as on Azure.
- For 4.1: private names (`ip-10-0-1-10.eu-west-2.compute.internal`) don't resolve yet, because AmazonDNS-concepts says both DNS attributes must be on and `enableDnsHostnames` is off in a nondefault VPC. `lookUp` in `terminal.ts` is the place to change. Only checkip.amazonaws.com and example.com exist on the internet.
- Pages used (docs.aws.amazon.com): vpc/userguide AmazonDNS-concepts, DHCPOptionSetConcepts, nat-gateway-scenarios, nat-gateway-troubleshooting, VPC_Internet_Gateway; EC2 UserGuide hostname-types, understanding-ec2-instance-hostnames-domains, managing-users, ec2-instance-mtu, network_mtu, security-group-connection-tracking,
  instancedata-data-retrieval; CLI cli-services-ec2-sg. Not AWS: man7.org traceroute(8); Learn, windows-commands/tracert and nettcpip/test-netconnection.
- Not settled by the docs: the TTL of a ping reply inside a VPC (none is shown); what a regional NAT gateway shows in traceroute (`* * *`, with a note); whether the internet gateway shows itself (it isn't listed). NXDOMAIN for a private name is our reading of "cannot resolve".
- Simplified, and said on screen: plain `traceroute` (UDP) to an instance says that the ICMP error it needs isn't simulated, and to use `-I` or `-T`; no nc over UDP, reverse lookups, instance metadata content or DNS servers on instances. Connecting to the instance (SSH, Session Manager) isn't needed.

**2.3 Reachability Analyzer (2026-12-25).** Engine: `aws/reachability.ts` (`analyzeReachability`, `analysisMarks`, `EXPLANATIONS`), a subclass of `Walk` in `walk.ts`, so both follow the same rules; a failed step of any walk now carries AWS's explanation `code`. Web: `pages/reachability.tsx`, menu group "Network Manager";
`analyze` and `analysis` in the store (memory only). Tests: `test/aws/reachability.test.ts`, which also compares it with the walk on 400 random networks. `regression.cjs` has a new part, "aws reachability".
- Where it differs from the walk, by AWS's docs: it sends nothing, so a closed port is still reachable (with a note on screen); "the analysis considers all combinations of IP addresses and ports", so one source port whose reply gets back is enough, while the walk wants all of them; and an internet gateway can only be an end of the path (IGW_NAT_REFLECTION).
- For 2.4: an analysis leaves `analyzed:<source>:<destination>:<tcp-80>:<reachable or the code>`, never `pass:` or `test:`, because no connection was made. Starting a lab must clear `analysis` too, as `reset` does. For 3.1, 3.2 and later: give every new `stop` in `walk.ts` its `code`, add new components to `KINDS`, and replace DISCONNECTED_VPCS where a peering or transit gateway connects the VPCs.
- Pages used (docs.aws.amazon.com): vpc/latest/reachability how-reachability-analyzer-works, getting-started, getting-started-cli (its reachable example is a test), explanation-codes, additional-detail-codes, reachability-analyzer-limits, and the guide's PDF; EC2 API CreateNetworkInsightsPath, NetworkInsightsAnalysis; CLI create-network-insights-path.
- Not settled by the docs, so "Not simulated" on screen: an address on the internet as the destination (choose the internet gateway instead), a NAT gateway's private address, the VPC's own services (DNS, metadata), and the same resource at both ends. A stopped instance is analyzed as if it ran, with a note.
- Our reading, not checked on real AWS: UDP replies are analyzed like TCP ones; ENI_SG_RULES_MISMATCH is used for a group without any rules too (SG_HAS_NO_RULES exists, but the docs don't say which one is shown); NO_PATH for an address nothing has, and for a NAT gateway whose subnet has no route to an internet gateway; IGW_EXPECTS_PUBLIC_ADDRESS for any private address given with an internet gateway.
- Simplified: port and internet address are required; only the first blocking component is named; paths aren't saved or exported; no include or exclude filters, additional details (AVAILABILITY_ZONE_CROSSED) or packet headers.

**2.4a Labs, sandbox and gallery (2026-12-25).** Web: `aws/labs.ts` (steps and what ticks them), `aws/templates.ts` (networks with fixed ids), `aws/gallery.ts`, `aws/guide.tsx`; `labSource.ts` is now the hook `useAwsLabs`. Tests: `test/aws/labs.test.ts` plays both labs. `regression.cjs`
has a new part, "aws labs", which plays them in the browser and starts every gallery template; a lab it can't play fails it.
- The guide itself is shared: `shared/labGuide.tsx` (`LabCard`, `GuideBar`, `LabStrip`, `ModeSwitch`) and `shared/labSteps.ts` (`progress`), moved out of `azure/guide.tsx` with the same markup. Azure's versions only pass in their store.
- To add a lab: a broken template and its finished one, the lab in `AWS_LABS`, a line in `AWS_LAB_GROUPS`, a gallery entry, its title in `awsLabs` (and `awsGallery`) in expected.json, its actions in `PLAY` in `regression.cjs`, and a test. Ids in templates are hexadecimal, 17 digits.
- A step can use marks (`lastTest.ts`, `aws.analysisMarks`) or the network, never the in-memory last test, so it stays ticked after a reload.
- Reachability Analyzer accepts any source port, so an outbound rule for port 8080 alone counts as a working return path there, while a real client's port isn't 8080. That's why the network ACL lab starts with no outbound rule, not with a copy of the inbound one.
- `now` in the lab source is the first lab before any was started, so the Labs page shows "Ready to start". The lab network stays null until then, and going to "Labs" on Console Home starts the first lab.
- Pages used (docs.aws.amazon.com): vpc/userguide nat-gateway-scenarios, vpc-nat-gateway, configure-subnets, vpc-network-acls, custom-network-acl, nacl-examples, vpc-security-groups; vpc/reachability explanation-codes. No new engine rules: only `portEdges` is exported now.

**2.4b Correctness review (2026-12-25).** Every file in `packages/engine/src/aws` was read against its pages. Two rules changed; "Preview" is gone from the switch, the welcome page and the styles.
- Fixed, routes: local routes now count towards the 500 per route table, and adding a CIDR block is refused when a table has no room for its local route. Our reading of vpc-cidr-blocks ("the number of routes you can add to a route table. You cannot associate
  a CIDR block if this results in you exceeding your quotas"): a new block adds nothing but local routes. Not checked on real AWS.
- Fixed, walk: Windows license activation (169.254.169.250, TCP 1688) is now a service on the host, like metadata. Before, a security group could block it, which the lists in vpc-security-groups and vpc-network-acls rule out.
- Pages compared (docs.aws.amazon.com): vpc/userguide vpc-cidr-blocks, add-ipv4-cidr, subnet-sizing, configure-subnets, subnet-deleting, delete-vpc, amazon-vpc-limits, subnet-route-tables, route-tables-priority, route-table-options, vpc-network-acls, custom-network-acl, default-network-acl, network-acl-associations,
  vpc-security-groups, security-group-rules, default-security-group, working-with-security-group-rules, infrastructure-security, managed-prefix-lists, work-with-cust-managed-prefix-lists, VPC_Internet_Gateway, delete-igw, vpc-nat-gateway, nat-gateway-basics, nat-gateway-working-with, nat-gateway-scenarios,
  nat-gateway-troubleshooting, nat-gateways-regional, vpc-eip-overview, AmazonDNS-concepts; vpc/reachability how-reachability-analyzer-works, getting-started, getting-started-cli, explanation-codes; EC2 API errors-overview, NatGateway, CreateNatGateway, AssociateAddress, DisassociateAddress, ReleaseAddress,
  DetachInternetGateway, Route, ReplaceRoute, NetworkAclEntry, IcmpTypeCode, AuthorizeSecurityGroupIngress, CreateSecurityGroup, ModifyManagedPrefixList; EC2 UserGuide using-instance-addressing, ec2-instance-lifecycle, how-ec2-instance-stop-start-works, security-group-connection-tracking, hostname-types, Using_Tags,
  common-messages; CLI create-network-acl-entry, create-managed-prefix-list; CloudFormation NatGateway.
- Not opened again (the run's limit on web calls); last read when their step was built: CreateVpc, CreateSubnet, CreateRoute, RunInstances, DeleteRouteTable, DeleteInternetGateway, ModifySubnetAttribute, ModifyNetworkInterfaceAttribute, CreateNetworkAcl, IpRange, CreateNetworkInsightsPath; create-subnets, create-vpc-route-table,
  WorkWithRouteTables, Route_Replacing_Main_Table, working-with-igw, create- and delete-network-acl, deleting-security-groups; EC2 elastic-ip-addresses-eip, changing-security-group, security-group-rules-reference, ec2-instance-mtu, managing-users, finding-an-ami-parameter-store; CLI disassociate-nat-gateway-address; the Terraform pages.
  The CloudFormation pages other than NatGateway were checked with cfn-lint, which holds AWS's schemas: only the expected W3010. The review of milestone 4 should start with this list.
- The docs still disagree on detaching an internet gateway: delete-igw says no resources with public or Elastic IP addresses, API_DetachInternetGateway says no running instances with them. We follow the API page, as in 1.3a.
- WebFetch gives an answer about a page, not the page, and errors-overview is long: ask for codes with `offset` 0, 50000 and 90000, or codes in the middle seem to be missing.

**3.1 VPC peering (2026-12-25).** Engine, `packages/engine/src/aws/peering.ts`: `createPeeringConnection`, `accept...`, `reject...`, `delete...`, `peeringsOf`, `otherVpcId`, `activePeering`; `throughPeering`, `peerHolder` and `routeBack` in `walk.ts`; `isStaleRule` in `securityGroups.ts`. Tests: `test/aws/peering.test.ts`, with
200 random peered networks where the walk and the analyzer must agree. Web: `pages/peerings.tsx`, the route and rule forms, a badge in both VPCs on the map, the lab `aws-peer-two-vpcs` and its gallery network. `regression.cjs` has a new part, "aws peering", which starts from a 2.4 save.
- For 3.2: a leg's `via` is "vpc", "internet" or the peering connection itself: add the transit gateway there, in `routeBack`, `peerHolder`, `targetProblem`, `routeState`, `KINDS`, the DISCONNECTED_VPCS check, `RouteForm` and the map's `sideOf`. A rule's peer has `vpcId` when its group is in another VPC. Through a transit gateway only inbound
  rules can name such a group (security-group-rules.html), and only with security group referencing on (SG_REFERENCING_SUPPORT).
- NAT gateways do use peering: "Client, NAT, Peering, Destination" is supported, and the reply gets back "even without return routes configured in the destination VPC" (nat-gateway-basics.html). Client, peering, NAT isn't.
- For 4.1: `AllowDnsResolutionFromRemoteVpc` and names across peering (vpc-peering-dns.html, not read yet). The Amazon DNS server of a peer VPC can't be asked, which the walk already says.
- Pages used (docs.aws.amazon.com): vpc/latest/peering vpc-peering-basics, create-, accept- and delete-vpc-peering-connection, vpc-peering-routing, vpc-peering-security-groups, vpc-peering-connection-quotas, peering-configurations-full-access and -partial-access (its response traffic example is a test); vpc/userguide vpc-cidr-blocks,
  delete-vpc, deleting-security-groups, security-group-rules, nat-gateway-basics, route-table-options; vpc/reachability how-reachability-analyzer-works, explanation-codes; EC2 API CreateVpcPeeringConnection, DeleteVpcPeeringConnection, VpcPeeringConnection, VpcPeeringConnectionStateReason, ReferencedSecurityGroup, errors-overview; EC2
  UserGuide deleting-security-group; CLI reject-vpc-peering-connection; CloudFormation VPCPeeringConnection and Route. Terraform's page was read in `@pulumi/aws` 7.58, as in 1.4.
- The docs disagree on deleting a security group: deleting-security-groups says no rule in another group may name it, the peering guide says the peer's rule "becomes stale". So only rules in the same VPC block it here.
- Not settled by the docs: peering a VPC with itself (InvalidParameterValue), a route to a failed connection (InvalidStateTransition), the code for adding a block while a request is pending (OperationNotPermitted), a pending request inside one account when a VPC is deleted (it goes too), and whether traceroute shows the connection
  (it doesn't here). Messages are our wording.
- Simplified, and said on screen: a rejected or deleted connection disappears at once, a failed one when you skip its two hours, and requests don't expire. No other accounts or Regions. A peering connection can't be an end of an analysis, though AWS allows it. The quotas (50 active, 25 outstanding) can't be reached with five VPCs.
- `shell.test.ts` expects the new empty list, as in earlier steps. Unlike CloudFormation, which accepts a request by itself, the Terraform export keeps a pending one pending.

**3.2 Transit gateways (2026-12-25).** Engine, `packages/engine/src/aws/transitGateways.ts`: create and delete for gateways, VPC attachments and route tables, `modifyVpcAttachment`, association, `setTgwPropagation`, static and blackhole routes, `tgwRoutesOf`, `propagationBlocked`. In `walk.ts`: `throughTransit` (both directions), `outOfTransit`,
`transitZone`, `replyAcross`. Private NAT gateways: `connectivityType: "private"` on a zonal one. Tests: `test/aws/transitGateways.test.ts`, with 250 random networks where the walk and the analyzer must agree, and the guide's shared services, central egress and overlapping networks examples. Web: `pages/transitGateways.tsx`, three menu links in a
group of their own, a badge per attached VPC on the map. `regression.cjs` has a new part, "aws transit gateway", which starts from a 3.1 save.
- For 3.3: everything the lab needs is there. The regression part plays nearly the same steps by hand (dev moved to a table of its own, shared propagated into it). There's no gallery network with a transit gateway yet.
- For 5.3: the attachment subnet's own route table decides what happens next in a VPC (`outOfTransit`): add the firewall endpoint there. Appliance mode is stored and shown, but nothing passes through a VPC and out again yet, so it only changes the wording of the zone step. A route back to the VPC the traffic came from is "not simulated".
- For 6.1: attachments are VPC ones only. `TransitGatewayAttachment` needs a type then, and `tgwRoutesOf` the documented priority between kinds.
- Changed for peering too: between two VPCs with both a peering connection and a transit gateway, the reply may take the other one (tgw-best-design-practices calls it "asymmetric traffic"). Before, every such reply counted as lost; no network could have two ways then.
- Network ACLs (tgw-nacls): into the transit gateway the attachment subnet's inbound rules count, out of it its outbound ones; from it to an instance in the attachment's own subnet none do.
- Exports switch the default association and propagation off and write every table, association and propagation out, because a template can't refer to the default route table. cfn-lint accepts it (only W3010).
- Pages used (docs.aws.amazon.com): vpc/latest/tgw how-transit-gateways-work, vpc-tgw.pdf (VPC attachments, appliance mode, creating and deleting), tgw-nacls, tgw-best-design-practices, transit-gateway-quotas, tgw-create-static-route, associate-tgw-route-table, delete-tgw-route-table; vpc/userguide vpc-nat-gateway, nat-gateway-basics,
  nat-gateway-scenarios, nat-gateways-regional, route-table-options, delete-vpc; vpc/reachability explanation-codes; EC2 API CreateTransitGateway, TransitGatewayRequestOptions, ModifyTransitGatewayOptions, CreateTransitGatewayVpcAttachment, ModifyTransitGatewayVpcAttachment, CreateTransitGatewayRoute, TransitGatewayRoute,
  AssociateTransitGatewayRouteTable, DeleteTransitGatewayRouteTable; errors-overview; CLI create-transit-gateway-vpc-attachment; CloudFormation TransitGateway, its VpcAttachment (and Options), Route, RouteTable, Association and Propagation, and Route; the multi-VPC whitepaper's using-nat-gateway-for-centralized-egress. Terraform's pages in `@pulumi/aws` 7.58.
- Not settled by the docs: error codes (errors-overview has none for transit gateways, so general ones are used), that a static route turns into a blackhole when its attachment is deleted, that a deleted transit gateway takes its route tables along, and whether a VPC's routes start to propagate once the one it overlaps is detached (they do here).
  The guide disagrees with itself on whether only the attachment's subnets or their whole zones can use it: we follow how-transit-gateways-work ("traffic can be routed to all subnets in that Availability Zone").
- Simplified, and mostly said on screen: where AWS picks a zone at random or by flow hash, PacketWalk takes the sender's zone or else the first. Not simulated: security group referencing (inbound rules only, off by default on the gateway), DNS support, VPN, Direct Connect, peering, Connect and multicast, prefix lists in its tables, changing the default
  tables or options afterwards, a regional NAT gateway behind a transit gateway (its own route table would need the route back), the transit gateway's interfaces as a destination. A transit gateway or attachment can't be an end of an analysis, though AWS allows it.
- `shell.test.ts` expects the three new empty lists, as in earlier steps.
- WebFetch refused docs pages that only this file names ("PROVENANCE_REQUIRED"): run a WebSearch for the page first, then fetch the link it returns. Some pages (delete-vpc) also have a `.md` version that comes back whole.

**3.3 Lab: keep dev apart from prod (2026-12-25).** `TGW_LAB` in `aws/labs.ts`, `tgwLab` and `tgwTemplate` in `aws/templates.ts`, a gallery network, and a new lab group "Connecting many VPCs" (`aws-many-vpcs`), where 5.3's lab fits too. Played in `labs.test.ts` and in the "aws labs" part of `regression.cjs`. No new engine rules.
- It starts as the gateway's defaults leave it (all three associated with and propagating to one table) and ends as AWS's example of isolated VPCs with a shared service: dev and prod associated with `isolated`, shared with `hub-routes`; shared propagates to both. A table each for dev and prod counts as well.
- It has no Azure pair: no Azure lab keeps spokes apart. `awsLabsWithoutPair` in expected.json lists such labs, and `regression.cjs` checks that they name none and every other one does.
- Fixed on the map: a transit gateway's badge lit up in every attached VPC, also in those the test never entered. Now only the sender's and those whose attachment the test used.
- `regression.cjs` checked the last lab's network by the name "shop"; it now looks for the new last lab's three VPCs. Whoever adds a lab after this one changes that line.
- Pages compared (docs.aws.amazon.com): vpc/latest/tgw how-transit-gateways-work; CloudFormation TransitGatewayRouteTableAssociation. Not on either page, but following from "a single route table": that an attachment between two associations is cut off (the engine's rule from 3.2).
- Fixed in `regression.cjs`: `everyTab` could run before a page just created was drawn, find no tabs and pass without checking any (seen on the 3.2 pages). `everyTab(s, label, true)` waits for them and fails without: use that. The number of checks is now the same in every run.

**4.1a VPC DNS (2026-12-25).** Engine, `packages/engine/src/aws/dns.ts`: `modifyVpcAttribute`, `editVpcSettings`, `createDhcpOptions`, `associateDhcpOptions`, `deleteDhcpOptions`, `dnsSettings` (what instances get from DHCP), `privateDnsName`, `publicDnsName`, `peeringDns`,
and `queryDns`, which every terminal command uses. `setPeeringDnsResolution` in `peering.ts`; the walk stops at the Amazon DNS server when DNS support is off. Tests: `test/aws/dns.test.ts`. Web: `pages/dhcpOptions.tsx`, "Edit VPC settings" on a VPC, "DNS" on a peering connection, names on an instance.
`regression.cjs` has a new part, "aws dns", which starts from a 3.3 save. Not on the map: an option set has no place there.
- For 4.1b: `answer()` in `dns.ts` is the place. It gets a full name and the asking VPC (undefined for a DNS server outside AWS); look in the VPC's zones first, and only with `dnsNamesOn(asker)`. Names may then have more than one address or lead to another name: `DnsAnswer` holds one address. `ask()` completes
  names without dots. Start with hosted-zone-private-considerations.html (Route 53 guide), which wasn't read in this step.
- For 4.2: private DNS of interface endpoints needs both attributes too (AmazonDNS-concepts). For 4.3: a DNS server on an instance answers nothing yet ("not simulated"), and outbound rules go before `answer()`.
- Saves: the attributes are absent when they're at their default, `dhcpOptionsId` is absent for the Region's default set and "none" for no set. The API calls "no set" `default`, and so do both exports.
- CloudFormation now has the peering DNS options (`VpcPeeringConnectionOptions`, `PeerVpcPeeringConnectionOptions`). cfn-lint accepts the export (only W3010).
- Pages used (docs.aws.amazon.com): vpc/userguide AmazonDNS-concepts, DHCPOptionSetConcepts, DHCPOptionSet, vpc-dns-viewing, vpc-dns-updating, amazon-vpc-limits (no quota for option sets); vpc/latest/peering vpc-peering-dns; vpc/latest/tgw create-tgw; EC2 UserGuide hostname-types; EC2 API ModifyVpcAttribute, CreateDhcpOptions,
  AssociateDhcpOptions, DhcpOptions, PeeringConnectionOptionsRequest, TransitGatewayRequestOptions, CreateTransitGatewayVpcAttachmentRequestOptions, errors-overview; CLI create-dhcp-options (its example is a test), modify-vpc-peering-connection-options; CloudFormation VPC, DHCPOptions, VPCDHCPOptionsAssociation, VPCPeeringConnection and
  its VpcPeeringConnectionOptions. Compare row: Learn, virtual-networks-name-resolution-for-vms-and-role-instances. Terraform's pages in `@pulumi/aws` 7.58.
- The docs disagree: without an option set, DHCPOptionSet says DNS is disabled, DHCPOptionSetConcepts says that Nitro instances use 169.254.169.253: we follow the second, which is more precise. Only CloudFormation's page says a set needs DNS, NTP or NetBIOS servers, and a node type with NetBIOS ones: we follow it, because the export has to deploy.
  In vpc-peering-dns the steps' introductions and the labels of the two check boxes point in opposite directions: we follow the labels, which agree with the API.
- Not settled by the docs: switching DNS support off while DNS hostnames are on (allowed here, both without effect; the exports leave hostnames out and say so); whose attributes count for a private name in a connected VPC (the asking VPC's here); what the name of an address nobody has gives ("doesn't say" on screen).
- Simplified, and mostly said on screen: a new option set works at once; DNS servers are tried in order until one answers; NTP and NetBIOS settings are only stored and exported; a transit gateway's DNS support is always on, its default. Not simulated: resource names (`i-...`), custom private DNS hostnames from the option set's domain name.
- `shell.test.ts` expects the new empty list, as in earlier steps. `export.test.ts`'s network has the new settings, so its peering connection now has two more properties.
- Fixed in `regression.cjs`: the "aws transit gateway" part failed in 2 of the first 4 live runs after this deploy, on the same build that passed otherwise. It waited for a zone's name, which the form shows as well, so it could go on before the new page was drawn. It now waits for that page. After any `submit` that opens a page, wait
  for something only that page has.

**4.1b Private hosted zones (2026-12-25).** Engine: `aws/hostedZones.ts`: `createHostedZone`, `associateVpcWithZone`, `disassociateVpcFromZone`, `deleteHostedZone`, `saveRecord` (create, or change with `instead`), `deleteRecord`, `zoneForName`, `lookInZone`. In `dns.ts`, `privateAnswer` comes before
the rest of `answer()` and follows CNAME records; `unusedZone` says why a zone with the name wasn't used. `DnsAnswer` can now hold several `addresses`, `cnames`, a `note`, and `noData`. Tests: `test/aws/hostedZones.test.ts`. Web: `pages/hostedZones.tsx`, menu group "Route 53", a badge in each of its VPCs on the map.
`regression.cjs` has a new part, "aws hosted zones", which starts from a 4.1a save.
- For 4.2: private DNS of an interface endpoint works through a hosted zone that AWS manages (verify): `privateAnswer` is the place for its names, where the most specific domain wins. Alias records (to an endpoint, later to a load balancer in 5.1) aren't simulated: `DnsRecord` has only A and CNAME.
- For 4.3: a forward rule beats a private hosted zone of the same domain name ("the VPC Resolver rule takes precedence", hosted-zone-private-considerations), and otherwise the most specific domain counts: compare in `privateAnswer`. Amazon's own domains there (`AMAZON_DOMAINS`) are its autodefined rules.
- A VPC can be deleted while a zone uses it, and the zone keeps its id: show "The VPC was deleted", and never export a zone without a VPC, because that would make a public one.
- Pages used (docs.aws.amazon.com): Route53/latest/DeveloperGuide hosted-zones-private, hosted-zone-private-creating, -considerations, -associate-vpcs, -disassociate-vpcs, -deleting, -public-dns-fallback; hosted-zone-tiers, ResourceRecordTypes, DomainNameFormat, DNSLimitations, DNSBehavior, routing-policy-simple, resource-record-sets-values-basic and
  -shared, resolver-overview-forward-vpc-to-network-autodefined-rules, -domain-name-matches, -using-rules and -where-to-forward-queries; Route53/latest/APIReference API_CreateHostedZone, API_AssociateVPCWithHostedZone, API_DisassociateVPCFromHostedZone, API_DeleteHostedZone, API_ChangeResourceRecordSets, API_ResourceRecordSet,
  API_ChangeTagsForResource, API_HostedZoneConfig, API_VPC; vpc/userguide AmazonDNS-concepts; CloudFormation Route53 HostedZone (and HostedZoneTag) and RecordSet. Terraform's pages in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010).
- The docs disagree on a wildcard's own parent: DomainNameFormat says that with only *.example.com, example.com is NXDOMAIN, the fallback page says that a zone's own name always exists. We follow the second for the zone's name (no data) and the first for names below it.
- Not settled by the docs, so the terminal says that they don't say: a wildcard when a name in between has a record (the DNS standard leaves the wildcard out), CNAME records in a circle, a zone called eu-west-2.compute.internal or eu-west-2.compute.amazonaws.com. Also: deleting a VPC with a zone, associating the same VPC twice (ConflictingDomainExists),
  a value given twice (kept once), and the zone's tag rules other than "a maximum of 10".
- Simplified, and mostly said on screen: only private zones, A and CNAME records and simple routing; several addresses always come in the same order, where Route 53 shuffles them; no caching, so the TTL is only kept and exported; no public DNS fallback (off by default, and a paid tier); NS and SOA records can't be edited; names with escape codes are refused;
  of the top-level domains only two-letter ones and the oldest others are known.
- `shell.test.ts` expects the new empty list, as in earlier steps.
- In `regression.cjs`, find a select or textarea inside its label with `getByRole("combobox" or "textbox", { name, exact: true })`: `getByLabel` with `exact` also counts the options' text, and finds nothing.

**4.2a Gateway endpoints and buckets (2026-12-25).** Engine: `aws/vpcEndpoints.ts` (`createVpcEndpoint`, `setEndpointRouteTables`, `setEndpointPolicy`, `deleteVpcEndpoint`, `policyDocument`, `policyAllows`), `aws/services.ts` (S3 and DynamoDB: names, simulated addresses, AWS's prefix lists,
`findPrefixList`, `serviceNamed`), `aws/buckets.ts`. `routesOf` adds the endpoint routes, with a `prefixListId`; they're never stored in a route table. In `walk.ts`: `throughEndpoint`, `reachService`. In `terminal.ts`: `awsCli`, `serviceReply`. Tests: `test/aws/vpcEndpoints.test.ts`.
Web: `pages/endpoints.tsx`, `pages/buckets.tsx`, AWS's own lists on the prefix list page, a badge on the map. `regression.cjs` has a new part, "aws endpoints", which starts from a 4.1b save.
- For 4.2b: `trace.path` has the endpoint's id instead of the NAT gateway's once traffic goes through it, and the test's marks come from `aws s3 ls`. Ticking the public subnet's table instead of the private one is the likely mistake: a NAT gateway whose own subnet has the endpoint route is "not simulated", with a message that says which table to use.
- For 4.2c: `VpcEndpoint.type` is only "gateway". Private DNS belongs in `privateAnswer` (dns.ts), before the public names in `regularAnswer`. `endpointsInVpc` then also holds ones with interfaces: they block `deleteVpc` and `deleteSubnet` ("interface VPC endpoints" have to go first, delete-vpc), need `usedIps` and `privateHolder`,
  and `terminal.ts` (`endpointOf`) reads the policy from the endpoint in the path. With both kinds for S3 and private DNS on, VPC traffic uses the interface endpoint unless private DNS is only for the inbound resolver endpoint, and the gateway endpoint can't be deleted while that is on (vpc-endpoints-s3).
- A policy doesn't stop the connection, only the request: the walk succeeds and `aws s3 ls` says AccessDenied. Its text stays "Access Denied", because the more detailed messages aren't given for a VPC endpoint policy (troubleshoot-403-errors).
- Pages used (docs.aws.amazon.com): vpc/latest/privatelink gateway-endpoints, vpc-endpoints-s3, vpc-endpoints-ddb, vpc-endpoints-access, vpc-limits-endpoints; vpc/userguide route-tables-priority, route-table-options, working-with-aws-managed-prefix-lists, delete-vpc, nat-gateway-basics; vpc/reachability explanation-codes and
  how-reachability-analyzer-works; EC2 API CreateVpcEndpoint, ModifyVpcEndpoint, errors-overview; IAM UserGuide reference_policies_evaluation-logic_policy-eval-denyallow; general/latest/gr s3 and ddb; AmazonS3 userguide bucketnamingrules, BucketRestrictions, create-bucket-overview, VirtualHosting, troubleshoot-403-errors, and its
  ErrorResponses, API_CreateBucket and API_ListObjectsV2; CLI cli-services-s3-commands; CloudFormation VPCEndpoint and S3 Bucket. Terraform's pages in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010).
- Not settled by the docs: what a NAT gateway does with an endpoint route of its own subnet ("not simulated"); what breaks when the VPC's DNS attributes are off, which AWS says "you must enable" (a warning on the endpoint's page; the public names keep resolving); deleting a route table an endpoint uses (it leaves the endpoint);
  whether the policy's refusal or NoSuchBucket comes first (the policy's here); what Reachability Analyzer makes of an address of S3 behind an endpoint ("not simulated"). The texts of the CLI's connection errors, and of curl's certificate error, are the tools' usual ones, not from AWS's docs.
- Simplified, and mostly said on screen: AWS's prefix lists have made-up ids and one documentation range each, inside 198.51.100.0/24. Buckets are empty, private and only have a name; no bucket policies, so no `aws:sourceVpce`. An instance is taken to have the AWS CLI and a role that may list buckets, until 7.1. DynamoDB has no tables and no
  custom policy. Your own prefix lists can't be a route's destination. The exports take the real list's id as a parameter (CloudFormation) or look it up (Terraform).
- `shell.test.ts` expects the two new empty lists, as in earlier steps.
- `label.toggle` hides its check box (it draws a switch beside it). In a list of check boxes use `className="aws-check"` in a `fieldset.aws-groups`. Playwright clicks on a label don't notice a box nobody can see, so look at new forms in a screenshot.

**4.2b Lab: S3 traffic still goes through the NAT (2026-12-25).** `S3_LAB` in `aws/labs.ts`, `s3Lab` and `s3Template` in `aws/templates.ts` (with `withNat`, split out of `publicPrivateTemplate`), a gallery network, and a new lab group "VPC endpoints and DNS" (`aws-endpoints-dns`), where 4.3's lab fits too.
Played in `labs.test.ts` and in the "aws labs" part of `regression.cjs`. No new engine rules.
- It starts working, with the long way round, and has a step for DNS hostnames because AWS says both attributes "must" be on. PacketWalk's own traffic doesn't depend on them (see 4.2a), so that step can be done at any time, also after the endpoint.
- "Create a gateway endpoint" ticks only once private-a's route for S3 leads to an endpoint. Ticking only public-routes gives 4.2a's "not simulated" message, which names the table to use; ticking only the unused main table changes nothing. Both are tested.
- No Azure pair: the Azure private endpoint labs give a service a private address, which is what 4.2c's interface endpoints do. Service endpoints would be the closest idea, and no Azure lab is about them.
- Pages compared (docs.aws.amazon.com): vpc/latest/privatelink gateway-endpoints, vpc-endpoints-s3; vpc/userguide nat-gateway-pricing, route-tables-priority; the Well-Architected Framework's cost_data_transfer_implement_services.
- Seen, not fixed (cosmetic, and shared with Azure's map): the moving packet in `shared/testedPath.tsx` waits its first 0.6 s in the map's top left corner.
- The blank load from 0.2's and 1.1's notes, likely explained: the first smoke run, seconds after this deploy went live, failed with "Expected a JavaScript-or-Wasm module script but the server responded with a MIME type of text/html". While a deploy spreads, a page of one
  version can ask for a script that the answering server doesn't have, and `not_found_handling: single-page-application` answers with index.html and status 200. Three later smoke runs and 60 probes were clean. After a deploy, wait a minute once the new script's name shows up, then run the scripts.

**4.2c Interface endpoints (2026-12-25).** Engine: `aws/interfaceEndpoints.ts` (`createInterfaceEndpoint`, `setEndpointSubnets`, `setEndpointSecurityGroups`, `setEndpointPrivateDns`, `endpointDnsNames`, `endpointNamed`) for S3 and Amazon SQS. `VpcEndpoint` is now a union by `type`: use `gatewayEndpoints(t)` and
`interfaceEndpoints(t)`; an interface one always has empty `routeTableIds`, as in the API, so older code and saves work. In `walk.ts`: a third kind of `Node`, `throughInterface`, `groupIdsOf`, and `trace.service`. In `dns.ts`: `managedAnswer` (private DNS names) and `unusedEndpoint` (why the public address came back). `aws s3 ls` takes
`--endpoint-url`. Tests: `test/aws/interfaceEndpoints.test.ts`. Web: `pages/endpoints.tsx`, `pages/pickers.tsx` (zone and group pickers, moved out of the transit gateway and instance pages), a row per network interface on the map. `regression.cjs` has a new part, "aws interface endpoints", which starts from a 4.2b save.
- For 4.3: `privateDns: "inbound-only"` is stored, checked and exported, and changes nothing for the VPC's own queries. An inbound Resolver endpoint has to answer the service's names with the endpoint's addresses for it (vpc-endpoints-s3). A forward rule goes before `managedAnswer` too, by the most specific domain. 4.3 also ends milestone 4: do the correctness review.
- For 5.1: alias records aren't there yet. A zone for a peered VPC takes A records with the endpoint's addresses now (the whitepaper uses an alias).
- For 5.3: Gateway Load Balancer and firewall endpoints share the quota of 50 per VPC with these.
- A reply to a transit gateway starts in the zone of the endpoint's network interface, so the attachment needs a subnet in every zone the endpoint is in (TGW_ROUTE_AZ_RESTRICTION). Tested, because it's easy to miss.
- Pages used (docs.aws.amazon.com): vpc/latest/privatelink create-interface-endpoint, interface-endpoints, privatelink-access-aws-services, vpc-endpoints-s3, vpc-limits-endpoints, aws-services-privatelink-support; AmazonS3 userguide privatelink-interface-endpoints; AWSSimpleQueueService SQSDeveloperGuide sqs-internetwork-traffic-privacy; general/latest/gr
  sqs-service; EC2 API CreateVpcEndpoint, ModifyVpcEndpoint, DnsOptionsSpecification; vpc/userguide delete-vpc, delete-vpc-endpoint, subnet-deleting; vpc/reachability how-reachability-analyzer-works, explanation-codes; the multi-VPC whitepaper's centralized-access-to-vpc-private-endpoints; CloudFormation VPCEndpoint and its DnsOptionsSpecification.
  From AWS's re:Post knowledge center, not its docs: vpc-interface-endpoint-domain-conflict and vpc-interface-endpoint-creation-errors (messages, and that a second private DNS name conflicts). Terraform's vpc_endpoint page in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010).
- The docs disagree: the MWAA guide says that S3 interface endpoints don't support private DNS. The S3 and PrivateLink guides both describe it, so we follow those.
- Not settled by the docs: error codes for private DNS problems (InvalidParameter here) and for deleting the gateway endpoint that "only for inbound" needs (DependencyViolation); switching the VPC's DNS attributes off afterwards (allowed here, and the private names stop working); that `bucket.s3...` names follow `s3...` (vpc-endpoints-s3 says "requests from [...]
  your VPC use the interface endpoint"); S3 over plain HTTP through one ("not simulated"); removing the last subnet (refused); whether "only for inbound" also conflicts with another private DNS name (it does here, because PrivateDnsEnabled is on for both); what Reachability Analyzer says for ports other than 443 there ("not simulated").
- Simplified, and mostly said on screen: AWS picks the addresses, and several come in the same order, where AWS alternates; the part of the DNS names after the endpoint's id is made from that id; changes work at once; SQS has no queues, so curl only shows that the connection works, and no custom policy. Not simulated: DynamoDB's and other services' interface
  endpoints, `accesspoint` and `control` names, FIPS and dual-stack names, choosing addresses, other Regions. An endpoint can't be picked as an end of an analysis, though AWS allows it: type one of its addresses.

**4.3a Resolver endpoints and rules (2026-12-25).** Engine: `aws/resolver.ts` (`createResolverEndpoint`, `updateResolverEndpoint`, `createResolverRule`, `updateResolverRule`, `associateResolverRule`, their opposites, `rulesFor`). In `dns.ts`: `forwardAnswer` comes before `managedAnswer` and `privateAnswer`, `forward` sends the query through the
outbound endpoint, `serverAnswer` is what the far end says, and `DnsAnswer` can be `failed` (SERVFAIL) and carry the `forwarded` query. In `walk.ts`: a fourth kind of `Node`, a test can start at an outbound endpoint's network interface (`fromResolver`, `sourceSubnet`), and `trace.resolver` names the inbound endpoint that got one.
`Instance.dnsServer` (`setDnsServer` in `instances.ts`) is DNS software on an instance: one domain with its names. Tests: `test/aws/resolver.test.ts`. Web: `pages/resolver.tsx`, "DNS server (simulated)" on an instance, a row per network interface on the map. `regression.cjs` has a new part, "aws resolver", which starts from a 4.2c save.
- For 4.3b: there's no VPN yet, so let a peered VPC stand for the on-premises network ("another peered VPC" is among what the guide calls "your network"), with an instance that has a `dnsServer`. The regression part plays nearly the same steps by hand. Marks: `dns:<instance>:<name>:<address>` from nslookup, and since the forwarded query is
  a connection test, `pass:<eni>:<server>:udp-53` or a `fail-at:` too. Good faults to start with: a rule that no VPC uses, or an endpoint whose security group has no outbound rule for port 53.
- For 4.3c: this step's rules were compared with their pages, but the review of the whole milestone wasn't done.
- For 6.1: an on-premises network can use `dnsServer` as well. What it lacks is conditional forwarding: its answer for names outside its domain is "not simulated", so other networks ask an inbound endpoint directly, or through a DHCP option set.
- Endpoints and rules have a name of their own besides tags (`name`, as `shownName` expects). `short` in `walk.ts` now uses `shownName`.
- Pages used (docs.aws.amazon.com): Route53/latest/DeveloperGuide resolver-choose-vpc, resolver-overview-DSN-queries-to-vpc, resolver-overview-forward-network-to-vpc, resolver-overview-forward-vpc-to-network with -using-rules, -domain-name-matches, -autodefined-rules and -where-to-forward-queries, resolver-forwarding-inbound-queries-values and
  -managing, resolver-forwarding-outbound-queries-endpoint-values, -rule-values and -managing, resolver-rules-managing, best-practices-resolver-endpoints, hosted-zone-private-considerations, DNSLimitations; APIReference API_route53resolver_CreateResolverEndpoint, _CreateResolverRule, _UpdateResolverRule, _AssociateResolverRule; the Java SDK's
  AmazonRoute53Resolver (deletes); the hybrid DNS whitepaper; vpc/latest/privatelink vpc-endpoints-s3; CloudFormation ResolverEndpoint, ResolverRule (and TargetAddress), ResolverRuleAssociation. From AWS's re:Post knowledge center, not its docs: route-53-fix-dns-resolution-resolver, route53-dns-servfail-response, route-53-resolver-rules-vpc.
  Terraform's pages in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010).
- The docs disagree on zones: resolver-choose-vpc says an endpoint's addresses are "in different Availability Zones", the values pages only "recommend" it. We allow one zone, with a warning. The Compare row now says so too.
- Not settled by the docs: which error code each mistake has (the general ones here); two rules for one domain in a VPC (allowed, and the answer is "the domain might not work"); whether a CNAME record's target is looked up with rules; forwarding to the endpoint's own VPC's DNS server; an inbound
  endpoint in a VPC with DNS resolution off; associating a rule whose endpoint is gone (refused); deleting a VPC that uses a rule (the association stays, as with hosted zones); a wildcard as a rule's domain (refused); how a target is picked. All but the refusals say "not simulated" or that AWS doesn't say.
  CloudFormation's ResolverRuleId attribute "isn't applicable" to a system rule, so the export uses `Ref` there: check that when a template is deployed for real.
- Simplified, and mostly said on screen: every pair of endpoint address and target is tried, one that works is enough, and a broken one gives a warning; only the query over UDP is tested, not TCP; an endpoint works at once. Not simulated: delegation, IPv6, DNS over HTTPS, rule sharing, reverse lookups and their autodefined rules, Reachability
  Analyzer with an endpoint at an end.
- `shell.test.ts` expects the two new empty lists, as in earlier steps.

**4.3b Lab: The VPC can't resolve on-premises names (2026-12-25).** `RESOLVER_LAB` in `aws/labs.ts`, `resolverLab` and `resolverTemplate` in `aws/templates.ts`, a gallery network, paired with `dns-private-resolver`. Played in `labs.test.ts` and in the "aws labs" part of `regression.cjs`. No new engine rules.
- Two faults: no rule uses the outbound endpoint, and the endpoint's security group allows only TCP 53. The first gives NXDOMAIN, the second SERVFAIL, so the error changes on the way. The VPC office stands for the on-premises network, and the hint says so: when 6.1 has a VPN, only that hint may need another look.
- "Ask again" ticks on `test:eni-...:<DNS server>`, the endpoint's own query, whether it failed or not. So fixing the security group first doesn't block the lab, and asking dns-1 directly from app-1 doesn't tick it. Both are tested.
- nslookup's mark is now made by `lookupMark` in `aws/lastTest.ts`, so the labs' test player leaves it too.
- The query is only tested over UDP (see 4.3a), so with UDP alone the name resolves, but the step still wants TCP as well, as AWS does.
- Pages compared (docs.aws.amazon.com, Route53/latest/DeveloperGuide): resolver, resolver-overview-forward-vpc-to-network, -using-rules, resolver-forwarding-outbound-queries-endpoint-values, -rule-values, resolver-rules-managing.
- WebFetch may refuse a docs address that hasn't come up in the session. Find the page with WebSearch first, then fetch the link it returns.

**4.3c Correctness review of milestones 3 and 4 (2026-12-25).** Peering, transit gateways, DNS, hosted zones, endpoints and the Resolver were read against their pages. Two rules changed, both in `dns.ts`; tests in `dns.test.ts` and `resolver.test.ts`.
- Fixed, peering: private DNS names of a peer VPC with a block outside RFC 1918 (100.64.0.0/10, public ranges) only resolve with DNS resolution enabled for that VPC's side of the connection (vpc-peering-basics, "Connections"). Before, they always did. Nothing changes for 10/8, 172.16/12 and 192.168/16, or through a transit gateway.
- Fixed, Resolver: a forward rule for amazonaws.com now forwards. It was "not simulated", because the guide says that "some" subdomains stay behind; but the same note refers to the autodefined rules page, which lists them, and the engine had that list already. The old test asserted the wrong reading, so it was replaced.
- Added on screen: private names in the peering connection's DNS hint; that appliance mode needs route propagation in the associated transit gateway route table (vpc-tgw.pdf, a prerequisite of appliance mode). For 5.3: check that prerequisite in the walk when traffic goes through an inspection VPC.
- Pages compared (docs.aws.amazon.com): vpc/latest/peering vpc-peering-basics, vpc-peering-dns, peering-configurations-partial-access, vpc-pg.pdf (creating, routes, security groups, deleting, quotas); vpc/latest/tgw how-transit-gateways-work, tgw-nacls, transit-gateway-quotas, vpc-tgw.pdf (its first 400,000 characters); vpc/userguide
  AmazonDNS-concepts, DHCPOptionSetConcepts, DHCPOptionSet, delete-vpc; vpc/latest/privatelink vpc-endpoints-s3, gateway-endpoints, vpc-endpoints-access, vpc-limits-endpoints, interface-endpoints, create-interface-endpoint, aws-privatelink.pdf (first part), aws-services-privatelink-support; AmazonS3 privatelink-interface-endpoints; vpc/reachability
  explanation-codes; Route53 DeveloperGuide hosted-zone-private-considerations, -public-dns-fallback, DNSLimitations, DomainNameFormat, resolver-overview-forward-vpc-to-network-autodefined-rules, -using-rules, -domain-name-matches and -where-to-forward-queries, resolver-forwarding-inbound-queries-values, resolver-forwarding-outbound-queries-endpoint-values
  and -rule-values, resolver-rules-managing; APIReference CreateHostedZone, AssociateVPCWithHostedZone, DisassociateVPCFromHostedZone; CLI create-resolver-endpoint; EC2 API CreateVpcEndpoint, DeleteTransitGatewayRouteTable.
- From 2.4b's list of pages not opened again, now compared, nothing to change: EC2 API CreateSubnet, CreateRoute, DeleteRouteTable; vpc/userguide Route_Replacing_Main_Table, create-network-acl; EC2 UserGuide elastic-ip-addresses-eip, changing-security-group, ec2-instance-mtu.
- Not opened again (the run's limit on web calls), so milestone 6's review should start with these. From 2.4b: CreateVpc, RunInstances, DeleteInternetGateway, ModifySubnetAttribute, ModifyNetworkInterfaceAttribute, CreateNetworkAcl, IpRange, CreateNetworkInsightsPath; create-subnets, create-vpc-route-table, WorkWithRouteTables, working-with-igw,
  delete-network-acl, deleting-security-groups; EC2 security-group-rules-reference, managing-users, finding-an-ami-parameter-store; CLI disassociate-nat-gateway-address; the Terraform pages. From milestones 3 and 4: tgw-vpc-attachments (its text was read in the PDF), create-tgw, tgw-best-design-practices; ChangeResourceRecordSets, ResourceRecordSet,
  CreateResolverRule, UpdateResolverRule, AssociateResolverRule, resolver-forwarding-outbound-queries-managing; the S3 bucket and IAM pages of 4.2a; the SQS page and the CloudFormation pages.
- The docs disagree: vpc-endpoints-s3 says "You can't delete a gateway endpoint if private DNS is enabled", the S3 guide only names the option for inbound endpoints. We follow the S3 guide, which is more precise. And vpc-tgw.pdf says in one place that only an "identical" route stops a VPC's propagation, in another "identical to, or overlaps with": we keep the second.
- WebFetch: 14 calls were lost at the start on pages that only this repository names. Search first; one search for a topic brings up most of its guide's pages, and links inside a fetched page can be fetched too.

**5.1a Target groups and Application Load Balancers (2026-12-25).** Engine: `aws/loadBalancers.ts` (making and changing load balancers, listeners, rules, target groups, targets) and `aws/loadBalancing.ts` (`targetHealth`, `matchListenerRule`, `answerRequest`, `throughLoadBalancer`, `requestToLoadBalancer`). In `walk.ts`: a fifth
kind of `Node`; a test can end at a node (`trace.loadBalancer`) or start at one, by its network interface (`fromLoadBalancer`). A request is two walks, joined into one trace for the map. `Instance.webPaths` (`setWebPaths`, `webStatus`) is what a simulated web server answers per path. Tests: `test/aws/loadBalancers.test.ts`.
Web: `pages/loadBalancers.tsx` with a Test tab (a browser on the internet, or an instance), `pages/targetGroups.tsx`, "Web server (simulated)" on an instance, a row per node on the map, which now also draws tests that start on the internet. `regression.cjs` has a new part, "aws load balancer", which starts from a 4.3 save.
- For 5.1b: `LoadBalancer.type` is only "application", `Listener.protocol` and `TargetGroup.protocol` only "HTTP". An NLB forwards the connection instead of ending it, so with client IP preservation it's one walk with the client's address, and the reply has to come back through it. `answerRequest` and `targetHealth` assume HTTP. One zone is
  enough for an NLB, and security groups are optional there (verify both).
- For 5.1c: marks are `http:<source>:<load balancer id>:<status>` (`httpMark`), from curl and from the Test tab, where the source can be `internet`. Good faults: the targets' security group names the wrong group (Target.Timeout), a health check path that gives 404 (Target.ResponseCodeMismatch), nothing listening on the port
  (Target.FailedHealthChecks). A target group whose targets are all unhealthy still gets requests, so a wrong health check path alone doesn't break the site: that's documented, and worth a step.
- For 5.2: `LoadBalancerAnswer` is the place for a 403. For 8.1: listeners and rules have no names; ids of load balancers and target groups are the last part of their ARN.
- Pages used (docs.aws.amazon.com): elasticloadbalancing/latest/application introduction, application-load-balancers, create-application-load-balancer, load-balancer-subnets, load-balancer-update-security-groups, load-balancer-listeners, create-listener, listener-rules, rule-condition-types, rule-action-types, load-balancer-target-groups,
  create-target-group, target-group-register-targets, target-group-health-checks, load-balancer-troubleshooting, load-balancer-limits; elasticloadbalancing/latest/userguide how-elastic-load-balancing-works; its APIReference CreateLoadBalancer, CreateTargetGroup, RegisterTargets, DeleteTargetGroup, CreateListener, CreateRule, TargetHealth,
  FixedResponseActionConfig, CommonErrors; CLI elbv2 delete-load-balancer; vpc/reachability explanation-codes, how-reachability-analyzer-works; CloudFormation ElasticLoadBalancingV2 LoadBalancer, TargetGroup (and TargetDescription), Listener (and Action), ListenerRule (and RuleCondition), aws-attribute-dependson. Compare row
  `backend-pool`: Learn, application-gateway-components. Terraform's lb arguments in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010).
- The docs disagree: wildcards per rule are five on rule-condition-types and six on load-balancer-limits (six are let through); the health check timeout's default is 5 seconds in the guide and 6 in the API (5 here, and it's always exported).
- Not settled by the docs: what a port without a listener does (silence here); a target that only some nodes can reach (unhealthy here, naming the zone); which reason comes first when several make a target unused; whether the timeout has to be shorter than the interval (not checked); what happens to a target group whose VPC is deleted (it stays);
  a target group in another VPC than the load balancer (refused); some codes and most messages, which are our wording.
- Simplified, and mostly said on screen: health settles at once, so no `initial` or `draining`; one node per zone, whose addresses never change; the DNS name's addresses always come in the same order, so clients use the first zone's node; round robin only, counted per terminal and per visit to the Test tab. Not simulated: HTTPS
  listeners and targets, redirects, weighted forwarding, other rule conditions, transforms, stickiness, Lambda targets, turning cross-zone off, deletion protection, alias records, target group health thresholds, and Reachability Analyzer through a load balancer (AWS supports it).
- A target by address that isn't an instance (such as an interface endpoint) counts as unhealthy, and a request to it gives 502, both with "Not simulated".
- `shell.test.ts` expects the two new empty lists, as in earlier steps.

**5.1b Network Load Balancers (2026-12-25).** One list for both kinds, as in AWS's console: `LoadBalancer.type` "network", `Listener.protocol` and `TargetGroup.protocol` "TCP", "UDP" or "TCP_UDP". Engine: `aws/loadBalancers.ts` (`crossesZones`, `preservesClientIp`, `setLoadBalancerCrossZone`, `setTargetGroupAttributes`,
`networkHealthCheck`), `aws/loadBalancing.ts` (`targetsFor`, what one node can choose from; `nodesInDns`; `connectToLoadBalancer`) and `throughNetworkLoadBalancer` in `walk.ts`. Unlike an ALB it's one walk to the target, with `trace.forwarded`: `Walk.port` changes to the target's port on the way, and a leg with `replyTo` kept the
client's address. `AwsWalkRequest.flow` counts connections, so that targets take turns. An Elastic IP address on a node has `loadBalancerId`. Tests: `test/aws/networkLoadBalancers.test.ts`. Web: the Test tab for connections, "Attributes" on a target group (cross-zone for both kinds). `regression.cjs`: "aws network load balancer".
- `DEFAULT_HEALTH_CHECK` and old saves have no `healthCheck.protocol`, which means HTTP. The groups for a Network Load Balancer always say which.
- For 5.1c: curl through one leaves the same `http:` mark. The Test tab for connections leaves the usual `pass:` and `fail-at:` marks, with the node's address.
- For 5.3: `Leg.replyTo` is how a reply can go somewhere else than to the address it's for.
- Pages used (docs.aws.amazon.com): elasticloadbalancing/latest/network introduction, network-load-balancers, availability-zones, load-balancer-security-groups, edit-load-balancer-attributes, create-network-load-balancer, load-balancer-listeners, load-balancer-target-groups (with "Target group health"), target-group-health-checks,
  target-group-register-targets, edit-target-group-attributes, modify-target-group-health-settings, load-balancer-troubleshooting, load-balancer-limits; elasticloadbalancing/latest/application edit-target-group-attributes; elasticloadbalancing/latest/userguide how-elastic-load-balancing-works; its APIReference CreateLoadBalancer, SetSubnets,
  CreateListener, CreateTargetGroup, LoadBalancerAttribute, TargetGroupAttribute; CLI elbv2 create-load-balancer; CloudFormation ElasticLoadBalancingV2 LoadBalancer (and SubnetMapping), TargetGroup. Terraform's lb arguments in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010).
  The shell can't reach docs.aws.amazon.com: the pages were read with WebFetch, whose copies were up to two months old. network/target-group-health.html and target-group-cross-zone.html are gone: their text is on load-balancer-target-groups and edit-target-group-attributes.
- The docs disagree: a stopped target is "unhealthy" in the table of states and `Target.InvalidState`, a reason for "unused", in the same table (unused here); availability-zones.html lets the console pick another subnet for an enabled zone, and says that this takes two separate changes (two changes here).
- Not settled by the docs: what a client gets from a node without any target (silence here); whether nodes check targets in other zones while cross-zone is off (they don't here); whether network ACLs count when node and target share a subnet and the client's address is preserved (they don't here); the target's own route table when the
  client's address is preserved (not looked at inside the VPC; to a peered VPC it needs the route back to the node, which the health checks need as well); what AWS says when someone disassociates a node's Elastic IP address (OperationNotPermitted here); whether rules that name the client's own security group match behind it (they don't here).
- Simplified: targets take turns instead of the flow hash; health settles at once. Not simulated: TLS and QUIC, an ALB or another load balancer as a target, weighted target groups, stickiness, proxy protocol, zonal DNS affinity, health thresholds other than one target, secondary addresses, the quota of 500 targets per zone, PrivateLink endpoint services, IPv6.

**5.1c Lab: Every target is unhealthy behind the ALB (2026-12-25).** `ALB_LAB` in `aws/labs.ts`, `albLab` and `albTemplate` in `aws/templates.ts` (`shopBehindAlb`), a gallery network, paired with `app-gateway-502`, and a new lab group "Load balancing and web apps" (`aws-delivery`), where a WAF lab would fit too. Played in `labs.test.ts` and in the
"aws labs" part of `regression.cjs`. No new engine rules.
- Two faults: the servers' security group names the customers' network (it does match the simulated browser, 198.51.100.10) instead of the load balancer (Target.Timeout, 504), and the health check asks for /health, which gives 404 (Target.ResponseCodeMismatch). In between the shop works through unhealthy targets, which is a step of its own.
- "Let the load balancer in" ticks when both nodes can open TCP 80 to both servers, so the public subnets' blocks work as sources too. "Check a page that exists" also takes giving both servers the page, but not 404 as a success code. Both are tested.
- Ids of the load balancer and the target group in templates are 16 hexadecimal digits without a prefix, as the end of an ARN.
- Pages compared (docs.aws.amazon.com, elasticloadbalancing/latest/application): target-group-health-checks, load-balancer-troubleshooting, target-group-register-targets. Read with WebFetch, from copies up to six days old.

**5.2a AWS WAF on load balancers (2026-12-25).** Engine: `aws/waf.ts` (web ACLs, rules, IP sets, associations, capacity) and `aws/wafInspection.ts` (`inspectRequest`, `statementMatches`, `MANAGED_RULE_GROUPS`). The association is `LoadBalancer.webAclId`. `answerRequest` in `loadBalancing.ts` inspects first: a block is a 403 with `answer.waf`, without a target.
`BalancerRequest.details` carries method, headers and body, from curl and from the Test tab, which only shows its two new fields when there's a web ACL. Tests: `test/aws/waf.test.ts`. Web: `pages/webAcls.tsx` (both kinds of page), a row on the load balancer, "+ WAF" on the map. `regression.cjs`: "aws waf", from a save without web ACLs.
- `shared/http.ts` took the request parsing and three attack patterns out of `azure/waf.ts`, unchanged; Azure's tests pass unmodified.
- For 5.2b: `WebAcl` has no scope yet, because all are regional. One for CloudFront can't be used on a load balancer, nor the reverse, and IP sets have a scope too. The body limit is 16 KB there. `inspectRequest` needs only a request and the client's address.
- A lab would fit in the group `aws-delivery` ("tune a false positive with Count", pairs with `waf-detection`). It isn't a step in this file. The marks are there already: `http:<source>:<load balancer id>:403`.
- Pages used (docs.aws.amazon.com): waf/latest/developerguide web-acl-processing-order, web-acl-rule-actions, waf-rule-action, web-acl-default-action, web-acl-rule-group-override-options, web-acl-creating, web-acl-associating-aws-resource, waf-ip-set-managing, waf-managed-rule-groups, aws-managed-rule-groups-baseline, aws-managed-rule-groups-use-case,
  waf-rule-statements-match, waf-rule-statement-fields-list, waf-rule-statement-transformation, waf-oversize-request-components, waf-rule-statement-type-string-match, -ipset-match, -sqli-match, -xss-match, -and, -not and -managed-rule-group, aws-waf-capacity-units, limits; waf/latest/APIReference CreateWebACL, DeleteWebACL, AssociateWebACL, CreateIPSet, Rule,
  VisibilityConfig; elasticloadbalancing/latest/application load-balancer-integrations, load-balancer-troubleshooting, load-balancer-access-logs; CloudFormation WAFv2 WebACL (Rule, Statement, ByteMatchStatement, SqliMatchStatement, FieldToMatch, ManagedRuleGroupStatement, VisibilityConfig), WebACLAssociation, IPSet; Learn, custom-waf-rules-overview.
  Terraform's wafv2 arguments in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010). Read with WebFetch, from copies up to ten weeks old.
- The docs disagree: CloudFormation's WebACL page says a web ACL holds 1,500 WCUs, the quota page and aws-waf-capacity-units 5,000 (5,000 here).
- Not settled by the docs: whether AWS WAF comes before a listener's fixed response (here it does, and the Rules tab says so); what associating a second web ACL does (refused here, asking to disassociate first); two rules with one name (refused); whether URL_DECODE makes a + a space (it does here); whether query parameters are decoded before a statement without a
  transformation sees them (they aren't here, as with the path); the order and transformations of managed rules (the page's order, decoded).
- Simplified, and mostly said on screen: capacity is the plain sum, which AWS can come in under; managed rules catch only documented examples and classic attacks, and only some rules are there; changes work at once; the body's oversize handling is always Continue. The limit of 50 reference statements counts IP sets only.
  Not simulated: rate-based, regex, size, country, ASN and label statements, OR and deeper nesting, scope-down statements, CAPTCHA, Challenge and Monetize, custom responses and headers, forwarded addresses, rule groups of your own, logging, fail open, IPv6.
- `shell.test.ts` expects the two new empty lists, as in earlier steps.

**5.2b CloudFront (2026-12-25).** Engine: `aws/cloudfront.ts` (distributions, origins, behaviors, bucket policy, warnings) and `aws/edge.ts` (`matchBehavior`, `answerAtEdge`, `requestToDistribution`). An origin keeps its domain name, as in the API, and `originBalancer`/`originBucket` look up what it leads to, so a deleted one stays visible. The connection to a load balancer is an ordinary walk
from the internet with `sourceIp: CLOUDFRONT.originFacingIp`. `CLOUDFRONT_LIST` is among `AWS_PREFIX_LISTS`, with weight 55. Buckets got `objects` (names only; one with objects can't be deleted, and `aws s3 ls` lists them) and `readableBy` (the bucket policy). Tests: `test/aws/cloudfront.test.ts`. Web: `pages/distributions.tsx`, Objects and Permissions
tabs on a bucket, a box above the VPCs on the map. `regression.cjs`: "aws cloudfront", from a save without distributions.
- For 5.2c: in `answerAtEdge` the web ACL belongs before the behavior's own checks (verify), with `r.clientIp`. The origin's headers are put together in `fromLoadBalancer`. `ListenerRule` has only `hosts` and `paths`. The body limit of AWS WAF is 16 KB there. A lab would fit in `aws-delivery`, but there are no marks for distributions yet.
- Pages used (docs.aws.amazon.com): AmazonCloudFront/latest/DeveloperGuide DownloadDistValuesGeneral, DownloadDistValuesOrigin, DownloadDistValuesCacheBehavior, RequestAndResponseBehaviorCustomOrigin, RequestAndResponseBehaviorS3Origin, controlling-origin-requests, using-managed-origin-request-policies, using-managed-cache-policies, template-preconfigured-origin-settings,
  using-https-viewers-to-cloudfront, DefaultRootObject, HTTPStatusCodes, http-403-invalid-method, http-403-permission-denied, http-502-bad-gateway, http-504-gateway-timeout, LocationsOfEdgeServers, private-content-restricting-access-to-s3, private-content-vpc-origins, restrict-access-to-load-balancer, cloudfront-limits, HowToUpdateDistribution; its APIReference CreateDistribution,
  DeleteDistribution, DistributionConfig, Origin, CustomOriginConfig, CacheBehavior; vpc/latest/userguide working-with-aws-managed-prefix-lists; AmazonS3 GetObject, Error, object-keys, delete-bucket; CLI s3 ls; CloudFormation CloudFront Distribution (DistributionConfig, Origin, CustomOriginConfig, S3OriginConfig, CacheBehavior), OriginAccessControl (and its config), S3 Bucket, BucketPolicy.
  Terraform's cloudfront arguments in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010). Read with WebFetch, from copies up to two months old. WebFetch refused addresses that weren't in the conversation yet; a WebSearch on docs.aws.amazon.com first, then fetching its result, works.
- Not settled by the docs: what a visitor gets from a disabled distribution, and which behavior counts when / and the default root object match different ones (both "not simulated"); a path as the default root object (refused); the order of CloudFront's own checks (protocol, method, body here); whether the default behavior counts towards the quota of 75 (it doesn't here); two behaviors
  with one pattern (allowed, the second never matches); 502 or 504 for a port without a listener (502, from "isn't responding on the ports"; anything a rule or route blocks is 504).
- Simplified, and mostly said on screen: nothing is cached, error responses included, and the export uses CachingDisabled; changes work at once; one address for viewers and one for origins, both simulated; one origin access control per origin, always signing. The console picks HTTPS only for a load balancer; here it's HTTP only, because listeners have no HTTPS. HTTPS to one is 502 or 504.
  Not simulated: other origins (Network Load Balancers, instances, any other name), VPC origins, origin groups, custom error pages, your own domain names and certificates, cache policies, signed URLs, geographic restrictions, functions, IPv6.
- `shell.test.ts` expects the new empty list, as in earlier steps.

**5.2c CloudFront: web ACL and secret header (2026-12-25).** `WebAcl.scope` and `IpSet.scope` are "cloudfront", or absent for regional, so older saves load as they were (`scopeOf` in `aws/waf.ts`). `Distribution.webAclId` is set by `setDistributionWebAcl` in `cloudfront.ts`. `answerAtEdge` inspects first; `answer.waf` is the verdict at the edge, `answer.backend.answer.waf` the load balancer's own.
Load balancer origins have `customHeaders`, listener rules have `headers`, and `headerCheck` in `edge.ts` tries a load balancer with and without them. `toCloudFormationEdge` writes a second template, for us-east-1, whose output is a parameter of the first; Terraform gives those resources a `region`. Tests: `test/aws/edgeProtection.test.ts`. Web: AWS WAF on a distribution's General tab, custom headers
on its origins, "HTTP header" conditions on listener rules, a resource type for web ACLs and IP sets, "+ WAF" on the map, `pages/wafVerdict.tsx`. `regression.cjs`: "aws edge protection".
- For 5.3: nothing here touches VPC traffic. A lab "keep people from going round CloudFront" would fit in `aws-delivery`; it isn't a step in this file.
- Pages used (docs.aws.amazon.com): AmazonCloudFront/latest/DeveloperGuide add-origin-custom-headers, restrict-access-to-load-balancer, cloudfront-limits, distribution-web-awswaf, DownloadDistValuesGeneral, http-403-permission-denied; cloudfront/latest/APIReference UpdateDistribution; waf/latest/developerguide cloudfront-waf-use-cases, web-acl-associating-aws-resource, web-acl-creating,
  web-acl-setting-body-inspection-limit, waf-oversize-request-components, waf-ip-set-managing, waf-ip-set-creating, limits; waf/latest/APIReference AssociateWebACL, CreateIPSet, DeleteWebACL; elasticloadbalancing/latest/application rule-condition-types; its APIReference RuleCondition, HttpHeaderConditionConfig; CloudFormation WAFv2 WebACL, ListenerRule HttpHeaderConfig, CloudFront Distribution Origin and OriginCustomHeader.
  Terraform's arguments in `@pulumi/aws` 7.58. cfn-lint accepts both templates (only W3010). Read with WebFetch, from copies up to eleven weeks old.
- Not settled by the docs: whether AWS WAF comes before the redirect to HTTPS (here it does, and the General tab says so); whether the quotas on custom headers are per origin (they are here); a custom header without a value or there twice (refused); which code a wrong scope gets (WAFInvalidParameterException, and InvalidWebACLId on a distribution);
  whether CloudFront appends the viewer's address to a custom X-Forwarded-For (here the custom value is what's sent).
- Simplified: custom headers only for load balancer origins, not buckets; no regex values in header conditions; a header that's there twice in one request isn't possible here. Raising the 16 KB body limit isn't simulated.

**5.3a Network Firewall in one VPC (2026-12-25).** Engine: `aws/networkFirewall.ts` (firewalls, policies, rule groups, capacity, protections) and `aws/firewallInspection.ts` (`inspectConnection`: what a policy does with a request and with its reply). Routes to an endpoint have the target type "firewall-endpoint"
(`vpcEndpointId` in `createRoute`; "vpc-endpoint" stays for gateway endpoints). In `walk.ts`: `throughFirewall`, `firewallAnswer`, `backThroughFirewall`, and `Leg.firewall`, which `addLeg` sets on the stretch that went through one. `Stop` can carry the symptom "refused", for Reject rules. Tests: `test/aws/networkFirewall.test.ts`, with 150 random
policies where the walk and the analyzer must agree. Web: `pages/networkFirewall.tsx` (three lists and their pages), a menu group, endpoints on the map, a crosswalk row for rule groups. `regression.cjs`: "aws network firewall", from a save without firewalls.
- For 5.3b: an instance with a public address behind a firewall fails now with "The internet gateway hands the reply straight to ...", in `backThroughFirewall`; that's where the gateway's route table comes in, and in `enter` for connections from the internet. Domain lists need to know what's asked for: `AwsWalkRequest` has no host yet.
- For 5.3c: `throughFirewall` stops at a transit gateway ("not simulated yet"), and `outOfTransit` stops at a firewall endpoint. The hints on the Firewalls pages say so too.
- Stateful rules here have no flow keyword, so they count "for the first packet in each direction of the flow": the walk looks at the request, and at the reply when no rule decided about the request.
- Pages used (docs.aws.amazon.com): network-firewall/latest/developerguide firewall-policy-processing, firewall-rules-engines, suricata-rule-evaluation-order, suricata-limitations-caveats, suricata-examples, rule-action, asymmetric-routing, stream-exception-policy, troubleshooting-general-issues, troubleshooting-rules, vpc-config, vpc-config-subnets,
  vpc-config-route-tables, creating-firewall, firewall-deleting, firewall-policy-settings, stateful-rule-groups-basic, rule-group-stateless-creating, quotas; its APIReference CreateRuleGroup, MatchAttributes, Header, StatelessRuleGroupReference, StatefulRuleGroupReference, Firewall, DeleteFirewall, and the SDKs' CreateFirewall and DeleteFirewall;
  CLI network-firewall create-rule-group; vpc/userguide subnet-route-tables, route-table-options, gateway-route-tables; vpc/latest/privatelink gateway-load-balancer-endpoints, vpce-gateway-load-balancer; vpc/reachability explanation-codes, how-reachability-analyzer-works; EC2 API CreateRoute; CloudFormation NetworkFirewall Firewall, FirewallPolicy,
  RuleGroup, EC2 Route, Fn::Split, Fn::Select; Learn, firewall/rule-processing and policy-rule-sets. Terraform's arguments in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010). Read with WebFetch, from copies up to eleven weeks old.
- Not settled by the docs: that the network ACL of the endpoint's subnet counts (from the general rule that they work at a subnet's edge); which code the analyzer gives for a default action (FIREWALL_RULES_RESTRICTION here) and what it makes of Drop established or asymmetric routing ("not simulated"); UDP and ping when only one direction is forwarded to the
  stateful rules ("not simulated"); whether an endpoint can be taken out of a subnet while a route leads to it (refused here, as deleting is); whether two firewalls or policies may share a name (refused: the name is in the ARN); whether an empty rule group can be deployed (the export says so); whether a firewall shows up in a traceroute.
- The docs disagree on the three protections: AWS's API pages say a new firewall has them on, Terraform's that they're off. On here, and the export writes them out.
- Simplified, and mostly said on screen: Drop established lets a TCP connection open and then drops it, which counts as a failed test; a reset always gets back to the sender; one address or range per stateful rule; signature ids are numbered for you. Not simulated: Next Generation policies, NAT/Proxy and transit gateway-attached firewalls, endpoint
  associations in other VPCs, Suricata rules, managed rule groups, application protocols, TCP flags, custom actions, TLS inspection, logs, other stream exception policies, the application-layer default actions, fragments, IPv6.
- `shell.test.ts` expects the three new empty lists, as in earlier steps.

**5.3b Gateway route tables (2026-12-25).** The association is `InternetGateway.routeTableId`, absent in older saves (`associateGatewayRouteTable` in `internetGateways.ts`, `gatewayTableOf` and `edgeGatewayOf` in `routes.ts`, `gatewayRouteProblem` in `routeActions.ts`). In `walk.ts`: `redirectedBy` (the gateway's own route lookup, on the private address), `intoFirewall`, `backOverInternet`
(every reply over the internet, from both ends), `aroundFirewall`, and `Leg.into`, the endpoint a connection went through after the gateway let it in; `Leg.firewall` stays the one on the way out. `leadsToInternetGateway` is for hints: a subnet behind a firewall is still "private", as AWS defines it. Tests: `test/aws/gatewayRouteTables.test.ts`. Web: "Edge associations" on a route table, a row on the
internet gateway. `regression.cjs`: "aws gateway route table", from a save without an association.
- For 5.3b2: `AwsWalkRequest` has no host yet. The pages found for it: network-firewall/latest/developerguide stateful-rule-groups-domain-names, suricata-examples, rule-action; its APIReference API_RulesSourceList.
- For 6.1: a virtual private gateway can have a gateway route table too, by the same rules, but not with route propagation on.
- Pages used (docs.aws.amazon.com): vpc/latest/userguide gateway-route-tables, associate-route-table-gateway, internet-gateway-subnet, route-table-options, RouteTables, subnet-route-tables, replace-local-route-target; EC2 API AssociateRouteTable, DisassociateRouteTable, DeleteRouteTable, ReplaceRoute; network-firewall/latest/developerguide arch-single-zone-igw, arch-two-zone-igw, vpc-config-route-tables, asymmetric-routing;
  vpc/latest/reachability explanation-codes; CloudFormation EC2 GatewayRouteTableAssociation; Learn, firewall/tutorial-firewall-dnat. Terraform's arguments in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010). Read with WebFetch, from copies up to eleven weeks old. arch-igw-ngw has its routes only in a picture, which couldn't be read.
- Not settled by the docs: what happens to an edge association when the gateway is detached (it goes here); whether the main table can be associated with a gateway (refused, because a gateway route table can't be made the main one); whether a subnet can use a gateway route table (allowed); a second association for one gateway (it replaces the first); the error codes; a firewall subnet that sends incoming traffic on
  to something else than local ("not simulated"); on which of the two ways the analyzer reports INGRESS_RTB_TRAFFIC_REDIRECTION (the return path here); a route in the table for a CIDR block that's removed from the VPC afterwards (it stays, and `validate` reports it).
- Not simulated: replacing the target of the local route, network interfaces as targets, and the middlebox routing wizard.

**5.3b2 Domain lists (2026-12-25).** A domain list is a stateful rule group with `domainList` (and no `rules`); absent in older saves, like `FirewallPolicy.homeNet`. `AwsWalkRequest.web` says what a web client shows of the name it wants (`WebHello`); curl, `aws s3 ls` and the load balancer's requests set it, nc and the analyzer don't.
In `firewallInspection.ts`: `domainRules` (the rules AWS lists for a domain list, with the last drop only in action order), `homeToExternal`, `domainMatch`. The connection opens first, so a domain list's verdict is in `reply` of `inspectConnection`; `AwsTrace.opened` tells curl to say it hangs or was reset instead of "Failed to connect". `setDomainList` in `networkFirewall.ts`. Tests: `test/aws/domainLists.test.ts`.
Web: the type "Stateful, domain list", its Rules tab, and "Policy variables" on a policy. `regression.cjs`: "aws domain lists" (SHOTS=<folder> saves pictures).
- For 5.3c: traffic from other VPCs isn't in the default HOME_NET, so a domain list in an inspection VPC lets it all through until the policy's HOME_NET (or the rule group's own) has their blocks. That works already and would fit in lab 5.3d. A rule group's own HOME_NET doesn't change EXTERNAL_NET, which stays the opposite of the policy's.
- Pages used (docs.aws.amazon.com): network-firewall/latest/developerguide stateful-rule-groups-domain-names, suricata-examples, suricata-rule-evaluation-order, suricata-limitations-caveats, troubleshooting-rules, firewall-policy-settings, rule-action, rule-group-stateful-creating, nwfw-rule-group-capacity, quotas; its APIReference RulesSourceList, PolicyVariables, CreateRuleGroup; vpc/latest/reachability how-reachability-analyzer-works;
  CloudFormation NetworkFirewall RuleGroup RulesSourceList, RuleVariables, RuleGroup, FirewallPolicy PolicyVariables. Also re:Post network-firewall-configure-domain-rules, Suricata 8.0.5 http-keywords, RFC 6066, and Learn firewall/domain-filtering-overview. Terraform's arguments in `@pulumi/aws` 7.58. cfn-lint accepts the export (only W3010). Read with WebFetch, from copies up to two months old.
- Not settled by the docs: what a domain costs in capacity (here each rule AWS makes from the list, and the page says so); whether the default HOME_NET has a VPC's secondary blocks ("not simulated", with the advice to set it); which characters a name may have. Creating a stateful rule group's page gives 50,000 as the highest capacity, the quotas and capacity pages 30,000: kept at 30,000.
- Not simulated: resolved IP validation (AWS_ROUTE_53_RESOLVED_DOMAIN), Application drop established, HTTP/2, other rule group variables, logs. Simplified: load balancer health checks and CloudFront's connection to an origin show no name, which only matters with a HOME_NET that leaves part of the VPC out.

**5.3c Central inspection (2026-12-25).** No new state: older saves need nothing. In `walk.ts`: `throughFirewall` takes `via`, the way in through a transit gateway, and can send on to one; `TransitPath.before` is the earlier pass, `random` a zone AWS picks at random; `backThroughInspection` follows the reply hop by hop, `sameEndpoint` judges its zone, `transitZone` has AWS's four
appliance mode scenarios and the propagation rule. The same code handles a firewall in the sender's own VPC in front of a transit gateway. Tests: `test/aws/centralInspection.test.ts`, with 60 random inspection VPCs where the walk and the analyzer must agree. `regression.cjs`: "aws central inspection", from `fixtures/save-aws-inspection.json`.
- Corrected, in a commit of its own: with TCP, Reachability Analyzer doesn't look at the reply when the path goes through a transit gateway route table ("only forward traffic is analyzed"). It did here since 3.2. The result has a note now, and tests that need the reply use UDP. So a lab step can't use a TCP analysis to show a lost reply over a transit gateway.
- For 5.3d: `build()` in that test file is a whole network to start from (two spokes, `pre` and `post` transit gateway route tables, two zones, NAT gateways). Good broken starts: appliance mode off with instances in different zones; the NAT gateway's subnet without the way back through the endpoint; a `pre` table with a propagated spoke, so one direction goes around the firewall.
- Pages used (docs.aws.amazon.com): vpc/latest/tgw how-transit-gateways-work, tgw-vpc-attachments, tgw-nacls; network-firewall/latest/developerguide asymmetric-routing, troubleshooting-general-issues, architectures; vpc/latest/reachability how-reachability-analyzer-works, explanation-codes, and its PDF for additional-detail-codes; reference-architecture-diagrams network-firewall-inspection-models nwfw-combined and nwfw-north-south;
  the multi-VPC whitepaper's centralized-network-security-for-vpc-to-vpc-and-on-premises-to-vpc-traffic and using-nat-gateway-with-firewall; prescriptive-guidance inline-traffic-inspection-third-party-appliances transit-gateway-asymmetric-routing. Also AWS's blog posts deployment-models-for-aws-network-firewall and choosing-the-right-inspection-architecture-for-aws-network-firewall. Read with WebFetch, from copies up to two months old.
- Not settled by the docs: which zone appliance mode takes when only some VPCs propagate to the attachment's route table (counted as the flow hash); that TGW_ATTACH_VPC_AZ_RESTRICTION is the analyzer's code for a reply that comes back in another zone (from its description, "it comes from an Availability Zone where the attachment has a different network interface").
- Simplified, and said in the step: where a flow hash could pick several zones, only the one PacketWalk takes is checked, so a mistake in another zone's route tables doesn't show for that connection. A zone picked at random, without appliance mode, does count as broken unless all zones lead to one endpoint. Not simulated: two transit gateways on one inspection VPC, two firewalls on one stretch,
  a transit gateway route table that sends traffic back to the inspection VPC it came from, and transit gateway-attached firewalls.

**5.3d Lab: Inspect traffic between VPCs (2026-12-25).** `INSPECT_LAB` in `aws/labs.ts`, `inspectLab` and `inspectTemplate` in `aws/templates.ts` (`throughInspection`), a gallery network ("Traffic between VPCs through a firewall"), paired with `force-through-firewall`. Played in `labs.test.ts` and in the "aws labs" part of `regression.cjs`. No new engine rules. Milestone 5 is done.
- app-1 is in zone a and db-1 in zone b, so the lab needs appliance mode. It starts with app and data propagated to the table they share. Static routes for their own /16 blocks count too: they do two steps at once. No internet and no NAT gateways, to keep it small.
- New mark in `lastTest.ts`: `other-zone:src:dst:what`, for a reply that reaches an appliance in another zone. `fail-at:reply-transit-gateway-attachment` alone can't tell that from one propagation too few. The existing marks are unchanged.
- "See the database stop answering" also ticks when appliance mode was on first and the connection went through the firewall, so the lab can always be finished.
- app and data are attached in one zone each. AWS recommends several; with one instance each it would only add empty subnets.
- Whoever adds a lab after this one changes the last lab's block (10.120.0.0/16) in `regression.cjs`.
- Pages compared (docs.aws.amazon.com): reference-architecture-diagrams network-firewall-inspection-models nwfw-combined; vpc/latest/tgw how-transit-gateways-work; network-firewall/latest/developerguide vpc-config-tgw-multi-az, asymmetric-routing, suricata-rule-evaluation-order, troubleshooting-rules; its APIReference StatefulEngineOptions; the multi-VPC whitepaper's centralized-network-security-for-vpc-to-vpc-and-on-premises-to-vpc-traffic. Read with WebFetch, from copies up to eight weeks old.
- Seen on the map, in both clouds, for 9.1: the moving dot of a tested path sits in the top left corner for the 0.6 s before its animation begins (`shared/testedPath.tsx`).

**6.1a Site-to-Site VPN on a virtual private gateway (2026-12-25).** Engine: `vpn.ts` (actions, `vpnGatewayRoutes`, `propagatedRoutes`, `deviceRoutesOf`, `vpnProblems`), `throughVpn`, `fromSite` and `backOverVpn` in `walk.ts`. Web: `pages/vpn.tsx`, a Route propagation tab on route tables, a card per site on the map.
- On premises is data on the customer gateway: `site` has CIDR blocks and hosts, and a host's id can be a walk's `source`. The device is on the connection: `tunnels[n].up` (configured) and `deviceRoutes` (static routing only). With BGP it advertises the whole site and learns the VPC's blocks.
- Pages used: in the Site-to-Site VPN guide SetUpVPNConnections, how_it_works, VPNTunnels, tunnel-configure, VPNRoutingTypes, vpn-static-dynamic, vpn-route-priority, cgw-options, vpn-limits, delete-vgw, delete-cgw and Juniper_Troubleshooting; route-tables-priority, gateway-route-tables, vpc-nat-gateway and delete-vpc
  in the VPC guide; the EC2 API's pages for the actions and errors-overview; explanation-codes; the template reference. The Terraform registry's own pages weren't opened: the arguments come from copies of them (docs.w3cub.com, docs.tf.k2.cloud) and from Pulumi's pages,
  which are made from the provider's schema, for `bgp_asn_extended`, `device_name` and `amazon_side_asn`.
- Two pages disagree, and we follow the more exact one: vpn-route-priority.html says the local route wins over a propagated one "even if the propagated routes are more specific", route-tables-priority.html that the more specific one always wins (without mentioning local routes).
  The customer gateway's default ASN is 65000 (API), not 64512 (cgw-options.html).
- Not settled by the docs, so our choice, each with a comment: a gateway with connections can't be deleted; propagation ends when the gateway is detached; the tunnel in use is the first that's up; two equal BGP connections: the older one wins. The quota of 100 propagated routes per table isn't checked.
- Not simulated, and said on screen or in the refusal: a firewall in front of the gateway (needs a gateway route table for it), Reachability Analyzer over it (the guide has codes for it, but doesn't say what the result is for an address on premises), HTTP health checks of a host on premises. A DNS server on a site host isn't there either.
- For 6.1b: `VpnConnection.vpnGatewayId` has to become optional beside a `transitGatewayId`, and `TransitGatewayAttachment.vpcId` is used in many places: a separate kind of attachment is safer than an optional `vpcId`. `VpnPath` is one leg from VPC to site; through a transit gateway the leg has both.
- For 6.1c: faults that already work: propagation off, a block missing in the static routes, no route on the device, both tunnels down, and a security group without the office's block. `testMarks` gives `pass:<host id>:<address>:tcp-443` from the site's Test tab, and `fail-at:vpn-gateway`, `fail-at:reply-customer-gateway` and so on.
- docs.aws.amazon.com: a direct fetch asks for permission and times out in a scheduled run. Search for the page first (WebSearch, `allowed_domains`), then fetch the result's link.

**6.1b VPN on a transit gateway (2026-12-25).** `VpnConnection` has a `vpnGatewayId` or a `transitGatewayId`. Its attachment is in a list of its own, `transitGatewayVpnAttachments` (empty for older saves), made and deleted by `vpn.ts`; `allAttachmentsOf`, `anyAttachment` and `isVpnAttachment` cover both kinds, `transitGatewayAttachments` stays VPCs only.
`tgwRoutesOf` ranks static, VPC, VPN, and has `also` for ECMP. In `walk.ts`: `throughTransit` is split into `intoTransit`, `transitRoute` and `exitTransit`; `transitToSite`, `transitFromSite` and `backOverHub` do the VPN part, with `HubPath` as a leg's `via`. Tests: `test/aws/transitVpn.test.ts`. Web: "Target gateway type" on the VPN form, "Attachment type" on the attachment form, a page for VPN attachments.
`regression.cjs`: "aws transit vpn"; `ONLY="<part>"` runs one part.
- Verified: static routing propagates nothing, so its routes go in the transit gateway's route tables; the device learns the routes of the table its attachment is associated with; ECMP needs BGP and one ASN; a second connection between the same two gateways is allowed on a transit gateway.
- A template can't refer to a VPN connection's attachment, so the CloudFormation export takes its ID as a parameter that's empty at first, with a condition on what needs it. For 8.1: import has to understand that. Terraform has `transit_gateway_attachment_id`. cfn-lint accepts the export (only W3010).
- Pages used (docs.aws.amazon.com): vpc/latest/tgw how-transit-gateways-work, tgw-vpn-attachments, create-vpn-attachment, delete-vpn-attachment, tgw-create-static-route, transit-gateway-quotas; in the Site-to-Site VPN guide SetUpVPNConnections, create-tgw-cli-api, vpn-edit-static-routes, vpn-limits, vpn-route-priority; EC2 API CreateVpnConnection, CreateVpnConnectionRoute, errors-overview; the CLI's create-transit-gateway;
  the template reference for VPNConnection and TransitGatewayRouteTablePropagation. Also AWS's blog scaling-vpn-throughput-using-aws-transit-gateway, re:Post transit-gateway-ecmp-multiple-tunnels, and Pulumi's page for Terraform's attribute. Read with WebFetch, from copies up to ten weeks old.
- Not settled by the docs, so our choice, each with a comment: the zone where traffic from a VPN enters a VPC (the destination's own, if attached there); a static route to a connection that's down shows as a blackhole (from an answer on re:Post); which of two BGP connections with different ASNs wins (the older one); one ASN on both sides (refused as not simulated); whether blackhole routes are advertised (no).
- Not simulated, and said in the step: traffic between two sites over a transit gateway, a firewall or NAT gateway between a VPN connection and a VPC, ECMP between two customer gateways (they're separate networks here), Reachability Analyzer to an address on premises. Attaching an existing connection to another gateway isn't there either.
- For 6.1c: besides 6.1a's faults these work: no static route in the transit gateway's route table, no association, no propagation from the VPC into the VPN's table. For 6.2: a Direct Connect gateway attachment ranks between VPC and VPN in `tgwRoutesOf`.

**6.1c Lab: The branch can't reach the VPC (2026-12-25).** `VPN_LAB` in `aws/labs.ts`, `vpnLab` and `vpnTemplate` in `aws/templates.ts` (`branchOverVpn`), a gallery network ("A branch over a Site-to-Site VPN"), paired with `vpn-branch`, in a new lab group `aws-hybrid`. Played in `labs.test.ts` and in the "aws labs" part of `regression.cjs`. No new engine rules or marks.
- Two faults, both on the way back: route propagation is on in the main route table while the subnet has one of its own, and the static IP prefixes lack the branch's second network. Everything on the way in is right from the start.
- Other fixes count too: the subnet back on the main table, a route by hand, one prefix for the whole branch, or a new connection with BGP. A route by hand to a prefix the gateway doesn't know doesn't, as in vpn-route-priority.html.
- Whoever adds a lab after this one changes the last lab's block (10.130.0.0/16) and the number of VPCs (1) in `regression.cjs`. A label around a textarea has the textarea's text in its name for Playwright: use `form textarea`.
- For 6.2: a Direct Connect lab or template belongs in `aws-hybrid`; `branchOverVpn` is a start for the one with VPN as backup.
- Pages compared (docs.aws.amazon.com): vpn/latest/s2svpn SetUpVPNConnections, vpn-route-priority, vpn-edit-static-routes, vpn-static-dynamic; vpc/latest/userguide subnet-route-tables. Read with WebFetch, from copies up to six weeks old.

**6.2a Direct Connect to virtual private gateways (2026-12-25).** Engine: `directConnect.ts` (actions, `advertisedOver` with the allowed prefixes, `SiteLink` = a VPN connection or a virtual interface, `linksOfGateway`, `linksOfCustomer`). `VpnRoute.connection` in `vpn.ts` can now be either, with `gatewayId` for the virtual private gateway it leads to; `vpnGatewayRoutes` and `deviceRoutesOf` put Direct Connect first.
In `walk.ts`: `overLink`, `overVif`, `vifDown`, `knownBy`, `oneSite`, and `deviceRoute` returns the route. Web: `pages/directConnect.tsx` (three lists and pages). Three new collections, empty for older saves. Tests: `test/aws/directConnect.test.ts`, "aws direct connect" in `regression.cjs`, `dxTemplate` in the gallery.
- The site on premises is a customer gateway's, so that one site can have both VPN and Direct Connect. AWS needs no customer gateway for Direct Connect, which the form says. Simulated too: the cross connect (`linkUp`) and the router's BGP session (`bgpUp`).
- Verified: Direct Connect, then static VPN routes, then BGP ones, for the same prefix only; allowed prefixes only filter with a virtual private gateway, and the VPC's own block is what's advertised; detaching the gateway from its VPC ends the association; a virtual private gateway has one Direct Connect gateway, whose VPCs can't overlap.
- Pages used (docs.aws.amazon.com): in the Direct Connect guide allowed-to-prefixes, virtualgateways, routing-and-bgp, limits, WorkingWithVirtualInterfaces, create-private-vif, create-private-vif-for-gateway, create-direct-connect-gateway, dedicated_connection, deleteconnection, deletevif; its API's CreateConnection, CreatePrivateVirtualInterface, NewPrivateVirtualInterface,
  CreateDirectConnectGatewayAssociation, UpdateDirectConnectGatewayAssociation, DeleteDirectConnectGateway; vpn/latest/s2svpn/vpn-route-priority; the CLI's Direct Connect examples; the template reference for the four AWS::DirectConnect types and BgpPeer. Also re:Post direct-connect-asymmetric-routing and AWS's direct-connect-vpc-bgp. Read with WebFetch, from copies up to three months old.
  For Terraform: Pulumi's pages and copies of the provider's (docs.w3cub.com, docs.tf.k2.cloud). cfn-lint accepts the export (only W3010).
- The location code EqLD5 comes from Google's list of AWS locations: AWS's public pages have names, not codes. Which port speeds a location has isn't checked.
- Not settled by the docs, so our choice, each with a comment: allowed prefixes can't be empty (the API lets you leave them out, no page says what happens then); a virtual private gateway with a virtual interface can't be deleted; which /29 AWS assigns; a state "pending or down" for a connection without a link.
- Not simulated: public and transit virtual interfaces, hosted connections, LAGs, MACsec, SiteLink, IPv6, rate limits, BGP communities and AS paths, two sites advertising the same block (ECMP), a request through a transit gateway with its reply over Direct Connect, Reachability Analyzer to an address on premises.
- For 6.2b: a virtual interface needs a `type` then (absent: private). A Direct Connect gateway can't have both kinds of gateway (virtualgateways.html). The attachment ranks between VPC and VPN in `tgwRoutesOf`. With a transit gateway the allowed prefixes themselves are advertised, and mustn't overlap between transit gateways.

**6.2b Direct Connect to transit gateways (2026-12-25).** A virtual interface has `type: "transit"` (absent: private), made by `createTransitVif`. The association with a transit gateway is its attachment, in a list of its own: `transitGatewayDxAttachments` (empty for older saves), with the allowed prefixes. `associateDxGateway`, `setAllowedPrefixes` and `disassociateDxGateway` take either kind of gateway, as AWS's API does.
`everyAttachment`, `isDxAttachment` and `isVpcAttachment` in `transitGateways.ts`; `tgwRoutesOf` ranks static, VPC, Direct Connect, VPN. In `walk.ts`: `overDxGateway` picks the virtual interface, `oneSiteBehind`, and `HubPath.site` is any `SiteLink`. Tests: `test/aws/transitDirectConnect.test.ts`, "aws transit direct connect" in `regression.cjs`, `dxTransitTemplate` in the gallery.
- Verified: with a transit gateway the allowed prefixes themselves are advertised (the page's three examples are tests), and can't overlap between transit gateways; the two ASNs have to differ, so the default 64512 on both is refused; not both kinds of gateway on one Direct Connect gateway; 4 transit virtual interfaces on a connection, 51 in all; 6 transit gateways per Direct Connect gateway, 20 the other way, 200 prefixes.
- An allowed prefix wider than what a VPN connection advertises makes the router prefer the VPN (re:Post dx-configure-dx-and-vpn-failover-tgw): simulated, and the two directions then differ. That's a good fault for a lab.
- Changed for VPN too: when the request and the reply use two attachments of one transit gateway with different route tables, the reply is followed by its own attachment's table. Before, it counted as lost.
- Pages used (docs.aws.amazon.com): in the Direct Connect guide allowed-to-prefixes, direct-connect-transit-gateways, associate-tgw-with-direct-connect-gateway, create-transit-vif-for-gateway, direct-connect-gateways-intro, virtualgateways, routing-and-bgp, limits; its API's CreateTransitVirtualInterface, NewTransitVirtualInterface, CreateDirectConnectGatewayAssociation; vpc/latest/tgw how-transit-gateways-work, tgw-dcg-attachments, transit-gateway-quotas;
  EC2 API TransitGatewayAttachment; the template reference for TransitVirtualInterface, its BgpPeer and DirectConnectGatewayAssociation. Also re:Post dx-configure-dx-and-vpn-failover-tgw (it says 20 prefixes, limits.html 200: we follow the guide) and direct-connect-gateway-primary-connection. For Terraform: Pulumi's GatewayAssociation 7.4.0 (`transit_gateway_attachment_id`) and docs.tf.k2.cloud. Read with WebFetch, from copies up to three months old. cfn-lint accepts the export (only W3010).
- Like a VPN connection's, the attachment's ID is a CloudFormation parameter that's empty at first. For 8.1: import has to understand both.
- Not settled by the docs, so our choice, each with a comment: a virtual interface of the wrong kind for its Direct Connect gateway is refused; a static route to a Direct Connect gateway stays active while its virtual interfaces are down; traffic for a prefix no router advertises is dropped there; two Direct Connect gateways share traffic only if both their ASNs and the routers' are the same, else the older one wins.
- Not simulated: another ASN for a transit gateway, SiteLink, two sites with the same block, traffic between two sites, a request through a transit gateway with its reply through a virtual private gateway, a firewall between a Direct Connect gateway and a VPC, Reachability Analyzer to an address on premises. /30 point-to-point blocks aren't propagated on AWS (direct-connect-transit-gateways.html): not checked.
- For 6.2c: `direct-connect-gateways-intro.html` says VPCs behind one Direct Connect gateway can reach each other when on premises advertises a wider block that includes them (since November 2021). Check that against `notFromThisVpc` and `throughVpn` for virtual private gateways.

**6.2c Correctness review of milestones 5 and 6 (2026-12-25).** Load balancing, WAF, CloudFront, Network Firewall, VPN and Direct Connect were read against their pages. No existing test changed; new ones in `directConnect`, `transitDirectConnect`, `vpn`, `loadBalancers` and `networkLoadBalancers.test.ts`, and two checks in "aws transit direct connect" in `regression.cjs`. No new state.
- Fixed, Direct Connect: when the site advertises a block that includes several VPCs behind one Direct Connect gateway, they can reach each other through it (direct-connect-gateways-intro, "implemented in November 2021"; with transit gateways too). The walk said that nothing answers there. It says "not simulated" now, and the gateway's page warns, with AWS's own
  advice for keeping VPCs apart (`vpcAcross`, `dxGatewayWarnings`, `turnedRound`). Not simulated further, because virtualgateways.html still says that VPCs can't communicate this way, and no page says what the allowed prefixes do to it. `notFromThisVpc` is about traffic from a transit gateway or peer VPC, and stays.
- Fixed, VPN: two sites on one virtual private gateway can talk to each other (VPN_CloudHub). The walk said that the gateway only lets traffic in for its own VPC. Now it's "not simulated" (`cloudHub`), with what it needs. Through a Direct Connect gateway it doesn't work (virtualgateways), so that's as before.
- Fixed, Application Load Balancer: path conditions are compared "only after URI normalization occurs" (rule-condition-types), so `/images/../admin/` matches `/admin/*` (`withoutDots`). The page doesn't say what normalization takes in: only dot segments here, not `//` or percent-encoding.
- Fixed, Network Load Balancer: at most 500 targets in a zone, and 500 in all with cross-zone load balancing on (network/load-balancer-limits). It was 3,000 either way. Read as the load balancer's own setting; the page doesn't mention a target group's.
- Wording: a VPN connection without a gateway exists on AWS ("Not associated", SetUpVPNConnections) and isn't simulated; blackhole routes aren't advertised with BGP, which vpn-route-priority now says outright.
- Pages compared (docs.aws.amazon.com): elasticloadbalancing/latest/application load-balancer-troubleshooting, target-group-health-checks, rule-condition-types, load-balancer-limits, edit-target-group-attributes; its network guide's target-group-health-checks, edit-target-group-attributes, load-balancer-target-groups, target-group-register-targets, load-balancer-limits,
  load-balancer-security-groups, load-balancer-troubleshooting (a summary); waf/latest/developerguide limits, waf-oversize-request-components, waf-rule-statement-fields-list, waf-rule-statement-type-string-match, aws-managed-rule-groups-baseline and -use-case; AmazonCloudFront DeveloperGuide cloudfront-limits, DownloadDistValuesCacheBehavior, DownloadDistValuesOrigin,
  RequestAndResponseBehaviorCustomOrigin, DefaultRootObject, private-content-restricting-access-to-s3, add-origin-custom-headers, http-502-bad-gateway and http-504-gateway-timeout (summaries); network-firewall developerguide suricata-rule-evaluation-order, suricata-examples, troubleshooting-general-issues, and summaries of troubleshooting-rules, suricata-limitations-caveats,
  firewall-policy-settings and rule-action; general/latest/gr network-firewall; vpn/latest/s2svpn vpn-route-priority, vpn-limits, tunnel-configure, how_it_works, SetUpVPNConnections, cgw-options, VPN_CloudHub; the connectivity whitepaper's aws-vpn-cloudhub; directconnect UserGuide direct-connect-gateways-intro, virtualgateways, limits, allowed-to-prefixes (a summary),
  direct-connect-transit-gateways, routing-and-bgp; EC2 API CreateVpnConnection. From 4.3c's list, nothing to change: EC2 API CreateVpc, ModifySubnetAttribute; vpc/userguide delete-igw, delete-network-acl, deleting-security-groups; Route 53 Resolver API CreateResolverRule, UpdateResolverRule. Read with WebFetch, from copies up to ten weeks old.
- The docs disagree: network/target-group-register-targets says client IP preservation is off unless you turn it on, edit-target-group-attributes has it on by default except for IP targets with TCP or TLS (we follow the second, which has the table); wildcards per rule, five or six (six are let through), as before.
- New on AWS, not simulated: `SQLiMultibyteEscapeBypass_*` in the SQL database rule group, whose action is Count; WAF's AI monetization quotas; VPN Concentrators and large bandwidth tunnels.
- Not opened again, so milestone 8's review should start with these: from 4.3c's list RunInstances, DeleteInternetGateway, ModifyNetworkInterfaceAttribute, CreateNetworkAcl, IpRange, CreateNetworkInsightsPath, create-subnets, create-vpc-route-table, WorkWithRouteTables, working-with-igw, security-group-rules-reference, managing-users, finding-an-ami-parameter-store,
  disassociate-nat-gateway-address, create-tgw, tgw-best-design-practices, ChangeResourceRecordSets, ResourceRecordSet, AssociateResolverRule, resolver-forwarding-outbound-queries-managing, the S3 and IAM pages of 4.2a and the SQS page. From milestones 5 and 6: waf web-acl-processing-order, web-acl-rule-actions, web-acl-rule-group-override-options and waf-rule-statement-transformation;
  CloudFront using-https-viewers-to-cloudfront, managed policies, restrict-access-to-load-balancer; Network Firewall asymmetric-routing, stream-exception-policy, stateful-rule-groups-domain-names and the VPC guide's gateway-route-tables; Direct Connect create-private-vif, create-transit-vif-for-gateway; the CloudFormation and Terraform pages. All were read when their steps were built.
- For later reviews: ask WebFetch for exact quotes of named parts. "The entire page verbatim" often gets a summary, and that isn't enough to compare a rule with.

**7.1a IAM users and policies (2026-12-25).** Engine: `iamPolicies.ts` (the policy language: `policyDocumentProblem`, `resourceMatches`, `evaluatePolicies`), `iamManaged.ts` (AWS's policies), `iamActions.ts` (`requiredActions`), `iam.ts` (users, policies, `signIn`, `decide`, `authorize`). Web: `pages/iam.tsx`, `policyExamples.ts`. State: `iamUsers`, `iamPolicies` and `signedInAs`, absent in older saves, which are the root user.
- `requiredActions(before, after)` compares two networks and names the API actions with their ARNs, as Azure's does. `attempt` in the store calls `authorize` after each engine action, so pages need nothing. **Every later step that adds a collection or an editable field has to add it there** (`KINDS` makes a new collection a type error, a new field isn't noticed) and to `iamActions.test.ts`.
  What only PacketWalk has (listening ports, sites, tunnels, links) needs no permission. `Result.apiAction` is for when the change can't tell: reject or delete a peering connection.
- The root user can do everything and signing in is no action, so nobody gets stuck. The switcher shows only once there's a user; on a phone it takes the Region label's place.
- The six AWS managed policies were compared by script with their reference pages: the same, statement by statement.
- Pages used (docs.aws.amazon.com), IAM guide: reference_policies_evaluation-logic_policy-eval-denyallow, troubleshoot_access-denied, reference_policies_grammar, reference_iam-quotas, reference_policies_elements_condition_operators, _action, _resource, _sid, _notaction, reference_policies_condition-logic-multiple-context-keys-or-values, reference_policies_condition-keys, reference_policies_variables, reference_identifiers,
  access_policies_managed-vs-inline, access_policies_job-functions, access_policies_manage-edit-console, id_users_remove, id_root-user. IAM API: CreatePolicy, CreatePolicyVersion, DeletePolicy, DeleteUser, AttachUserPolicy. The Service Authorization Reference for EC2, Elastic Load Balancing V2, WAF V2, Network Firewall, Route 53, Route 53 Resolver, Direct Connect, CloudFront, S3 and IAM, and its page on how to read the tables.
  Also EC2 supported-iam-actions-tagging, errors-overview and API_ReplaceRouteTableAssociation; ELB API_SetRulePriorities; WAF security_iam_service-with-iam; VPC vpc-policy-examples; Direct Connect CommonErrors; the managed policy reference. Read with WebFetch, from copies up to three months old. The EC2 table is 360,000 characters: read it with `offset`.
- Not settled by the docs, so our choice, each with a comment or here: a new resource's ARN ends in `*`; the image is one made-up AMI; CloudFront and Route 53 requests count as us-east-1 (the page says "some global services, such as IAM"); AccessDenied or AccessDeniedException for services other than EC2 and Direct Connect; the exact words of IAM's own refusals, whose API pages only have codes;
  which of AWS WAF's two permission settings applies (the first: `elasticloadbalancing:SetWebACL`); "Set as default" and the edit form are two of the console's ways, others aren't there; someone who deletes themselves is the root user again. The quota of users has no figure on the quotas page, so it isn't checked.
- Simplified: an edit that takes several calls is all or nothing (on AWS the first calls would have gone through); something wrong with the edit itself is reported before a missing permission; only edits are checked, not looking (said on the Users page); permissions a service needs to look things up or make service-linked roles aren't checked.
- Not simulated, and refused or said on screen: groups, inline policies, permissions boundaries, passwords, access keys, policy variables, other condition operators and keys (`aws:TagKeys`, `aws:SourceIp`, `ec2:Vpc`). Resource-based policies don't grant anyone in the account anything here.
- For 7.1b: `NamedPolicy` and `decide` take any principal's policies. A trust policy needs a Principal, which `statementProblem` refuses now. For 7.2: `ACCOUNT_ID` is one constant, also written out in `cloudfront.ts` and `loadBalancers.ts`; an SCP is one more list for `evaluatePolicies`. For 7.3's lab: `UnauthorizedOperation` comes back from `attempt`, but leaves no mark yet.
- In `regression.cjs`: a label around a select has the options' text in its name for Playwright, so use `form select`.

**7.1b IAM roles and export (2026-12-25).** Engine: `iamRoles.ts` (`createRole`, `updateTrustPolicy`, `assumeRole`, `switchBack`, `assumeRoleProblem`, `whoCanAssume`). `iam.ts` has `actorOf` (the user, or the role with its session's ARN), and `decide` takes a user or a role. State: `iamRoles` and `assumedRole` beside `signedInAs`. Web: `pages/iamRoles.tsx`, the switcher in `pages/iam.tsx`, `trustExamples`. Tests: `test/aws/iamRoles.test.ts`.
- A trust policy is stored with the unique IDs of the users and roles it names, as IAM does; `trustPolicyText` turns them back into ARNs. So a new user with an old name isn't trusted, and `trustPolicy` should never be shown as it is.
- Switching isn't an edit: `requiredActions` says nothing about it and `assumeRole` checks both policies itself. A role can switch to another one (role chaining); switching back always leads to the user.
- Exports: the `IAM` parts at the end of `cloudformation.ts` and `terraform.ts`, with `exportedTrust` in `exportCommon.ts`. The account number becomes `${AWS::AccountId}` or `aws_caller_identity`. Left out, with a comment: deleted principals, a link that makes roles trust each other in a circle, older policy versions, and a policy's tags in CloudFormation (the type has no Tags). cfn-lint gave only W3010 and, for a test policy with the old Version on purpose, W2511.
- Pages used (docs.aws.amazon.com), IAM guide: id_roles, id_roles_use_switch-role-console, -api, id_roles_use_permissions-to-switch, id_roles_create_for-user, id_roles_update-role-trust-policy, id_roles_manage_delete, troubleshoot_roles, troubleshoot_access-denied, reference_policies_elements_principal, reference_policies_variables, reference_identifiers, reference_iam-quotas,
  reference_policies_evaluation-logic_policy-eval-denyallow, access-analyzer-reference-policy-checks. STS API_AssumeRole; IAM API CreateRole, UpdateAssumeRolePolicy; Service Authorization Reference list_iam, list_sts. CloudFormation: aws-resource-iam-role, -user, -managedpolicy, intrinsic-function-reference-sub, control-access-with-iam; CLI cloudformation deploy. Terraform arguments: `@cdktf/provider-aws` 21.22 and `@pulumi/aws` 7.58, as in 1.4.
- Not from the documentation: "Invalid principal in policy" and its causes come from AWS's Knowledge Center (repost.aws, linked in the code). `*` as a trust policy's principal is refused because Access Analyzer's page calls it an error.
- Not settled by the docs, so our choice: the session has the user's name; sts:AssumeRole counts as a request to London (aws:RequestedRegion); white space counts towards the 2,048 characters; a Deny for the account applies to all its users and roles; a role that's deleted while in use gives the user their own permissions back. The console shows its own general message when a switch fails, we show the API's.
- Simplified, and said on screen: sessions don't end by themselves, only edits are checked. Not simulated: external IDs, MFA, session policies and tags, federation, services that use a role, permissions boundaries, changing a role's description or session length, users and roles of other accounts in a trust policy (the whole account can be named).
- For 7.2: `names()` in `iamRoles.ts` compares with one `ACCOUNT_ID`; a user of another account needs both policies, also when named directly. An SCP limits roles and users alike, so it belongs in `decide`. For 8.3: a pipeline's role needs a service principal, which no actor matches yet.

**7.2a Organizations: accounts, OUs and SCPs (2026-12-25).** Engine: `organizations.ts` (the organization, accounts, OUs, SCPs, `evaluateScps`), `accounts.ts` (`ownerOf`, `currentAccountId`, `accountView`, `mergeAccount`). `iam.ts` has `judge`: `decide` with the SCPs on top. Web: `pages/organization.tsx`, `SCP_EXAMPLES`. State: `organization`, and `ownerId` on what's in a member account. Tests: `test/aws/organizations.test.ts`; "aws organization" in `regression.cjs`.
- Everything stays in one `AwsTopology`. **`ownerId` absent means the first account (123456789012), which becomes the management account**, so older saves and networks without an organization are untouched: `accountView` returns the very same object then.
- Pages get `topology`, which is `accountView`: one account's part, with `whole` pointing at everything. Actions run on that part, so quotas, names and overlapping blocks count per account without any change to them, and `mergeAccount` puts the result back and stamps what's new. Terminals use the store's `whole`. An action that has to look at other accounts uses `wholeOf(t)`, as `createBucket`, `freePublicIp` and `assumeRole` do.
- The account someone works in follows from the role they switched to, or else the user. A new member account has no root user to sign in with, so the way in is a user of the management account who switches to the account's role.
- Pages used (docs.aws.amazon.com), Organizations guide: orgs_manage_policies_scps, _scps_evaluation (all seven scenarios are tests), _scps_syntax, orgs_reference_limits, orgs_manage_accounts_create, _access, _access-cross-account-role, _close, move_account_to_ou, orgs_manage_org_delete, orgs_tutorials_basic. API: CreateOrganization, DeleteOrganization, CreateOrganizationalUnit, DeleteOrganizationalUnit, CreateAccount, CreateAccountStatus, MoveAccount, CloseAccount, CreatePolicy, AttachPolicy, DetachPolicy, DeletePolicy, EnablePolicyType.
  IAM guide: troubleshoot_access-denied, reference_policies_evaluation-logic_policy-eval-denyallow, reference_policies_evaluation-logic-cross-account. Service Authorization Reference: list_awsorganizations. Account Management: manage-acct-closing. WebFetch only opens pages that a WebSearch in the same run has returned (or that a fetched page links to), so search first.
- Not settled by the docs, so our choice: the SCP syntax page says an Allow can only have `*` as its Resource, and its table lists NotResource for Allow, so that one is refused as not simulated; an OU's name is unique within its parent; requests to Organizations count as us-east-1; the management account can be moved like any other (the page says "accounts in your organization").
- Simplified, and said on screen: an account is there at once; closing it deletes what's in it and it can't be reopened, and a button lets the 90 days pass; looking at the organization needs no permission. Not simulated: invitations, leaving, delegated administrators, resource control policies, IAM Identity Center, renaming, tags on accounts, OUs and SCPs, the four-day and thirty-day limits.
- An instance that lists another account's bucket gets AccessDenied: bucket policies here only name distributions.
- For 7.2b: both VPCs are in this account in `peering.ts` and `requiredActions`; `accountView` filters by owner, so a connection has to show in both accounts' views, and `mergeAccount` replaces everything the view's account owns. For 7.3's lab: the `aws:PrincipalArn` key, which AWS's SCP examples use to exempt a role, isn't simulated.

**7.2b Peering between accounts, and the organization in the exports (2026-12-25).** Engine: `peering.ts` (`peerOwnerId`, `peeringEnd`, `betweenAccounts`, `requestFromAbroad`), `accounts.ts` (one connection in two accounts' views), `ownerId` on a rule's group in `securityGroups.ts`, exports with `exportedOrganization` and `foreignGroups` in `exportCommon.ts`. Tests: `test/aws/accountPeering.test.ts`; "aws account peering" in `regression.cjs`.
- A connection's `ownerId` is the requester's account and `accepterOwnerId` the accepter's, only when it's another one: saves and networks with one account are what they were. `accountView` shows it in both accounts, a failed one in the requester's only, with each account's own tags (`accepterTags`), and `mergeAccount` turns that back. **A page or action that needs the other VPC takes `peeringEnd` or `wholeOf(t)`: `t.vpcs` doesn't have it.**
- `walk` runs on the whole network, whatever part it's given. Reachability Analyzer keeps to one account and answers "not simulated" over such a connection: AWS needs trusted access in the organization for it, and doesn't say what happens without.
- Exports are still one account's. What the other account has is a parameter or variable, and what needs something that isn't there yet waits for it (a Condition; `count` or a dynamic block). Order: the accepter's, the requester's, the accepter's again. CloudFormation accepts with a role in the accepter's template, as in AWS's walkthrough; Terraform with `aws_vpc_peering_connection_accepter`.
  An outbound rule that names a group in another account is left out of CloudFormation, which has no property for the owner. DNS resolution is left out where only the other side, or only an active connection, could have it.
- The organization is in the management account's export: OUs, accounts one after another, SCPs with their targets. A member account's number in a policy becomes a reference. Neither format can detach FullAWSAccess, so a comment says where to. cfn-lint: only W3010, W3011 (UpdateReplacePolicy) and W3005. Terraform itself wasn't run: it isn't here.
- Found on the way: "You cannot delete a VPC for which you have a `pending-acceptance` request from a VPC in another account", and 25 requests can wait per account, which ten accounts can reach.
- Pages used (docs.aws.amazon.com), peering guide: create-vpc-peering-connection, accept-, delete-, vpc-peering-basics, vpc-peering-dns, vpc-peering-security-groups, vpc-peering-connection-quotas, security-iam. EC2 API: CreateVpcPeeringConnection, DeleteVpcPeeringConnection, ModifyVpcPeeringConnectionOptions, VpcPeeringConnection, VpcPeeringConnectionStateReason, errors-overview (to the end of P). Reachability: multi-account, how-reachability-analyzer-works.
  CloudFormation: peer-with-vpc-in-another-account, aws-resource-ec2-vpcpeeringconnection, -securitygroupingress, -securitygroupegress, aws-resource-organizations-organization, -organizationalunit, -account, -policy. Terraform arguments: `@pulumi/aws` 7.58, as before; "AccountId/sg-id" for a group is from the provider's pull request 45971, not from its documentation.
- Not settled by the docs, so our choice: an account or VPC that isn't there is refused (`InvalidParameterValue`, `InvalidVpcID.NotFound`), AWS may show a failed request instead; `OperationNotPermitted` for what only the other owner may do; `DependencyViolation` for the VPC with a request. The requester's CIDR block is hidden from the accepter until it's active: the API's type says so, though a sample response shows it to the requester.
- Simplified: a closed account's connections go at once. Not simulated: accounts outside the organization, the condition keys `ec2:AccepterVpc` and `ec2:RequesterVpc`, sharing security groups or VPCs.
- A member account's export still has the role Organizations makes there, as since 7.2a; in a real member account that name is taken. Look at it in 8.1.
- For 7.2c: the transit gateway page's hint in `pages/organization.tsx` ("isn't simulated yet"). An attachment is the same kind of thing as a connection here: in two accounts' views, so extend `isIn` and `asStored`. `throughTransit` in `reachability.ts` needs the same answer as `throughPeering`. In `regression.cjs`, options inside a label count as its text: use `getByRole("combobox")`.

**7.2c Transit gateway sharing through RAM (2026-12-25).** Engine: `resourceShares.ts` (shares, `enableOrganizationSharing`, `hasAccess`, `sharedTransitGateways`), `transitGateways.ts` (`acceptVpcAttachment`, `rejectVpcAttachment`, `modifyTransitGateway`, `usableTgws`, `liveAttachmentsOf`, `attachedAcross`, `gatewayOwner`), the "transit gateway between accounts" parts of both exports. Web: `pages/resourceShares.tsx`, a page for a gateway that's shared with you. State: `resourceShares`, `organization.ramSharing`, `autoAccept` on a gateway, `accepterOwnerId`, `accepterTags` and `status` on an attachment. Tests: `test/aws/accountTransit.test.ts`; "aws shared transit gateway" in `regression.cjs`.
- An attachment between accounts has the VPC's account as `ownerId` and the gateway's as `accepterOwnerId`, like a peering connection, so `accountView` shows it in both. **The gateway itself and its route tables are only in the owner's view**: `t.transitGateways` is what this account owns, `usableTgws(t)` what it can attach to. `attachmentsOf` has waiting ones too; anything about traffic takes `liveAttachmentsOf`.
- **An action can change something of another account by returning a changed `whole`**: `mergeAccount` starts from that. Used where a participant's attachment gets or loses its place in the owner's route tables. `mergeAccount` also keeps the order of every list now: which VPC was attached first decides whose routes are propagated, and merging used to put the acting account's things last.
- Pages used (docs.aws.amazon.com), transit gateway guide: working-with-transit-gateways ("Shared transit gateways", "Unshare"), tgw-transit-gateways, tgw-vpc-attachments (both lifecycles), create-tgw, tgw-modifying, acccept-tgw-attach (sic), share-accept-tgw, modify-vpc-attachment, delete-vpc-attachment. EC2 API: AcceptTransitGatewayVpcAttachment, Reject-, Delete-, TransitGatewayVpcAttachment; EC2 user guide Using_Tags.
  RAM user guide: getting-started-sharing, getting-started-terms-and-concepts, working-with-sharing-create, -update, -delete, shareable, service-quotas, tshoot-access-denied. RAM API: CreateResourceShare, DisassociateResourceShare. Service Authorization Reference: list_awsresourceaccessmanager, list_ec2. CloudFormation: aws-resource-ram-resourceshare, -ec2-transitgateway, -organizations-organization, -organizationalunit. Learn: virtual-wan/cross-tenant-vnet (crosswalk). Terraform arguments: `@pulumi/aws` 7.58, as before.
- Not settled by the docs, so our choice: the gateway's defaults apply when an attachment is accepted, and its place in the order counts from then; its addresses are taken from the start; no route, association or propagation for one that waits; sharing with your own account is refused; `OperationNotPermitted` for what only the other owner may do; deleting a shared gateway takes it out of the share.
- Not settled, so **not simulated and refused**: changing an attachment between two accounts (subnets, appliance mode). The guide lets participants "create and describe" attachments and either side delete one, and says nothing about modifying.
- Not simulated, and said on screen: invitations and accounts outside the organization, other resource types, customer managed permissions, different zone names per account, trusted access for Reachability Analyzer (it answers "not simulated" over such a gateway). Not simulated: disabling sharing again (RAM's guide has no way), a Direct Connect gateway in another account than the transit gateway, `ram:` condition keys. A share with the whole organization would also skip an implicit deny in the owner's own account; that can't show here, because attaching needs permission for the VPC and subnets too.
- Exports take turns: the owner's with the share, the other account's with the attachment, the owner's with the attachment's ID, the other account's with its routes. CloudFormation has nothing that accepts an attachment or enables sharing, so parameters say that it's done. cfn-lint on four of them: only W3010 and W3011. Terraform itself wasn't run.
- For 7.3: everything a landing zone's network account needs is here. Build the starter with `mergeAccount(accountView(...))` as the tests' `Net` class does. A share with an OU covers accounts that are moved into it.
