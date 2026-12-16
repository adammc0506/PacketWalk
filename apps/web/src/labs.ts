import type { Topology } from "@packetwalk/engine";
import type { LastTest } from "./store";
import { href } from "./store";

export interface LabContext {
  t: Topology;
  lastTest: LastTest | null;
  visited: string[];
}

export interface LabStep {
  id: string;
  title: string;
  /** What to do, in a sentence or two. */
  todo: string;
  /** Why it matters in Azure. */
  why: string;
  link: string;
  linkLabel: string;
  done: (c: LabContext) => boolean;
}

export interface Lab {
  id: string;
  title: string;
  goal: string;
  hint: string;
  steps: LabStep[];
}

const subnet = (t: Topology, vnetId: string, subnetId: string) => t.vnets.find((v) => v.id === vnetId)?.subnets.find((s) => s.id === subnetId);
const link = (t: Topology, from: string, to: string) => t.peerings.find((p) => p.localVnetId === from && p.remoteVnetId === to);
const testedWebToApp = (c: LabContext) => c.lastTest?.sourceVmId === "vm-web01" && c.lastTest.destinationIp === "10.2.1.4";

export const HUB_AND_SPOKE_LAB: Lab = {
  id: "hub-spoke-nva",
  title: "Spoke to spoke through a hub appliance",
  goal: "web01 in spoke 1 can't reach app02 in spoke 2 on TCP 443. Make it work through the hub appliance nva01, then prove it with Connection troubleshoot.",
  hint: "Peering isn't transitive. Look at route tables, the peerings' settings and nva01's network interface.",
  steps: [
    {
      id: "see-failure",
      title: "See the failure",
      todo: "Run Connection troubleshoot from web01 to 10.2.1.4 on TCP 443.",
      why: "Always start from evidence. The trace shows exactly which route or rule stops the traffic.",
      link: href("troubleshoot"),
      linkLabel: "Open Connection troubleshoot",
      done: (c) => c.visited.includes("test:vm-web01:10.2.1.4"),
    },
    {
      id: "read-routes",
      title: "Read web01's effective routes",
      todo: "Open web01's Effective routes and answer the question there: which route does 10.2.1.4 match?",
      why: "Spoke 1 is only peered with the hub, so it has no route to 10.2.0.0/16. The packet matches Azure's 10.0.0.0/8 system route, whose next hop is None, so it's dropped. Peering is not transitive.",
      link: href("vms", "vm-web01", "routes"),
      linkLabel: "Open web01's effective routes",
      done: (c) => c.visited.includes("answer:read-routes"),
    },
    {
      id: "attach-rt1",
      title: "Send spoke 1's traffic to the hub appliance",
      todo: "Attach route table rt-spoke1 to subnet snet-web in vnet-spoke1. It already has a route for 10.2.0.0/16 to the appliance 10.0.1.4.",
      why: "A route table does nothing until it's attached to a subnet. The user route 10.2.0.0/16 is longer than 10.0.0.0/8, so it wins.",
      link: href("vnets", "vnet-spoke1", "subnets"),
      linkLabel: "Open vnet-spoke1 subnets",
      done: (c) => subnet(c.t, "vnet-spoke1", "snet-spoke1-web")?.routeTableId === "rt-spoke1",
    },
    {
      id: "attach-rt2",
      title: "Route the reply back the same way",
      todo: "Attach route table rt-spoke2 to subnet snet-app in vnet-spoke2.",
      why: "Replies need a route too. Without it app02 has no route back to spoke 1, and if a reply skipped the appliance a stateful firewall would drop it as asymmetric.",
      link: href("vnets", "vnet-spoke2", "subnets"),
      linkLabel: "Open vnet-spoke2 subnets",
      done: (c) => subnet(c.t, "vnet-spoke2", "snet-spoke2-app")?.routeTableId === "rt-spoke2",
    },
    {
      id: "ip-forwarding",
      title: "Let the appliance forward traffic",
      todo: "Turn on IP forwarding on nva01's network interface.",
      why: "Azure drops traffic arriving at a NIC that isn't addressed to it, unless IP forwarding is on. Every NVA needs it.",
      link: href("vms", "vm-nva01", "networking"),
      linkLabel: "Open nva01 networking",
      done: (c) => !!c.t.vms.find((v) => v.id === "vm-nva01")?.ipForwarding,
    },
    {
      id: "fwd-spoke2",
      title: "Accept forwarded traffic into spoke 2",
      todo: "On vnet-spoke2's peering to the hub, turn on Allow forwarded traffic.",
      why: "Traffic from web01 reaches spoke 2 via the appliance, so it didn't start in the hub. Spoke 2's side of the peering must allow forwarded traffic.",
      link: href("vnets", "vnet-spoke2", "peerings"),
      linkLabel: "Open vnet-spoke2 peerings",
      done: (c) => !!link(c.t, "vnet-spoke2", "vnet-hub")?.allowForwardedTraffic,
    },
    {
      id: "fwd-spoke1",
      title: "Accept the forwarded reply into spoke 1",
      todo: "On vnet-spoke1's peering to the hub, turn on Allow forwarded traffic.",
      why: "The reply from app02 also comes through the appliance, so spoke 1's side must allow forwarded traffic too. This is the step most people miss.",
      link: href("vnets", "vnet-spoke1", "peerings"),
      linkLabel: "Open vnet-spoke1 peerings",
      done: (c) => !!link(c.t, "vnet-spoke1", "vnet-hub")?.allowForwardedTraffic,
    },
    {
      id: "prove-it",
      title: "Prove it works",
      todo: "Run Connection troubleshoot again from web01 to 10.2.1.4 on TCP 443, then look at the path on the Topology map.",
      why: "A green result with the path through nva01 confirms the design: spoke to hub appliance to spoke, and back the same way.",
      link: href("troubleshoot"),
      linkLabel: "Open Connection troubleshoot",
      done: (c) => testedWebToApp(c) && !!c.lastTest?.trace.ok && c.lastTest.trace.hops.includes("vm-nva01"),
    },
  ],
};

export function progress(lab: Lab, c: LabContext) {
  const done = lab.steps.map((s) => s.done(c));
  const current = done.findIndex((d) => !d);
  return { done, current, complete: current === -1, count: done.filter(Boolean).length };
}
