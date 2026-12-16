import { assignIps, type PeeringLink, type Topology } from "@packetwalk/engine";

export interface DemoOptions {
  udrs: boolean;
  forwardedTraffic: boolean;
  ipForwarding: boolean;
  denyHttpsToApp: boolean;
}

function peer(a: string, b: string, allowForwardedTraffic: boolean): PeeringLink[] {
  return [
    { id: `${a}-${b}`, name: `${a}-to-${b}`, localVnetId: a, remoteVnetId: b, allowForwardedTraffic },
    { id: `${b}-${a}`, name: `${b}-to-${a}`, localVnetId: b, remoteVnetId: a, allowForwardedTraffic },
  ];
}

/** Hub with an NVA and two spokes; options switch on the pieces spoke-to-spoke traffic needs. */
export function demoTopology(o: DemoOptions): Topology {
  return assignIps({
    vnets: [
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "hub-nva", name: "snet-nva", prefix: "10.0.1.0/24" }] },
      { id: "spoke1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "s1-web", name: "snet-web", prefix: "10.1.1.0/24", routeTableId: o.udrs ? "rt1" : undefined }] },
      { id: "spoke2", name: "vnet-spoke2", addressSpaces: ["10.2.0.0/16"], subnets: [{ id: "s2-app", name: "snet-app", prefix: "10.2.1.0/24", routeTableId: o.udrs ? "rt2" : undefined, nsgId: "nsg-app" }] },
    ],
    peerings: [...peer("hub", "spoke1", o.forwardedTraffic), ...peer("hub", "spoke2", o.forwardedTraffic)],
    nsgs: [
      {
        id: "nsg-app",
        name: "nsg-app",
        rules: o.denyHttpsToApp
          ? [{ name: "deny-https-from-spoke1", priority: 100, direction: "Inbound", access: "Deny", protocol: "Tcp", source: "10.1.0.0/16", destination: "*", destinationPorts: "443" }]
          : [],
      },
    ],
    routeTables: [
      { id: "rt1", name: "rt-spoke1", routes: [{ name: "to-spoke2", prefix: "10.2.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
      { id: "rt2", name: "rt-spoke2", routes: [{ name: "to-spoke1", prefix: "10.1.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
    ],
    vms: [
      { id: "nva", name: "nva01", subnetId: "hub-nva", ipForwarding: o.ipForwarding },
      { id: "web", name: "web01", subnetId: "s1-web", listeners: [{ protocol: "Tcp", port: 80 }] },
      { id: "app", name: "app02", subnetId: "s2-app", listeners: [{ protocol: "Tcp", port: 443 }] },
    ],
  });
}
