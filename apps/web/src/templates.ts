import { ALZ_SANDBOX_NOT_ALLOWED, assignIps, commitFiles, defaultDirectory, directoryRoleByName, LAB_SUBSCRIPTION_ID, mgScope, repoFile, resourceScopeByName, roleByName, withDevOpsProject, type PeeringLink, type PolicyAssignment, type PolicyParameters, type Topology } from "@packetwalk/engine";

function peer(a: string, an: string, b: string, bn: string): PeeringLink[] {
  return [
    { id: `peer-${a}-${b}`, name: `${an}-to-${bn}`, localVnetId: a, remoteVnetId: b },
    { id: `peer-${b}-${a}`, name: `${bn}-to-${an}`, localVnetId: b, remoteVnetId: a },
  ];
}

/**
 * Hub and spoke with an NVA in the hub. Route tables exist but aren't attached yet, the NVA's
 * IP forwarding is off, and the peerings don't allow forwarded traffic, so spoke-to-spoke
 * fails until the learner fixes it.
 */
export function hubAndSpoke(): Topology {
  return assignIps({
    vnets: [
      { id: "vnet-hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "snet-hub-nva", name: "snet-nva", prefix: "10.0.1.0/24" }] },
      { id: "vnet-spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "snet-spoke1-web", name: "snet-web", prefix: "10.1.1.0/24" }] },
      { id: "vnet-spoke2", name: "vnet-spoke2", addressSpaces: ["10.2.0.0/16"], subnets: [{ id: "snet-spoke2-app", name: "snet-app", prefix: "10.2.1.0/24", nsgId: "nsg-app" }] },
    ],
    peerings: [...peer("vnet-hub", "hub", "vnet-spoke1", "spoke1"), ...peer("vnet-hub", "hub", "vnet-spoke2", "spoke2")],
    nsgs: [{ id: "nsg-app", name: "nsg-app", rules: [] }],
    routeTables: [
      { id: "rt-spoke1", name: "rt-spoke1", routes: [{ name: "to-spoke2", prefix: "10.2.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
      { id: "rt-spoke2", name: "rt-spoke2", routes: [{ name: "to-spoke1", prefix: "10.1.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
    ],
    vms: [
      { id: "vm-nva01", name: "nva01", os: "Linux", subnetId: "snet-hub-nva", ipForwarding: false },
      { id: "vm-web01", name: "web01", os: "Windows", subnetId: "snet-spoke1-web", listeners: [{ protocol: "Tcp", port: 80 }] },
      { id: "vm-app02", name: "app02", os: "Linux", subnetId: "snet-spoke2-app", listeners: [{ protocol: "Tcp", port: 443 }] },
    ],
    firewalls: [],
    firewallPolicies: [],
  });
}

/** Learn: a new policy starts with three default rule collection groups (policy-rule-sets). */
export function defaultGroups() {
  return [
    { name: "DefaultDnatRuleCollectionGroup", priority: 100, collections: [] },
    { name: "DefaultNetworkRuleCollectionGroup", priority: 200, collections: [] },
    { name: "DefaultApplicationRuleCollectionGroup", priority: 300, collections: [] },
  ];
}

/**
 * Lab 2 start: the hub-and-spoke from lab 1, working, with spokes default-routed to the NVA.
 * Azure Firewall afw-hub is already deployed beside it with an empty policy.
 */
export function firewallLab(): Topology {
  const t = hubAndSpoke();
  const hub = t.vnets.find((v) => v.id === "vnet-hub")!;
  hub.subnets.push({ id: "snet-hub-afw", name: "AzureFirewallSubnet", prefix: "10.0.2.0/26" });
  for (const v of t.vnets) for (const s of v.subnets) {
    if (s.id === "snet-spoke1-web") s.routeTableId = "rt-spoke1";
    if (s.id === "snet-spoke2-app") s.routeTableId = "rt-spoke2";
  }
  t.peerings = t.peerings.map((p) => ({ ...p, allowForwardedTraffic: true }));
  t.vms = t.vms.map((v) => (v.id === "vm-nva01" ? { ...v, ipForwarding: true } : v));
  t.routeTables = [
    { id: "rt-spoke1", name: "rt-spoke1", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
    { id: "rt-spoke2", name: "rt-spoke2", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
  ];
  t.firewalls = [{ id: "afw-hub", name: "afw-hub", subnetId: "snet-hub-afw", publicIp: "203.0.113.10", policyId: "afwp-hub" }];
  t.firewallPolicies = [{ id: "afwp-hub", name: "afwp-hub", ruleCollectionGroups: defaultGroups() }];
  return t;
}

export function newId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Lab 3 start: a blob private endpoint in the hub with its privatelink zone linked to the hub only,
 * and public network access disabled on the storage account. Spoke 1 resolves the public address.
 */
export function dnsLab(): Topology {
  const t = hubAndSpoke();
  const hub = t.vnets.find((v) => v.id === "vnet-hub")!;
  hub.subnets.push({ id: "snet-hub-pe", name: "snet-pe", prefix: "10.0.3.0/24" });
  // Give web01 a path to public endpoints, so the lab shows the storage account's own 403
  // rather than "no outbound internet" from a private subnet.
  for (const v of t.vnets) for (const s of v.subnets) if (s.id === "snet-spoke1-web") s.defaultOutboundAccess = true;
  t.storageAccounts = [{ id: "st-lab", name: "stpacketwalklab", publicNetworkAccess: "Disabled" }];
  t.privateEndpoints = [{ id: "pe-st-blob", name: "pe-stpacketwalklab-blob", subnetId: "snet-hub-pe", privateIp: "10.0.3.4", storageAccountId: "st-lab", subresource: "blob", privateDnsZoneIds: ["pdz-blob"] }];
  t.privateDnsZones = [{ id: "pdz-blob", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "link-vnet-hub", vnetId: "vnet-hub" }] }];
  return t;
}

/**
 * Lab 4 start: lab 3's private endpoint, with the privatelink zone linked to the hub AND spoke 1,
 * but spoke 1 now uses a custom DNS server (dns01 in the hub) that has no forwarders, so it
 * resolves from root hints and never asks Azure's private zones. Learn (private-dns-privatednszone):
 * with custom DNS servers, zones linked to the client VNet aren't queried.
 */
export function customDnsLab(): Topology {
  const t = dnsLab();
  const hub = t.vnets.find((v) => v.id === "vnet-hub")!;
  hub.subnets.push({ id: "snet-hub-dns", name: "snet-dns", prefix: "10.0.4.0/24" });
  t.vms.push({ id: "vm-dns01", name: "dns01", os: "Windows", subnetId: "snet-hub-dns", privateIp: "10.0.4.4", dnsServer: {} });
  t.vnets = t.vnets.map((v) => (v.id === "vnet-spoke1" ? { ...v, dnsServers: ["10.0.4.4"] } : v));
  t.privateDnsZones = t.privateDnsZones!.map((z) => (z.id === "pdz-blob" ? { ...z, links: [...z.links, { name: "link-vnet-spoke1", vnetId: "vnet-spoke1" }] } : z));
  return t;
}

/**
 * Lab 5 start: lab 1's hub and spoke plus a new, unpeered vnet-spoke3 owned by the Network Team.
 * The team's Network Contributor assignment is scoped to vnet-spoke3 only, so Nora can't read the
 * hub and lacks virtualNetworks/peer/action on it (Learn virtual-network-manage-peering, Permissions).
 */
export function rbacLab(): Topology {
  const t = hubAndSpoke();
  t.vnets.push({ id: "vnet-spoke3", name: "vnet-spoke3", addressSpaces: ["10.3.0.0/16"], subnets: [{ id: "snet-spoke3-app", name: "snet-app", prefix: "10.3.1.0/24" }] });
  const d = defaultDirectory();
  d.roleAssignments = d.roleAssignments.map((a) => (a.id === "ra-netteam" ? { ...a, scope: resourceScopeByName("vnets", "vnet-spoke3") } : a));
  t.directory = d;
  return assignIps(t);
}

/**
 * Lab 6: a Conditional Access policy requires a compliant device for Windows Azure Service
 * Management API (the Azure portal) for the Server Admins group. Victor's PC has BitLocker and
 * the firewall off, so the Windows baseline marks it not compliant and his sign-in is blocked.
 */
export function caLab(): Topology {
  const t = hubAndSpoke();
  const d = defaultDirectory();
  d.groups.push({ id: "grp-server-admins", displayName: "Server Admins", members: ["user-victor"] });
  d.devices = (d.devices ?? []).map((x) => (x.id === "dev-victor-pc" ? { ...x, state: { ...x.state, encrypted: false, firewallOn: false } } : x));
  d.caPolicies = [...(d.caPolicies ?? []), {
    id: "ca-server-admins", name: "Require compliant device for Azure management", state: "On",
    includeUsers: ["grp-server-admins"], excludeUsers: [], includeApps: ["azure-management"], excludeApps: [],
    block: false, controls: ["compliantDevice"], operator: "AND",
  }];
  t.directory = d;
  return t;
}

/**
 * Lab 7: Riley is the helpdesk and holds User Administrator. She's asked to add the new branch
 * office (198.51.100.0/24, where the simulated sign-ins come from) as a trusted named location, but
 * named locations need Conditional Access Administrator or Security Administrator (Learn
 * delegate-by-task, permissions-reference). The fix is least privilege: Lab Admin puts Riley in a
 * role-assignable group that holds Conditional Access Administrator (Learn groups-concept).
 */
export function entraRolesLab(): Topology {
  const t = hubAndSpoke();
  const d = defaultDirectory();
  d.users = d.users.map((u) => (u.id === "user-riley" ? { ...u, displayName: "Riley Helpdesk" } : u));
  d.directoryRoleAssignments = [
    ...(d.directoryRoleAssignments ?? []),
    { id: "dra-riley-useradmin", principalId: "user-riley", roleDefinitionId: directoryRoleByName("User Administrator").id },
  ];
  t.directory = d;
  return t;
}

/**
 * Core lab "Peer two VNets": three VNets, each with one VM. vnet-a isn't peered with anything;
 * vnet-b and vnet-c are already peered (both links), so a01 can later learn that a peering to
 * vnet-b doesn't reach vnet-c. No NSGs, so ICMP is allowed by the default rules.
 */
export function peeringLab(): Topology {
  return assignIps({
    vnets: [
      { id: "vnet-a", name: "vnet-a", addressSpaces: ["10.10.0.0/16"], subnets: [{ id: "snet-a", name: "snet-a", prefix: "10.10.1.0/24" }] },
      { id: "vnet-b", name: "vnet-b", addressSpaces: ["10.20.0.0/16"], subnets: [{ id: "snet-b", name: "snet-b", prefix: "10.20.1.0/24" }] },
      { id: "vnet-c", name: "vnet-c", addressSpaces: ["10.30.0.0/16"], subnets: [{ id: "snet-c", name: "snet-c", prefix: "10.30.1.0/24" }] },
    ],
    peerings: peer("vnet-b", "b", "vnet-c", "c"),
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "vm-a01", name: "a01", os: "Linux", subnetId: "snet-a" },
      { id: "vm-b01", name: "b01", os: "Linux", subnetId: "snet-b" },
      { id: "vm-c01", name: "c01", os: "Linux", subnetId: "snet-c" },
    ],
    firewalls: [],
    firewallPolicies: [],
  });
}

/**
 * Core lab "Build a private endpoint from scratch": one VNet with app01 (default outbound access on,
 * so it can reach public endpoints) and an empty snet-pe, plus a storage account with public
 * network access enabled and no private endpoint, zone or link yet.
 */
export function privateEndpointLab(): Topology {
  return assignIps({
    vnets: [{
      id: "vnet-app", name: "vnet-app", addressSpaces: ["10.40.0.0/16"], subnets: [
        { id: "snet-app", name: "snet-app", prefix: "10.40.1.0/24", defaultOutboundAccess: true },
        { id: "snet-pe", name: "snet-pe", prefix: "10.40.2.0/24" },
      ],
    }],
    peerings: [],
    nsgs: [],
    routeTables: [],
    vms: [{ id: "vm-app01", name: "app01", os: "Linux", subnetId: "snet-app" }],
    firewalls: [],
    firewallPolicies: [],
    storageAccounts: [{ id: "st-data", name: "stpacketwalkdata" }],
    privateEndpoints: [],
    privateDnsZones: [],
  });
}

/**
 * Core lab "Force spoke traffic through the firewall": a hub with Azure Firewall afw-hub (empty
 * policy, private IP 10.0.1.4 in AzureFirewallSubnet) and two peered spokes with a Linux VM each,
 * and no route tables at all. The spoke sides of the peerings already allow forwarded traffic
 * (the hub-and-spoke lab teaches that switch), so the learner only builds routing and rules.
 */
export function forcedTunnelLab(): Topology {
  const peerings = [...peer("vnet-hub", "hub", "vnet-spoke1", "spoke1"), ...peer("vnet-hub", "hub", "vnet-spoke2", "spoke2")]
    .map((p) => (p.localVnetId === "vnet-hub" ? p : { ...p, allowForwardedTraffic: true }));
  return assignIps({
    vnets: [
      { id: "vnet-hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "snet-hub-afw", name: "AzureFirewallSubnet", prefix: "10.0.1.0/26" }] },
      { id: "vnet-spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "snet-spoke1-workload", name: "snet-workload", prefix: "10.1.1.0/24" }] },
      { id: "vnet-spoke2", name: "vnet-spoke2", addressSpaces: ["10.2.0.0/16"], subnets: [{ id: "snet-spoke2-workload", name: "snet-workload", prefix: "10.2.1.0/24" }] },
    ],
    peerings,
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "vm-spoke1-vm", name: "vm-spoke1", os: "Linux", subnetId: "snet-spoke1-workload", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm-spoke2-vm", name: "vm-spoke2", os: "Linux", subnetId: "snet-spoke2-workload", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    firewalls: [{ id: "afw-hub", name: "afw-hub", subnetId: "snet-hub-afw", publicIp: "203.0.113.20", policyId: "afwp-hub" }],
    firewallPolicies: [{ id: "afwp-hub", name: "afwp-hub", ruleCollectionGroups: defaultGroups() }],
  });
}

/**
 * Core lab "Resolve private endpoints through the firewall's DNS proxy": forcedTunnelLab's hub
 * (afw-hub at 10.0.1.4) plus a blob private endpoint in the hub (10.0.2.4) for a storage account
 * with public access disabled. The privatelink zone is linked to the hub only; both spokes use
 * Azure-provided DNS and the policy has DNS proxy off. Learn (azure-firewall dns-settings): with
 * the proxy on and the spokes' DNS servers set to the firewall, the firewall forwards to Azure DNS
 * from the hub, where the zone link answers.
 */
export function firewallDnsLab(): Topology {
  const t = forcedTunnelLab();
  const hub = t.vnets.find((v) => v.id === "vnet-hub")!;
  hub.subnets.push({ id: "snet-hub-pe", name: "snet-pe", prefix: "10.0.2.0/24" });
  // Default outbound access on the spokes, so a public answer reaches the storage account's own 403.
  for (const v of t.vnets) for (const s of v.subnets) if (s.id.endsWith("-workload")) s.defaultOutboundAccess = true;
  t.storageAccounts = [{ id: "st-fw", name: "stpacketwalkfw", publicNetworkAccess: "Disabled" }];
  t.privateEndpoints = [{ id: "pe-stfw-blob", name: "pe-stpacketwalkfw-blob", subnetId: "snet-hub-pe", privateIp: "10.0.2.4", storageAccountId: "st-fw", subresource: "blob", privateDnsZoneIds: ["pdz-blob"] }];
  t.privateDnsZones = [{ id: "pdz-blob", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "link-vnet-hub", vnetId: "vnet-hub" }] }];
  return t;
}

/**
 * Core lab "Allow SSH to a server by name": forcedTunnelLab with both spokes already routed
 * through afw-hub (10.0.1.4), DNS proxy off and no rules. Spoke 2 holds the SFTP server vm-sftp01
 * (10.2.1.5) and the retired pilot server vm-sftp-pilot (10.2.1.4), both listening on TCP 22. The
 * company zone packetwalk.lab, linked to the hub, says sftp.files -> 10.2.1.5; a pilot zone
 * files.packetwalk.lab, still linked to spoke 1, says sftp -> 10.2.1.4 (the more specific zone
 * wins for spoke 1). Learn (azure-firewall dns-settings): clients that don't use the firewall as
 * their DNS proxy "might be resolved at different times or return different results than those
 * seen by the Azure Firewall".
 */
export function fqdnRuleLab(): Topology {
  const t = forcedTunnelLab();
  for (const v of t.vnets) for (const s of v.subnets) {
    if (s.id === "snet-spoke1-workload") s.routeTableId = "rt-spoke1";
    if (s.id === "snet-spoke2-workload") s.routeTableId = "rt-spoke2";
  }
  t.routeTables = [
    { id: "rt-spoke1", name: "rt-spoke1", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
    { id: "rt-spoke2", name: "rt-spoke2", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
  ];
  t.vms = [
    ...t.vms.filter((v) => v.id === "vm-spoke1-vm"),
    { id: "vm-sftp-pilot", name: "vm-sftp-pilot", os: "Linux", subnetId: "snet-spoke2-workload", privateIp: "10.2.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
    { id: "vm-sftp01", name: "vm-sftp01", os: "Linux", subnetId: "snet-spoke2-workload", privateIp: "10.2.1.5", listeners: [{ protocol: "Tcp", port: 22 }] },
  ];
  t.privateDnsZones = [
    { id: "pdz-company", name: "packetwalk.lab", records: [{ name: "sftp.files", type: "A", values: ["10.2.1.5"] }], links: [{ name: "link-vnet-hub", vnetId: "vnet-hub" }] },
    { id: "pdz-pilot", name: "files.packetwalk.lab", records: [{ name: "sftp", type: "A", values: ["10.2.1.4"] }], links: [{ name: "link-vnet-spoke1", vnetId: "vnet-spoke1" }] },
  ];
  return t;
}

/**
 * Core lab "Find the NSG rule that blocks the app": one VNet, web01 in snet-web and app01 in snet-app
 * listening on TCP 8080. Two NSGs stand in the way, one after the other. The subnet NSG on snet-app
 * has a broad Deny-Web-Tier (priority 200) that beats Allow-Web-8080 (priority 300); app01's NIC NSG
 * only allows 443 before a custom Deny-All-Inbound (4000), which overrides the default
 * AllowVnetInBound (65000). Inbound, Azure checks the subnet NSG first, then the NIC's.
 */
export function nsgLab(): Topology {
  return assignIps({
    vnets: [{
      id: "vnet-shop", name: "vnet-shop", addressSpaces: ["10.50.0.0/16"], subnets: [
        { id: "snet-web", name: "snet-web", prefix: "10.50.1.0/24" },
        { id: "snet-app", name: "snet-app", prefix: "10.50.2.0/24", nsgId: "nsg-snet-app" },
      ],
    }],
    peerings: [],
    nsgs: [
      {
        id: "nsg-snet-app", name: "nsg-snet-app", rules: [
          { name: "Deny-Web-Tier", priority: 200, direction: "Inbound", access: "Deny", protocol: "*", source: "10.50.1.0/24", destination: "*", destinationPorts: "*" },
          { name: "Allow-Web-8080", priority: 300, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.50.1.0/24", destination: "10.50.2.0/24", destinationPorts: "8080" },
        ],
      },
      {
        id: "nsg-app01-nic", name: "nsg-app01-nic", rules: [
          { name: "Allow-HTTPS", priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "VirtualNetwork", destination: "*", destinationPorts: "443" },
          { name: "Deny-All-Inbound", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "*", destination: "*", destinationPorts: "*" },
        ],
      },
    ],
    routeTables: [],
    vms: [
      { id: "vm-web01", name: "web01", os: "Linux", subnetId: "snet-web" },
      { id: "vm-app01", name: "app01", os: "Linux", subnetId: "snet-app", nicNsgId: "nsg-app01-nic", listeners: [{ protocol: "Tcp", port: 8080, body: "orders-api: ok" }, { protocol: "Tcp", port: 443 }] },
    ],
    firewalls: [],
    firewallPolicies: [],
  });
}

/**
 * DevOps lab "Deploy a change through the pipeline": one VNet whose repo (main.bicep, snapshotted by
 * the store's normalise) matches the network. web01 in snet-web, app01 in snet-app listening on SSH
 * and the orders API (TCP 8080). The subnet NSG allows SSH from the web tier and then denies the rest
 * of VirtualNetwork, so 8080 is closed until a rule for it is committed and deployed.
 */
export function pipelineLab(): Topology {
  return assignIps({
    vnets: [{
      id: "vnet-orders", name: "vnet-orders", addressSpaces: ["10.60.0.0/16"], subnets: [
        { id: "snet-web", name: "snet-web", prefix: "10.60.1.0/24" },
        { id: "snet-app", name: "snet-app", prefix: "10.60.2.0/24", nsgId: "nsg-snet-app" },
      ],
    }],
    peerings: [],
    nsgs: [{
      id: "nsg-snet-app", name: "nsg-snet-app", rules: [
        { name: "Allow-SSH-From-Web", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.60.1.0/24", destination: "*", destinationPorts: "22" },
        { name: "Deny-VNet-Inbound", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "VirtualNetwork", destination: "*", destinationPorts: "*" },
      ],
    }],
    routeTables: [],
    vms: [
      { id: "vm-web01", name: "web01", os: "Linux", subnetId: "snet-web" },
      { id: "vm-app01", name: "app01", os: "Linux", subnetId: "snet-app", listeners: [{ protocol: "Tcp", port: 22 }, { protocol: "Tcp", port: 8080, body: "orders-api: ok" }] },
    ],
    firewalls: [],
    firewallPolicies: [],
  });
}

/**
 * DevOps lab "The pipeline can't deploy": pipelineLab's network with its DevOps project, where the
 * service connection's identity was given only Virtual Machine Contributor on the resource group
 * (instead of the automatic setup's Contributor), and Nora has already committed the Allow-Web-8080
 * rule. A Bicep deployment PUTs every resource in the template, so it needs write on the network
 * resources as well as the VMs.
 */
export function pipelineAccessLab(): Topology {
  const base = withDevOpsProject(pipelineLab());
  const sp = base.devops!.serviceConnections[0].principalId!;
  const d = base.directory!;
  const directory = { ...d, roleAssignments: d.roleAssignments.map((a) => (a.principalId === sp ? { ...a, roleDefinitionId: roleByName("Virtual Machine Contributor").id } : a)) };
  return withNoraRule({ ...base, directory });
}

/** Nora's commit adding Allow-Web-8080 (TCP 8080 from snet-web) to nsg-snet-app in main.bicep. */
function withNoraRule(t: Topology): Topology {
  const bicep = repoFile(t.devops!, "main.bicep")!.content;
  const at = bicep.indexOf("      {\n        name: 'Deny-VNet-Inbound'");
  const rule = ["      {", "        name: 'Allow-Web-8080'", "        properties: {", "          priority: 110", "          direction: 'Inbound'", "          access: 'Allow'", "          protocol: 'Tcp'",
    "          sourcePortRange: '*'", "          destinationPortRange: '8080'", "          sourceAddressPrefix: '10.60.1.0/24'", "          destinationAddressPrefix: '*'", "        }", "      }", ""].join("\n");
  return { ...t, devops: commitFiles(t.devops!, { "main.bicep": bicep.slice(0, at) + rule + bicep.slice(at) }, "Open 8080 to the orders API", "Nora Network") };
}

/**
 * DevOps lab "What-if wants to delete your peering": pipelineLab's network and project, then drift
 * the repo doesn't know about: the platform team built vnet-shared (10.61.0.0/16, tools01 at
 * 10.61.1.4) in the same resource group from the portal and peered it with vnet-orders both ways.
 * Someone switched the pipeline to complete mode ("so removed resources get cleaned up"), Nora
 * committed the 8080 rule, and packetwalk-prod now has an approval check (Lab Admin approves).
 * Complete mode would delete vnet-shared, tools01 and the peerings (Learn deployment-modes).
 */
export function completeModeLab(): Topology {
  let t = withDevOpsProject(pipelineLab());
  t = { ...t, devops: commitFiles(t.devops!, { "azure-pipelines.yml": repoFile(t.devops!, "azure-pipelines.yml")!.content.replace(/--mode Incremental/g, "--mode Complete") }, "Deploy in complete mode so removed resources get cleaned up", "Lab Admin") };
  t = withNoraRule(t);
  t = { ...t, devops: { ...t.devops!, environments: [{ id: "env-prod", name: "packetwalk-prod", description: "Production network", approval: { approvers: ["user-admin"], allowSelfApproval: true, instructions: "Read the what-if in the Validate stage first. Approve only if every change is one you meant." } }] } };
  const peerings: PeeringLink[] = [
    { id: "peer-orders-shared", name: "peer-orders-to-shared", localVnetId: "vnet-orders", remoteVnetId: "vnet-shared", allowVirtualNetworkAccess: true },
    { id: "peer-shared-orders", name: "peer-shared-to-orders", localVnetId: "vnet-shared", remoteVnetId: "vnet-orders", allowVirtualNetworkAccess: true },
  ];
  return assignIps({
    ...t,
    vnets: [...t.vnets, { id: "vnet-shared", name: "vnet-shared", addressSpaces: ["10.61.0.0/16"], subnets: [{ id: "snet-tools", name: "snet-tools", prefix: "10.61.1.0/24" }] }],
    peerings: [...t.peerings, ...peerings],
    vms: [...t.vms, { id: "vm-tools01", name: "tools01", os: "Linux", subnetId: "snet-tools", listeners: [{ protocol: "Tcp", port: 22 }] }],
  });
}

const spokeDefaultRoute = (id: string, fwIp: string) => ({ id, name: id, routes: [{ name: "default-to-firewall", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance" as const, nextHopIp: fwIp }] });

/**
 * Gallery "Secured hub, finished": the firewall labs with every fix in, as a working reference.
 * Both spokes send 0.0.0.0/0 to afw-hub (10.0.1.4), whose policy allows spoke-to-spoke ICMP and SSH
 * and has DNS proxy on; both spokes use the firewall as their DNS server, so the blob private
 * endpoint resolves from the privatelink zone linked to the hub (Learn azure-firewall dns-settings,
 * private-endpoint-dns-integration "Virtual network workloads ... with DNS forwarder"). The /32
 * InterfaceEndpoint route is more specific than the default route, so endpoint traffic goes direct.
 */
export function securedHubTemplate(): Topology {
  const t = firewallDnsLab();
  for (const v of t.vnets) for (const s of v.subnets) {
    if (s.id.endsWith("-workload")) delete s.defaultOutboundAccess;
    if (s.id === "snet-spoke1-workload") s.routeTableId = "rt-spoke1";
    if (s.id === "snet-spoke2-workload") s.routeTableId = "rt-spoke2";
  }
  t.vnets = t.vnets.map((v) => (v.id === "vnet-hub" ? v : { ...v, dnsServers: ["10.0.1.4"] }));
  t.routeTables = [spokeDefaultRoute("rt-spoke1", "10.0.1.4"), spokeDefaultRoute("rt-spoke2", "10.0.1.4")];
  t.firewallPolicies = [{
    id: "afwp-hub", name: "afwp-hub", dnsSettings: { enableProxy: true },
    ruleCollectionGroups: defaultGroups().map((g) => (g.name !== "DefaultNetworkRuleCollectionGroup" ? g : {
      ...g, collections: [{
        kind: "Network" as const, name: "Allow-Spoke-To-Spoke", priority: 200, action: "Allow" as const, rules: [
          { name: "icmp", protocols: ["Icmp" as const], sourceAddresses: ["10.1.0.0/16", "10.2.0.0/16"], destinationAddresses: ["10.1.0.0/16", "10.2.0.0/16"], destinationPorts: ["*"] },
          { name: "ssh", protocols: ["Tcp" as const], sourceAddresses: ["10.1.0.0/16", "10.2.0.0/16"], destinationAddresses: ["10.1.0.0/16", "10.2.0.0/16"], destinationPorts: ["22"] },
        ],
      }],
    })),
  }];
  return t;
}

/**
 * Gallery "Publish a web server through Azure Firewall": web01 in a spoke, published on afw-hub's
 * public IP with DNAT rules (HTTP and HTTPS from anywhere, SSH on 2222 from 198.51.100.0/24 only).
 * Learn (tutorial-firewall-dnat, rule-processing "DNAT rules"): DNAT translates the public IP and
 * port to the private ones, and the matching network rule is implicit. The spoke's default route
 * points at the firewall so web01's own traffic is inspected too. The subnet NSG sees the
 * firewall's private address as the source (inbound DNAT is SNATed), so it allows
 * AzureFirewallSubnet and denies the rest of VirtualNetwork.
 */
export function dnatWebTemplate(): Topology {
  return assignIps({
    vnets: [
      { id: "vnet-hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "snet-hub-afw", name: "AzureFirewallSubnet", prefix: "10.0.1.0/26" }] },
      { id: "vnet-web", name: "vnet-web", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "snet-web", name: "snet-web", prefix: "10.1.1.0/24", nsgId: "nsg-snet-web", routeTableId: "rt-web" }] },
    ],
    peerings: peer("vnet-hub", "hub", "vnet-web", "web").map((p) => (p.localVnetId === "vnet-hub" ? p : { ...p, allowForwardedTraffic: true })),
    nsgs: [{
      id: "nsg-snet-web", name: "nsg-snet-web", rules: [
        { name: "Allow-From-Firewall", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.0.1.0/26", destination: "10.1.1.0/24", destinationPorts: "80,443,22" },
        { name: "Deny-VNet-Inbound", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "VirtualNetwork", destination: "*", destinationPorts: "*" },
      ],
    }],
    routeTables: [spokeDefaultRoute("rt-web", "10.0.1.4")],
    vms: [{ id: "vm-web01", name: "web01", os: "Linux", subnetId: "snet-web", privateIp: "10.1.1.4", listeners: [{ protocol: "Tcp", port: 80, body: "web01: hello from the spoke" }, { protocol: "Tcp", port: 443 }, { protocol: "Tcp", port: 22 }] }],
    firewalls: [{ id: "afw-hub", name: "afw-hub", subnetId: "snet-hub-afw", publicIp: "203.0.113.30", policyId: "afwp-hub" }],
    firewallPolicies: [{
      id: "afwp-hub", name: "afwp-hub",
      ruleCollectionGroups: defaultGroups().map((g) => (g.name !== "DefaultDnatRuleCollectionGroup" ? g : {
        ...g, collections: [{
          kind: "Dnat" as const, name: "Publish-web01", priority: 100, rules: [
            { name: "web01-http", sourceAddresses: ["*"], protocols: ["Tcp" as const], destinationAddress: "203.0.113.30", destinationPort: 80, translatedAddress: "10.1.1.4", translatedPort: 80 },
            { name: "web01-https", sourceAddresses: ["*"], protocols: ["Tcp" as const], destinationAddress: "203.0.113.30", destinationPort: 443, translatedAddress: "10.1.1.4", translatedPort: 443 },
            { name: "web01-ssh-admins", sourceAddresses: ["198.51.100.0/24"], protocols: ["Tcp" as const], destinationAddress: "203.0.113.30", destinationPort: 2222, translatedAddress: "10.1.1.4", translatedPort: 22 },
          ],
        }],
      })),
    }],
  });
}

/**
 * Gallery "Central DNS server in the hub": the custom DNS lab done the usual way. dns01 (10.0.4.4)
 * forwards everything to Azure DNS (168.63.129.16), both spokes use it, and the private zones are
 * linked to the hub, which is where dns01's forwards are answered from (Learn
 * private-endpoint-dns-integration, "Virtual network workloads ... with DNS forwarder";
 * private-dns-privatednszone: with custom DNS servers the client VNet's own links aren't used).
 * packetwalk.internal has autoregistration on all three VNets, so VM names resolve across spokes.
 */
export function centralDnsTemplate(): Topology {
  const t = customDnsLab();
  t.vnets = t.vnets.map((v) => ({
    ...v,
    subnets: v.subnets.filter((s) => s.id !== "snet-hub-nva").map((s) => {
      const { routeTableId: _rt, defaultOutboundAccess: _out, ...rest } = s;
      return rest;
    }),
    dnsServers: v.id === "vnet-hub" ? undefined : ["10.0.4.4"],
  }));
  t.routeTables = [];
  t.vms = t.vms.filter((v) => v.id !== "vm-nva01").map((v) => (v.id === "vm-dns01" ? { ...v, dnsServer: { forwarders: ["168.63.129.16"] } } : v));
  t.privateDnsZones = [
    { id: "pdz-blob", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "link-vnet-hub", vnetId: "vnet-hub" }] },
    {
      id: "pdz-internal", name: "packetwalk.internal", records: [], links: [
        { name: "link-vnet-hub", vnetId: "vnet-hub", registrationEnabled: true },
        { name: "link-vnet-spoke1", vnetId: "vnet-spoke1", registrationEnabled: true },
        { name: "link-vnet-spoke2", vnetId: "vnet-spoke2", registrationEnabled: true },
      ],
    },
  ];
  return t;
}

/**
 * Load Balancer lab "The load balancer has no healthy backends": lb-shop (internal, 10.40.2.10, TCP 80 ->
 * 8080) in front of web01/web02 (TCP 8080). nsg-snet-web lets the client subnet in on 8080 and then denies
 * everything at 4000, which also beats the default AllowAzureLoadBalancerInBound (65001), so the health
 * probe from 168.63.129.16 fails and no new flows are sent.
 */
export function lbProbeLab(): Topology {
  return assignIps({
    vnets: [{
      id: "vnet-shop", name: "vnet-shop", addressSpaces: ["10.40.0.0/16"], subnets: [
        { id: "snet-web", name: "snet-web", prefix: "10.40.1.0/24", nsgId: "nsg-snet-web" },
        { id: "snet-lb", name: "snet-lb", prefix: "10.40.2.0/24" },
        { id: "snet-client", name: "snet-client", prefix: "10.40.3.0/24" },
      ],
    }],
    peerings: [],
    nsgs: [{
      id: "nsg-snet-web", name: "nsg-snet-web", rules: [
        { name: "Allow-Clients-8080", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.40.3.0/24", destination: "*", destinationPorts: "8080" },
        { name: "Deny-All-Inbound", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "*", destination: "*", destinationPorts: "*" },
      ],
    }],
    routeTables: [],
    vms: [
      { id: "vm-web01", name: "web01", os: "Linux", subnetId: "snet-web", privateIp: "10.40.1.4", listeners: [{ protocol: "Tcp", port: 8080, body: "shop-web: served by web01" }] },
      { id: "vm-web02", name: "web02", os: "Linux", subnetId: "snet-web", privateIp: "10.40.1.5", listeners: [{ protocol: "Tcp", port: 8080, body: "shop-web: served by web02" }] },
      { id: "vm-client01", name: "client01", os: "Linux", subnetId: "snet-client", privateIp: "10.40.3.4" },
    ],
    firewalls: [],
    firewallPolicies: [],
    loadBalancers: [{
      id: "lb-shop", name: "lb-shop",
      frontends: [{ name: "fe-shop", subnetId: "snet-lb", privateIp: "10.40.2.10" }],
      backendPools: [{ name: "pool-web", vmIds: ["vm-web01", "vm-web02"] }],
      probes: [{ name: "probe-8080", protocol: "Tcp", port: 8080 }],
      rules: [{ name: "rule-http", frontend: "fe-shop", backendPool: "pool-web", probe: "probe-8080", protocol: "Tcp", frontendPort: 80, backendPort: 8080 }],
    }],
  });
}

/** Gallery: the load balancer lab finished (probes allowed by an AzureLoadBalancer rule). */
export function lbHealthyTemplate(): Topology {
  const t = lbProbeLab();
  t.nsgs[0].rules.push({ name: "Allow-LB-Probe", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "AzureLoadBalancer", destination: "*", destinationPorts: "8080" });
  return t;
}

/**
 * Gallery: a public Standard load balancer, lb-public (simulated 203.0.113.100, TCP 80) in front of web01
 * and web02. The subnet NSG opens TCP 80 to the Internet tag; without an NSG a Standard public load balancer
 * lets nothing in (Learn load-balancer skus, "secure by default").
 */
export function publicLbTemplate(): Topology {
  return assignIps({
    vnets: [{
      id: "vnet-web", name: "vnet-web", addressSpaces: ["10.45.0.0/16"], subnets: [
        { id: "snet-web", name: "snet-web", prefix: "10.45.1.0/24", nsgId: "nsg-snet-web" },
      ],
    }],
    peerings: [],
    nsgs: [{
      id: "nsg-snet-web", name: "nsg-snet-web", rules: [
        { name: "Allow-HTTP-Internet", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "Internet", destination: "*", destinationPorts: "80" },
      ],
    }],
    routeTables: [],
    vms: [
      { id: "vm-web01", name: "web01", os: "Linux", subnetId: "snet-web", privateIp: "10.45.1.4", listeners: [{ protocol: "Tcp", port: 80, body: "served by web01" }] },
      { id: "vm-web02", name: "web02", os: "Linux", subnetId: "snet-web", privateIp: "10.45.1.5", listeners: [{ protocol: "Tcp", port: 80, body: "served by web02" }] },
    ],
    firewalls: [],
    firewallPolicies: [],
    loadBalancers: [{
      id: "lb-public", name: "lb-public",
      frontends: [{ name: "fe-public", publicIp: "203.0.113.100" }],
      backendPools: [{ name: "pool-web", vmIds: ["vm-web01", "vm-web02"] }],
      probes: [{ name: "probe-http", protocol: "Http", port: 80, requestPath: "/" }],
      rules: [{ name: "rule-http", frontend: "fe-public", backendPool: "pool-web", probe: "probe-http", protocol: "Tcp", frontendPort: 80, backendPort: 80 }],
    }],
  });
}

/**
 * Lab "The app server can't reach the internet": vnet-app's snet-app is a private subnet (no default
 * outbound access), so app01 has no way out (Learn default-outbound-access). The hub has afw-hub
 * (10.0.1.4, public IP 203.0.113.20) whose policy allows TCP 80/443 out from vnet-app, and route table
 * rt-app (0.0.0.0/0 to the firewall) exists but isn't attached. Learn nat-gateway-design: a UDR to a
 * virtual appliance takes precedence over a subnet's NAT gateway, so attaching rt-app moves app01's
 * egress to the firewall; Learn firewall integrate-with-nat-gateway: a NAT gateway on
 * AzureFirewallSubnet then gives the firewall's outbound traffic the NAT gateway's IPs.
 */
export function natLab(): Topology {
  const peerings = peer("vnet-hub", "hub", "vnet-app", "app").map((p) => (p.localVnetId === "vnet-hub" ? p : { ...p, allowForwardedTraffic: true }));
  return assignIps({
    vnets: [
      { id: "vnet-hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "snet-hub-afw", name: "AzureFirewallSubnet", prefix: "10.0.1.0/26" }] },
      { id: "vnet-app", name: "vnet-app", addressSpaces: ["10.50.0.0/16"], subnets: [{ id: "snet-app", name: "snet-app", prefix: "10.50.1.0/24" }] },
    ],
    peerings,
    nsgs: [],
    routeTables: [{ id: "rt-app", name: "rt-app", routes: [{ name: "default-to-firewall", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] }],
    vms: [{ id: "vm-app01", name: "app01", os: "Linux", subnetId: "snet-app", privateIp: "10.50.1.4" }],
    firewalls: [{ id: "afw-hub", name: "afw-hub", subnetId: "snet-hub-afw", publicIp: "203.0.113.20", privateIp: "10.0.1.4", policyId: "afwp-hub" }],
    firewallPolicies: [{ id: "afwp-hub", name: "afwp-hub", ruleCollectionGroups: [
      { name: "DefaultDnatRuleCollectionGroup", priority: 100, collections: [] },
      { name: "DefaultNetworkRuleCollectionGroup", priority: 200, collections: [
        { kind: "Network", name: "Allow-Web-Out", priority: 200, action: "Allow", rules: [{ name: "app-to-web", protocols: ["Tcp"], sourceAddresses: ["10.50.0.0/16"], destinationAddresses: ["*"], destinationPorts: ["80", "443"] }] },
      ] },
      { name: "DefaultApplicationRuleCollectionGroup", priority: 300, collections: [] },
    ] }],
    natGateways: [],
  });
}

/** Gallery: a private subnet whose internet traffic leaves through a NAT gateway (natLab's first fix). */
export function natGatewayTemplate(): Topology {
  const t = natLab();
  t.natGateways = [{ id: "ng-app", name: "ng-app", publicIps: ["203.0.113.150"] }];
  t.vnets[1].subnets[0].natGatewayId = "ng-app";
  return t;
}

/**
 * Lab: "The application gateway returns 502". agw-shop (Standard_v2, public 203.0.113.60, private 10.80.0.10)
 * in its own subnet sends HTTP 80 to web01 and web02. nsg-snet-web was written for clients: it allows TCP 80
 * from snet-client, then denies the rest of the VNet. Application Gateway ends the client's connection and opens
 * a new one from an instance address in its own subnet (Learn how-application-gateway-works,
 * application-gateway-probe-overview), so both its health probes and its requests are denied: every backend is
 * unhealthy and clients get 502 Bad Gateway (Learn http-response-codes). The fix is to allow the gateway subnet.
 */
export function agwLab(): Topology {
  return assignIps({
    vnets: [{
      id: "vnet-shop", name: "vnet-shop", addressSpaces: ["10.80.0.0/16"], subnets: [
        { id: "snet-agw", name: "snet-agw", prefix: "10.80.0.0/24" },
        { id: "snet-web", name: "snet-web", prefix: "10.80.1.0/24", nsgId: "nsg-snet-web" },
        { id: "snet-client", name: "snet-client", prefix: "10.80.2.0/24" },
      ],
    }],
    peerings: [],
    nsgs: [{
      id: "nsg-snet-web", name: "nsg-snet-web", rules: [
        { name: "Allow-Clients-80", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.80.2.0/24", destination: "*", destinationPorts: "80" },
        { name: "Deny-VNet-Inbound", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "VirtualNetwork", destination: "*", destinationPorts: "*" },
      ],
    }],
    routeTables: [],
    vms: [
      { id: "vm-web01", name: "web01", os: "Linux", subnetId: "snet-web", privateIp: "10.80.1.4", listeners: [{ protocol: "Tcp", port: 80, body: "shop: served by web01" }] },
      { id: "vm-web02", name: "web02", os: "Linux", subnetId: "snet-web", privateIp: "10.80.1.5", listeners: [{ protocol: "Tcp", port: 80, body: "shop: served by web02" }] },
      { id: "vm-client01", name: "client01", os: "Linux", subnetId: "snet-client", privateIp: "10.80.2.4" },
    ],
    firewalls: [],
    firewallPolicies: [],
    appGateways: [{
      id: "agw-shop", name: "agw-shop", sku: "Standard_v2", subnetId: "snet-agw", publicIp: "203.0.113.60", privateIp: "10.80.0.10",
      listeners: [
        { name: "listener-public-80", frontend: "Public", protocol: "Http", port: 80 },
        { name: "listener-private-80", frontend: "Private", protocol: "Http", port: 80 },
      ],
      backendPools: [{ name: "pool-web", vmIds: ["vm-web01", "vm-web02"] }],
      backendSettings: [{ name: "settings-http-80", protocol: "Http", port: 80 }],
      probes: [],
      rules: [
        { name: "rule-public", priority: 100, listener: "listener-public-80", backendPool: "pool-web", backendSettings: "settings-http-80" },
        { name: "rule-private", priority: 110, listener: "listener-private-80", backendPool: "pool-web", backendSettings: "settings-http-80" },
      ],
    }],
  });
}

/** Gallery: the application gateway lab finished (the web subnet NSG allows the gateway subnet). */
export function agwHealthyTemplate(): Topology {
  const t = agwLab();
  t.nsgs[0].rules.push({ name: "Allow-AppGw-80", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.80.0.0/24", destination: "*", destinationPorts: "80" });
  return t;
}

/**
 * Lab: "The WAF lets SQL injection through". The finished application gateway lab, moved to the WAF_v2 tier with
 * a global WAF policy, waf-shop (DRS 2.2), still in Detection mode, where new policies start (Learn ag/policy-overview;
 * Learn's guidance is to tune in Detection, then switch to Prevention). Detection only logs: an injection on /product?id= reaches the backends. In Prevention the
 * bookshop's own search (/search?q=sql union select tutorial) trips rule 942100 too: a false positive, fixed with
 * an exclusion for the q argument (Learn ag/application-gateway-waf-configuration), not by disabling rules.
 */
export function wafLab(): Topology {
  const t = agwHealthyTemplate();
  const gw = t.appGateways![0];
  gw.sku = "WAF_v2";
  gw.wafPolicyId = "waf-shop";
  t.wafPolicies = [{ id: "waf-shop", name: "waf-shop", mode: "Detection", ruleSet: "DRS 2.2", customRules: [] }];
  for (const vm of t.vms) for (const l of vm.listeners ?? []) l.body = l.body?.replace("shop:", "bookshop:");
  return t;
}

/** Gallery: the WAF lab finished (Prevention, with an exclusion for the search box's q argument). */
export function wafTunedTemplate(): Topology {
  const t = wafLab();
  t.wafPolicies![0] = { ...t.wafPolicies![0], mode: "Prevention", exclusions: [{ variable: "RequestArgNames", operator: "Equals", selector: "q" }] };
  return t;
}

/**
 * Lab: "The spokes can't resolve hub or on-premises names". DNS Private Resolver dnspr-hub in vnet-hub has an
 * inbound endpoint (in-01, Dynamic = 10.0.0.4, the subnet's fifth address) and an outbound endpoint (out-01), both in
 * subnets delegated to Microsoft.Network/dnsResolvers, but nothing uses them yet. The private zone
 * internal.contoso.com (api -> 10.0.1.4) is linked to the hub only, and corp.contoso.com is answered by dc01, the
 * "on-premises" DNS server (vnet-onprem stands in for a site reached over VPN, which isn't simulated yet). app01 in
 * vnet-spoke1 uses Azure-provided DNS, which only sees zones linked to its own VNet. Fix (Learn
 * private-resolver-architecture, centralized DNS): point the spoke's DNS servers at the inbound endpoint, which
 * answers with the hub's zone links, then add a forwarding ruleset on out-01 with corp.contoso.com. -> dc01 and link
 * it to the hub ("If a ruleset is linked to the Hub, all DNS traffic sent to the inbound endpoint is processed by the
 * ruleset", Learn private-resolver-endpoints-rulesets).
 */
export function resolverLab(): Topology {
  const peerings = [...peer("vnet-hub", "hub", "vnet-spoke1", "spoke1"), ...peer("vnet-hub", "hub", "vnet-onprem", "onprem")];
  return assignIps({
    vnets: [
      { id: "vnet-hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "snet-dns-in", name: "snet-dns-in", prefix: "10.0.0.0/28", delegations: ["Microsoft.Network/dnsResolvers"] },
        { id: "snet-dns-out", name: "snet-dns-out", prefix: "10.0.0.16/28", delegations: ["Microsoft.Network/dnsResolvers"] },
        { id: "snet-hub", name: "snet-hub", prefix: "10.0.1.0/24" },
      ] },
      { id: "vnet-spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "snet-app", name: "snet-app", prefix: "10.1.1.0/24" }] },
      { id: "vnet-onprem", name: "vnet-onprem", addressSpaces: ["10.100.0.0/16"], subnets: [{ id: "snet-onprem", name: "snet-onprem", prefix: "10.100.1.0/24" }] },
    ],
    peerings,
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "vm-api01", name: "api01", os: "Linux", subnetId: "snet-hub", privateIp: "10.0.1.4", listeners: [{ protocol: "Tcp", port: 443 }] },
      { id: "vm-app01", name: "app01", os: "Linux", subnetId: "snet-app", privateIp: "10.1.1.4" },
      { id: "vm-dc01", name: "dc01", os: "Windows", subnetId: "snet-onprem", privateIp: "10.100.1.4", dnsServer: { forwarders: ["168.63.129.16"] } },
      { id: "vm-srv01", name: "srv01", os: "Linux", subnetId: "snet-onprem", privateIp: "10.100.1.20", listeners: [{ protocol: "Tcp", port: 443 }] },
    ],
    privateDnsZones: [
      { id: "pdz-internal", name: "internal.contoso.com", records: [{ name: "api", type: "A", values: ["10.0.1.4"] }], links: [{ name: "link-hub", vnetId: "vnet-hub" }] },
      // dc01's own zone: dc01 forwards to Azure DNS from vnet-onprem, so this zone is what it serves.
      { id: "pdz-corp", name: "corp.contoso.com", records: [{ name: "srv", type: "A", values: ["10.100.1.20"] }], links: [{ name: "link-onprem", vnetId: "vnet-onprem" }] },
    ],
    dnsResolvers: [{ id: "dnspr-hub", name: "dnspr-hub", vnetId: "vnet-hub",
      inboundEndpoints: [{ id: "in-01", name: "in-01", subnetId: "snet-dns-in" }],
      outboundEndpoints: [{ id: "out-01", name: "out-01", subnetId: "snet-dns-out" }] }],
    dnsForwardingRulesets: [],
  });
}

/** Gallery: resolverLab finished: spoke DNS = inbound endpoint, ruleset frs-hub forwards corp.contoso.com to dc01. */
export function resolverTemplate(): Topology {
  const t = resolverLab();
  t.vnets[1].dnsServers = ["10.0.0.4"];
  t.dnsForwardingRulesets = [{ id: "frs-hub", name: "frs-hub", outboundEndpointIds: ["out-01"],
    rules: [{ name: "corp", domainName: "corp.contoso.com.", targetDnsServers: [{ ipAddress: "10.100.1.4", port: 53 }] }],
    vnetLinks: [{ name: "link-hub", vnetId: "vnet-hub" }] }];
  return t;
}

/**
 * Route Server lab: rs-hub in vnet-hub and nva01 (AS 65001) advertising both spokes' ranges. The peer is
 * configured with the wrong ASN (65010), and the spoke peerings don't use the hub's Route Server yet (no
 * gateway transit, no "use remote gateways"), so spoke-to-spoke traffic has no route.
 */
export function routeServerLab(): Topology {
  const peerings = [...peer("vnet-hub", "hub", "vnet-spoke1", "spoke1"), ...peer("vnet-hub", "hub", "vnet-spoke2", "spoke2")].map((p) => ({ ...p, allowForwardedTraffic: true }));
  return assignIps({
    vnets: [
      { id: "vnet-hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "snet-rs", name: "RouteServerSubnet", prefix: "10.0.1.0/26" },
        { id: "snet-nva", name: "snet-nva", prefix: "10.0.2.0/24" },
      ] },
      { id: "vnet-spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "snet-spoke1-app", name: "snet-app", prefix: "10.1.1.0/24" }] },
      { id: "vnet-spoke2", name: "vnet-spoke2", addressSpaces: ["10.2.0.0/16"], subnets: [{ id: "snet-spoke2-app", name: "snet-app", prefix: "10.2.1.0/24" }] },
    ],
    peerings,
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "vm-nva01", name: "nva01", os: "Linux", subnetId: "snet-nva", privateIp: "10.0.2.4", ipForwarding: true, bgp: {
        asn: 65001,
        neighbors: [{ ip: "10.0.1.4", remoteAsn: 65515 }, { ip: "10.0.1.5", remoteAsn: 65515 }],
        networks: [{ prefix: "10.1.0.0/16" }, { prefix: "10.2.0.0/16" }],
      } },
      { id: "vm-spoke1", name: "vm-spoke1", os: "Linux", subnetId: "snet-spoke1-app", privateIp: "10.1.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm-spoke2", name: "vm-spoke2", os: "Linux", subnetId: "snet-spoke2-app", privateIp: "10.2.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    routeServers: [{ id: "rs-hub", name: "rs-hub", subnetId: "snet-rs", publicIp: "203.0.113.200", peers: [{ name: "nva01", peerIp: "10.0.2.4", peerAsn: 65010 }] }],
  });
}

/** Gallery: routeServerLab finished: the peer uses AS 65001, hub links allow gateway transit, spoke links use the remote Route Server. */
export function routeServerTemplate(): Topology {
  const t = routeServerLab();
  t.routeServers![0].peers[0].peerAsn = 65001;
  for (const p of t.peerings) {
    if (p.localVnetId === "vnet-hub") p.allowGatewayTransit = true;
    else p.useRemoteGateways = true;
  }
  return t;
}

/**
 * VPN gateway lab: a site-to-site VPN between vnet-hub (vgw-hub) and a branch office. PacketWalk has no
 * real on-premises devices, so the branch is vnet-branch with its own VPN gateway (vgw-branch): the
 * branch's VPN device. The tunnel is up (same pre-shared key both ways), but the branch's lgw-azure only
 * lists 10.0.0.0/16, and the spoke peering doesn't use the hub's gateway, so branch01 reaches vm-hub01
 * but not vm-spoke1.
 */
export function vpnLab(): Topology {
  return assignIps({
    vnets: [
      { id: "vnet-hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "snet-hub-gw", name: "GatewaySubnet", prefix: "10.0.255.0/27" },
        { id: "snet-hub-app", name: "snet-app", prefix: "10.0.1.0/24" },
      ] },
      { id: "vnet-spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "snet-spoke1-app", name: "snet-app", prefix: "10.1.1.0/24" }] },
      { id: "vnet-branch", name: "vnet-branch", addressSpaces: ["192.168.0.0/16"], subnets: [
        { id: "snet-branch-gw", name: "GatewaySubnet", prefix: "192.168.255.0/27" },
        { id: "snet-branch-servers", name: "snet-servers", prefix: "192.168.1.0/24" },
      ] },
    ],
    peerings: peer("vnet-hub", "hub", "vnet-spoke1", "spoke1"),
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "vm-hub01", name: "vm-hub01", os: "Linux", subnetId: "snet-hub-app", privateIp: "10.0.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm-spoke1", name: "vm-spoke1", os: "Linux", subnetId: "snet-spoke1-app", privateIp: "10.1.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm-branch01", name: "branch01", os: "Linux", subnetId: "snet-branch-servers", privateIp: "192.168.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    vpnGateways: [
      { id: "vgw-hub", name: "vgw-hub", vnetId: "vnet-hub", sku: "VpnGw1AZ", publicIps: ["203.0.113.220"] },
      { id: "vgw-branch", name: "vgw-branch", vnetId: "vnet-branch", sku: "VpnGw1AZ", publicIps: ["203.0.113.221"] },
    ],
    localNetworkGateways: [
      { id: "lgw-branch", name: "lgw-branch", gatewayIp: "203.0.113.221", addressPrefixes: ["192.168.0.0/16"] },
      { id: "lgw-azure", name: "lgw-azure", gatewayIp: "203.0.113.220", addressPrefixes: ["10.0.0.0/16"] },
    ],
    vpnConnections: [
      { id: "cn-hub-to-branch", name: "cn-hub-to-branch", vpnGatewayId: "vgw-hub", localNetworkGatewayId: "lgw-branch", sharedKey: "PacketWalk123" },
      { id: "cn-branch-to-hub", name: "cn-branch-to-hub", vpnGatewayId: "vgw-branch", localNetworkGatewayId: "lgw-azure", sharedKey: "PacketWalk123" },
    ],
  });
}

/**
 * Gallery: vpnLab finished with BGP instead of static prefixes: vgw-hub AS 65010 and vgw-branch AS 65020,
 * each local network gateway names the other side's ASN and BGP peer IP (the last usable GatewaySubnet
 * address), and the spoke uses the hub's gateway, so the branch learns 10.1.0.0/16 without anyone listing it.
 */
export function vpnTemplate(): Topology {
  const t = vpnLab();
  for (const p of t.peerings) {
    if (p.localVnetId === "vnet-hub") p.allowGatewayTransit = true;
    else p.useRemoteGateways = true;
  }
  const [hub, branch] = t.vpnGateways!;
  Object.assign(hub, { enableBgp: true, asn: 65010 });
  Object.assign(branch, { enableBgp: true, asn: 65020 });
  t.localNetworkGateways = [
    { id: "lgw-branch", name: "lgw-branch", gatewayIp: "203.0.113.221", addressPrefixes: [], bgp: { asn: 65020, peerIp: "192.168.255.30" } },
    { id: "lgw-azure", name: "lgw-azure", gatewayIp: "203.0.113.220", addressPrefixes: [], bgp: { asn: 65010, peerIp: "10.0.255.30" } },
  ];
  for (const c of t.vpnConnections!) c.enableBgp = true;
  return t;
}

/**
 * Route Server + VPN gateway lab (branch-to-branch): vnet-hub has rs-hub, nva01 (an SD-WAN appliance, AS 65001,
 * advertising 10.200.0.0/16) and vgw-hub (AS 65515, BGP on, active-standby). vnet-sdwan stands in for the
 * SD-WAN site behind nva01 (rt-gateway and rt-site send traffic through nva01 both ways; the peering stands in
 * for the overlay). vnet-branch (vgw-branch, AS 65020) is a branch office over BGP. Branch-to-branch is off and
 * vgw-hub isn't active-active, so the branch never learns the SD-WAN site's prefix.
 */
export function branchToBranchLab(): Topology {
  return assignIps({
    vnets: [
      { id: "vnet-hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "snet-hub-gw", name: "GatewaySubnet", prefix: "10.0.255.0/27", routeTableId: "rt-gateway" },
        { id: "snet-rs", name: "RouteServerSubnet", prefix: "10.0.1.0/26" },
        { id: "snet-nva", name: "snet-nva", prefix: "10.0.2.0/24" },
      ] },
      { id: "vnet-sdwan", name: "vnet-sdwan", addressSpaces: ["10.200.0.0/16"], subnets: [{ id: "snet-site", name: "snet-site", prefix: "10.200.1.0/24", routeTableId: "rt-site" }] },
      { id: "vnet-branch", name: "vnet-branch", addressSpaces: ["192.168.0.0/16"], subnets: [
        { id: "snet-branch-gw", name: "GatewaySubnet", prefix: "192.168.255.0/27" },
        { id: "snet-branch-servers", name: "snet-servers", prefix: "192.168.1.0/24" },
      ] },
    ],
    peerings: peer("vnet-hub", "hub", "vnet-sdwan", "sdwan").map((p) => ({ ...p, allowForwardedTraffic: true })),
    nsgs: [],
    routeTables: [
      { id: "rt-gateway", name: "rt-gateway", routes: [{ name: "sdwan-via-nva01", prefix: "10.200.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.2.4" }] },
      { id: "rt-site", name: "rt-site", routes: [{ name: "branch-via-nva01", prefix: "192.168.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.2.4" }] },
    ],
    vms: [
      { id: "vm-nva01", name: "nva01", os: "Linux", subnetId: "snet-nva", privateIp: "10.0.2.4", ipForwarding: true, bgp: {
        asn: 65001,
        neighbors: [{ ip: "10.0.1.4", remoteAsn: 65515 }, { ip: "10.0.1.5", remoteAsn: 65515 }],
        networks: [{ prefix: "10.200.0.0/16" }],
      } },
      { id: "vm-site01", name: "site01", os: "Linux", subnetId: "snet-site", privateIp: "10.200.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm-branch01", name: "branch01", os: "Linux", subnetId: "snet-branch-servers", privateIp: "192.168.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    routeServers: [{ id: "rs-hub", name: "rs-hub", subnetId: "snet-rs", publicIp: "203.0.113.200", peers: [{ name: "nva01", peerIp: "10.0.2.4", peerAsn: 65001 }] }],
    vpnGateways: [
      { id: "vgw-hub", name: "vgw-hub", vnetId: "vnet-hub", sku: "VpnGw1AZ", enableBgp: true, publicIps: ["203.0.113.220"] },
      { id: "vgw-branch", name: "vgw-branch", vnetId: "vnet-branch", sku: "VpnGw1AZ", enableBgp: true, asn: 65020, publicIps: ["203.0.113.221"] },
    ],
    localNetworkGateways: [
      { id: "lgw-branch", name: "lgw-branch", gatewayIp: "203.0.113.221", addressPrefixes: [], bgp: { asn: 65020, peerIp: "192.168.255.30" } },
      { id: "lgw-azure", name: "lgw-azure", gatewayIp: "203.0.113.220", addressPrefixes: [], bgp: { asn: 65515, peerIp: "10.0.255.30" } },
    ],
    vpnConnections: [
      { id: "cn-hub-to-branch", name: "cn-hub-to-branch", vpnGatewayId: "vgw-hub", localNetworkGatewayId: "lgw-branch", sharedKey: "PacketWalk123", enableBgp: true },
      { id: "cn-branch-to-hub", name: "cn-branch-to-hub", vpnGatewayId: "vgw-branch", localNetworkGatewayId: "lgw-azure", sharedKey: "PacketWalk123", enableBgp: true },
    ],
  });
}

/** Gallery: branchToBranchLab finished: branch-to-branch on, vgw-hub active-active (203.0.113.220/.222), lgw-azure peers with 10.0.255.4. */
export function branchToBranchTemplate(): Topology {
  const t = branchToBranchLab();
  t.routeServers![0].branchToBranch = true;
  Object.assign(t.vpnGateways![0], { activeActive: true, publicIps: ["203.0.113.220", "203.0.113.222"] });
  t.localNetworkGateways![1].bgp = { asn: 65515, peerIp: "10.0.255.4" };
  return t;
}

/**
 * ExpressRoute lab: vnet-hub has ergw-hub (ErGw1AZ) and vm-hub01; vnet-spoke1 (vm-spoke1) is peered with the hub
 * without gateway transit. vnet-onprem stands in for the office: ce01 is the customer edge router (IP forwarding, BGP AS
 * 65020, neighbors 172.16.0.2 and 172.16.0.6 = the MSEE addresses of 172.16.0.0/30 and 172.16.0.4/30, remote AS 12076,
 * advertising 192.168.0.0/16) and rt-onprem sends 10.0.0.0/8 from snet-servers to ce01. Circuit er-london exists and
 * ergw-hub is already connected to it, but the provider hasn't provisioned it and there's no private peering.
 */
export function erLab(): Topology {
  return assignIps({
    vnets: [
      { id: "vnet-hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "snet-hub-gw", name: "GatewaySubnet", prefix: "10.0.255.0/27" },
        { id: "snet-hub-app", name: "snet-app", prefix: "10.0.1.0/24" },
      ] },
      { id: "vnet-spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "snet-spoke1-app", name: "snet-app", prefix: "10.1.1.0/24" }] },
      { id: "vnet-onprem", name: "vnet-onprem", addressSpaces: ["192.168.0.0/16"], subnets: [
        { id: "snet-onprem-edge", name: "snet-edge", prefix: "192.168.0.0/24" },
        { id: "snet-onprem-servers", name: "snet-servers", prefix: "192.168.1.0/24", routeTableId: "rt-onprem" },
      ] },
    ],
    peerings: peer("vnet-hub", "hub", "vnet-spoke1", "spoke1"),
    nsgs: [],
    routeTables: [{ id: "rt-onprem", name: "rt-onprem", routes: [{ name: "to-azure", prefix: "10.0.0.0/8", nextHopType: "VirtualAppliance", nextHopIp: "192.168.0.4" }] }],
    vms: [
      { id: "vm-hub01", name: "vm-hub01", os: "Linux", subnetId: "snet-hub-app", privateIp: "10.0.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm-spoke1", name: "vm-spoke1", os: "Linux", subnetId: "snet-spoke1-app", privateIp: "10.1.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm-ce01", name: "ce01", os: "Linux", subnetId: "snet-onprem-edge", privateIp: "192.168.0.4", ipForwarding: true,
        bgp: { asn: 65020, neighbors: [{ ip: "172.16.0.2", remoteAsn: 12076 }, { ip: "172.16.0.6", remoteAsn: 12076 }], networks: [{ prefix: "192.168.0.0/16" }] } },
      { id: "vm-srv01", name: "srv01", os: "Linux", subnetId: "snet-onprem-servers", privateIp: "192.168.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    erCircuits: [{
      id: "er-london", name: "er-london", serviceProvider: "Simulated Carrier", peeringLocation: "London", bandwidthMbps: 1000, tier: "Standard", family: "MeteredData",
      serviceKey: "6f1c2a9e-4b7d-4e2a-9c51-8d3e0b7a1f24", providerState: "NotProvisioned",
    }],
    erGateways: [{ id: "ergw-hub", name: "ergw-hub", vnetId: "vnet-hub", sku: "ErGw1AZ" }],
    erConnections: [{ id: "cn-hub-er-london", name: "cn-hub-er-london", erGatewayId: "ergw-hub", circuitId: "er-london" }],
  });
}

/** Gallery: erLab finished: er-london provisioned with private peering (AS 65020, VLAN 100), and vnet-spoke1 uses ergw-hub. */
export function erTemplate(): Topology {
  const t = erLab();
  const c = t.erCircuits![0];
  c.providerState = "Provisioned";
  c.privatePeering = { peerAsn: 65020, primaryPrefix: "172.16.0.0/30", secondaryPrefix: "172.16.0.4/30", vlanId: 100 };
  for (const p of t.peerings) {
    if (p.localVnetId === "vnet-hub") p.allowGatewayTransit = true;
    else p.useRemoteGateways = true;
  }
  return t;
}

/**
 * Lab "Front Door says 504": afd-shop's endpoint shop sends everything (/*) to origin group og-web, whose only origin is the
 * public load balancer lb-web (203.0.113.100, HTTP 80 to web01/web02). nsg-snet-web lets only the office (198.51.100.0/24)
 * in on 80, so the shop works when the office browses the load balancer directly, but Front Door's probes and requests come
 * from the AzureFrontDoor.Backend service tag (Learn frontdoor/origin-security) and hit DenyAllInBound: every probe fails,
 * Front Door round-robins across the unhealthy origin anyway (Learn health-probes) and the request times out: 504 (Learn
 * troubleshoot-issues). The fix is an inbound allow for AzureFrontDoor.Backend, then closing the direct path so only Front
 * Door reaches the origin.
 */
export function frontDoorLab(): Topology {
  return assignIps({
    vnets: [{
      id: "vnet-web", name: "vnet-web", addressSpaces: ["10.70.0.0/16"], subnets: [
        { id: "snet-web", name: "snet-web", prefix: "10.70.1.0/24", nsgId: "nsg-snet-web" },
      ],
    }],
    peerings: [],
    nsgs: [{
      id: "nsg-snet-web", name: "nsg-snet-web", rules: [
        { name: "Allow-Office-80", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "198.51.100.0/24", destination: "*", destinationPorts: "80" },
      ],
    }],
    routeTables: [],
    vms: [
      { id: "vm-web01", name: "web01", os: "Linux", subnetId: "snet-web", privateIp: "10.70.1.4", listeners: [{ protocol: "Tcp", port: 80, body: "shop: served by web01" }] },
      { id: "vm-web02", name: "web02", os: "Linux", subnetId: "snet-web", privateIp: "10.70.1.5", listeners: [{ protocol: "Tcp", port: 80, body: "shop: served by web02" }] },
    ],
    firewalls: [],
    firewallPolicies: [],
    loadBalancers: [{
      id: "lb-web", name: "lb-web",
      frontends: [{ name: "fe-web", publicIp: "203.0.113.100" }],
      backendPools: [{ name: "pool-web", vmIds: ["vm-web01", "vm-web02"] }],
      probes: [{ name: "probe-http", protocol: "Http", port: 80, requestPath: "/" }],
      rules: [{ name: "rule-http", frontend: "fe-web", backendPool: "pool-web", probe: "probe-http", protocol: "Tcp", frontendPort: 80, backendPort: 80 }],
    }],
    frontDoors: [{
      id: "afd-shop", name: "afd-shop", sku: "Standard_AzureFrontDoor",
      endpoints: [{ name: "shop" }],
      originGroups: [{ name: "og-web", probe: { path: "/", protocol: "Http", method: "HEAD", intervalSeconds: 30 }, origins: [{ name: "lb-web", hostName: "203.0.113.100" }] }],
      routes: [{ name: "route-web", endpoint: "shop", originGroup: "og-web", patterns: ["/*"], protocols: ["Http", "Https"], forwardingProtocol: "HttpOnly" }],
    }],
  });
}

/** Gallery: frontDoorLab finished: nsg-snet-web lets only AzureFrontDoor.Backend in on 80, so the origin is reachable through Front Door only. */
export function frontDoorTemplate(): Topology {
  const t = frontDoorLab();
  t.nsgs[0].rules = [{ name: "Allow-FrontDoor-80", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "AzureFrontDoor.Backend", destination: "*", destinationPorts: "80" }];
  return t;
}

// ---- Governance: the Azure landing zone starter ----

/** Subscriptions in the landing zone starter. The lab subscription is the Connectivity subscription. */
export const LZ_SUBS = {
  connectivity: LAB_SUBSCRIPTION_ID,
  identity: "1d3c5b7a-2e4f-4a6b-8c0d-1e2f3a4b5c6d",
  management: "2e4d6c8b-3f5a-4b7c-9d1e-2f3a4b5c6d7e",
  corp: "3f5e7d9c-4a6b-4c8d-ae2f-3a4b5c6d7e8f",
  online: "4a6f8e0d-5b7c-4d9e-bf3a-4b5c6d7e8f90",
  sandbox: "5b7a9f1e-6c8d-4eaf-8a4b-5c6d7e8f9a01",
} as const;

/**
 * Gallery "Azure landing zone starter": the Azure landing zones management group hierarchy (Learn
 * cloud-adoption-framework/ready/landing-zone/design-area/resource-org-management-groups: an intermediate
 * root, Platform with Connectivity, Identity and Management, Landing zones with Corp and Online, plus Sandbox
 * and Decommissioned), one subscription per platform area and application landing zone, and the policy
 * assignments PacketWalk can evaluate from the Azure landing zones library archetypes
 * (github.com/Azure/Azure-Landing-Zones-Library, platform/alz/archetype_definitions):
 * - landing_zones: Deny-Subnet-Without-Nsg (the other 50-odd assignments aren't simulated);
 * - identity: Deny-Public-IP (Not allowed resource types: Microsoft.Network/publicIPAddresses) and
 *   Deny-Subnet-Without-Nsg;
 * - corp: Deny-HybridNetworking (Not allowed resource types: ExpressRoute, Virtual WAN, VPN and virtual
 *   network gateways), so Corp workloads reach on-premises through the hub;
 * - online and connectivity: nothing PacketWalk evaluates (connectivity's Enable-DDoS-VNET isn't simulated);
 * - sandbox: Enforce-ALZ-Sandbox, an initiative (Not allowed resource types with the same hybrid networking
 *   list, and Deny-VNET-Peer-Cross-Sub), so sandbox subscriptions can't connect to on-premises or other
 *   subscriptions.
 * Networking: the hub (Connectivity, rg-packetwalk) holds afw-hub; the Identity and Corp spokes are peered to it
 * across subscriptions and default-route through the firewall, which allows ICMP, SSH, DNS and LDAP from Corp
 * to Identity. The Online landing zone isn't peered: web01 is published by a public load balancer.
 */
export function landingZoneTemplate(): Topology {
  const at = (sub: string, rg: string) => ({ subscriptionId: sub, resourceGroup: rg });
  const idn = at(LZ_SUBS.identity, "rg-identity-network");
  const corp = at(LZ_SUBS.corp, "rg-corp-app1-network");
  const online = at(LZ_SUBS.online, "rg-online-app1");
  const spoke = (p: PeeringLink) => (p.localVnetId === "vnet-hub" ? p : { ...p, allowForwardedTraffic: true });
  const t = assignIps({
    vnets: [
      { id: "vnet-hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "snet-hub-afw", name: "AzureFirewallSubnet", prefix: "10.0.1.0/26" }] },
      { id: "vnet-identity", name: "vnet-identity", addressSpaces: ["10.10.0.0/16"], ...idn, subnets: [{ id: "snet-identity-dc", name: "snet-dc", prefix: "10.10.1.0/24", nsgId: "nsg-snet-dc", routeTableId: "rt-identity" }] },
      { id: "vnet-corp-app1", name: "vnet-corp-app1", addressSpaces: ["10.20.0.0/16"], ...corp, subnets: [{ id: "snet-corp-app", name: "snet-app", prefix: "10.20.1.0/24", nsgId: "nsg-snet-app", routeTableId: "rt-corp-app1" }] },
      { id: "vnet-online-app1", name: "vnet-online-app1", addressSpaces: ["10.30.0.0/16"], ...online, subnets: [{ id: "snet-online-web", name: "snet-web", prefix: "10.30.1.0/24", nsgId: "nsg-snet-web" }] },
    ],
    peerings: [...peer("vnet-hub", "hub", "vnet-identity", "identity"), ...peer("vnet-hub", "hub", "vnet-corp-app1", "corp-app1")].map(spoke),
    nsgs: [
      { id: "nsg-snet-dc", name: "nsg-snet-dc", ...idn, rules: [] },
      { id: "nsg-snet-app", name: "nsg-snet-app", ...corp, rules: [] },
      { id: "nsg-snet-web", name: "nsg-snet-web", ...online, rules: [
        { name: "Allow-HTTP-Internet", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "Internet", destination: "*", destinationPorts: "80" },
      ] },
    ],
    routeTables: [{ ...spokeDefaultRoute("rt-identity", "10.0.1.4"), ...idn }, { ...spokeDefaultRoute("rt-corp-app1", "10.0.1.4"), ...corp }],
    vms: [
      { id: "vm-dc01", name: "dc01", os: "Linux", subnetId: "snet-identity-dc", privateIp: "10.10.1.4", ...idn, listeners: [{ protocol: "Tcp", port: 22 }, { protocol: "Tcp", port: 389 }, { protocol: "Udp", port: 53 }] },
      { id: "vm-app01", name: "app01", os: "Linux", subnetId: "snet-corp-app", privateIp: "10.20.1.4", ...corp, listeners: [{ protocol: "Tcp", port: 22 }, { protocol: "Tcp", port: 443 }] },
      { id: "vm-web01", name: "web01", os: "Linux", subnetId: "snet-online-web", privateIp: "10.30.1.4", ...online, listeners: [{ protocol: "Tcp", port: 80, body: "online app1: served by web01" }] },
    ],
    firewalls: [{ id: "afw-hub", name: "afw-hub", subnetId: "snet-hub-afw", publicIp: "203.0.113.20", policyId: "afwp-hub" }],
    firewallPolicies: [{
      id: "afwp-hub", name: "afwp-hub",
      ruleCollectionGroups: defaultGroups().map((g) => (g.name !== "DefaultNetworkRuleCollectionGroup" ? g : {
        ...g, collections: [{
          kind: "Network" as const, name: "Allow-Corp-To-Identity", priority: 200, action: "Allow" as const, rules: [
            { name: "icmp", protocols: ["Icmp" as const], sourceAddresses: ["10.20.0.0/16"], destinationAddresses: ["10.10.0.0/16"], destinationPorts: ["*"] },
            { name: "ssh-ldap", protocols: ["Tcp" as const], sourceAddresses: ["10.20.0.0/16"], destinationAddresses: ["10.10.0.0/16"], destinationPorts: ["22", "389"] },
            { name: "dns", protocols: ["Udp" as const, "Tcp" as const], sourceAddresses: ["10.20.0.0/16"], destinationAddresses: ["10.10.0.0/16"], destinationPorts: ["53"] },
          ],
        }],
      })),
    }],
    loadBalancers: [{
      id: "lb-online-app1", name: "lb-online-app1", ...online,
      frontends: [{ name: "fe-public", publicIp: "203.0.113.100" }],
      backendPools: [{ name: "pool-web", vmIds: ["vm-web01"] }],
      probes: [{ name: "probe-http", protocol: "Http", port: 80, requestPath: "/" }],
      rules: [{ name: "rule-http", frontend: "fe-public", backendPool: "pool-web", probe: "probe-http", protocol: "Tcp", frontendPort: 80, backendPort: 80 }],
    }],
  });
  const mg = (id: string, displayName: string, parentId?: string) => ({ id, displayName, ...(parentId ? { parentId } : {}) });
  const assignment = (id: string, displayName: string, definitionId: string, scopeMg: string, parameters: PolicyParameters, description: string): PolicyAssignment =>
    ({ id, displayName, description, definitionId, scope: mgScope(scopeMg), parameters });
  const NOT_ALLOWED_TYPES = "6c112d4e-5bc7-47ae-a041-ea2d9dccd749";
  const subnetsNeedNsg = (scopeMg: string) => assignment("Deny-Subnet-Without-Nsg", "Subnets should have a Network Security Group", "Deny-Subnet-Without-Nsg", scopeMg, {},
    "This policy denies the creation of a subnet without a Network Security Group to protect traffic across subnets.");
  t.governance = {
    managementGroups: [
      mg("alz", "Azure Landing Zones"),
      mg("platform", "Platform", "alz"),
      mg("connectivity", "Connectivity", "platform"),
      mg("identity", "Identity", "platform"),
      mg("management", "Management", "platform"),
      mg("landingzones", "Landing zones", "alz"),
      mg("corp", "Corp", "landingzones"),
      mg("online", "Online", "landingzones"),
      mg("sandbox", "Sandbox", "alz"),
      mg("decommissioned", "Decommissioned", "alz"),
    ],
    subscriptions: [
      { id: LZ_SUBS.connectivity, name: "sub-connectivity", parentId: "connectivity" },
      { id: LZ_SUBS.identity, name: "sub-identity", parentId: "identity" },
      { id: LZ_SUBS.management, name: "sub-management", parentId: "management" },
      { id: LZ_SUBS.corp, name: "sub-corp-app1", parentId: "corp" },
      { id: LZ_SUBS.online, name: "sub-online-app1", parentId: "online" },
      { id: LZ_SUBS.sandbox, name: "sub-sandbox-01", parentId: "sandbox" },
    ],
    resourceGroups: [
      { subscriptionId: LZ_SUBS.connectivity, name: "rg-packetwalk" },
      { subscriptionId: LZ_SUBS.identity, name: "rg-identity-network" },
      { subscriptionId: LZ_SUBS.management, name: "rg-management" },
      { subscriptionId: LZ_SUBS.corp, name: "rg-corp-app1-network" },
      { subscriptionId: LZ_SUBS.online, name: "rg-online-app1" },
      { subscriptionId: LZ_SUBS.sandbox, name: "rg-sandbox" },
    ],
    policyAssignments: [
      subnetsNeedNsg("landingzones"),
      subnetsNeedNsg("identity"),
      assignment("Deny-Public-IP", "Deny the creation of public IP", NOT_ALLOWED_TYPES, "identity",
        { effect: "Deny", listOfResourceTypesNotAllowed: ["Microsoft.Network/publicIPAddresses"] },
        "This policy denies creation of Public IPs under the assigned scope."),
      assignment("Deny-HybridNetworking", "Deny the deployment of vWAN/ER/VPN gateway resources", NOT_ALLOWED_TYPES, "corp",
        { effect: "Deny", listOfResourceTypesNotAllowed: ["microsoft.network/expressroutecircuits", "microsoft.network/expressroutegateways", "microsoft.network/expressrouteports", "microsoft.network/virtualwans", "microsoft.network/virtualhubs", "microsoft.network/vpngateways", "microsoft.network/p2svpngateways", "microsoft.network/vpnsites", "microsoft.network/virtualnetworkgateways"] },
        "Denies deployment of vWAN/ER/VPN gateway resources in the Corp landing zone."),
      assignment("Enforce-ALZ-Sandbox", "Enforce ALZ Sandbox Guardrails", "Enforce-ALZ-Sandbox", "sandbox",
        { listOfResourceTypesNotAllowed: [...ALZ_SANDBOX_NOT_ALLOWED] },
        "This initiative will help enforce and govern subscriptions that are placed within the Sandbox Management Group. See https://aka.ms/alz/policies for more information."),
    ],
  };
  // The platform team owns the whole Azure Landing Zones tree (Learn landing-zone design-area identity-access:
  // RBAC assigned at management groups is inherited by every subscription below). Lab Admin is Owner and Riley
  // Reader at the intermediate root instead of the lab subscription, so they reach every landing zone.
  const d = defaultDirectory();
  d.roleAssignments = d.roleAssignments.map((r) => (r.id === "ra-admin-owner" || r.id === "ra-riley" ? { ...r, scope: mgScope("alz") } : r));
  t.directory = d;
  return t;
}

/**
 * Lab "Build a spoke in the Corp landing zone": landingZoneTemplate with the Corp subscription empty (only its
 * resource group rg-corp-app1-network): no vnet-corp-app1, NSG, route table, app01 or hub peerings. afw-hub's
 * policy already allows 10.20.0.0/16 to reach Identity, so the learner builds the spoke the platform team planned.
 */
export function landingZoneLab(): Topology {
  const t = landingZoneTemplate();
  const corpIds = new Set(["vnet-corp-app1", "nsg-snet-app", "rt-corp-app1", "vm-app01"]);
  t.vnets = t.vnets.filter((v) => !corpIds.has(v.id));
  t.nsgs = t.nsgs.filter((n) => !corpIds.has(n.id));
  t.routeTables = t.routeTables.filter((r) => !corpIds.has(r.id));
  t.vms = t.vms.filter((v) => !corpIds.has(v.id));
  t.peerings = t.peerings.filter((p) => !corpIds.has(p.localVnetId) && !corpIds.has(p.remoteVnetId));
  return t;
}
