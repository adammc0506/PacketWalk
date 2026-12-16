import { assignIps, type PeeringLink, type Topology } from "../src/index";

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
