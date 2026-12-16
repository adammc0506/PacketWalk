import { assignIps, type PeeringLink, type Topology } from "@packetwalk/engine";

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
  });
}

export function newId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}
