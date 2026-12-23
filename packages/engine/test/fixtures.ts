import { assignIps, type LoadBalancer, type PeeringLink, type Topology } from "../src/index";

export function peer(a: string, b: string, opts: Partial<PeeringLink> = {}): PeeringLink[] {
  return [
    { id: `${a}-${b}`, name: `${a}-to-${b}`, localVnetId: a, remoteVnetId: b, ...opts },
    { id: `${b}-${a}`, name: `${b}-to-${a}`, localVnetId: b, remoteVnetId: a, ...opts },
  ];
}

/** Hub with an NVA, two spokes, peered hub-to-spoke only. No route tables yet. */
export function hubAndSpoke(): Topology {
  return assignIps({
    vnets: [
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "hub-nva", name: "snet-nva", prefix: "10.0.1.0/24" }] },
      { id: "spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "s1-app", name: "snet-app", prefix: "10.1.1.0/24" }] },
      { id: "spoke2", name: "vnet-spoke2", addressSpaces: ["10.2.0.0/16"], subnets: [{ id: "s2-app", name: "snet-app", prefix: "10.2.1.0/24" }] },
    ],
    peerings: [...peer("hub", "spoke1"), ...peer("hub", "spoke2")],
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "nva", name: "nva01", subnetId: "hub-nva", ipForwarding: true },
      { id: "web", name: "web01", subnetId: "s1-app", listeners: [{ protocol: "Tcp", port: 80 }] },
      { id: "app", name: "app02", subnetId: "s2-app", listeners: [{ protocol: "Tcp", port: 443 }] },
    ],
  });
}

/** Adds UDRs so each spoke reaches the other through the hub NVA, and allows forwarded traffic. */
export function withSpokeRouting(t: Topology): Topology {
  return {
    ...t,
    peerings: [...peer("hub", "spoke1", { allowForwardedTraffic: true }), ...peer("hub", "spoke2", { allowForwardedTraffic: true })],
    routeTables: [
      { id: "rt1", name: "rt-spoke1", routes: [{ name: "to-spoke2", prefix: "10.2.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
      { id: "rt2", name: "rt-spoke2", routes: [{ name: "to-spoke1", prefix: "10.1.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
    ],
    vnets: t.vnets.map((v) => ({
      ...v,
      subnets: v.subnets.map((s) => (s.id === "s1-app" ? { ...s, routeTableId: "rt1" } : s.id === "s2-app" ? { ...s, routeTableId: "rt2" } : s)),
    })),
  };
}

/** A bit of everything: NSGs on subnet and NIC, UDRs, a firewall with DNAT/network/app rules, DNS, a private endpoint. */
export function rich(): Topology {
  const t = withSpokeRouting(hubAndSpoke());
  t.nsgs.push({ id: "n1", name: "nsg-app", rules: [
    { name: "allow-web", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.1.0.0/16", destination: "*", destinationPorts: "80,443" },
    { name: "deny-rest", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "10.0.0.0/8,192.168.0.0/16", destination: "VirtualNetwork", destinationPorts: "*", sourcePorts: "1024-65535" },
    { name: "dns-out", priority: 200, direction: "Outbound", access: "Allow", protocol: "Udp", source: "*", destination: "AzurePlatformDNS", destinationPorts: "53" },
  ] });
  t.vnets[2].subnets[0].nsgId = "n1";
  t.vms[2].nicNsgId = "n1";
  t.vms[1].nicDnsServers = ["10.0.1.4"];
  t.vms[1].os = "Windows";
  t.vnets[1].dnsServers = ["10.0.1.4", "168.63.129.16"];
  t.vnets[0].subnets.push({ id: "afw", name: "AzureFirewallSubnet", prefix: "10.0.250.0/26" }, { id: "pe", name: "snet-pe", prefix: "10.0.2.0/24", privateEndpointNetworkPolicies: "Enabled", defaultOutboundAccess: false });
  t.routeTables[0].disableBgpRoutePropagation = true;
  t.routeTables[0].routes.push({ name: "blackhole", prefix: "192.168.0.0/16", nextHopType: "None" });
  t.peerings[0].allowVirtualNetworkAccess = false;
  t.firewallPolicies = [{ id: "p", name: "afwp-hub", dnsSettings: { enableProxy: true, servers: ["10.0.1.4"] }, ruleCollectionGroups: [
    { name: "DefaultNetworkRuleCollectionGroup", priority: 200, collections: [
      { kind: "Network", name: "net", priority: 100, action: "Allow", rules: [
        { name: "icmp", protocols: ["Icmp"], sourceAddresses: ["10.1.0.0/16"], destinationAddresses: ["10.2.0.0/16"], destinationPorts: ["*"] },
        { name: "sftp", protocols: ["Tcp"], sourceAddresses: ["*"], destinationAddresses: [], destinationFqdns: ["sftp.files.packetwalk.lab"], destinationPorts: ["22"] },
      ] },
    ] },
    { name: "DefaultDnatRuleCollectionGroup", priority: 100, collections: [
      { kind: "Dnat", name: "dnat", priority: 100, rules: [{ name: "rdp", sourceAddresses: ["*"], protocols: ["Tcp"], destinationAddress: "203.0.113.10", destinationPort: 3389, translatedAddress: "10.1.1.4", translatedPort: 3389 }] },
    ] },
    { name: "DefaultApplicationRuleCollectionGroup", priority: 300, collections: [
      { kind: "Application", name: "web", priority: 100, action: "Deny", rules: [{ name: "bad", sourceAddresses: ["*"], protocols: [{ type: "Https", port: 443 }, { type: "Http", port: 80 }], targetFqdns: ["*.example.com"] }] },
    ] },
  ] }];
  t.firewalls = [{ id: "f", name: "afw-hub", subnetId: "afw", publicIp: "203.0.113.10", policyId: "p" }];
  t.storageAccounts = [{ id: "st", name: "stpacketwalk", publicNetworkAccess: "Disabled" }, { id: "st2", name: "stopen" }];
  t.privateDnsZones = [
    { id: "z", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "hub", vnetId: "hub", resolutionPolicy: "NxDomainRedirect" }] },
    { id: "z2", name: "packetwalk.lab", records: [{ name: "sftp.files", type: "A", values: ["10.2.1.5", "10.2.1.6"], ttl: 300 }, { name: "www", type: "CNAME", values: ["web01.packetwalk.lab"] }, { name: "*", type: "A", values: ["10.0.1.4"] }, { name: "@", type: "A", values: ["10.0.1.5"] }],
      links: [{ name: "spoke1", vnetId: "spoke1", registrationEnabled: true }] },
  ];
  t.privateEndpoints = [{ id: "pe1", name: "pe-stpacketwalk-blob", subnetId: "pe", privateIp: "10.0.2.4", storageAccountId: "st", subresource: "blob", privateDnsZoneIds: ["z"] }];
  return t;
}

/**
 * vnet-app with two web servers behind an internal load balancer (frontend 10.70.2.10, TCP 80 ->
 * 8080, TCP probe on 8080), a client in another subnet and a peered client VNet.
 */
export function lbLab(lbPatch: Partial<LoadBalancer> = {}): Topology {
  const lb: LoadBalancer = {
    id: "lb", name: "lb-web",
    frontends: [{ name: "fe-web", subnetId: "snet-lb", privateIp: "10.70.2.10" }],
    backendPools: [{ name: "pool-web", vmIds: ["web1", "web2"] }],
    probes: [{ name: "probe-8080", protocol: "Tcp", port: 8080 }],
    rules: [{ name: "rule-http", frontend: "fe-web", backendPool: "pool-web", probe: "probe-8080", protocol: "Tcp", frontendPort: 80, backendPort: 8080 }],
    ...lbPatch,
  };
  return assignIps({
    vnets: [
      { id: "app", name: "vnet-app", addressSpaces: ["10.70.0.0/16"], subnets: [
        { id: "snet-web", name: "snet-web", prefix: "10.70.1.0/24", nsgId: "nsg-web" },
        { id: "snet-lb", name: "snet-lb", prefix: "10.70.2.0/24" },
        { id: "snet-client", name: "snet-client", prefix: "10.70.3.0/24" },
      ] },
      { id: "other", name: "vnet-other", addressSpaces: ["10.80.0.0/16"], subnets: [{ id: "snet-o", name: "snet-o", prefix: "10.80.1.0/24" }] },
    ],
    peerings: peer("app", "other"),
    nsgs: [{ id: "nsg-web", name: "nsg-web", rules: [] }],
    routeTables: [],
    vms: [
      { id: "web1", name: "web1", os: "Linux", subnetId: "snet-web", privateIp: "10.70.1.4", listeners: [{ protocol: "Tcp", port: 8080 }] },
      { id: "web2", name: "web2", os: "Linux", subnetId: "snet-web", privateIp: "10.70.1.5", listeners: [{ protocol: "Tcp", port: 8080 }] },
      { id: "client", name: "client", os: "Linux", subnetId: "snet-client" },
      { id: "far", name: "far", os: "Linux", subnetId: "snet-o" },
    ],
    loadBalancers: [lb],
  });
}


/**
 * A public Standard load balancer: lb-pub (203.0.113.100) in front of web1/web2 (TCP 80) in
 * vnet-web/snet-web. nsg-web allows HTTP from the Internet. A hub with a firewall is peered for the
 * forced-tunnel case.
 */
export function publicLbLab(lbPatch: Partial<LoadBalancer> = {}): Topology {
  const lb: LoadBalancer = {
    id: "plb", name: "lb-pub",
    frontends: [{ name: "fe-pub", publicIp: "203.0.113.100" }],
    backendPools: [{ name: "pool-web", vmIds: ["web1", "web2"] }],
    probes: [{ name: "probe-80", protocol: "Tcp", port: 80 }],
    rules: [{ name: "rule-http", frontend: "fe-pub", backendPool: "pool-web", probe: "probe-80", protocol: "Tcp", frontendPort: 80, backendPort: 80 }],
    ...lbPatch,
  };
  return assignIps({
    vnets: [
      { id: "web", name: "vnet-web", addressSpaces: ["10.90.0.0/16"], subnets: [{ id: "snet-web", name: "snet-web", prefix: "10.90.1.0/24", nsgId: "nsg-web" }] },
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "afw", name: "AzureFirewallSubnet", prefix: "10.0.1.0/26" }] },
    ],
    peerings: peer("web", "hub"),
    nsgs: [{ id: "nsg-web", name: "nsg-web", rules: [
      { name: "Allow-HTTP-Internet", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "Internet", destination: "*", destinationPorts: "80" },
    ] }],
    routeTables: [],
    vms: [
      { id: "web1", name: "web1", os: "Linux", subnetId: "snet-web", privateIp: "10.90.1.4", listeners: [{ protocol: "Tcp", port: 80 }] },
      { id: "web2", name: "web2", os: "Linux", subnetId: "snet-web", privateIp: "10.90.1.5", listeners: [{ protocol: "Tcp", port: 80 }] },
    ],
    firewalls: [{ id: "fw", name: "afw-hub", subnetId: "afw", publicIp: "203.0.113.10" }],
    loadBalancers: [lb],
  });
}

/** One VNet, two private subnets, a NAT gateway on snet-app only; a hub with a firewall peered to it. */
export function natNet(): Topology {
  return assignIps({
    vnets: [
      { id: "app", name: "vnet-app", addressSpaces: ["10.10.0.0/16"], subnets: [
        { id: "s-app", name: "snet-app", prefix: "10.10.1.0/24", natGatewayId: "ng" },
        { id: "s-db", name: "snet-db", prefix: "10.10.2.0/24" },
      ] },
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "afw", name: "AzureFirewallSubnet", prefix: "10.0.1.0/26" }] },
    ],
    peerings: [...peer("app", "hub", { allowForwardedTraffic: true })],
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "web", name: "web01", os: "Linux", subnetId: "s-app" },
      { id: "db", name: "db01", os: "Linux", subnetId: "s-db" },
    ],
    natGateways: [{ id: "ng", name: "ng-app", publicIps: ["203.0.113.150"] }],
    firewalls: [{ id: "fw", name: "afw-hub", subnetId: "afw", publicIp: "203.0.113.10", policyId: "pol" }],
    firewallPolicies: [{ id: "pol", name: "afwp", ruleCollectionGroups: [{ name: "rcg", priority: 100, collections: [
      { kind: "Network", name: "out", priority: 100, action: "Allow", rules: [{ name: "any", protocols: ["Any"], sourceAddresses: ["*"], destinationAddresses: ["*"], destinationPorts: ["*"] }] },
    ] }] }],
  });
}

/**
 * Application Gateway network: vnet-web with a dedicated snet-agw (agw-web: public 203.0.113.60,
 * private 10.70.0.10), web01/web02 on TCP 80 in snet-web, client01 in snet-client.
 */
export function agwNet(): Topology {
  return {
    vnets: [{ id: "vnet-web", name: "vnet-web", addressSpaces: ["10.70.0.0/16"], subnets: [
      { id: "snet-agw", name: "snet-agw", prefix: "10.70.0.0/24" },
      { id: "snet-web", name: "snet-web", prefix: "10.70.1.0/24" },
      { id: "snet-client", name: "snet-client", prefix: "10.70.2.0/24" },
    ] }],
    peerings: [], nsgs: [], routeTables: [],
    vms: [
      { id: "web01", name: "web01", os: "Linux", subnetId: "snet-web", privateIp: "10.70.1.4", listeners: [{ protocol: "Tcp", port: 80, body: "web01" }] },
      { id: "web02", name: "web02", os: "Linux", subnetId: "snet-web", privateIp: "10.70.1.5", listeners: [{ protocol: "Tcp", port: 80, body: "web02" }] },
      { id: "client01", name: "client01", os: "Linux", subnetId: "snet-client", privateIp: "10.70.2.4" },
    ],
    appGateways: [{
      id: "agw", name: "agw-web", subnetId: "snet-agw", publicIp: "203.0.113.60", privateIp: "10.70.0.10",
      listeners: [{ name: "public-80", frontend: "Public", protocol: "Http", port: 80 }, { name: "private-80", frontend: "Private", protocol: "Http", port: 80 }],
      backendPools: [{ name: "web", vmIds: ["web01", "web02"] }],
      backendSettings: [{ name: "http-80", protocol: "Http", port: 80 }],
      probes: [],
      rules: [
        { name: "rule-public", priority: 100, listener: "public-80", backendPool: "web", backendSettings: "http-80" },
        { name: "rule-private", priority: 110, listener: "private-80", backendPool: "web", backendSettings: "http-80" },
      ],
    }],
  };
}

/**
 * DNS Private Resolver: vnet-hub with dnspr-hub (inbound in-01 dynamic in snet-dns-in = 10.0.0.4,
 * outbound out-01 in snet-dns-out), hub01 in snet-hub and zone internal.contoso.com (linked to the hub:
 * api -> 10.0.1.50). vnet-spoke1 (app01) peered with the hub. vnet-onprem stands in for on-premises:
 * dc01 (10.100.1.4) is a DNS server forwarding to 168.63.129.16, and corp.contoso.com is linked to
 * vnet-onprem (srv -> 10.100.1.20). Ruleset frs-hub (out-01) forwards corp.contoso.com. to dc01 and is
 * linked to vnet-spoke1.
 */
export function resolverNet(): Topology {
  return assignIps({
    vnets: [
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "dns-in", name: "snet-dns-in", prefix: "10.0.0.0/28", delegations: ["Microsoft.Network/dnsResolvers"] },
        { id: "dns-out", name: "snet-dns-out", prefix: "10.0.0.16/28", delegations: ["Microsoft.Network/dnsResolvers"] },
        { id: "hub-vm", name: "snet-hub", prefix: "10.0.1.0/24" },
      ] },
      { id: "spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "s1-app", name: "snet-app", prefix: "10.1.1.0/24" }] },
      { id: "onprem", name: "vnet-onprem", addressSpaces: ["10.100.0.0/16"], subnets: [{ id: "op-dns", name: "snet-dns", prefix: "10.100.1.0/24" }] },
    ],
    peerings: [...peer("hub", "spoke1"), ...peer("hub", "onprem")],
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "hub01", name: "hub01", os: "Linux", subnetId: "hub-vm", privateIp: "10.0.1.4" },
      { id: "app01", name: "app01", os: "Linux", subnetId: "s1-app", privateIp: "10.1.1.4" },
      { id: "dc01", name: "dc01", os: "Windows", subnetId: "op-dns", privateIp: "10.100.1.4", dnsServer: { forwarders: ["168.63.129.16"] } },
    ],
    privateDnsZones: [
      { id: "ic", name: "internal.contoso.com", records: [{ name: "api", type: "A", values: ["10.0.1.50"] }], links: [{ name: "link-hub", vnetId: "hub" }] },
      { id: "corp", name: "corp.contoso.com", records: [{ name: "srv", type: "A", values: ["10.100.1.20"] }], links: [{ name: "link-onprem", vnetId: "onprem" }] },
    ],
    dnsResolvers: [{ id: "dnspr", name: "dnspr-hub", vnetId: "hub",
      inboundEndpoints: [{ id: "in-01", name: "in-01", subnetId: "dns-in" }],
      outboundEndpoints: [{ id: "out-01", name: "out-01", subnetId: "dns-out" }] }],
    dnsForwardingRulesets: [{ id: "frs", name: "frs-hub", outboundEndpointIds: ["out-01"],
      rules: [{ name: "corp", domainName: "corp.contoso.com.", targetDnsServers: [{ ipAddress: "10.100.1.4", port: 53 }] }],
      vnetLinks: [{ name: "link-spoke1", vnetId: "spoke1" }] }],
  });
}

/**
 * Hub with Azure Route Server (RouteServerSubnet 10.0.1.0/26, peer IPs 10.0.1.4/.5) and an NVA
 * (nva01 10.0.2.4, AS 65001) that advertises both spokes' ranges. Spokes use the remote Route Server
 * (hub links allow gateway transit), so spoke-to-spoke traffic goes through nva01 with no route tables.
 */
export function rsNet(): Topology {
  return assignIps({
    vnets: [
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "hub-rs", name: "RouteServerSubnet", prefix: "10.0.1.0/26" },
        { id: "hub-nva", name: "snet-nva", prefix: "10.0.2.0/24" },
      ] },
      { id: "spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "s1-app", name: "snet-app", prefix: "10.1.1.0/24" }] },
      { id: "spoke2", name: "vnet-spoke2", addressSpaces: ["10.2.0.0/16"], subnets: [{ id: "s2-app", name: "snet-app", prefix: "10.2.1.0/24" }] },
    ],
    peerings: [
      { id: "hub-spoke1", name: "hub-to-spoke1", localVnetId: "hub", remoteVnetId: "spoke1", allowGatewayTransit: true, allowForwardedTraffic: true },
      { id: "spoke1-hub", name: "spoke1-to-hub", localVnetId: "spoke1", remoteVnetId: "hub", useRemoteGateways: true, allowForwardedTraffic: true },
      { id: "hub-spoke2", name: "hub-to-spoke2", localVnetId: "hub", remoteVnetId: "spoke2", allowGatewayTransit: true, allowForwardedTraffic: true },
      { id: "spoke2-hub", name: "spoke2-to-hub", localVnetId: "spoke2", remoteVnetId: "hub", useRemoteGateways: true, allowForwardedTraffic: true },
    ],
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "nva", name: "nva01", os: "Linux", subnetId: "hub-nva", privateIp: "10.0.2.4", ipForwarding: true, bgp: {
        asn: 65001,
        neighbors: [{ ip: "10.0.1.4", remoteAsn: 65515 }, { ip: "10.0.1.5", remoteAsn: 65515 }],
        networks: [{ prefix: "10.1.0.0/16" }, { prefix: "10.2.0.0/16" }],
      } },
      { id: "vm1", name: "vm-spoke1", os: "Linux", subnetId: "s1-app", privateIp: "10.1.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm2", name: "vm-spoke2", os: "Linux", subnetId: "s2-app", privateIp: "10.2.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    routeServers: [{ id: "rs", name: "rs-hub", subnetId: "hub-rs", publicIp: "203.0.113.200", peers: [{ name: "nva01", peerIp: "10.0.2.4", peerAsn: 65001 }] }],
  });
}

/** Hub + spoke (gateway transit) connected over site-to-site VPN to a simulated on-premises VNet. */
export function vpnNet(): Topology {
  return assignIps({
    vnets: [
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "hub-gw", name: "GatewaySubnet", prefix: "10.0.255.0/27" },
        { id: "hub-app", name: "snet-app", prefix: "10.0.1.0/24" },
      ] },
      { id: "spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "s1-app", name: "snet-app", prefix: "10.1.1.0/24" }] },
      { id: "onprem", name: "vnet-onprem", addressSpaces: ["192.168.0.0/16"], subnets: [
        { id: "op-gw", name: "GatewaySubnet", prefix: "192.168.255.0/27" },
        { id: "op-srv", name: "snet-servers", prefix: "192.168.1.0/24" },
      ] },
    ],
    peerings: [
      { id: "hub-spoke1", name: "hub-to-spoke1", localVnetId: "hub", remoteVnetId: "spoke1", allowGatewayTransit: true },
      { id: "spoke1-hub", name: "spoke1-to-hub", localVnetId: "spoke1", remoteVnetId: "hub", useRemoteGateways: true },
    ],
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "hub01", name: "vm-hub01", os: "Linux", subnetId: "hub-app", privateIp: "10.0.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm1", name: "vm-spoke1", os: "Linux", subnetId: "s1-app", privateIp: "10.1.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "srv01", name: "srv01", os: "Linux", subnetId: "op-srv", privateIp: "192.168.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    vpnGateways: [
      { id: "vgw-hub", name: "vgw-hub", vnetId: "hub", sku: "VpnGw1AZ", publicIps: ["203.0.113.220"] },
      { id: "vgw-onprem", name: "vgw-onprem", vnetId: "onprem", sku: "VpnGw1AZ", publicIps: ["203.0.113.221"] },
    ],
    localNetworkGateways: [
      { id: "lgw-onprem", name: "lgw-onprem", gatewayIp: "203.0.113.221", addressPrefixes: ["192.168.0.0/16"] },
      { id: "lgw-azure", name: "lgw-azure", gatewayIp: "203.0.113.220", addressPrefixes: ["10.0.0.0/16", "10.1.0.0/16"] },
    ],
    vpnConnections: [
      { id: "cn-hub", name: "cn-hub-to-onprem", vpnGatewayId: "vgw-hub", localNetworkGatewayId: "lgw-onprem", sharedKey: "PacketWalk123" },
      { id: "cn-onprem", name: "cn-onprem-to-hub", vpnGatewayId: "vgw-onprem", localNetworkGatewayId: "lgw-azure", sharedKey: "PacketWalk123" },
    ],
  });
}

/**
 * Route Server + VPN gateway in one hub (branch-to-branch). nva01 (AS 65001) advertises 10.200.0.0/16, the
 * SD-WAN site that vnet-sdwan stands in for (route tables send traffic through nva01 both ways). The branch
 * (vgw-branch, AS 65020) connects to the active-active vgw-hub (AS 65515) over BGP. Branch-to-branch is off.
 */
export function b2bNet(): Topology {
  return assignIps({
    vnets: [
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "hub-gw", name: "GatewaySubnet", prefix: "10.0.255.0/27", routeTableId: "rt-gateway" },
        { id: "hub-rs", name: "RouteServerSubnet", prefix: "10.0.1.0/26" },
        { id: "hub-nva", name: "snet-nva", prefix: "10.0.2.0/24" },
      ] },
      { id: "sdwan", name: "vnet-sdwan", addressSpaces: ["10.200.0.0/16"], subnets: [{ id: "sd-app", name: "snet-site", prefix: "10.200.1.0/24", routeTableId: "rt-site" }] },
      { id: "branch", name: "vnet-branch", addressSpaces: ["192.168.0.0/16"], subnets: [
        { id: "br-gw", name: "GatewaySubnet", prefix: "192.168.255.0/27" },
        { id: "br-app", name: "snet-office", prefix: "192.168.1.0/24" },
      ] },
    ],
    peerings: [
      { id: "hub-sdwan", name: "hub-to-sdwan", localVnetId: "hub", remoteVnetId: "sdwan", allowForwardedTraffic: true },
      { id: "sdwan-hub", name: "sdwan-to-hub", localVnetId: "sdwan", remoteVnetId: "hub", allowForwardedTraffic: true },
    ],
    nsgs: [],
    routeTables: [
      { id: "rt-gateway", name: "rt-gateway", routes: [{ name: "to-sdwan", prefix: "10.200.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.2.4" }] },
      { id: "rt-site", name: "rt-site", routes: [{ name: "to-branch", prefix: "192.168.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.2.4" }] },
    ],
    vms: [
      { id: "nva", name: "nva01", os: "Linux", subnetId: "hub-nva", privateIp: "10.0.2.4", ipForwarding: true, bgp: {
        asn: 65001,
        neighbors: [{ ip: "10.0.1.4", remoteAsn: 65515 }, { ip: "10.0.1.5", remoteAsn: 65515 }],
        networks: [{ prefix: "10.200.0.0/16" }],
      } },
      { id: "site01", name: "site01", os: "Linux", subnetId: "sd-app", privateIp: "10.200.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "branch01", name: "branch01", os: "Linux", subnetId: "br-app", privateIp: "192.168.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    routeServers: [{ id: "rs", name: "rs-hub", subnetId: "hub-rs", publicIp: "203.0.113.200", peers: [{ name: "nva01", peerIp: "10.0.2.4", peerAsn: 65001 }] }],
    vpnGateways: [
      { id: "vgw-hub", name: "vgw-hub", vnetId: "hub", sku: "VpnGw1AZ", activeActive: true, enableBgp: true, publicIps: ["203.0.113.220", "203.0.113.221"] },
      { id: "vgw-branch", name: "vgw-branch", vnetId: "branch", sku: "VpnGw1AZ", enableBgp: true, asn: 65020, publicIps: ["203.0.113.222"] },
    ],
    localNetworkGateways: [
      { id: "lgw-branch", name: "lgw-branch", gatewayIp: "203.0.113.222", addressPrefixes: [], bgp: { asn: 65020, peerIp: "192.168.255.30" } },
      { id: "lgw-azure", name: "lgw-azure", gatewayIp: "203.0.113.220", addressPrefixes: [], bgp: { asn: 65515, peerIp: "10.0.255.4" } },
    ],
    vpnConnections: [
      { id: "cn-hub", name: "cn-hub-to-branch", vpnGatewayId: "vgw-hub", localNetworkGatewayId: "lgw-branch", sharedKey: "PacketWalk123", enableBgp: true },
      { id: "cn-branch", name: "cn-branch-to-hub", vpnGatewayId: "vgw-branch", localNetworkGatewayId: "lgw-azure", sharedKey: "PacketWalk123", enableBgp: true },
    ],
  });
}

/**
 * ExpressRoute: vnet-hub with ergw-hub (ErGw1AZ) linked to circuit er-london; vnet-spoke1 uses the hub's gateway
 * through gateway transit. vnet-onprem stands in for on-premises: ce01 (AS 65020, IP forwarding) is the customer
 * edge router, peering with the MSEEs 172.16.0.2 and 172.16.0.6 and advertising 192.168.0.0/16; srv01's subnet
 * sends 10.0.0.0/8 to ce01.
 */
export function erNet(): Topology {
  return assignIps({
    vnets: [
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "hub-gw", name: "GatewaySubnet", prefix: "10.0.255.0/27" },
        { id: "hub-app", name: "snet-app", prefix: "10.0.1.0/24" },
      ] },
      { id: "spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "s1-app", name: "snet-app", prefix: "10.1.1.0/24" }] },
      { id: "onprem", name: "vnet-onprem", addressSpaces: ["192.168.0.0/16"], subnets: [
        { id: "op-edge", name: "snet-edge", prefix: "192.168.0.0/24" },
        { id: "op-srv", name: "snet-servers", prefix: "192.168.1.0/24", routeTableId: "rt-onprem" },
      ] },
    ],
    peerings: [
      { id: "hub-spoke1", name: "hub-to-spoke1", localVnetId: "hub", remoteVnetId: "spoke1", allowGatewayTransit: true },
      { id: "spoke1-hub", name: "spoke1-to-hub", localVnetId: "spoke1", remoteVnetId: "hub", useRemoteGateways: true },
    ],
    nsgs: [],
    routeTables: [{ id: "rt-onprem", name: "rt-onprem", routes: [{ name: "to-azure", prefix: "10.0.0.0/8", nextHopType: "VirtualAppliance", nextHopIp: "192.168.0.4" }] }],
    vms: [
      { id: "hub01", name: "vm-hub01", os: "Linux", subnetId: "hub-app", privateIp: "10.0.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm1", name: "vm-spoke1", os: "Linux", subnetId: "s1-app", privateIp: "10.1.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "ce01", name: "ce01", os: "Linux", subnetId: "op-edge", privateIp: "192.168.0.4", ipForwarding: true,
        bgp: { asn: 65020, neighbors: [{ ip: "172.16.0.2", remoteAsn: 12076 }, { ip: "172.16.0.6", remoteAsn: 12076 }], networks: [{ prefix: "192.168.0.0/16" }] } },
      { id: "srv01", name: "srv01", os: "Linux", subnetId: "op-srv", privateIp: "192.168.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    erCircuits: [{
      id: "er-london", name: "er-london", serviceProvider: "Simulated Carrier", peeringLocation: "London", bandwidthMbps: 1000, tier: "Standard", family: "MeteredData",
      serviceKey: "00000000-0000-0000-0000-000000000001", providerState: "Provisioned",
      privatePeering: { peerAsn: 65020, primaryPrefix: "172.16.0.0/30", secondaryPrefix: "172.16.0.4/30", vlanId: 100 },
    }],
    erGateways: [{ id: "ergw-hub", name: "ergw-hub", vnetId: "hub", sku: "ErGw1AZ" }],
    erConnections: [{ id: "cn-er", name: "cn-hub-er-london", erGatewayId: "ergw-hub", circuitId: "er-london" }],
  });
}

/**
 * Front Door: publicLbLab (lb-pub 203.0.113.100 in front of web1/web2, nsg-web allows Internet 80) is the
 * primary origin, agwNet's agw-web (public 203.0.113.60) the priority-2 backup, and storage account
 * stfdassets serves /assets/*. Profile afd-shop (Standard), endpoint "shop", routes route-web (/*) and
 * route-assets (/assets/*), both HTTP and HTTPS, forwarding MatchRequest / HttpsOnly.
 */
export function fdNet(): Topology {
  const a = publicLbLab();
  // agwNet with its own names, so it can sit beside publicLbLab's vnet-web/snet-web.
  const b: Topology = JSON.parse(JSON.stringify(agwNet()).replace(/"snet-(agw|web|client)"/g, '"w-$1"').replace(/"vnet-web"/g, '"vnet-ukwest"'));
  return {
    ...a,
    vnets: [...a.vnets, ...b.vnets],
    vms: [...a.vms, ...b.vms],
    appGateways: b.appGateways,
    storageAccounts: [{ id: "st", name: "stfdassets" }],
    frontDoors: [{
      id: "afd", name: "afd-shop", sku: "Standard_AzureFrontDoor",
      endpoints: [{ name: "shop" }],
      originGroups: [
        { name: "og-web", probe: { path: "/", protocol: "Http", method: "HEAD", intervalSeconds: 30 }, origins: [
          { name: "lb-uksouth", hostName: "203.0.113.100", priority: 1 },
          { name: "agw-ukwest", hostName: "203.0.113.60", priority: 2 },
        ] },
        { name: "og-assets", origins: [{ name: "blob", hostName: "stfdassets.blob.core.windows.net", originHostHeader: "stfdassets.blob.core.windows.net" }] },
      ],
      routes: [
        { name: "route-web", endpoint: "shop", originGroup: "og-web", patterns: ["/*"], protocols: ["Http", "Https"], forwardingProtocol: "HttpOnly" },
        { name: "route-assets", endpoint: "shop", originGroup: "og-assets", patterns: ["/assets/*"], protocols: ["Https"], forwardingProtocol: "HttpsOnly" },
      ],
    }],
  };
}
