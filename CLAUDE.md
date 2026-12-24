# PacketWalk: working notes for whoever builds next

PacketWalk is a free, open-source, browser-only simulator for learning Azure networking.
Live at https://packetwalk.adammc0506.workers.dev (Cloudflare Workers static assets; every push to
`main` deploys via Workers Builds in about two minutes). The full requirements live in the
"Azure networking lab platform — requirements" doc; this file is the short version.

## Rules

- Lightweight: everything is data plus pure functions in the browser. No servers, no emulated VMs.
- Full capability: aim for Azure's real behaviour and limits. When unsure of a rule, check
  Microsoft Learn and cite it in a code comment. A wrong rule teaches people the wrong thing.
- Own branding only: portal-like layout, but no Microsoft logos, icons or claims of affiliation.
- Before every push: `npm run typecheck && npm test && npm run build` must pass.
- After a push, check the live site (wait ~2 minutes) and fix anything broken straight away. The host
  is on the session allowlist, so curl and Playwright (headless Chromium) can open it; add `?v=N`.
  Always run `NODE_PATH=$(npm root -g) node scripts/smoke-live.cjs` as part of that check: on an iPhone-sized
  screen and a short desktop window it checks the page renders without console errors and that the side menu
  scrolls on its own down to its last link (a user reported it couldn't scroll). A FAIL line is a broken site:
  fix it before anything else. Add new checks there when something breaks that a script can catch.
- Commit author: `PacketWalk <noreply@packetwalk.dev>`.

## Layout

- `packages/engine`: model (`types.ts`), IP maths, NSGs, effective routes, packet walk (`walk.ts`),
  validation, Bicep/Terraform export (`iac.ts`). Unit tests in `packages/engine/test`.
- `apps/web`: React + Vite portal-style UI. `store.tsx` (topology in localStorage), `pages/*`,
  `guide.tsx` + `labs.ts` (guided labs), `pages/topology.tsx` (SVG map).

## Done

- M0 skeleton and deploy; M1 engine core (VNets, peering, NSGs, UDRs, NVAs, asymmetric routing,
  forwarded-traffic on both directions, VirtualNetwork tag incl. UDR prefixes).
- Portal-style UI, editing of existing resources, Connection troubleshoot, topology map with test path.
- Guided/Challenge hub-and-spoke lab. Export template (Bicep, Terraform azurerm 4).
- Create/delete VNets, subnets, VMs, NSGs, route tables, peerings. Edits go through
  `tryUpdate`, which refuses any change that adds validation errors (like an Azure deployment).
- Azure Firewall (Standard) + Firewall Policy: DNAT/network/application rule collections, deny by
  default, SNAT rules, inbound DNAT from an "Internet client" source, firewall log, map, IaC export.
  A 0.0.0.0/0 UDR now invalidates the private-range None routes (Learn udr-overview).
- Lab picker; lab 2 "Swap the hub NVA for Azure Firewall" (`firewallLab()` template).
- Terminal tab on every VM (`terminal.ts` + `pages/terminal.tsx`): ping, Test-NetConnection/tnc,
  curl (with --resolve), nc -zv, nslookup, tracert/traceroute, ipconfig, ip addr, hostname, help.
  OS-specific commands; Azure-provided DNS resolves VM names in the same VNet only. Tests run from
  the terminal go through `recordTest` in the store, like Connection troubleshoot (map, labs, logs).
- DNS part 1: private DNS zones (`dns.ts`, `pages/dns.tsx`): A/CNAME/wildcard record sets, virtual
  network links, autoregistration (VM A records, one registration zone per VNet), validation from
  Learn, Bicep/Terraform export. `resolveDns` is what every terminal command uses: linked zones first
  (authoritative, NXDOMAIN on a miss, most specific zone wins, CNAMEs followed), then Azure-provided
  VM names in the same VNet. Peering doesn't share zone links.
- DNS part 2: storage accounts + blob private endpoints (`privatelink.ts`, `pages/storage.tsx`).
  `publicDns` answers `<acct>.blob.core.windows.net` (CNAME to `<acct>.privatelink...` once an
  endpoint exists; public IPs simulated from 192.0.2.0/24). Zone groups write the A record
  (`zoneRecords` shows it with `managedBy`). /32 `InterfaceEndpoint` routes in own + peered VNets;
  subnet `privateEndpointNetworkPolicies` (default Disabled) gates NSGs and UDR override (UDR prefix
  must be no wider than the endpoint VNet's space). Walk: TCP/UDP only, replies bypass UDRs (front
  appliances must SNAT), 403 on the public endpoint when public access is Disabled. Bicep/Terraform.
- DNS part 3: lab 3 "The spoke can't resolve the private endpoint" (`dnsLab()` template; nslookup
  results are recorded as `dns:<vm>:<name>:<ips|nx>` visits). Private endpoints drawn on the map and
  offered as Connection troubleshoot destinations.
- DNS part 4: link `resolutionPolicy` NxDomainRedirect ("Fallback to internet", Learn
  private-dns-fallback). Only on privatelink.* zones (validation); an NXDOMAIN from the zone retries
  the public name (`<acct>.blob...`) and answers the public endpoint, per link. Zone blade column,
  create option, essentials row; Bicep link API 2024-06-01, Terraform `resolution_policy` (4.36.0+).
- DNS part 5: custom DNS servers. `VNet.dnsServers` (dhcpOptions) and a `Vm.dnsServer` role
  (forwarders + conditional forwarders; none = root hints, public names only). `resolveForVnet` /
  `resolveForVm` in dns.ts are what the terminal and storage blade use: servers tried in order
  (unknown or unreachable = timeout), a forward to 168.63.129.16 answers with the DNS server's VNet's zone links,
  public CNAMEs are chased through the server's own forwarders, bare hostnames get the
  reddog.microsoft.com suffix. VNet "DNS servers" tab, VM Networking "DNS server role" panel,
  `ipconfig /all`, `cat /etc/resolv.conf`, validation, Bicep `dhcpOptions`, Terraform `dns_servers`.
- DNS part 6: lab 4 "Custom DNS server forgets the private zone" (`customDnsLab()` template): zone
  linked to hub and spoke 1, but spoke 1 uses dns01 (hub, no forwarders), so the spoke link is
  ignored; fix is a conditional forwarder for blob.core.windows.net to 168.63.129.16. The
  forwarder step is checked with `resolveForVnet`, so any working forwarder setup counts.
- DNS part 7: NIC-level DNS servers (`Vm.nicDnsServers`, Learn virtual-network-network-interface:
  a custom NIC setting overrides the VNet's). `vmDnsServers` / `vmDnsSource` / `vmUsesCustomDns`;
  `resolveForVm` uses them (`resolveForVnet` stays per-VNet for the storage blade and lab checks).
  VM Networking "DNS servers (network interface)" panel (Inherit / Custom), Essentials row, VNet
  DNS tab lists VMs that override it, terminal ipconfig/resolv.conf/help, validation, Bicep
  `dnsSettings`, Terraform `dns_servers`. Availability-set DNS inheritance isn't modelled.
- DNS part 8: DNS and NSGs/UDRs like real Azure. Azure DNS (168.63.129.16) ignores NSGs and UDRs
  (Learn what-is-ip-address-168-63-129-16, NSG overview "Azure platform considerations"): only an
  outbound rule with destination `AzurePlatformDNS` counts (`platformDnsDecision` in nsg.ts, NIC
  NSG then subnet NSG), for clients and for a DNS server's own forwards. Queries to a custom DNS
  server VM are ordinary UDP 53: `resolveForVm` walks them (NSGs both ends, UDRs, NVAs), as do a
  server's forwards to another DNS VM; a VM with the DNS role listens on 53. `resolveForVnet`
  (no client VM) keeps the same-or-peered check. Validation warns on AzurePlatformDNS used inbound
  or as a source. Learn's "port 53 bypasses the NSGs" sentence is treated as wrong (comment in dns.ts).
- Identity part 1: lab tenant + Azure RBAC (`identity.ts`, `pages/iam.tsx`). `Topology.directory`
  (users, groups with nested members, role assignments; absent = `defaultDirectory()`: Lab Admin
  Owner at subscription, Network Team group Network Contributor on the RG, Victor VM Contributor,
  Riley Reader). Built-in roles copied from Learn (ids, Actions/NotActions). One simulated
  subscription + resource group `rg-packetwalk`; scopes are ARM ids built from resource names.
  `checkAccess` (inherited, additive, transitive groups, Actions minus NotActions);
  `requiredActions(before, after)` maps an edit to ARM operations (child resources, subnet/NSG/
  route table/policy/VNet join actions, peer/action, NIC = `<vm>-nic`, in-guest settings exempt);
  the store's `update` and `tryUpdate` refuse edits with ARM's AuthorizationFailed text for the
  signed-in user (account switcher in the top bar; `update` shows a global banner). Every
  resource blade gets an "Access control (IAM)" tab automatically (Blade in ui.tsx): assignments
  incl. inherited, add/remove, Check access, Roles. Subscription, Resource group and Directory
  (users, groups) blades. Validation: UPN domain/uniqueness, RoleAssignmentExists, "Identity not
  found" and missing-scope warnings. Directory edits are gated by Entra roles instead (part 2f).
- Identity part 2a: visibility. `canRead` / `visibleResources` / `readDeniedMessage` /
  `vnetByResourceId` in identity.ts; the store's `canSee(kind, id)` filters lists, Home tiles,
  search, the topology map (with a "hidden" note), Connection troubleshoot sources; a resource
  blade without read shows "No access" (Blade in ui.tsx). Add peering lists readable VNets only and
  has "I know my resource ID". Store records lab marks `signin:<user>`, `seen:<kind>:<user>`,
  `denied:<action>` and `peered-by:<user>:<local>:<remote>`; starting/resetting a lab signs in as
  Lab Admin. Lab 5 "Nora can't peer to the hub" (`rbacLab()`: Network Team's Network Contributor
  scoped to the new vnet-spoke3 only). Subscription/RG/Directory pages aren't read-gated.
- Identity part 2b: role assignments in IaC export (`exportedRoleAssignments` in iac.ts). Each
  principal with an assignment becomes `principalId_<alias|group>` (Bicep param / Terraform
  variable, default empty = skip its assignments). Bicep: `roleAssignments@2022-04-01` with
  `scope:` the resource (RG = file scope), `guid(scope.id, principalId, roleDefId)` name,
  `subscriptionResourceId(...roleDefinitions...)`, `principalType` (Learn bicep/scenarios-rbac);
  subscription-scope assignments become an `az role assignment create` comment (a RG deployment
  can't make them in one file). Terraform: `azurerm_role_assignment` with `count`,
  `role_definition_name`, `principal_type`, subscription via `data "azurerm_subscription"`.
  Deleted principals / missing scopes are listed as "Not exported" comments.

- Identity part 2c: devices + Intune-style compliance (`devices.ts`, `pages/devices.tsx`).
  `Directory.devices` / `compliancePolicies` / `noPolicyMarkedAs` (absent = sample devices, a
  "Windows baseline" policy, Compliant; store normalises). Devices: platform (Windows/macOS/iOS/
  Android), OS version, join type (registered/joined/hybrid, validated per OS from Learn), primary
  user, Intune-managed flag, reported state, days out of compliance. Policies: per-platform settings
  (Learn setting names; Not configured = not evaluated), assignments to All users/All devices/groups
  (user groups target the primary user's devices, groups may contain device ids), "Mark device
  noncompliant" days = grace period. `evaluateDevice`: unmanaged = "Not managed" (isCompliant N/A),
  no policy = tenant setting, otherwise most severe status (InGracePeriod counts as compliant).
  Directory blade tabs "All devices" (edit device, see failing settings) and "Compliance policies".
  Not exported to IaC (not ARM resources).
- Identity part 2d: Conditional Access (`conditionalAccess.ts`, `pages/conditionalAccess.tsx`).
  `Directory.caPolicies` / `namedLocations` (absent = none; `defaultDirectory()` has 3 sample
  policies: MFA for Azure management outside trusted locations (On), compliant device for Network
  Team (Report-only), block legacy auth (On); plus "Head office" 203.0.113.0/24 trusted and a
  countries location). Policy: include/exclude users+groups, target resources (All resources or
  Windows Azure Service Management API / Office 365 / Microsoft Admin Portals), optional network
  (Any / All trusted / named locations; IP ranges or countries), device platforms, client apps;
  Block, or grant with MFA / compliant device (`evaluateDevice`'s isCompliant) / hybrid joined, AND
  or OR. `evaluateSignIn(d, SignIn)`: Off policies skipped, assignments ANDed, exclusion beats
  inclusion, first unmet condition as the reason (What If), report-only not enforced, block wins,
  every applying policy must be met; outcome Granted / Granted after MFA / Blocked with
  AADSTS53000/53001/53003. MFA assumed registered. `caIssues` validation (CIDR > /8, limits, country
  codes, trusted only on IP ranges, controls required, lockout warning). Directory tabs Policies,
  Named locations, What If (records `whatif:<user>:<app>:<blocked|granted>` marks for a future lab).
  Not exported to IaC. Sign-in risk, authentication strengths, session controls not modelled.
- Identity part 2e: CA on sign-in + lab 6. `portalSignIn(d, user)` (conditionalAccess.ts): Windows
  Azure Service Management API, Browser, the user's own device (computer before phone, managed
  first; none = unregistered Windows), IP 198.51.100.10 / GB (outside Head office). The store's
  `signIn` runs `evaluateSignIn` on it: Blocked keeps the current account, sets `signInBlocked`
  (banner with the AADSTS error and a What If link) and marks `signin-blocked:<user>`. Lab 6
  "Victor is blocked from the Azure portal" (`caLab()`: Server Admins group, policy
  `ca-server-admins` requires a compliant device; VICTOR-PC has BitLocker and firewall off). The
  fix step only counts if the policy is still On and still applies to Victor.

- Identity part 2f: Microsoft Entra directory roles (`entraRoles.ts`, `pages/entraRoles.tsx`).
  `Directory.directoryRoleAssignments` (absent = Lab Admin is Global Administrator; store normalises)
  and `DirectoryGroup.isAssignableToRole`. Ten built-in roles with Learn template ids and permission
  strings (Global Admin, Global Reader, Privileged Role Admin, User Admin, Groups Admin, CA Admin,
  Security Admin, Security Reader, Intune Admin, Cloud Device Admin); tenant scope only, roles via
  direct membership of role-assignable groups. `directoryOperations(before, after)` maps a directory
  edit to permissions (users/*, groups/* or groups.security/*, groupsAssignableToRoles/* for
  role-assignable groups, roleAssignments, devices create/delete/basic/registeredOwners, Intune for
  compliance policies and the no-policy setting, conditionalAccessPolicies/*, namedLocations/*);
  device-reported state and Intune enrollment need none; deletions drop memberships for free.
  `directoryChangeErrors` (wired into the store's `authorize` next to ARM RBAC): Graph's
  Authorization_RequestDenied with the roles that would allow it, User Admin sensitive-action limits
  (privileged-roles-permissions), immutable isAssignableToRole, "Removing self from Global
  Administrator built-in role is not allowed." `directoryRoleIssues`: non-role-assignable group
  holding a role, nesting, duplicates, 500 limit, warning when nobody is Global Admin (way back:
  Reset). Directory tab "Roles and administrators", Entra roles column on Users, overview row, new
  group "Microsoft Entra roles can be assigned to the group". Reads aren't gated; no PIM/AUs.

- Identity part 2g: lab 7 "The helpdesk can't add a trusted location" (`entraRolesLab()`: Riley
  renamed Riley Helpdesk, holds User Administrator). Riley is refused creating the trusted Branch
  office named location (198.51.100.0/24, where `portalSignIn` signs in from), marked
  `denied:microsoft.directory/namedLocations/create`; fix is a role-assignable group holding
  Conditional Access Administrator (not Global Admin), then Riley creates it (store marks
  `created-by:<user>:namedLocations:<id>`). Engine scenario tests in entraRoles.test.ts.

- Identity part 2h: reading Conditional Access is gated (`canReadCaPolicies` / `canReadNamedLocations` /
  `caReadDeniedMessage` in entraRoles.ts, Graph "List policies": Security Reader, Security Admin,
  Global Reader, CA Admin, Global Admin; Global Secure Access Admin not simulated). Policies, Named
  locations and What If show the Graph error for others and mark `denied:<permission>`. Lab 7's
  "try" step accepts the read denial. Identity is done.
- Sandbox mode + gallery part 1 (`gallery.ts`, store `mode`/`setMode`/`startSandbox`/`sandboxStartId`,
  `ModeSwitch` + `SandboxCard` in guide.tsx). Home has a Labs | Sandbox switch; the sandbox has its own
  saved network, visited marks and signed-in account (`packetwalk.sandbox.v1`), no guide (`guided` is
  false in sandbox), and Reset returns to its gallery template. Starting a lab switches to Labs and
  leaves the sandbox alone. Gallery: empty network, hub and spoke (unrouted), Azure Firewall, blob
  private endpoint, custom DNS server (built from the lab templates).
- Gallery part 2: quick-build text (`quickbuild.ts`: `parseQuickBuild`, `toQuickBuild`,
  `QUICK_BUILD_SYNTAX`). Statements vnet / subnet <vnet>/<name> / vm <vnet>/<subnet> / peer
  (forwarded, oneway) / nsg / rule / rt / route, newline or ";" separated, "#" comments, any order,
  line-numbered errors; ids are `qb-<kind>-<slug>`; IPs left out go through `assignIps`. Azure rules
  are left to `validate` (the UI refuses the build on errors). `toQuickBuild` writes VNets, subnets,
  NSGs, route tables, VMs and peerings and lists what it can't (firewalls, DNS, storage...) in a
  closing comment. Sandbox card: editor, Check, Build sandbox, "Copy current sandbox as text"; store
  `startSandboxFromText`, sandbox `startId` "quick-build" with `quickText` so Reset rebuilds from it.
- Core networking labs part 1: lab 1 "Peer two VNets so A can ping B" (`peeringLab()`: vnet-a, b, c
  with a Linux VM each, b-c already peered; ping fails, route question on 10.0.0.0/8 None, peer a-b,
  ping, then a01 can't reach c01 (non-transitive), route question again, peer a-c, ping) and lab 2
  "Build a private endpoint from scratch" (`privateEndpointLab()`: vnet-app with snet-app and empty
  snet-pe, public stpacketwalkdata; nslookup/curl public, create the blob endpoint with DNS
  integration, check zone group + link, nslookup private, disable public access, curl private).
  Engine scenario tests peeringlab.test.ts / pelab.test.ts. Route questions are per step now
  (`LabStep.routeQuestion`, mark `answer:<step id>`). Core labs come first in `LABS`; guide saves
  without a `labId` are migrated to the hub-and-spoke lab. A storage 403 is recorded as
  `fail-at:service` (fixes the DNS lab's "refuse you" step, which never ticked). Gallery: "Three
  VNets, one peering". Note: Windows VMs block ping (OS firewall), so ping labs use Linux targets.
- Core networking labs part 2: lab 3 "Force spoke traffic through the firewall" (`forcedTunnelLab()`:
  hub with afw-hub at 10.0.1.4 and an empty policy, two spokes with Linux vm-spoke1/vm-spoke2, spoke
  peering links allow forwarded traffic, no route tables). Steps: ping fails, route question, create
  and attach a route table per spoke (checked with `lookupRoute`, so 0.0.0.0/0 or the other spoke's
  prefix both count), ping denied at the firewall, ICMP network rule, ping passes via afw-hub.
  Engine tests forcedtunnel.test.ts; gallery "Azure Firewall hub, no routes yet".
- Landing page (`pages/landing.tsx`, `#/welcome`, styles under `.lp` in styles.css): shown at `#/` on a
  first visit only (`FIRST_VISIT`: no `packetwalk.*` keys saved; `packetwalk.welcomed.v1` set on
  entering), "About PacketWalk" in the side nav reopens it. Lab list comes from `LABS`.
- Topology map refresh (`pages/topology.tsx`): dot-grid canvas, VNet cards with header band and
  icon, device badges by kind (VM/NVA/FW/PE), legend. Peerings are curves between evenly spread
  ports (top/bottom across rows, sides within a row, an arc underneath for same-row VNets that
  aren't neighbours) with a Peered/Initiated pill (+ "fwd"), flowing dashes when Connected and a
  one-way arrow when Initiated. The tested path (`hopPath`) runs like a circuit: out of the device
  to its VNet's gutter, out of the VNet edge facing the next hop, a curve across, then in the same
  way; it draws in, has marching dashes and a travelling packet (SMIL `animateMotion`), devices on
  the path glow, a failed path ends in a red ✕. `useReducedMotion` (ui.tsx) drops the animations.
- Terminal sessions persist per VM (store `terminals` / `setTerminal`, in memory, cleared by
  `clearSession` on lab/sandbox start, reset and mode switch): output and arrow-key history survive
  moving between pages and VMs, e.g. fail a ping, add the peering, come back and ping again.
  "Clear screen" link in the hint.
- Azure Firewall DNS proxy + core lab 4 "Resolve private endpoints through the firewall's DNS proxy".
  `FirewallPolicy.dnsSettings` { servers, enableProxy } (absent = Azure DNS, proxy off; Learn
  azure-firewall dns-settings). `firewallDns(t, fw)` in firewall.ts. With the proxy on, the walk's
  `deliver` lets a firewall answer TCP/UDP 53 (no network rules apply to it); off = timeout.
  `dnsServerAt` now returns `fw` too; `resolveForVm`/`resolveForVnet` and DNS-server forwarders
  send queries to a firewall's IP into `resolveForFirewall` (dns.ts): its custom servers in order
  (Learn: random choice, no fallback when all fail) or Azure DNS from the firewall's own VNet, so
  the hub's zone links answer for spokes. Cache not modelled. `FirewallNetworkRule.destinationFqdns`:
  matched by the IPs `resolveForFirewall` returns (Learn fqdn-filtering-network-rules / dns-details);
  validation: needs DNS proxy, no wildcards, ≤15 servers, none in AzureFirewallSubnet, warnings for
  VNet/NIC/forwarder DNS servers pointing at a firewall with the proxy off. Bicep `dnsSettings`,
  `destinationFqdns`; Terraform `dns { proxy_enabled servers }`, `destination_fqdns`. UI: policy
  "DNS" tab, DNS proxy essentials rows, network rule "Destination type" IP/FQDN, VNet DNS tab lists
  firewalls. Lab template `firewallDnsLab()` (forcedTunnelLab + PE 10.0.2.4, zone linked to hub
  only; steps: nslookup public, zone links, enable proxy, spoke 1 DNS = 10.0.1.4, nslookup
  private, curl private, spoke 2 too). Gallery "Azure Firewall hub with a private endpoint".
  Engine tests fwdns.test.ts, fwdnslab.test.ts.
- Core lab 5 "Allow SSH to a server by name through the firewall" (`fqdnRuleLab()`): both spokes
  already routed via afw-hub, proxy off, no rules; spoke 2 has vm-sftp-pilot 10.2.1.4 and vm-sftp01
  10.2.1.5 (TCP 22). Zone packetwalk.lab (sftp.files -> 10.2.1.5) linked to the hub; pilot zone
  files.packetwalk.lab (sftp -> 10.2.1.4) linked to spoke 1, so the more specific zone makes the
  client and firewall disagree (Learn dns-settings: clients not using the proxy "might ... return
  different results"). Steps: nslookup (10.2.1.4), proxy on, FQDN network rule TCP 22, nc denied at
  the firewall, spoke 1 DNS = 10.0.1.4, nslookup (10.2.1.5), nc passes via afw-hub. A default deny
  with an FQDN miss now puts `FirewallDecision.note` in the walk summary. Gallery "Azure Firewall
  hub with two DNS views". Engine tests fqdnlab.test.ts.
- Core lab 6 "Find the NSG rule that blocks the app" (`nsgLab()`: vnet-shop, web01 in snet-web,
  app01 TCP 8080/443 in snet-app; subnet NSG nsg-snet-app has Deny-Web-Tier 200 before
  Allow-Web-8080 300; NIC NSG nsg-app01-nic has Allow-HTTPS 1000 and a custom Deny-All-Inbound 4000).
  Engine (nsg.ts): `effectiveSecurityRules` (subnet then NIC NSG, defaults included, tags expanded by
  `expandAddress`), `securityVerdict` (Learn network-security-group-how-it-works order, names the
  decisive rule). VM tab "Effective security rules" with an IP flow verify panel; `LabStep.securityQuestion`
  (`SecurityQuestion` in guide.tsx, mark `answer:<step id>`); NSG rules are editable (name read-only);
  store marks `denied-by:<nsg name>:<src>:<dst>` on NSG drops. Gallery "Two tiers behind two NSGs".
  Engine tests nsglab.test.ts.
- Paste-back IaC import part 1: Bicep (`bicep.ts`: `parseBicepFile`, a reader for the Bicep subset
  we generate plus common hand-written forms; `iacImport.ts`: `parseBicep`, `detectFormat`,
  `parseNetworkText`). Maps VNets/subnets (inline or child), peerings, NSGs/rules (inline or child),
  route tables/routes, NIC + VM pairs (OS from image publisher / windowsConfiguration), firewall
  policies + rule collection groups (DNAT destination `pip.properties.ipAddress` -> the firewall's
  simulated 203.0.113.x), Azure Firewall, private DNS zones/A/CNAME/links, storage, blob private
  endpoints + zone groups. Resolves params with literal defaults, vars and `'${x}'` interpolation;
  loops are errors, modules/`existing`/unknown types/role assignments are notes; ids `bi-<kind>-<slug>`.
  Errors carry line numbers. Engine test iacImport.test.ts (round-trips a rich topology; every web
  lab template also round-tripped during development). Sandbox card "Build from text" takes
  quick-build or Bicep (store's `newSandbox` uses `parseNetworkText`, so `quickText` may be Bicep),
  shows notes, "Copy current sandbox as Bicep"; Export page points back to it.
- Paste-back IaC import part 2: Terraform (`hcl.ts`: `parseHcl`, an HCL native-syntax subset reader;
  `terraformImport.ts`: `parseTerraform`). Maps what `toTerraform` writes plus azurerm_network_security_rule,
  azurerm_route, inline `subnet` blocks (security_group / route_table_id), subnet and NIC association
  resources, legacy azurerm_virtual_machine; `var.`/`local.` and their interpolation resolve; literal
  names work for *_name arguments. Provider defaults from the azurerm docs (cited in the file):
  default_outbound_access_enabled true, allow_virtual_network_access true, etc. count/for_each/dynamic
  are errors; data sources (except azurerm_subscription/client_config), modules, unknown types and
  role assignments are notes; ids `tf-<kind>-<slug>`. `detectFormat` returns "terraform" for HCL
  blocks. Sandbox card takes quick-build, Bicep or Terraform, with "Copy current sandbox as Terraform".
- DevOps part 2a: repo + pipeline model (`yaml.ts`, `pipeline.ts`, `devops.ts`, `pages/devops.tsx`,
  route `#/devops/<tab>/<encoded path>`). `parseYaml`: YAML subset with line/col (block maps/seqs,
  flow `[]`/`{}`, quotes, `|`/`>` scalars; tabs, duplicate keys, anchors, multi-docs refused).
  `parsePipeline`: Learn schema subset (stages/jobs/steps/extends shapes, one only; unknown keys =
  "Unexpected value"; stage/job/deployment first property; job/deployment id rules, `deploy`
  keyword; dependsOn defaults to previous stage, unknown/cycle/"at least one stage with no
  dependencies"; deployment `strategy.runOnce.deploy.steps`; AzureCLI@2 required inputs; other
  tasks are warnings; templates are errors) and `parseScriptCommands` (az deployment group
  create/what-if/validate incl. --mode, az bicep build, terraform init/validate/plan/apply, `\`
  continuations). `Topology.devops` (optional; store `normalise` snapshots the network into
  `defaultDevOpsProject`, so later portal edits are drift): repo files + commits (`commitFiles`,
  FNV commit ids, empty commits skipped), one pipeline (`azure-pipelines.yml` from `pipelineYaml`:
  Bicep what-if then `az deployment group create` in a deployment job on env packetwalk-prod, or
  Terraform plan/apply via AzureCLI@2 + addSpnToEnvironment), service connection sc-packetwalk
  (RG scope, no principal yet). `checkPipeline` adds run-time refusals: missing YAML file, unknown
  service connection (service's "could not be found ... not been authorized" text), missing template
  file, ResourceGroupNotFound. UI: Overview (start over Bicep/Terraform), Files (view, edit/new/delete
  with commit message, "Commit portal changes to main.bicep" + drift hint), Commits, Pipelines
  (errors as `/file (Line: n, Col: c): ...`, stage/job/step tree with `$(vars)` expanded, Run
  button disabled until 2b), Service connections. Edits go through `update` (not RBAC-gated yet).
  Engine tests devops.test.ts.

- DevOps part 2b: pipeline runs (`deploy.ts`, `pipelineRun.ts`, Runs tab + run log in pages/devops.tsx,
  route `#/devops/runs/<n>`). `armResources(t)`: the network as ARM resources with flattened property
  paths (references by name; peerings, rule collection groups, DNS records/links, PE zone groups and NICs
  are their own resources; guest settings and firewall public IPs left out). `deployTemplate(current,
  template, {mode, deleteIds})`: matches by type+name, remaps ids, replaces properties (inline subnets/
  rules/routes reapplied, Learn deployment-modes), merges child resources, keeps VM guest settings and
  firewall PIPs; Complete deletes what the template lacks; refuses InUseSubnetCannotBeDeleted / InUse NSG /
  route table / policy, then any new `validate` error; no-op deploys return the same object.
  `diffResources` / `formatWhatIf` (Create/Delete/Modify/NoChange/Ignore). Terraform: `terraformPlan` with
  `DevOpsProject.tfState` (ARM ids; new Terraform projects and old saves start managing everything): config
  not in state = create (apply refuses ones Azure has: "already exists ... imported into the State"),
  state not in config = destroy; `formatTerraformPlan` with azurerm types. `runPipeline(t, pipelineId,
  user)`: pre-run YAML/service-connection errors, stages in order (skipped when a dependency failed), job
  workspaces (terraform init, plan files, stale plans), AzureCLI@2 signs in, script steps get "Please run
  'az login'", non-simulated tasks = partially succeeded; returns the network + project with `runs`
  (newest first, max 20) and `tfState`. Store `runDevOpsPipeline` commits it (not gated by the signed-in
  user; marks `pipeline-run:<result>`, `pipeline-deployed`). Engine tests deploy.test.ts.

- DevOps part 2c: service connection identities. `Directory.servicePrincipals` (id, displayName, appId,
  credential); `findPrincipal` kind "ServicePrincipal" (IAM picker, assignments list, IaC principalType).
  `createAutomaticIdentity` (devops.ts): app `packetwalk-<project>-<connection>` + Contributor at the
  connection's scope (Learn azure-rm-endpoint); `withDevOpsProject` creates it before the repo snapshot
  (store normalise for new projects, "Start over"); `ensureConnectionIdentities` for older saves.
  `principalDenied` / `readActionForId` (identity.ts). Runs: AzureCLI@2 signs in as the principal
  (missing = AADSTS700016); Bicep needs `Microsoft.Resources/deployments/write` (validate/whatIf action)
  at `.../deployments/<name>`, and validate/create need `<type>/write` on every template resource plus
  `requiredActions` deletes/joins ("Authorization failed for template resource ..."); Terraform refresh
  needs read on state ids, apply needs `requiredActions` (403 AuthorizationFailed; no partial apply).
  `PipelineRun.denied`, store marks `pipeline-denied:<action>`. Connections tab: identity, roles on the
  RG, new connection (automatic or existing identity), delete when unused.

- DevOps part 2d: environments + approval checks. `DevOpsProject.environments` (absent = packetwalk-prod,
  no checks: `projectEnvironments`), `ApprovalCheck` { approvers (user/group ids, one group member is
  enough), instructions, allowSelfApproval }. `checkPipeline` fails a run naming a missing environment
  with Learn's "Environment X could not be found..." text. `runPipeline(t, id, name, userId)` stops
  before a stage whose deployment jobs target an approval-gated environment (only once the stage's
  conditions are met): run `result: "waiting"`, stage/jobs/steps "waiting", `run.approvals` (approver
  list copied at that moment), `run.snapshot` = repo files at the run's commit. `decideApproval(t,
  runId, env, approve|reject, user, comment)` / `approvalRefusal`: approvers only, no self-approval when
  turned off (rejecting own run is fine); approve resumes from that stage against the current network;
  reject fails the stage, skips dependants. Timeout and other check types not modelled. Store
  `decideDevOpsApproval` marks `pipeline-approved:<user>` / `pipeline-rejected:<user>` and
  `pipeline-run:<result>` (incl. `waiting`). UI: Environments tab (new, delete, approvals editor,
  deployment history), approval panel on a waiting run. Engine tests environments.test.ts.

- DevOps lab 1 "Deploy a change through the pipeline" (`pipelineLab()`: vnet-orders, web01 in snet-web,
  app01 in snet-app listening on 22 and 8080; nsg-snet-app allows SSH from the web subnet then
  Deny-VNet-Inbound 4000). Steps: nc 8080 fails, open main.bicep (Files tab marks `repo-file:<path>`),
  commit a new Allow-Web-8080 rule (any commit after the initial one touching main.bicep), run the
  pipeline (what-if ~ Modify nsg-snet-app; `pipeline-run:succeeded` + `pipeline-deployed`), security
  question on app01, nc passes. Gallery "One VNet deployed by a pipeline". Terminal example chips now
  aim at another VM in the network. Engine tests pipelinelab.test.ts.
- DevOps lab 2 "The pipeline can't deploy" (`pipelineAccessLab()`: pipelineLab + project whose
  sc-packetwalk identity holds only Virtual Machine Contributor on the RG, and Nora's commit adding
  Allow-Web-8080). Steps: run fails (`pipeline-run:failed` + `pipeline-denied:Microsoft.Network/...`),
  read the log and open Service connections (marks `devops:connections`), grant Network Contributor
  (checked with `checkAccess` for NSG/VNet/NIC/VM writes, so Contributor counts too), re-run, nc passes.
  Engine tests pipelineaccesslab.test.ts.
- DevOps lab 3 "What-if wants to delete your peering" (`completeModeLab()`: pipelineLab + project, a
  commit switching azure-pipelines.yml to `--mode Complete`, Nora's Allow-Web-8080 commit, an approval
  check on packetwalk-prod (Lab Admin, self-approval on), then portal drift: vnet-shared 10.61.0.0/16 with
  tools01 10.61.1.4 peered both ways with vnet-orders). Steps: run (waits), read what-if (- Delete
  vnet-shared, tools01, NIC, peerings) and reject, fix (incremental on both az lines, or the drift in
  main.bicep: checked by deploying main.bicep with the create line's mode), run + approve, nc 8080 and ping
  tools01 from web01. Engine: complete mode now follows Learn deployment-complete-mode-deletion
  (`completeModeDeletes`): top-level types and privateDnsZones/virtualNetworkLinks are deleted; DNS records,
  peerings, rule collection groups, zone groups only go with their parent; a peering whose remote VNet is
  deleted is dropped (portal-delete tidy-up). Engine tests completemodelab.test.ts. DevOps is done.

- Gallery part 3 (cap reached, gallery work is finished): "Secured hub, finished" (`securedHubTemplate`:
  firewallDnsLab with spoke default routes to afw-hub, spoke-to-spoke ICMP/SSH network rules, DNS proxy on,
  spokes' DNS = firewall), "Web server published through Azure Firewall" (`dnatWebTemplate`: vnet-web
  web01 10.1.1.4 behind afw-hub 203.0.113.30, DNAT 80/443 from anywhere and 2222->22 from 198.51.100.0/24,
  subnet NSG allows AzureFirewallSubnet then denies VirtualNetwork), "Central DNS server, working"
  (`centralDnsTemplate`: dns01 forwards to 168.63.129.16, both spokes use it, privatelink zone linked to
  the hub, packetwalk.internal autoregistration on all VNets). Engine test gallery.test.ts imports the web
  app's real GALLERY and checks every template validates and exports, plus the three templates' paths.

- Load Balancer part 1: Standard internal LB (`loadBalancer.ts`, `pages/loadBalancer.tsx`, `#/loadbalancers`).
  `Topology.loadBalancers` (optional): frontends (subnet + private IP, empty = Dynamic via `assignIps`),
  NIC-based backend pools (VM ids), probes (Tcp/Http/Https, port, path), rules (frontend, pool, probe,
  Tcp/Udp port mapping, or protocol All + ports 0 = HA ports). `probeInstance`/`ruleHealth`/`poolHealth`:
  probe from 168.63.129.16 must pass the VM's NSGs (AzureLoadBalancer tag) and hit a TCP listener.
  `balance`: no matching rule = dropped (ICMP only via HA ports; ILB frontends don't answer ping), source
  in any of the LB's pools = fails (Learn: backend can't reach its own ILB frontend), all probed down = no
  new flows, else a stable hash picks a healthy instance; dst becomes backend IP:backend port, source kept
  (no floating IP). Walk hooks it in the VnetLocal/VNetPeering/InterfaceEndpoint case (step kind
  "loadbalancer"). `loadBalancerIssues` (validate): single VNet for frontends + backends, special subnets,
  IP conflicts/reserved, probe ports (HTTP excluded ports, path), rule refs, duplicate frontend+protocol+port,
  HA ports shape. RBAC: `loadbalancers` resource kind; pool adds need backendAddressPools/join/action + NIC
  write; frontend joins its subnet. UI: list, create (frontend, pool, probe, rule), blade tabs Frontend IP
  (change IP), Backend pools (health with reasons, add/remove VMs), Health probes, Rules; troubleshoot
  datalist. Engine tests loadbalancer.test.ts (its network is `lbLab()` in test/fixtures.ts).
- Load Balancer part 2: IaC and map. Bicep `Microsoft.Network/loadBalancers` (Standard/Regional, children
  inline, rules point at children with `resourceId('Microsoft.Network/loadBalancers/<child>', '<lb>', '<name>')`),
  NIC ipconfig `loadBalancerBackendAddressPools` + `dependsOn` the LB; Terraform `azurerm_lb` +
  `azurerm_lb_backend_address_pool` / `_probe` / `_rule` + `azurerm_network_interface_backend_address_pool_association`.
  Both importers read them back (also `<lb>.properties.backendAddressPools[i].id`, params in resourceId);
  public frontends and IP-based pools are errors, NAT/outbound rules and floating IP are notes; azurerm_lb
  without `sku` notes the provider's Basic default. Role assignments on LBs export. Quick-build
  `lb <name> <vnet>/<subnet> [ip] backends a,b probe tcp|http|https/<port>[/path] rule tcp|udp/<port>[:<backend>] | haports`
  (one frontend "fe", pool "pool", probe "probe"); toQuickBuild writes LBs of that shape, lists others.
  deploy.ts: LB is one ARM resource; NIC props carry pool membership, so a NIC the template deploys gets
  exactly the template's pools and others keep theirs (`mergeLoadBalancers`); subnet with a frontend is
  InUseSubnetCannotBeDeleted; deleted VMs leave pools; azurerm type azurerm_lb. Map: "LB" device per
  frontend (`lbfe:<lb id>:<frontend>`), tested paths go client -> frontend -> chosen backend.
  Engine tests lbiac.test.ts.

- Load Balancer part 3: public Standard LB. `LbFrontend.subnetId` is optional now; `publicIp` (simulated from
  203.0.113.100 up: `nextPublicIp(usedPublicIps(t))`) makes a public frontend. `isPublicLb`, `frontendIp`,
  `lbPublicFrontendAt`, `hasAnyNsg` in loadBalancer.ts. Walk (`walkPublicLb`): Internet client -> public
  frontend -> rule -> backend with the client's IP kept; Learn "closed to inbound ... unless NSGs open them":
  no NSG on backend subnet/NIC = dropped, then NSGs as usual; ping is answered by the LB itself (Learn
  load-balancer-test-frontend-reachability: >=1 probed up = reply, all down = "Destination host unreachable",
  no rules/backends = timeout, NSGs don't apply); the reply must route straight to Internet from the backend
  subnet, a UDR to an appliance = asymmetric failure (Learn firewall integrate-lb). A VM testing a public
  frontend says "not simulated yet, use the Internet client". Validation: all-public or all-private
  frontends, valid/public/unique public IP (vs firewalls too), HA ports internal only, single backend VNet,
  NIC in at most one internal and one public LB, warning for a backend without any NSG. IaC: Bicep/Terraform
  public IP resource `<lb>-<fe>-pip` + frontend reference; importers give simulated IPs (note). Deploy keeps
  the frontend's existing public IP. Quick-build `lb <name> public [ip <pip>] ...`. UI: create blade Type
  (Internal/Public, backend VNet), overview/frontend tab, troubleshoot datalist; public frontends aren't on
  the map yet. Engine tests publiclb.test.ts (`publicLbLab()` in fixtures).
- Load Balancer part 4 (Load Balancer is done): lab "The load balancer has no healthy backends"
  (`lbProbeLab()`: vnet-shop, internal lb-shop 10.40.2.10 TCP 80 -> 8080 on web01/web02, client01 in
  snet-client; nsg-snet-web Allow-Clients-8080 100 then Deny-All-Inbound 4000, which blocks the probe).
  Steps: nc from client01 fails at the LB (`fail-at:loadbalancer:...`), open lb-shop Backend pools (route
  mark), security question on TCP 8080 from 168.63.129.16, allow AzureLoadBalancer (checked with
  `probeInstance` on both), nc passes, then nc from web01 fails (backend can't use its own ILB). Gallery
  "Internal load balancer, two web servers" (`lbHealthyTemplate`) and "Public load balancer, two web
  servers" (`publicLbTemplate`, 203.0.113.100, HTTP probe, NSG allows Internet 80). Engine tests
  lbprobelab.test.ts.

- NAT Gateway slice 1: engine + UI (`natGateway.ts`, `pages/natGateway.tsx`, `#/natgateways`). `Topology.natGateways`
  (optional; `NatGateway` { publicIps (simulated 203.0.113.150 up, `nextNatPublicIp`), idleTimeoutMinutes 4-120 }) and
  `Subnet.natGatewayId`. Walk's Internet case: firewall -> `firewallEgress` (NAT gateway on AzureFirewallSubnet = its IP,
  Learn integrate-with-nat-gateway, also used for the firewall's internet SNAT), else subnet NAT gateway (no public IP =
  fail), else default outbound access, else "private subnet" failure. Precedence from Learn nat-gateway-design: a 0.0.0.0/0
  UDR to an appliance/gateway beats it (never reaches the Internet case), next hop Internet still uses it. `Trace.egressIp`;
  `WHATS_MY_IP` (ifconfig.me, 192.0.2.250) in `publicDns`, `curl ifconfig.me` prints the egress IP (help mentions it).
  `natGatewayIssues` (validate): <=16 IPs, public/unique (vs firewalls, LB frontends), idle timeout, one VNet, not
  GatewaySubnet, missing NAT, warnings for no IP and for a 0.0.0.0/0 UDR that bypasses it. `outboundMethod` (VM Networking
  "Outbound internet" row). RBAC: `natgateways` resource kind, subnet association needs natGateways/join/action. UI: list,
  create (subnets of one VNet), blade tabs Outbound IP (add/remove), Subnets (associate/disassociate), Configuration (idle
  timeout); VNet Subnets tab "NAT gateway" column (tryUpdate). Not yet in IaC: Bicep/Terraform print a "Not exported yet"
  comment, quick-build lists them, role assignments on them are "Not exported", and a pipeline deploy of main.bicep drops
  subnet associations (fixed by slice 2). Engine tests natgateway.test.ts.
- NAT Gateway slice 2: IaC. Bicep: Standard static `publicIPAddresses` named `<ng>-pip<N>` + `Microsoft.Network/natGateways`
  (sku Standard, idleTimeoutInMinutes, publicIpAddresses [{ id }]) + subnet `natGateway: { id }` (Learn template reference);
  Terraform: `azurerm_public_ip`, `azurerm_nat_gateway` (sku_name, idle_timeout_in_minutes), `azurerm_nat_gateway_public_ip_association`,
  `azurerm_subnet_nat_gateway_association`. Both importers read them back (simulated IPs from 203.0.113.150 via `nextNatPublicIp`,
  NAT gateways mapped last so subnet refs resolve afterwards; prefixes/other SKUs are notes). Quick-build
  `nat <name> [<vnet>/<subnet>[,<subnet>…]] [ips N|ip a,b] [idle M]` (toQuickBuild writes exact IPs). deploy.ts: NAT gateway ARM
  resource, subnet `natGateway` property (pipeline deploys keep associations), template IPs keep the current addresses, deleting
  one still on a subnet is refused, azurerm type. Role assignments on NAT gateways export. `natNet()` moved to test/fixtures.ts;
  engine tests natiac.test.ts.
- NAT Gateway slice 3 (NAT Gateway is done): lab "The app server can't reach the internet" (`natLab()`: private
  snet-app 10.50.1.0/24 with app01, hub afw-hub 10.0.1.4 / 203.0.113.20 whose policy allows TCP 80/443 out from
  10.50.0.0/16, peered, rt-app 0.0.0.0/0 -> firewall unattached). Steps: curl ifconfig.me fails, read app01's
  Outbound internet row (route mark), create a NAT gateway on snet-app, curl shows its IP, attach rt-app (UDR beats
  NAT; validation warns), curl shows 203.0.113.20, NAT gateway on AzureFirewallSubnet, curl shows its IP. Store
  `recordTest` now marks `egress:<vm>:<public ip>` for internet tests. Gallery "Private subnet behind a NAT gateway"
  (`natGatewayTemplate`). Engine tests natlab.test.ts.

- Application Gateway slice 1: engine + UI (`appGateway.ts`, gateway walk in walk.ts, `pages/appGateway.tsx`,
  `#/appgateways`). `Topology.appGateways` (optional): Standard_v2, dedicated `subnetId`, `publicIp` (required on v2,
  simulated from 203.0.113.60 up), optional static `privateIp`, `instances` (default 2; `agwInstanceIps` takes subnet
  addresses after the private frontends), listeners (Public/Private frontend, Http/Https, port, `hostNames` = multi-site,
  wildcards via `hostMatches`), backend pools (vmIds and/or IP addresses), backend settings (protocol, port, optional
  probe), probes (custom; none = default GET / on the settings' protocol and port, `effectiveProbe`), rules (priority).
  `routeRequest`: rules by priority, basic listener matches any host, no match = 404. Walk: internet client to the
  public frontend (`walkGatewayPublic`: gateway subnet's inbound NSG), VMs to the private frontend (VnetLocal/peering
  case: peering, NSG); a listener accepts TCP (nc/tnc succeed), then `enterGateway` picks a healthy target
  (`agwBackendHealth`: probe from the first instance IP through `gatewayLeg` = `forward` + `checkReturn`, so NSGs,
  UDRs and asymmetry apply) and opens a new connection from an instance IP. `Trace.gateway` { status 200/404/502,
  detail, backend, backendFlow }; curl prints 404/502 pages; `delivered` = the backend flow. VM to the public frontend =
  "not simulated yet". `appGatewayIssues` (validate): dedicated subnet, address budget, /24 recommendation, public IP
  required/unique, private IP in subnet, instances 1-125, ports 1-64999 except 53, <=5 host names + wildcard rules,
  unique priority 1-20000, refs, probe protocol = settings protocol, warnings (GatewayManager 65200-65535 inbound,
  AzureLoadBalancer deny, 0.0.0.0/0 forced tunnelling, basic rule shadowing multi-site, empty pool). NSG tag
  `GatewayManager` matches no simulated flow. RBAC kind `appgateways`, pool adds need
  applicationGateways/backendAddressPools/join/action + NIC write. UI: list, create (dedicated subnet only), blade tabs
  Configuration, Frontend IP, Backend pools, Backend settings, Listeners, Rules, Health probes, Backend health; map
  "AGW" device + path; troubleshoot destinations. Not yet in IaC: Bicep/Terraform print "Not exported yet", quick-build
  counts them, role assignments on them are "Not exported"; deploy.ts doesn't know them (pipelines leave them alone).
  Not modelled: WAF, path-based rules, redirects, rewrites, certificates/HTTPS end to end, FQDN targets, autoscale,
  request timeouts. Engine tests appgateway.test.ts (`agwNet()` in fixtures).
- Application Gateway slice 2: IaC. Bicep: Standard static public IP `<gw>-pip` + `Microsoft.Network/applicationGateways@2024-05-01`
  (sku Standard_v2 + capacity, gatewayIPConfigurations `appGatewayIpConfig`, frontends `appGwPublicFrontendIp` /
  `appGwPrivateFrontendIp` (Static), frontendPorts `port_<n>`, pools with backendAddresses, probes (host 127.0.0.1, 30/30/3 like
  the default probe), backendHttpSettingsCollection, httpListeners (hostNames), Basic requestRoutingRules with priority; children
  via `resourceId('Microsoft.Network/applicationGateways/<child>', '<gw>', '<name>')`); NIC ipconfig
  `applicationGatewayBackendAddressPools` + `dependsOn` the gateway; Https listeners get a "needs a certificate" comment.
  Terraform: `azurerm_application_gateway` blocks + `azurerm_network_interface_application_gateway_backend_address_pool_association`
  (pool id `"${azurerm_application_gateway.x.id}/backendAddressPools/<pool>"`; importer also takes one()/tolist() for a single
  pool). Both importers read them back (Learn quickstart shape, autoscale = min capacity + note; public frontend simulated from
  203.0.113.60; path-based rules, redirects, FQDN targets, dynamic private frontends are errors; certificates, WAF, rewrites
  are notes). Quick-build `agw <name> <vnet>/<subnet> [private ip] [public ip] [instances n] backends <vm|ip>,… [backend
  http|https/<port>] [probe /path] listen [private:]http|https/<port>[@host,…] …` (pool "pool", settings "settings", probe
  "probe", rule per listener at 100, 110, …); toQuickBuild writes gateways of that shape. deploy.ts: gateway ARM resource, NIC
  pool membership (`mergeAppGateways`), public IP kept, gateway subnet is InUseSubnetCannotBeDeleted, azurerm type. Role
  assignments on gateways export. Engine tests agwiac.test.ts.
- Application Gateway slice 3: lab "The application gateway returns 502" (`agwLab()`: vnet-shop 10.80.0.0/16, agw-shop
  Standard_v2 public 203.0.113.60 / private 10.80.0.10 in snet-agw (instances 10.80.0.4/.5), web01/web02 TCP 80 in snet-web,
  client01 in snet-client; nsg-snet-web Allow-Clients-80 100 from 10.80.2.0/24 then Deny-VNet-Inbound 4000). Steps: curl 502
  from client01, open Backend health (route mark), security question TCP 80 from 10.80.0.4, allow the gateway subnet (checked
  with `agwBackendHealth`), curl 200, Internet client to 203.0.113.60 gets 200. Store `recordTest` now marks
  `http:<status>:<src>:<dst>` for gateway answers (a 502 is still `pass:` because TCP connected). Gallery "Application gateway,
  two web servers" (`agwHealthyTemplate`). Engine tests agwlab.test.ts.

- Application Gateway slice 4: WAF_v2 + WAF policies, engine and UI (`waf.ts`, `pages/wafPolicy.tsx`, `#/wafpolicies`).
  `Topology.wafPolicies` (optional; `WafPolicy` { state, mode Detection/Prevention, ruleSet "DRS 2.2" | "DRS 2.1" | "CRS 3.2",
  disabledRules, exclusions (RequestArgNames/HeaderNames/CookieNames), customRules }), `AppGateway.sku` "WAF_v2" + `wafPolicyId`
  (global), `AgwListener.wafPolicyId` (per-site, overrides global: Learn per-site-policies). `evaluateWaf(policy, HttpRequest,
  clientIp)`: custom rules by priority 1-100 (AND'ed conditions, OR'ed values, negate, transforms; Allow skips everything, Block
  blocks or in Detection only logs and stops, Log continues: Learn custom-waf-rules-overview), then a simulated subset of managed
  rules (913100 CRS 3.2 only, 930100, 930110, 932100, 941100, 942100; ids/severities from the CRS/DRS tables, patterns simplified)
  with anomaly scoring (Critical 5 ... Notice 2, threshold 5, mandatory 949110 "Inbound Anomaly Score Exceeded"); GeoMatch not
  simulated (validation error). `HttpRequest` { method, uri, headers, body } rides on `Flow.http` / `WalkRequest.http`;
  `enterGateway` evaluates the listener's effective policy before routing (no-host 404s use the global policy); blocked =
  `GatewayHit.status` 403 + `waf` verdict. curl: `parseCurl` (-X -H -A -b -d, path + query, single/double quotes), prints the 403
  page and the WAF log as comments, Detection matches shown on 200s. `wafIssues`: Standard_v2 with a policy is an error (Learn
  policy-overview), WAF_v2 listeners without a policy warn, priorities, values, IPMatch with RemoteAddr, regex, 949110 can't be
  disabled, unassociated policy warning. RBAC kind `wafpolicies` (ARM type ApplicationGatewayWebApplicationFirewallPolicies), associating
  needs its join/action (Learn configuration-infrastructure permissions). Store marks `waf:<blocked|detected|passed>:<policy>:<src>:<dst>`.
  UI: policy blade (Overview, Policy settings, Managed rules with disable/enable + exclusions, Custom rules with a multi-condition
  form, Associations, "Test a request"), create panel, gateway "Web application firewall" tab (tier, global policy, per-site table),
  gateway create offers WAF V2 + a new Detection policy, troubleshoot "HTTP path" field for gateway frontends. Not yet in IaC:
  Bicep/Terraform export the WAF_v2 sku plus a "WAF policies aren't exported yet" comment, role assignments on policies are "Not
  exported", importers/quick-build don't know them, and deploy.ts keeps a gateway's current tier and policy associations when the
  template has none. Engine tests waf.test.ts.
- Application Gateway slice 5: WAF IaC. Bicep `Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies@2024-05-01`
  (policySettings state/mode/requestBodyCheck; managedRules.managedRuleSets ruleSetType/ruleSetVersion from `WAF_ARM_RULE_SET`:
  DRS = Microsoft_DefaultRuleSet 2.2/2.1, CRS = OWASP 3.2 (Learn upgrade-ruleset-version); disabled rules as ruleGroupOverrides
  grouped by `wafRuleGroup` (Learn rule group names: DRS SQLI/XSS/LFI..., MS-ThreatIntel-*, CRS REQUEST-9xx-...); exclusions
  matchVariable/selectorMatchOperator/selector; customRules MatchRule with matchVariables/operator/negationConditon (ARM's
  spelling)/matchValues/transforms) and gateway + listener `firewallPolicy: { id }`; Terraform `azurerm_web_application_firewall_policy`
  (policy_settings, managed_rules exclusion + managed_rule_set rule_group_override rule enabled=false, custom_rules) and
  `firewall_policy_id` on the gateway / http_listener. Both importers read them back (policies before gateways; WAF_v2 sku kept;
  Learn defaults: Bicep mode absent = Detection, override rule state absent = Disabled; azurerm defaults: mode Prevention, type OWASP,
  override rule enabled false; CAPTCHA/JSChallenge actions and RateLimitRule are errors; bot manager set, exceptions, scoped
  exclusions, other exclusion variables and action overrides are notes). Enum lists in `wafNames.ts`. Quick-build
  `waf <name> [prevention|detection] [ruleset drs2.2|drs2.1|crs3.2] [off] [disable <ids>] [exclude arg|header|cookie:<name>,…]
  [blockip <cidrs>]` (blockip = custom rule BlockIp priority 10) and `agw ... waf <policy>` (WAF_v2 + global policy); toQuickBuild
  lists other policy shapes and gateways with per-site policies. deploy.ts: WAF policy ARM resource (type
  ApplicationGatewayWebApplicationFirewallPolicies, azurerm type), gateway sku/firewallPolicy and listener firewallPolicy are
  properties (keep-current shim removed). Role assignments on policies export. Validation warns on disabled ids outside the rule
  set's groups. Engine tests wafiac.test.ts.
- Application Gateway slice 6 (Application Gateway/WAF is done): lab "The WAF lets SQL injection through" (`wafLab()`:
  agwHealthyTemplate on WAF_v2 with global waf-shop, DRS 2.2, Detection; bookshop pages). Steps: curl
  `"http://10.80.0.10/product?id=1' or '1'='1"` from client01 is served with 942100 Detected, read waf-shop's Policy settings
  (route mark), switch to Prevention, injection 403, `"…/search?q=sql union select tutorial"` is a false positive on ARGS:q,
  add a RequestArgNames Equals q exclusion (checked with `evaluateWaf` on both URIs and 942100 still enabled), search passes.
  `GatewayHit.path` (request path); store marks via `wafTestMarks`: `waf-uri:<blocked|detected|passed>:<src>:<dst><path>` and
  `waf-match:<rule>:<target, e.g. ARGS:q>:<outcome>:<src>:<dst>`. Gallery "Application gateway with a tuned WAF"
  (`wafTunedTemplate`). Engine tests waflab.test.ts.

- DNS Private Resolver slice 1: engine + UI (`resolver.ts`, `pages/dnsResolver.tsx`, `#/dnsresolvers`, `#/dnsrulesets`).
  `Topology.dnsResolvers` (vnetId, inbound endpoints { subnetId, privateIp? (absent = Dynamic = subnet's 5th address) },
  outbound endpoints) and `Topology.dnsForwardingRulesets` (outboundEndpointIds, rules { name, domainName dot-terminated,
  targetDnsServers [{ ipAddress, port }], state }, vnetLinks { name, vnetId }); `Subnet.delegations` (only
  Microsoft.Network/dnsResolvers simulated). Resolution (dns.ts, Learn resolution order): linked zones, then the VNet's
  linked ruleset (`matchForwardingRule`: longest suffix, disabled ignored, "." skips windows.net/azure.com/azure.net/
  windowsazure.us), then Azure DNS; `forwardByRuleset` sends from the outbound endpoint (same-or-peered VNet check, port 53
  only) to a DNS VM, firewall proxy or another inbound endpoint; inbound endpoints (`resolveAtInbound`) answer like Azure DNS
  from the resolver's VNet (its zones and its ruleset), for clients (walked UDP 53, subnet NSG applies), DNS-server forwarders,
  firewall custom DNS and rule targets; depth-limited loops = SERVFAIL. Walk: inbound endpoint node listens on TCP/UDP 53 only.
  Terminal `nslookup <name> <server>` (`resolveForVmVia`). `resolverIssues`: /28-/24, delegation required, exclusive subnet
  (VMs/PEs/LB/AGW/firewall refused), endpoint subnet in resolver VNet, one resolver per VNet, limits (15/5/5/1000/500/2/2/6),
  static IP not reserved, rule name/domain/labels, no 168.63.129.16 target, ruleset outbound endpoints exist and share a
  resolver, one ruleset per VNet, warnings: link to a custom-DNS VNet, loop via inbound endpoint in a linked VNet, duplicate
  domains. RBAC kinds `dnsresolvers` / `dnsrulesets` (endpoints join subnets, links join VNets). UI: list/create for both,
  resolver blade (Inbound / Outbound endpoints with add + delegate checkbox, rulesets), ruleset blade (rules add/edit/toggle,
  VNet links, "Test a name"), VNet Subnets "Delegated to" column, VNet DNS tab lists inbound endpoints and the linked ruleset.
  Engine tests resolver.test.ts (`resolverNet()` in fixtures).
- DNS Private Resolver slice 2: IaC. Bicep API 2022-07-01 (Learn's quickstart): `dnsResolvers` (virtualNetwork) +
  `/inboundEndpoints` (ipConfigurations privateIpAllocationMethod Dynamic/Static, privateIpAddress, subnet) + `/outboundEndpoints`,
  `dnsForwardingRulesets` (dnsResolverOutboundEndpoints) + `/forwardingRules` (domainName, targetDnsServers, forwardingRuleState)
  + `/virtualNetworkLinks`, subnet `delegations` [{ name 'Microsoft.Network.dnsResolvers', serviceName }]. Terraform
  azurerm_private_dns_resolver(_inbound_endpoint ip_configurations / _outbound_endpoint / _dns_forwarding_ruleset / _forwarding_rule
  enabled + target_dns_servers / _virtual_network_link) + azurerm_subnet `delegation { service_delegation }`. Both importers read
  them back (Bicep also takes Learn's `'${vnet.id}/subnets/<name>'` subnet ids; dynamic IPs stay unset). Quick-build
  `subnet ... delegate dnsresolvers`, `resolver <name> <vnet> [in [<ep>:]<subnet>[@ip]] [out [<ep>:]<subnet>]` (delegates the
  subnets), `ruleset <name> <resolver>/<out ep>[,…] [link [<link>:]<vnet>,…]` (default link name `link-<vnet>`),
  `fwd <ruleset> <domain> <ip>[:port],… [name <rule>] [disabled]` (`defaultRuleName` from the domain). deploy.ts: resolver /
  endpoint / ruleset / rule / link ARM resources, delegations as a subnet property, endpoint subnets InUseSubnetCannotBeDeleted,
  complete mode per Learn deployment-complete-mode-deletion (resolvers, endpoints, rulesets Yes; rules, links No), azurerm types.
  Role assignments on resolvers/rulesets export. Sandbox "Check" summary counts them. Engine tests resolveriac.test.ts.
- DNS Private Resolver slice 3 (Private Resolver is done): lab "The spoke can't resolve hub or on-premises names"
  (`resolverLab()`: vnet-hub with dnspr-hub, in-01 Dynamic 10.0.0.4 in snet-dns-in and out-01 in snet-dns-out (both
  delegated), api01 10.0.1.4; internal.contoso.com (api) linked to the hub only; vnet-spoke1 app01 10.1.1.4 on Azure DNS;
  vnet-onprem stands in for on-premises (peered to the hub; VPN not simulated) with dc01 10.100.1.4 (DNS role forwarding to
  168.63.129.16, so it serves corp.contoso.com, a zone linked to vnet-onprem) and srv01 10.100.1.20; no rulesets). Steps:
  nslookup api fails (`dns:vm-app01:<name>:nx`), open dnspr-hub Inbound endpoints (route mark), spoke DNS = inbound IP
  (checked with `resolveForVnet`), nslookup api = 10.0.1.4, nslookup srv fails, ruleset on out-01 forwarding corp.contoso.com.
  to 10.100.1.4 linked to the hub (any setup where `resolveForVnet` gives 10.100.1.20 counts; a link to the spoke is ignored
  because it uses custom DNS), nslookup srv = 10.100.1.20. Gallery "DNS Private Resolver in the hub" (`resolverTemplate`).
  Engine tests resolverlab.test.ts. Note: spoke1 isn't peered to vnet-onprem, so only hub VMs can connect to srv01.

- Route Server slice 1: engine + UI (`routeServer.ts`, `pages/routeServer.tsx`, `#/routeservers`). `Topology.routeServers`
  (optional; `RouteServer` { subnetId (RouteServerSubnet, /26+), publicIp (simulated from 203.0.113.200), branchToBranch (stored
  only: gateways not simulated), peers [{ name, peerIp, peerAsn }] }), `Vm.bgp` (in-guest FRR-style `BgpSpeaker` { asn,
  neighbors [{ ip, remoteAsn }], networks [{ prefix, nextHop?, asPath? }] }; kept by pipeline deploys) and `PeeringLink`
  `allowGatewayTransit` / `useRemoteGateways`. Peer IPs = subnet .4/.5 (`routeServerIps`). `peerStatuses`: per-instance session
  (VM exists in RS VNet or peered, has BGP, neighbor for that IP with remote AS 65515, ASN matches the peer config, NSGs allow TCP
  179 one way, the NVA subnet's non-BGP route to the RS IP is VnetLocal/VNetPeering (Learn troubleshoot), <=4000 routes); learned
  routes with AS path [asn, ...asPath], 65515 or 0 in the path = rejected. `programmedRoutes`: best AS path per prefix, ECMP.
  `bgpRoutesForSubnet`: RS VNet subnets (not RouteServerSubnet) + VNets whose peering uses the remote RS (hub link allows transit),
  none when the route table disables BGP propagation. routes.ts: source `VirtualNetworkGateway` (next hop type VirtualNetworkGateway,
  IP = NVA, `ecmp` count), `effectiveRoutes(t, subnet, { bgp: false })` for the session check, same prefix UDR > BGP > system,
  a BGP route equal to a VNet/peering prefix is Invalid and `lookupRoute` ignores BGP when a VNet/peering route covers the
  destination (Learn udr-overview note), BGP 0.0.0.0/0 invalidates the None ranges; ECMP picks the lowest next hop. `isBgpRoute`:
  walk/checkReturn/outboundMethod treat it like a VirtualAppliance hop (RS is control plane only). `routeServerAdvertised` (own +
  remote-gateway VNets' spaces). `routeServerIssues`: subnet name/size, no NSG/UDR on RouteServerSubnet, one per VNet, public IP,
  <=16 peers, 16-bit non-reserved ASNs (`asnProblem`, Azure 8074/8075/12076/65515/65517-65520, IANA 23456/64496-64511/65535),
  BGP config shapes, warnings: peer VM missing/unreachable, NVA advertising itself without IP forwarding, NVA's own subnet
  getting its 0.0.0.0/0 (loop); peering: transit needs an RS in the local VNet, use-remote needs an RS + transit on the remote link,
  one use-remote peering per VNet, warning when the VNet has its own RS. RBAC kind `routeservers` = Microsoft.Network/virtualHubs
  (joins its subnet). SPECIAL_SUBNETS RouteServerSubnet is /26 now (was /27). UI: list/create (creates RouteServerSubnet if
  missing), blade Overview / Peers (session state per instance with reasons, add/delete) / Configuration (branch-to-branch) /
  Learned routes / Advertised routes; VM Networking "BGP router" panel; VNet Peerings tab transit toggles (tryUpdate); effective
  routes label "Virtual network gateway". At the time, not yet (done in slice 2): IaC (Bicep/Terraform print "Not exported yet: Route Server" and the peerings'
  transit flags aren't exported; role assignments on RSs are "Not exported"; importers/quick-build/deploy.ts don't know them;
  a pipeline deploy drops peering transit flags), map device, terminal BGP commands. Engine tests routeserver.test.ts (`rsNet()`).
- Route Server slice 2: IaC. Bicep (API 2024-05-01): Standard static public IP `<rs>-pip` + `Microsoft.Network/virtualHubs`
  (properties.sku 'Standard', allowBranchToBranchTraffic) + `/ipConfigurations` 'ipconfig1' (subnet resourceId, publicIPAddress)
  + `/bgpConnections` (peerIp, peerAsn; dependsOn the ipconfig, then chained one after another); peerings write
  allowGatewayTransit/useRemoteGateways and `dependsOn` the Route Server's ipconfig (+ the hub link that allows transit, for
  use-remote links) (`peeringWaits`). Terraform: `azurerm_public_ip`, `azurerm_route_server` (sku, public_ip_address_id, subnet_id,
  branch_to_branch_traffic_enabled), `azurerm_route_server_bgp_connection` (route_server_id, peer_asn, peer_ip; chained depends_on),
  peering allow_gateway_transit / use_remote_gateways + depends_on. VM BGP routers are a guest-config comment (`bgpSummary`).
  Importers read them back (simulated IP via `nextRouteServerPublicIp`; Bicep `parent:` or 'hub/child' names; hubs with
  properties.virtualWan are notes; a hub without ipConfigurations is an error). Quick-build `rs <name> <vnet> [ip <pip>]
  [branchtobranch] [peer [<name>:]<ip>@<asn>,…]` (uses the VNet's RouteServerSubnet; peer name defaults to the VM with that IP),
  `bgp <vm> asn <n> [neighbor <ip>[@<asn>],…] [network <prefix>[@<next hop>][:<asn>-<asn>…],…]` (neighbor ASN defaults to 65515),
  `peer <hub> <spoke> transit` (hub allows transit, spoke uses remote gateways) / `transit-only` / `oneway transit|useremote`.
  deploy.ts: virtualHubs + ipConfigurations + bgpConnections ARM resources, peering transit properties (pipelines keep them),
  public IP kept, RouteServerSubnet with an RS is InUseSubnetCannotBeDeleted, complete mode deletes virtualHubs (Learn table: Yes;
  children not listed, so they go with the parent), azurerm types. Role assignments on Route Servers export. Engine tests rsiac.test.ts.
- Route Server slice 3 (Route Server is done): lab "The spokes can't use the BGP appliance's routes" (`routeServerLab()`: vnet-hub
  with rs-hub (RouteServerSubnet 10.0.1.0/26, peers 10.0.1.4/.5) and nva01 10.0.2.4 (IP forwarding, BGP AS 65001, neighbors
  .4/.5, networks 10.1.0.0/16 + 10.2.0.0/16); rs-hub's peer nva01 is configured with AS 65010; spokes vm-spoke1 10.1.1.4 /
  vm-spoke2 10.2.1.4; all peerings allow forwarded traffic, no gateway transit). Steps: ping fails, route question (10.0.0.0/8 None),
  open rs-hub Peers (route mark), delete + re-add the peer with AS 65001 (sessions Established), open Learned routes, gateway
  transit on the hub links + use remote gateways on both spokes (checked with `lookupRoute` both ways), ping passes
  (`pass-via:vm-nva01:...`; trace hops are VM ids). Gallery "Route Server with a BGP appliance" (`routeServerTemplate`).
  Engine tests routeserverlab.test.ts. Not done (optional later): terminal `vtysh` BGP commands, an RS device on the map.
- VPN gateway slice 1: engine + UI (`vpnGateway.ts`, `pages/vpnGateway.tsx`, `#/vpngateways`, `#/localgateways`,
  `#/connections`). `Topology.vpnGateways` (route-based; `vnetId` + the VNet's GatewaySubnet, `sku` (AZ SKUs offered; VpnGw1-5
  "slated for migration" and Basic are warnings), `activeActive`, `enableBgp`, `asn` (default 65515), `publicIps` simulated from
  203.0.113.220 up, two when active-active), `localNetworkGateways` (gatewayIp, addressPrefixes, bgp { asn, peerIp }),
  `vpnConnections` (IPsec: gateway, LNG, sharedKey, enableBgp). A simulated on-premises site is another VNet with a VPN gateway:
  `connectionStatus` = Connected when the LNG IP is another gateway's public IP, that gateway has a connection whose LNG IP is one
  of ours, and the shared keys match (else the reason); BGP session needs BGP on both gateways + both connections, LNG bgp =
  remote ASN + remote BGP IP, different ASNs, non-Basic. BGP IPs (`vpnGatewayBgpIps`): last usable GatewaySubnet address
  (Learn configure-bgp 10.12.255.30 in /27), active-active .4/.5. `advertisedRoutes` (FAQ: VNet prefixes incl. transit spokes,
  connected LNG prefixes, learned routes except 0.0.0.0/0 and VNet overlaps; depth-limited), `vpnLearnedRoutes` (own ASN in path or
  identical to a VNet prefix = rejected; >4000 = dropped), `tunnelRoutes` (static LNG prefixes + BGP peer /32 + best BGP, static
  first), `selectTunnel`. `vpnRoutesForSubnet` (routes.ts): source/next hop VirtualNetworkGateway, next hop IP = gateway public IP
  (udr-overview example), `EffectiveRoute.gatewayId` (so `isBgpRoute` ignores them), for the gateway's VNet and spokes using it
  (`usesRemoteVpnGateway`), removed by disableBgpRoutePropagation. Walk: `throughTunnel` (gateway node in GatewaySubnet, step kind
  "vpn"), continues from the remote GatewaySubnet (its UDRs apply), hops include both gateway ids, returnHops does the same;
  UDR next hop VirtualNetworkGateway uses the VNet's (or transit) VPN gateway, none = drop; gateway transit traffic into a spoke
  needs no "allow forwarded traffic". `vpnGatewayIssues`: GatewaySubnet name, /27+ (Basic /29), no NSG, no 0.0.0.0/0 UDR, no
  propagation off, no GatewaySubnet route to None/NVA, one per VNet, SKU features (BGP/active-active), public IP count/uniqueness,
  tunnel limits, reserved ASNs (32-bit allowed), LNG IP/prefixes/BGP, address space required without BGP, redundant /32 warning,
  shared key (printable ASCII, no space/-/~), duplicate connection, LNG prefix overlapping the gateway's VNets, warnings when not
  connected / BGP down. Peering validation: transit allowed with a VPN gateway too; use-remote is an error if the VNet has its own
  VPN gateway. RBAC kinds `vpngateways` (virtualNetworkGateways, joins GatewaySubnet), `localgateways`, `connections`. UI: three
  lists/creates, gateway blade (Overview, Configuration: SKU/active-active/BGP/ASN, Connections + add, Gateway routes, BGP peers
  learned/advertised), LNG blade (edit), connection blade (status + reason, shared key, BGP toggle); map "VPN" device in
  GatewaySubnet (id = gateway id, so tested paths draw through both gateways). Not yet (IaC came in slice 2): Route Server branch-to-branch with the VPN gateway, VNet-to-VNet connection type, ExpressRoute,
  P2S, policy-based, custom IPsec policies, NAT rules. Engine tests vpngateway.test.ts (`vpnNet()` in fixtures).
- VPN gateway slice 2: IaC. Bicep (API 2024-05-01): Standard static public IPs `<gw>-pip1/2` (zones 1-3 for AZ SKUs, Learn
  about-zone-redundant-vnet-gateways) + `virtualNetworkGateways` (gatewayType Vpn, vpnType RouteBased, `vpnGatewayGeneration:
  'Generation2'` for VpnGw4/5, sku name/tier, activeActive, enableBgp, bgpSettings.asn only when BGP is on or the ASN isn't 65515,
  ipConfigurations `vnetGatewayConfig1/2` in GatewaySubnet), `localNetworkGateways` (gatewayIpAddress = `pip.properties.ipAddress`
  when it is a gateway's public IP in the same file, else literal; localNetworkAddressSpace; bgpSettings asn/bgpPeeringAddress),
  `connections` (IPsec, virtualNetworkGateway1/localNetworkGateway2 `{ id, properties: {} }`, enableBgp, sharedKey = a `@secure()`
  param per distinct key, `vpnSharedKey`, `vpnSharedKey2`…, default = the lab key). Terraform azurerm_public_ip (zones),
  azurerm_virtual_network_gateway (type, vpn_type, sku, generation, active_active, bgp_enabled, bgp_settings, ip_configuration),
  azurerm_local_network_gateway (gateway_address = `azurerm_public_ip.x.ip_address` or literal, address_space, bgp_settings),
  azurerm_virtual_network_gateway_connection (type IPsec, shared_key = sensitive variable `vpn_shared_key[_n]`, bgp_enabled; importer
  also reads the deprecated enable_bgp). Peerings with transit `dependsOn` the VNet's VPN gateway too. Importers: simulated IPs from
  203.0.113.220 via `nextVpnPublicIp` in file order, LNG pip refs resolve to them; ExpressRoute/policy-based gateways, non-IPsec
  connections, LNG FQDNs and key params without defaults are errors; P2S, NAT rules, IPsec policies are notes. Quick-build `vpngw
  <name> <vnet> [sku] [activeactive] [bgp] [asn n] [ip a,b]`, `lgw <name> <ip|vpngw> [prefixes …] [bgp <asn>@<ip>]`, `s2s <name>
  <vpngw> <lgw> key <k> [bgp]`. deploy.ts: the three ARM resources (bgpSettings.asn = effective ASN, so no false Modify), gateways keep
  current public IPs by index and LNGs that named a template gateway's simulated address follow it, GatewaySubnet with a gateway is
  InUseSubnetCannotBeDeleted, connections go with their gateway/LNG, complete mode deletes all three, azurerm types. Role assignments
  on gateways/LNGs/connections export. Engine tests vpniac.test.ts.
- VPN gateway slice 3: lab "The branch office can't reach the spoke" (`vpnLab()`: vnet-hub vgw-hub 203.0.113.220 + vm-hub01
  10.0.1.4, vnet-spoke1 vm-spoke1 10.1.1.4 peered without transit, vnet-branch (stands in for the branch; vgw-branch 203.0.113.221
  is its VPN device) branch01 192.168.1.4; lgw-branch 192.168.0.0/16, lgw-azure only 10.0.0.0/16; both connections key
  PacketWalk123). Steps: ping vm-hub01 passes (`pass-via:vgw-hub:...`), ping vm-spoke1 fails, route question on branch01
  (10.0.0.0/8 None), open lgw-azure (route mark), branch route to 10.1.1.4 via VirtualNetworkGateway (static prefix or BGP both
  count), spoke route to 192.168.1.4 via the gateway (transit + use remote), ping passes. Gallery "Site-to-site VPN to a branch,
  with BGP" (`vpnTemplate`: AS 65010/65020, LNGs with BGP peer IPs only). Engine tests vpnlab.test.ts.

- Route Server + VPN gateway branch-to-branch slice 1: engine + UI. `routeExchange(t, rs)` / `exchangeForGateway(t, gw)` in
  routeServer.ts (Route Server FAQ: no exchange by default, branch-to-branch turns it on; "Azure VPN gateway must be configured in
  active-active mode and have the ASN set to 65515"; BGP on the gateway not required). With the exchange on, `advertisedRoutes` adds
  `routeServerRoutes(t, gw)` (= `programmedRoutes`) behind the gateway ASN, `fromRouteServer` set (no 0.0.0.0/0, no VNet overlaps),
  and `routeServerAdvertised` (now { prefix, from, asPath }) adds the gateway's `tunnelRoutes` behind 65515 (not the internal BGP-peer
  /32). Validation warns when a VPN gateway sharing a VNet with Route Server isn't active-active / 65515. A branch LNG may use ASN
  65515 when it names a simulated gateway with that ASN. UI: Route Server overview row + Configuration "Route exchange" panel,
  Advertised routes From/AS path; VPN gateway BGP tab Origin column + Route Server note. Engine tests branchtobranch.test.ts (`b2bNet()`
  in fixtures: hub with rs-hub, nva01 AS 65001 advertising 10.200.0.0/16, active-active vgw-hub; vnet-sdwan stands in for the SD-WAN
  site (rt-gateway / rt-site send traffic through nva01); vnet-branch with vgw-branch AS 65020 over BGP).
- Route Server + VPN gateway branch-to-branch slice 2 (branch-to-branch is done): lab "The branch can't reach the SD-WAN site"
  (`branchToBranchLab()`: b2bNet's shape with template ids; vgw-hub starts active-standby with lgw-azure peering 10.0.255.30,
  branch-to-branch off). Steps: ping 10.200.1.4 from branch01 fails, route question (10.0.0.0/8 None), open vgw-hub BGP peers
  (route mark), enable branch-to-branch, make vgw-hub active-active (checked with `routeExchange(...).active`), move lgw-azure's BGP
  peer IP to 10.0.255.4 (checked with `lookupRoute` from snet-branch-servers), ping passes (`pass-via:vm-nva01:...`). Gallery
  "Route Server and VPN gateway, branch-to-branch" (`branchToBranchTemplate`). Engine tests b2blab.test.ts (Bicep/Terraform keep
  the flags; only quick-build keeps the NVA's in-guest BGP, so only it pings after a round trip).

- ExpressRoute slice 1: engine + UI (`expressRoute.ts`, `pages/expressRoute.tsx`, `#/ercircuits`). `Topology.erCircuits` (provider,
  peering location, bandwidth from `ER_BANDWIDTHS`, tier Local/Standard/Premium, family, `serviceKey` via `circuitServiceKey`,
  `providerState` NotProvisioned/Provisioned = simulated provider, optional `privatePeering` { peerAsn, primary/secondary /30, vlanId,
  state }), `erGateways` (vnetId + GatewaySubnet, `ErGatewaySku` without ErGwScale; public IP auto-assigned, not modelled) and
  `erConnections` (gateway + circuit). The on-premises edge is a VM running `Vm.bgp` whose neighbors are the MSEE addresses (second
  address of each /30, `peeringAddresses`), remote AS 12076 (`circuitEdge`: provider provisioned, peering enabled, ASN match,
  `peerAsnProblem` (12076, 65515-65520), prefix limit 4000/10000 drops the session; the provider link isn't the VM's NIC, so no NSG).
  `circuitRoutes` (edge networks, AS 12076 in path rejected), `erConnectionStatus`, `erGatewayRoutes` (best per prefix),
  `erRoutesForSubnet` (source/next hop VirtualNetworkGateway, next hop IP = primary MSEE address, `EffectiveRoute.expressRoute`,
  gateway transit spokes via `usesRemoteErGateway`, propagation off removes them), `edgeRoutes` (linked VNets' spaces only: VNet-to-VNet
  over a circuit is off by default). `lookupRoute`: ExpressRoute beats VPN on an equal prefix (coexist doc). Walk (`throughGateway`,
  `fromEdge`): gateway -> circuit -> edge VM (IP forwarding needed unless it's the destination), edge VM sends Azure prefixes into
  the circuit to the owning gateway's GatewaySubnet; returnHops mirrors it; a UDR to VirtualNetworkGateway with only an ER gateway is
  dropped with Learn's udr-overview reason. `expressRouteIssues`: bandwidth, peering only after provisioning, /30s, no VNet overlap,
  VLAN 1-4094, one session up = SLA warning, edge in a linked VNet / without IP forwarding warnings, Standard circuit <= 10 links,
  one ER gateway per VNet, GatewaySubnet /27 (error when coexisting with VPN, warning otherwise), Basic VPN can't coexist, SKU circuit
  limits (4/8/16), <= 4 circuits per peering location per VNet, learned-route limit warning, names shared with VPN gateways/connections.
  Peering transit validation counts ER gateways. RBAC kind `ercircuits` (expressRouteCircuits); ER gateways/connections live under
  kinds `vpngateways`/`connections` (same ARM types). UI: circuit blade (Overview with "Provision (simulated provider)", Peerings form
  + BGP sessions, Connections, Route table learned/advertised), ER gateway blade (dispatched from VpnGatewayPage), ER connection blade
  (from ConnectionPage), gateway/connection create forms have a type picker, lists/search/home tiles, map "ER" device. Not yet
  (IaC came in slice 2): Route Server exchange with ER, Microsoft peering, Global Reach, FastPath, authorizations.
  Engine tests expressroute.test.ts (`erNet()` in fixtures).
- ExpressRoute slice 2: IaC. Bicep (Learn quickstart-create-expressroute-vnet-bicep): `expressRouteCircuits` (sku
  `<tier>_<family>`, serviceProviderProperties, allowClassicOperations false) + `/peerings` 'AzurePrivatePeering' (peerASN, /30s,
  vlanId, state Disabled when off), Standard static public IP `<gw>-pip` (zones for ErGw*AZ) + `virtualNetworkGateways` gatewayType
  'ExpressRoute' (ipconfig 'default'), `connections` connectionType 'ExpressRoute' with `peer: { id }` + dependsOn the peering;
  comments say provider/location are simulated and peering/connections deploy once the provider has provisioned. ER gateways use
  the `vgw_` symbol (role assignments of kind vpngateways), peering transit waits for them. Terraform azurerm_express_route_circuit
  (sku block), azurerm_express_route_circuit_peering (express_route_circuit_name, ipv4_enabled), azurerm_virtual_network_gateway type
  ExpressRoute, connection type ExpressRoute + express_route_circuit_id + depends_on. Importers: Bicep child or inline
  `properties.peerings`; Microsoft peering, ExpressRoute Direct are errors; authorization keys, routing weight, FastPath bypass are
  notes; imported circuits are Provisioned by the simulated provider (note), service key from `circuitServiceKey(id)`. Quick-build
  `erc <name> <location> [bw n] [tier ...] [unlimited] [provisioned] [peering <asn>:<p/30>,<s/30>] [vlan n] [peeringoff]`,
  `ergw <name> <vnet> [sku ..]`, `erconn <name> <ergw> <circuit>`. deploy.ts: circuit + peering + gateway + connection ARM resources;
  existing circuits keep serviceKey/providerState, circuits a deployment creates start NotProvisioned (so peering is refused, like
  Azure); peering is a child (incremental and complete keep it); complete mode deletes circuits/gateways/connections; GatewaySubnet
  with an ER gateway is InUseSubnetCannotBeDeleted; azurerm types. Role assignments on circuits/ER gateways/connections export.
  Engine tests eriac.test.ts.
- ExpressRoute slice 3 (ExpressRoute is done): lab "The office can't reach Azure over ExpressRoute" (`erLab()`: vnet-hub with
  ergw-hub (ErGw1AZ) + vm-hub01 10.0.1.4, vnet-spoke1 vm-spoke1 10.1.1.4 peered without transit, vnet-onprem stands in for the
  office: ce01 192.168.0.4 (IP forwarding, BGP AS 65020, neighbors 172.16.0.2/.6 remote AS 12076, network 192.168.0.0/16) and
  srv01 192.168.1.4 behind rt-onprem 10.0.0.0/8 -> ce01; er-london NotProvisioned, no peering, cn-hub-er-london already exists).
  Steps: ping 10.0.1.4 from srv01 fails, open er-london (route mark), provision (simulated provider), private peering from the
  handoff (checked: both `circuitEdge` sessions Established), ping hub (`pass-via:ergw-hub:...`), ping spoke fails, route question
  on vm-spoke1 for 192.168.1.4 (192.168.0.0/16 None), gateway transit both sides (checked with `lookupRoute` + `edgeRoutes`
  advertising 10.1.0.0/16), ping spoke passes. Gallery "ExpressRoute to an office, with a spoke" (`erTemplate`). Engine tests
  erlab.test.ts.

- Front Door slice 1: engine + UI (`frontDoor.ts`, `fdNames.ts`, `pages/frontDoor.tsx`, `#/frontdoors`). `Topology.frontDoors`
  (optional; `FrontDoorProfile` { sku Standard/Premium_AzureFrontDoor, endpoints [{ name }], originGroups [{ name, probe? (path,
  Http/Https, HEAD/GET, interval; absent = disabled), sampleSize/successfulSamplesRequired/additionalLatencyMs, origins [{ name,
  hostName, httpPort/httpsPort, originHostHeader, priority 1-5, weight 1-1000 (default 50), enabled }] }], routes [{ name, endpoint,
  originGroup, patterns, protocols, forwardingProtocol HttpOnly/HttpsOnly/MatchRequest, enabled }] }). `fdEndpointHost(name)` =
  `<name>-<16-char hash of the name>.z01.azurefd.net` (TenantReuse), `publicDns` answers it with the simulated anycast
  `FRONT_DOOR_IP` 192.0.2.251. `matchFdRoute` (Learn route matching: exact host else 404, protocol, exact path then longest
  wildcard, case-insensitive), `selectFdOrigin` (enabled + healthy, top priority, weights; latency not simulated; all probes failing
  = round robin across all enabled), `resolveOriginHost` (IP or storage blob host; azurefd.net origins refused). walk.ts:
  `walkFrontDoor` for the Internet client (dst FRONT_DOOR_IP, Host = endpoint) and for VMs that reach the internet (after their
  egress); only TCP 80/443; Front Door connects from `FRONT_DOOR_BACKEND_IP` 192.0.2.4 (tag `AzureFrontDoor.Backend` =
  192.0.2.0/29 in nsg.ts; it is Internet too) by re-walking as an internet client to the origin (public LB, AGW public frontend,
  firewall DNAT, storage public endpoint; the Internet client can now reach storage public endpoints); no answer = 504
  (troubleshoot-issues), origin 403/404/502 pass through; result in `Trace.gateway` (`status` now includes 504, `frontDoor`
  { endpoint, route, origin }). `frontDoorOriginHealth(t, group)`: probe = same walk with the probe method/path on the origin's
  port for the probe protocol, healthy only on 200; no probe = healthy. `frontDoorIssues` (validate): SKU, duplicate names,
  endpoint name as DNS label, endpoint host unique across profiles, probes off with >1 enabled origin, probe path, samples,
  priority/weight/ports, private origin IPs (Private Link not simulated), refs, patterns (wildcard only at the end after /,
  duplicates), same pattern+protocol on two routes of one endpoint, warnings: endpoint without route, unresolvable origin. RBAC kind
  `frontdoors` = Microsoft.Cdn/profiles (children are writes on the profile). IaC: "Not exported yet" comment, role assignments on
  profiles "Not exported", quick-build counts them, deploy.ts keeps them as they are (`...current`). UI: list/create (quick create:
  endpoint, default-origin-group with HEAD / HTTP 30 s probe, default-route /*), blade Overview / Endpoints / Origin groups (origin
  health with reasons, enable/disable, add/delete, probe settings) / Routes (add, enable, delete) / Test a request; troubleshoot
  accepts endpoint host names (datalist) with an HTTP path; NSG effective rules expand the tag. Not modelled: custom domains,
  certificates, caching, rule sets, WAF, Private Link origins, session affinity, HTTPS redirect, origin path, map device.
  Engine tests frontdoor.test.ts (`fdNet()` in fixtures).
- Front Door slice 2: IaC. Bicep API 2024-02-01 (Learn quickstart-create-front-door-bicep): `Microsoft.Cdn/profiles` (location
  'global', sku), `/afdEndpoints`, `/originGroups` (loadBalancingSettings; healthProbeSettings left out = probes off),
  `/originGroups/origins` (hostName, ports, originHostHeader, priority, weight, enabledState), `/afdEndpoints/routes` (originGroup,
  supportedProtocols, patternsToMatch, forwardingProtocol, linkToDefaultDomain 'Enabled' (ARM default is Disabled), httpsRedirect
  'Disabled', dependsOn the group's origins). Origins on a lab public IP (LB frontend, AGW, firewall) point at that public IP
  resource (`pip.properties.ipAddress` / `azurerm_public_ip.x.ip_address`, `originPip` in iac.ts); importers map those back to the
  simulated address (`pipFor` / `pipIp` now also hold LB and AGW public IPs). Terraform azurerm_cdn_frontdoor_profile / _endpoint /
  _origin_group (session_affinity_enabled = false, latency written: azurerm defaults true / 50) / _origin (certificate_name_check_enabled,
  weight written: azurerm default 500) / _route (cdn_frontdoor_origin_ids, link_to_default_domain, https_redirect_enabled = false:
  azurerm default true). Importers: CDN SKUs are errors; session affinity, HTTPS redirect, linkToDefaultDomain off, custom domains,
  rule sets, caching, origin path, Private Link are notes. Quick-build `afd <name> [premium] [endpoint a,b]`, `afdgroup <p>/<g>
  [probe http|https[/path]] [get] [interval s] [noprobe] [samples n/x] [latency ms]`, `afdorigin <p>/<g> <name> <host> [priority]
  [weight] [http] [https] [hostheader] [disabled]` (creates the group with probe HEAD / Http 100 s), `afdroute <p>/<r> <endpoint>
  <group> [patterns] [protocols] [forward http|https|match] [disabled]`; toQuickBuild writes profiles. deploy.ts: Microsoft.Cdn ARM
  resources (routes under `afdEndpoints/<ep>/routes`), incremental keeps unnamed children, complete mode per Learn's table (profiles
  and afdEndpoints Yes; origin groups, origins, routes No; an endpoint takes its routes), azurerm types. Role assignments on profiles
  export. Engine tests fdiac.test.ts.
- Front Door slice 3 (Front Door is done): lab "Front Door says 504" (`frontDoorLab()`: vnet-web 10.70.0.0/16, public lb-web
  203.0.113.100 HTTP 80 -> web01/web02; afd-shop endpoint shop, og-web (HEAD / Http 30 s) with origin lb-web, route-web /* forwarding
  HttpOnly; nsg-snet-web only has Allow-Office-80 from 198.51.100.0/24). Steps: Test a request gives 504 (`http:504:internet:192.0.2.251`),
  Internet client to 203.0.113.100 passes, open Origin groups (route mark), security question TCP 80 from 192.0.2.4 (DenyAllInBound),
  allow AzureFrontDoor.Backend (checked: origin healthy, Front Door allowed, a random internet address 198.18.0.20 still denied, so
  opening Internet doesn't count), 200 through Front Door, delete Allow-Office-80, direct test fails (`fail-at:*:internet:203.0.113.100`).
  Gallery "Front Door in front of a public load balancer" (`frontDoorTemplate`: only AzureFrontDoor.Backend allowed). Engine tests
  fdlab.test.ts.
- Topology map zoom (user report: lab 1's map "didn't show machine A" on a phone; the SVG had min-width 560px and
  the unpeered vnet-a was sorted last, off the right edge). `layout` keeps the lab's VNet order apart from the hub;
  `ZoomBar` in topology.tsx: − / Fit / + (steps 25%-200% of natural size, starting from the fitted scale measured with
  a ResizeObserver); Fit (default) scales to the panel width, other zooms scroll inside `.topo-canvas`. The compact map
  has no zoom bar. Note: a one-VNet-per-row layout was tried and dropped (hub links crossed spoke boxes).
- Governance slice 1: hierarchy + RBAC inheritance (`governance.ts`, `pages/governance.tsx`, `#/managementgroups`).
  `Topology.governance` (optional; absent = `defaultGovernance()`: no groups, the lab subscription under the root):
  `managementGroups` [{ id, displayName, parentId? (absent = root) }], `subscriptions` [{ id, name, parentId? }],
  `rootDisplayName`. Root group id = `TENANT_ID` ("Tenant Root Group"); scopes `mgScope(id)` =
  /providers/Microsoft.Management/managementGroups/<id>, root scope "/" (`ROOT_SCOPE`). `scopeInherits(t, outer, inner)`
  (string parents for sub > RG > resource, the MG tree via `mgAncestors`, "/" over everything) now drives
  `effectiveAssignments` / `assignmentsAtScope`; `allScopes` lists groups and subscriptions; `scopeLevel` adds "Root" /
  "Management group"; `scopeName(scope, t?)`. Learn rules: ID 1-90 alnum - _ . ( ), starts alnum, no trailing period,
  immutable; <= 6 levels below root; no loops; delete only when empty; root can't move/delete; nobody has root access by
  default. `governanceActions` (in requiredActions): moving a child needs managementGroups/write (subscriptions:
  managementGroups/subscriptions/write) + roleAssignments/write + delete on the child, managementGroups/write on target and
  current parent unless root; rename = write, delete = delete; creating needs nothing (hierarchy protection off) and the
  creator's Owner assignment on the new group is platform-made. `authorizationErrors` re-checks the child's rights after the
  move (Learn: inherited Owner can only move where you'd still be Owner) and allows elevated access (User Access
  Administrator at "/") only for a Global Administrator, for themselves (`hasElevatedAccess`). Roles Management Group
  Contributor / Reader (Learn ids). `governanceIssues` in validate. MG/root role assignments are "Not exported" in IaC.
  UI: Management groups blade (tree with your role per row, create, move subscription, elevate access panel), group blade
  (Overview with children, Access control (IAM), Settings: rename, move, delete), subscription blade "Management group" row
  with Move, side nav entry. Engine tests governance.test.ts. Not yet: resources in more than one subscription/resource
  group, Azure Policy, IaC for groups, lab/gallery.
- Governance slice 2: Azure Policy (`policy.ts`, `pages/policy.tsx`, `#/policy/<overview|assignments|definitions>`, assignment
  detail at `#/policy/overview/<encoded assignment id>`). `Governance.policyAssignments` (optional) { id, displayName, definitionId,
  scope (MG/subscription/RG), notScopes, enforcementMode, parameters }. `POLICY_DEFINITIONS`, real ones copied from the azure-policy
  repo (Allowed locations e56962a6, Not allowed resource types 6c112d4e, Require a tag 871b6d14, Add a tag 4f9dc7db (Modify),
  Subnets should be associated with an NSG e71308d3 (AuditIfNotExists; the Defender assessment = "subnet has an NSG")) and Azure
  landing zone customs (Deny-Subnet-Without-Nsg with excludedSubnets, Deny-VNET-Peering-To-Non-Approved-VNETs), each evaluated by
  `policyMatch` (TS, no policy-language interpreter); Indexed mode skips subnets/peerings, 'global' (Front Door) passes Allowed
  locations. `policyResources`: every kind + subnets + peerings + NICs + synthesized public IPs (`<fw>-pip`, `<nat>-pip1`, ... with
  their owner). `requestedResources` = `<type>/write` from requiredActions (in-guest edits don't count; VM tag changes do) + new
  public IPs. `evaluateRequest`: Learn order Modify (adds tags) -> Deny (RequestDisallowedByPolicy in ARM's wording, assignment and
  definition ids) -> Audit; DoNotEnforce/Disabled skipped. Store: RBAC, then policy, then validation (`update`/`tryUpdate`), marks
  `policy-denied:<assignment id>`; pipeline Bicep validate/create evaluates every template resource ("The template deployment failed
  because of policy violation", run.denied `RequestDisallowedByPolicy:<id>`). Terraform apply isn't policy-checked yet. Compliance:
  `assignmentCompliance`, `scopeCompliance` (assignments at/above and inside the scope). `policyActions` (policyAssignments/write|delete
  at the assignment scope) in requiredActions; role Resource Policy Contributor (36243c78). `policyIssues` in validate. Tags/region:
  optional `tags`/`location` on resource objects (typed on VNet and Vm; `resourceTags`/`resourceLocation`, default `LAB_LOCATION`
  uksouth, `LOCATIONS`); every resource blade gets a "Tags" tab (Blade in ui.tsx); VNet/VM create have Region + Tags; scope blades
  (subscription, RG, management group) have a "Policies" tab. Not yet: tags/location in IaC export/import (and pipeline deploys drop
  tags), exemptions, initiatives, remediation tasks, custom definitions. Engine tests policy.test.ts.
- Governance slice 3: more than one subscription and resource group. `Placement` { subscriptionId?, resourceGroup? } is
  optional on any resource object (typed on VNet, Vm, Nsg, RouteTable; absent = lab subscription / rg-packetwalk) and
  `Governance.resourceGroups` (absent = rg-packetwalk only; `resourceGroupsOf`, `findResourceGroup`, `rgScope`,
  `placementOf`, `inLabResourceGroup`, `rgNameProblem` (Learn resource-name-rules), `newSubscriptionId`, `subscriptionName`
  in governance.ts). identity.ts: `resourceScopeByName(kind, name, placed?)`, `resourceIdOf`, `nicIdOf`, `armIdIn`,
  `resourcesInGroup`; requiredActions/policy/IAM/vnetByResourceId use each resource's own ARM id, so cross-subscription
  peering needs peer/action on the remote VNet in its subscription (already modelled, now real). RG create/delete need
  Microsoft.Resources/subscriptions/resourceGroups/write|delete; a new subscription's creator gets Owner (platform-made,
  Learn create-subscription-request; billing roles not simulated). `placementIssues` (validate): SubscriptionNotFound,
  ResourceGroupNotFound, VM NIC and private endpoint in the same subscription and region as their VNet (Learn
  network-overview, virtual-network-network-interface, private-endpoint-overview); `governanceIssues`: RG names, unique
  per subscription, missing subscription. deploy.ts: complete mode leaves resources outside rg-packetwalk alone. UI:
  `#/subscription` list (+ Add, simulated) and `#/subscription/<id>/<tab>`, `#/resourcegroup` list (+ Create) and
  `#/resourcegroup/<encoded sub/rg>/<tab>` (resources, delete only when empty); older `#/subscription/<tab>` and
  `#/resourcegroup/<tab>` links still mean the lab ones. Placement picker on VNet, VM (region follows the subnet's VNet),
  NSG and route table create; "Resource group" column in lists once there are several; Tags tab shows subscription and
  resource group. Engine tests placement.test.ts. Not yet: moving resources between groups/subscriptions (Learn
  move-limitations), deleting a non-empty group, placement pickers on the other create forms, IaC/deploy awareness of
  placement (export writes everything into one RG file; a pipeline deploy matches resources by type+name in any group).
- Governance slice 4a: tags and regions in IaC (`armMeta.ts`). Export: a post-pass on toBicep/toTerraform output
  (`bicepWithMeta` / `terraformWithMeta`) gives every Indexed resource (policyResources: NICs and public IPs take their
  owner's) `tags` and a literal region when it isn't uksouth (`location: location` / `azurerm_resource_group.lab.location`
  otherwise). Both importers read literal location (normalised, "UK West" -> ukwest) and plain-string tags back
  (`applyImportedMeta`; non-literal tags are notes). deploy.ts: `armResources` props include `location` and `tags.<k>`
  (what-if shows tag Modify; a redeploy sets exactly the template's tags), a region change is refused with ARM's
  InvalidResourceLocation text. pipelineRun: Terraform apply evaluates Azure Policy on the plan's creates/updates (Deny =
  `Error: unexpected status 403 ... RequestDisallowedByPolicy`, run.denied mark), Modify tags are applied on apply and on
  Bicep create. Tags tab hint. Engine tests armmeta.test.ts.
- Governance slice 4b: governance as code (`governanceIac.ts`). `toGovernanceBicep`: `targetScope = 'tenant'`,
  `Microsoft.Management/managementGroups@2023-04-01` (parent-first, `details.parent.id`; root = no parent, an `existing`
  root resource when an assignment targets it), `managementGroups/subscriptions` children for placement,
  `policyAssignments@2024-04-01` with `scope:` the group symbol (parameters only those set, effect only when the
  definition offers a choice; Modify = SystemAssigned identity + location; custom ALZ definitions get a comment);
  subscription/RG assignments become `az policy assignment create` comments. `toGovernanceTerraform`:
  azurerm_management_group (parent_management_group_id, subscription_ids) and azurerm_management_group_/subscription_/
  resource_group_policy_assignment (enforce, not_scopes, `parameters = jsonencode(...)`, identity + location). Importers
  read both back into `t.governance` (`importedGovernance`, `definitionFromArmId`, `parametersFromArm`; unknown
  definitions are errors, unknown parameters notes; Bicep RG-file assignments without scope are errors). Export page
  Network | Governance switch (governance.bicep / governance.tf). Engine tests governanceiac.test.ts. Resource groups
  themselves aren't exported (main.bicep deploys into one).
- Governance slice 4c: placement in IaC (`placementIac.ts`). `outsidePlacements(t)` (type|name -> group, NICs/public IPs
  follow their owner). Bicep (`bicepWithPlacement` post-pass): main.bicep deploys rg-packetwalk only (`-g rg-packetwalk` in
  the header + a list of what's elsewhere); resources in other groups become `existing` with `scope: resourceGroup('rg')` /
  `resourceGroup('<sub>', 'rg')` only if referenced, their children (`parent:`) are dropped, dependsOn entries removed,
  resourceId() calls naming them get the subscription and group (Learn bicep/existing-resource, resourceId). Role assignments
  on resources/groups the file doesn't deploy are "Not exported" (Learn scope-extension-resources). Bicep import:
  `parseBicep(text, { context })` looks `existing` resources up in the network (NSG, route table, VNet, firewall policy, zone,
  storage, WAF policy, NAT gateway, ruleset, circuit, LNG; others are errors; scope must match, else ARM's ResourceNotFound
  text), uses them for references and leaves them out of the result; without context (sandbox) it's the old note. `deref`
  strips scope args from resourceId(sub, rg, type, ...). Pipelines pass the network. Terraform (`terraformWithPlacement`):
  literal `resource_group_name` for resources elsewhere (children follow the first parent reference), `provider =
  azurerm.sub_<name>` + aliased provider blocks for other subscriptions; importer: the config's own azurerm_resource_group
  (or the most used literal group) = rg-packetwalk, other literals / provider aliases become placement, and a sandbox gets
  the missing groups/subscriptions in governance. deploy.ts: `matchIds` matches type+name+placement; `placementClashes`
  refuses a template resource named like one in another group (PacketWalk keeps names unique) with how to use `existing`.
  Export page hint. Engine tests placementiac.test.ts.
- Governance slice 5a: landing zone starter (`landingZoneTemplate()` + `LZ_SUBS` in templates.ts, gallery "Azure landing
  zone starter"). Azure landing zones tree: alz "Azure Landing Zones" > platform (connectivity, identity, management),
  landingzones (corp, online), sandbox, decommissioned; subscriptions sub-connectivity (= the lab subscription, hub in
  rg-packetwalk with afw-hub 10.0.1.4), sub-identity (vnet-identity dc01 10.10.1.4), sub-management, sub-corp-app1
  (vnet-corp-app1 app01 10.20.1.4), sub-online-app1 (web01 behind public lb-online-app1 203.0.113.100, not peered),
  sub-sandbox-01. Identity and Corp are peered to the hub across subscriptions and default-route via afw-hub (rules:
  Corp -> Identity ICMP, TCP 22/389, 53). Policy assignments from the ALZ library archetypes (cited): Deny-Subnet-Without-Nsg
  at landingzones and identity, Deny-Public-IP at identity, Deny-HybridNetworking at corp. Directory = defaultDirectory()
  with Lab Admin Owner and Riley Reader at the alz group. Engine tests landingzone.test.ts.
- Governance slice 5b (governance/landing zone is done, and with it every v2 item): lab "Build a spoke in the Corp
  landing zone" (`landingZoneLab()`: the starter with sub-corp-app1 empty). Steps: read Corp's Policies tab (route mark
  `managementgroups/corp/policies`), a VNet whose subnet has no NSG is refused (`policy-denied:Deny-Subnet-Without-Nsg`),
  NSG + VNet in sub-corp-app1, own VPN gateway refused (`policy-denied:Deny-HybridNetworking`), peer with vnet-hub (spoke
  link allows forwarded traffic), route to afw-hub 10.0.1.4 (checked with `lookupRoute`), a Corp VM pings dc01
  (`pass-via:afw-hub:<vm>:10.10.1.4`). UI: NSG picker on Create virtual network (first subnet) and Add subnet (`nsgsFor`:
  same subscription and region, Learn manage-subnet); VPN/ExpressRoute gateway create takes the VNet's subscription, RG and
  region (`placementLike` in governance.ts). Engine tests landingzonelab.test.ts (labs.ts imports the React store, so engine
  tests can't import it: they check the same conditions directly).

- Accessibility + mobile polish 1: an axe-core audit (wcag2a/aa + best-practice, run ad hoc from a scratch folder,
  not a dependency) over ~40 pages is clean. Map device colours darkened to 4.5:1 with white text; links in running text
  (`p, dd, .crumbs, .hint, .empty, .steps li`) underlined; landing page `<main>`; topology SVG `role="group"` (it holds
  links); panel headings that followed the h1 directly are h2 (`.panel h2` styled like h3); every empty `<th>` has an
  sr-only "Actions"; `NotFound` (ui.tsx) gives stale resource links a heading; global `:focus-visible` outline; `.sr-only`
  pinned to left/top 0 (an absolute span in a scrolling table had widened the page). smoke-live.cjs also checks seven
  pages for sideways scroll on an iPhone 13. Phone check: no sideways scroll on 33 pages. Dark mode is axe-clean too:
  `--on-accent` (white; #0b1a2b in dark mode) is the text colour on accent backgrounds (primary command, segmented).

- Accessibility polish 2: keyboard-only walk (Playwright Tab through Home, lab guide, VM terminal, routes, map,
  troubleshoot: every stop has a name and a visible focus ring) and screen-reader pass on terminal and map. "Skip to main
  content" button is the first Tab stop (a button, since `#ids` are routes; focuses `<main id="main" tabIndex=-1>`).
  Terminal output is a `role="log"` region (results are read without moving focus) and `.term` shows a focus ring
  (`.term-input` has `outline: none`); example chips are a labelled group. Map: SVG links get a focus ring on their
  first rect, and a "Map as a list" `<details>` (`MapAsList` in topology.tsx) lists VNets, subnets with NSG/route table,
  machines and peerings. Search box has a focus outline. smoke-live.cjs checks the skip link and the terminal log.

- Governance: more `existing` kinds in Bicep import (`eachExisting` / `lookIn` / `existingPublicIp` in iacImport.ts). With a
  context: existing azureFirewalls, virtualNetworkGateways (VPN or ExpressRoute, whichever has the name) and
  publicIPAddresses (named as exports name them via `policyResources`; `pip.properties.ipAddress` resolves to the owner's
  simulated address for DNAT destinations, LNG gatewayIpAddress, Front Door origins; the file's own simulated IPs avoid
  them, `usedIps`). NIC pool references to a load balancer in another group (scoped `resourceId`, which deref keeps as
  `scopedTo`) adopt it; `ImportResult.existingPoolJoins` -> `deployTemplate(..., { existingPoolJoins })` (pipelineRun passes
  it) so redeployed NICs stay in the pool. Engine tests existingiac.test.ts.
- Governance: NIC pool references to an application gateway in another group (Bicep import with a context:
  `agwChild` looks the gateway up like `lbChild` does, `existingPoolJoins` entries carry `agwId`,
  `mergeAppGateways` adds them; `existing` applicationGateways are adopted). Tests in existingiac.test.ts.

- Governance: moving resources (`move.ts`, Learn move-resource-group-and-subscription, move-support-resources,
  move-limitations/networking-move-limitations). `MOVE_SUPPORT` per kind from Learn's table (VNets, VMs, NSGs, route
  tables, private DNS zones, storage, LNGs, connections, Front Door: RG + subscription; Standard LB: RG only; firewall,
  policies, NAT/AGW/WAF, gateways, Route Server, circuits, blob private endpoints: no; resolvers/rulesets aren't in the
  table, so no). `moveProblems` / `moveResources(t, refs, target)`: one source group, destination exists and differs,
  <=800, peered VNet refused (disable peering first), cross-subscription: VM needs its VNet in the move, VNet needs all
  its VMs and refuses non-movable dependents (firewall, gateways, LB frontends...), VM in a LB/AGW pool refused; region
  kept; role assignments on moved resources (and a VM's NIC) are removed as orphaned. `movedResources` feeds
  `requiredActions`: moveResources/action on the source group + resourceGroups/write on the destination, no resource
  write, no roleAssignments/delete for orphans. `placementIssues` now also checks a subnet's NSG, route table and NAT
  gateway are in the VNet's subscription and region (Learn manage-subnet). UI: resource group blade checkboxes, "Can
  move to" column, Move panel (moveResources, then tryUpdate). Not modelled: locks, policy evaluation on move. Engine
  tests move.test.ts.
- Governance: placement on the remaining create forms (`usePlacement` / `useRegionAndTag` exported from create.tsx).
  Firewall policy, storage, WAF policy, local network gateway, ExpressRoute circuit and a NAT gateway created without
  subnets: resource group + region + tag; private DNS zone, Front Door, VPN/ER connections: resource group (connections
  take the gateway's region). Resources that sit in a subnet follow their VNet (`placementLike`): firewall, private
  endpoint, load balancer (internal: the frontend's VNet; public: the backend VNet), application gateway, DNS resolver
  (rulesets follow their resolver), Route Server, NAT gateway created with subnets (Learn manage-subnet). The resource
  group picker only shows when there is more than one group. smoke-live.cjs waits up to 10 s for the first heading.

- Governance: Azure Policy initiatives (policy.ts; Learn concepts/initiative-definition-structure). A `PolicyDefinition`
  with `members` ({ referenceId, definitionId, parameter mapping }) is an initiative (no effects of its own); an
  assignment's `definitionId` may name one. `memberAssignments(a)` expands it into one evaluated assignment per member
  (initiative parameters or their defaults passed through, `setId` / `referenceId`); `evaluateRequest` evaluates
  members (Deny identifiers add `policySetDefinition` + `policyDefinitionReferenceId`, audits name the reference id),
  `assignmentCompliance` combines members (non-compliant if any is), `effectiveEffect` = first non-Disabled member,
  `policyIssues` refuses `effect` on an initiative and values outside a parameter's `allowedValues`. ARM id
  `.../policySetDefinitions/<name>` at the root group (IaC export/import already generic). Simulated: Enforce-ALZ-Sandbox
  1.1.0 (SandboxNotAllowed = Not allowed resource types, SandboxDenyVnetPeering = new custom definition
  Deny-VNET-Peer-Cross-Sub: remote VNet not in allowedVnets and not in the peering's own subscription), assigned in
  the landing zone starter at Sandbox as "Enforce ALZ Sandbox Guardrails" with `ALZ_SANDBOX_NOT_ALLOWED` (ALZ library).
  UI: definitions list members, assign form and assignment blade have selects for `allowedValues` parameters,
  effect columns read "Initiative (Deny, Deny)". Engine tests initiative.test.ts. Governance is done.
- Labs page + "Landing zones explained" (Adam's request, 2026-12-24). `labCatalogue.ts` (ids only, no imports): 8 topic
  groups, suggested order, level (Starter/Intermediate/Advanced), one-line skill; add every new lab there (catalogue.test.ts
  fails otherwise). `pages/labs.tsx` `#/labs`: current lab + progress, search, level filter, hide finished, cards;
  `LabStrip` on Home replaces the button wall (`LabPicker` is gone); welcome page uses the same groups. Finished labs are kept
  in `GuideState.labsDone` (marked by `GuideBar`, which is on every page); a finished lab offers the next one (`nextLab`).
  `useStartLab` (guide.tsx) = confirm, start, go Home. `landingZoneMap.ts` + `pages/landingZones.tsx` `#/landingzones`:
  static teaching page, not the lab's own network: five levels, the Learn management group tree (incl. Security and Local,
  which `landingZoneTemplate` doesn't have) with three modes (look around, follow a rule, where does it go? quiz), network
  journeys (SVG), build order. The test checks its policy scopes match `landingZoneTemplate`. App: arriving on a deep link
  counts as entered, so Home no longer shows the welcome page to first-time visitors who came in that way.

- Route Server extra: `vtysh` in the terminal (`vtysh.ts`: `bgpNeighbors`, `bgpTable`, `vtyshCommand`, `runVtysh`; Linux VMs
  with `Vm.bgp` only, FRR 8.1 "defaults traditional" as in Learn peer-route-server-with-virtual-appliance). `vtysh -c "..."`
  (several -c allowed): `show ip bgp summary` (State/PfxRcd, PfxSnt; down sessions get a "# PacketWalk:" line with the
  reason from `peerStatuses` / `circuitEdge`), `show ip bgp` (local networks next hop 0.0.0.0 weight 32768 beat learned;
  shortest AS path then lowest neighbor IP; own ASN in path dropped), `show ip bgp neighbors <ip> advertised-routes|routes`
  (received-routes = FRR's soft-reconfig message), `show running-config`. Neighbors: Route Server IPs (received =
  `routeServerAdvertised`, path 65515...; no peer entry for the VM's IP = down) and ExpressRoute MSEE addresses (received =
  `edgeRoutes`, path "12076 65515"); anything else = nothing answers. Help and example chips offer it on BGP routers only.
  Engine tests vtysh.test.ts.
- Route Server extra (Route Server extras are done): map device (topology.tsx kind "rs", badge RS, id `rs:<rs id>`, in
  RouteServerSubnet at its first peer IP; control plane only, so no tested path runs through it). Tooltip and "Map as a list"
  carry AS 65515, peer IPs and each peer's session state from `peerStatuses`; a status dot is green when every peer is up,
  orange otherwise; legend entry only when a Route Server exists. Colour `--dev-rs` #44692a (white text >= 4.5:1).

- Load Balancer extra: public frontends on the map (topology.tsx). A public frontend is a public IP in no subnet, so it is
  drawn in a dashed "Public frontends (not in a subnet)" band (pseudo-subnet id `public:<vnet id>`, `groups()` /
  `lbBackendVnet()`) at the bottom of its first backend's VNet card; an LB without backends isn't drawn. Internet tests to
  the public IP draw frontend -> chosen backend. "Map as a list" lists them.

- Load Balancer extra: outbound rules, slice 1 (engine + UI). `LoadBalancer.outboundRules` (optional; `LbOutboundRule`
  { name, frontends[], backendPool, protocol Tcp/Udp/All, allocatedOutboundPorts (0/absent = default), idleTimeoutMinutes,
  enableTcpReset }) and `LbRule.disableOutboundSnat` (absent = ARM default false = implicit SNAT). `lbOutboundFor(t, vmId,
  flow)` (loadBalancer.ts), Learn load-balancer-outbound-connections priority: NAT gateway > (instance public IP, not
  simulated) > outbound rule (stable hash over its frontends) > a load-balancing rule's implicit SNAT for its own protocol only
  (outbound-rules scenario 6) > default outbound access; ICMP through a load balancer outbound method fails ("doesn't support
  ICMP for outbound NAT"); internal LBs give none. Walk's Internet case uses it (step kind "loadbalancer", `egressIp`);
  `outboundMethod(t, subnet, vmId?)` kind "loadbalancer" (VM Networking row links the LB's Outbound rules tab).
  `defaultSnatPorts` / `snatPortsPerInstance` (Learn default port allocation table). Validation: public LB only, frontends/pool
  exist, a rule sharing a frontend with an outbound rule must disable SNAT (ARM
  LoadBalancingRuleMustDisableSNATSinceSameFrontendIPConfigurationIsReferencedByOutboundRule), ports multiple of 8 and <= 64,000
  per frontend IP across the pool, idle 4-120, warning when a NAT gateway on the subnet takes precedence. UI: LB blade "Outbound
  rules" tab (add/delete, ports per instance), "+ Add public frontend", rules "Outbound SNAT" column + toggle, rule form and
  create blade default to "Use outbound rules (recommended)" like the portal. Engine tests lboutbound.test.ts.
- Load Balancer extra: outbound rules, slice 2 (outbound rules are done): IaC. Bicep `outboundRules` (frontendIPConfigurations
  ids, backendAddressPool, protocol, allocatedOutboundPorts (0 = default), idleTimeoutInMinutes, enableTcpReset) and rule
  `disableOutboundSnat: true`; Terraform `azurerm_lb_outbound_rule` (frontend_ip_configuration blocks, allocated_outbound_ports
  always written since azurerm defaults it to 1024, `tcp_reset_enabled`; importer also reads `enable_tcp_reset`) and
  `disable_outbound_snat`. Both importers read them back. Quick-build `lb ... [nosnat] [outbound tcp|udp|all[/<ports>]]`
  (outbound rule "outbound" on "fe", implies nosnat); toQuickBuild writes that shape, lists others. deploy.ts `armResources`
  carries them (pipelines keep them, what-if shows Modify). Tests in lboutbound.test.ts.
- Load Balancer extra: inbound NAT rules, slice 1 (engine + UI). `LoadBalancer.inboundNatRules` (optional; `LbInboundNatRule`
  { name, frontend, protocol Tcp/Udp, backendPort, V1: vmId + frontendPort, V2: backendPool + frontendPortRangeStart/End,
  idleTimeoutMinutes, enableTcpReset }). Learn inbound-nat-rules: port forwarding, no health probe. `natPortMappings` (V2 hands
  ports out in pool order from the range start; VMs past the end get none), `matchNatRule`; `balance` checks NAT rules first
  (internal and public; source kept, a backend can't use its own ILB frontend). Validation: frontend/pool/VM exist, one of
  V1/V2, ports (ARM template reference: frontend 1-65534, backend 1-65535), idle 4-100 (Learn load-balancer-tcp-idle-timeout),
  frontend port/range overlapping an LB rule or another NAT rule on the same frontend+protocol (HA ports not checked), range
  smaller than the pool = error (Learn: scaling up is blocked), V1 target in the LB's VNet, public target without NSG warning.
  RBAC: a V1 target needs inboundNatRules/join/action + NIC write. UI: LB blade "Inbound NAT rules" tab (add Azure virtual
  machine / Backend pool, delete, Port mapping table), overview row. Engine tests lbnat.test.ts.
- Load Balancer extra: inbound NAT rules, slice 2 (inbound NAT rules are done): IaC. Bicep `inboundNatRules` (frontendIPConfiguration,
  protocol, V1 frontendPort, V2 backendAddressPool + frontendPortRangeStart/End, backendPort, idleTimeoutInMinutes, enableTcpReset)
  and NIC ipconfig `loadBalancerInboundNatRules` (+ dependsOn the LB); Terraform `azurerm_lb_nat_rule` (resource_group_name is
  required there; frontend_port or frontend_port_start/end + backend_address_pool_id) + `azurerm_network_interface_nat_rule_association`.
  Importers read them back (V1 target from the NIC / association; a V1 rule no NIC uses is dropped with a note in a sandbox; inbound
  NAT pools and floating IP are notes). Quick-build `lb ... natrule tcp|udp/<port>[:<backend>]@<vm>` (name `nat-<vm>-<port>`) and
  `natpool tcp|udp/<start>-<end>:<backend>` (name `natpool-<start>`, on "pool"). deploy.ts: LB `inboundNatRules` and NIC
  `loadBalancerInboundNatRules` props; `mergeLoadBalancers` lets the NIC decide a V1 rule's target like pool membership (keep-current
  shim removed); deleted VMs drop their V1 rules. Tests in lbnat.test.ts.

## Next, in order

1. The v2 roadmap from the requirements doc is complete (Load Balancer, NAT Gateway, Application Gateway/WAF, Private
   Resolver, Route Server, VPN/ExpressRoute, Front Door, governance/landing zone, each with a lab and gallery template).
   Don't invent large new scope: do polish, accessibility and mobile checks (polish 1 and 2 done: axe clean, no phone
   sideways scroll, keyboard walk, terminal/map screen-reader support). Optional later, smallest first:
   - Load Balancer: VM-to-public-frontend hairpin (source = the VM's egress IP from `lbOutboundFor`/NAT/firewall; outbound
     rules and inbound NAT rules are done).
   Adam's decision (2026-12-24): stop after the Load Balancer item. ExpressRoute and Front Door extras are out of
   scope. Governance is done (2026-12-24). When the Load Balancer item above is done (Route Server extras are done), the build is finished:
   remove this list, say so here, and future runs only check that main builds and the live site passes smoke-live.cjs.

## Needs a human

- Buying a domain. Real-Azure validation of exported templates. Anything auto mode blocks.
