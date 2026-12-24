import { fdEndpointHost, FRONT_DOOR_BACKEND_IP, FRONT_DOOR_IP, frontDoorOriginHealth, circuitEdge, edgeRoutes, peerStatuses, routeExchange, agwBackendHealth, probeInstance, defaultRequest, effectiveWafPolicy, evaluateWaf, automaticSpName, firewallEgress, natGatewayForSubnet, WHATS_MY_IP, deployTemplate, parseNetworkText, repoFile, RG_SCOPE, BLOB_PRIVATELINK_ZONE, securityVerdict, checkAccess, firewallDns, lookupRoute, devicesOf, directoryRolesOf, signInLocations, directoryOf, evaluateDevice, evaluatePolicy, evaluateSignIn, portalSignIn, evaluateFirewall, inboundEndpointIp, INTERNET_SOURCE, peeringState, resolveForVnet, resourceScopeByName, storagePublicIp, type Topology } from "@packetwalk/engine";
import type { LastTest } from "./lastTest";
import { href } from "../shared/nav";
import { frontDoorLab, agwLab, wafLab, resolverLab, routeServerLab, vpnLab, branchToBranchLab, erLab, caLab, customDnsLab, dnsLab, entraRolesLab, firewallDnsLab, firewallLab, forcedTunnelLab, fqdnRuleLab, hubAndSpoke, lbProbeLab, natLab, nsgLab, peeringLab, completeModeLab, pipelineAccessLab, pipelineLab, privateEndpointLab, rbacLab, landingZoneLab, LZ_SUBS } from "./templates";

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
  /**
   * Optional question on a VM's Effective routes tab: pick the route `ip` matches. Answering
   * right marks `answer:<step id>`, which the step's `done` should check.
   */
  routeQuestion?: { vmId: string; ip: string; target: string };
  /**
   * Optional question on a VM's Effective security rules tab: pick the rule that decides an inbound
   * or outbound flow (`securityVerdict`'s decisive rule). Answering right marks `answer:<step id>`.
   */
  securityQuestion?: { vmId: string; srcIp: string; dstIp: string; protocol: "Tcp" | "Udp" | "Icmp"; port?: number; direction: "Inbound" | "Outbound"; label: string };
}

export interface Lab {
  id: string;
  title: string;
  goal: string;
  hint: string;
  /** Shown when every step is done. */
  doneText: string;
  template: () => Topology;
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
  doneText: "web01 reaches app02 through the hub appliance, and back.",
  template: hubAndSpoke,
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
      routeQuestion: { vmId: "vm-web01", ip: "10.2.1.4", target: "app02" },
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
      done: (c) => c.visited.includes("pass-via:vm-nva01:vm-web01:10.2.1.4"),
    },
  ],
};

const fwOf = (t: Topology) => t.firewalls?.find((f) => f.id === "afw-hub");
const defaultVia = (t: Topology, rt: string, ip: string) => t.routeTables.find((r) => r.id === rt)?.routes.some((r) => r.prefix === "0.0.0.0/0" && r.nextHopType === "VirtualAppliance" && r.nextHopIp === ip);

export const FIREWALL_LAB: Lab = {
  id: "firewall-vs-nva",
  title: "Swap the hub NVA for Azure Firewall",
  goal: "Spoke-to-spoke traffic flows through nva01 today. Move both spokes onto Azure Firewall afw-hub, allow web01 to reach app02 on TCP 443, then publish app02 to the internet on the firewall's public IP, port 8443.",
  hint: "Azure Firewall denies everything until a rule allows it. Spokes reach it with a 0.0.0.0/0 route to its private IP, 10.0.2.4. Inbound uses a DNAT rule.",
  doneText: "Both spokes route through Azure Firewall, spoke-to-spoke is allowed by a network rule, and app02 is published with DNAT.",
  template: firewallLab,
  steps: [
    {
      id: "nva-baseline",
      title: "See the NVA path working",
      todo: "Run Connection troubleshoot from web01 to 10.2.1.4 on TCP 443. It passes through nva01.",
      why: "An NVA forwards anything once IP forwarding is on; filtering is up to the software inside it. That's the baseline you're replacing.",
      link: href("troubleshoot"),
      linkLabel: "Open Connection troubleshoot",
      done: (c) => c.visited.includes("test:vm-web01:10.2.1.4"),
    },
    {
      id: "rt1-to-fw",
      title: "Point spoke 1 at the firewall",
      todo: "In rt-spoke1, edit the default route so 0.0.0.0/0 goes to Virtual appliance 10.0.2.4 (afw-hub's private IP) instead of nva01.",
      why: "Azure Firewall is used as a next hop exactly like an NVA: a UDR to its private IP. It always gets the first usable address in AzureFirewallSubnet, .4.",
      link: href("routetables", "rt-spoke1", "routes"),
      linkLabel: "Open rt-spoke1 routes",
      done: (c) => !!defaultVia(c.t, "rt-spoke1", "10.0.2.4"),
    },
    {
      id: "rt2-to-fw",
      title: "Point spoke 2 at the firewall",
      todo: "Do the same in rt-spoke2: 0.0.0.0/0 to Virtual appliance 10.0.2.4.",
      why: "Network rules don't SNAT private destinations, so app02's replies must also go through the firewall. Otherwise the firewall sees only one direction and drops the flow.",
      link: href("routetables", "rt-spoke2", "routes"),
      linkLabel: "Open rt-spoke2 routes",
      done: (c) => !!defaultVia(c.t, "rt-spoke2", "10.0.2.4"),
    },
    {
      id: "see-deny",
      title: "See deny by default",
      todo: "Test web01 to 10.2.1.4 on TCP 443 again. This time afw-hub drops it.",
      why: "Unlike an NVA, Azure Firewall denies all traffic unless a rule allows it. The trace shows the firewall log line: no rule matched.",
      link: href("troubleshoot"),
      linkLabel: "Open Connection troubleshoot",
      done: (c) => c.visited.includes("fail-at:firewall:vm-web01:10.2.1.4"),
    },
    {
      id: "network-rule",
      title: "Allow spoke 1 to spoke 2 with a network rule",
      todo: "In policy afwp-hub, Network rules: add an Allow rule collection with a rule from 10.1.0.0/16 to 10.2.0.0/16, TCP, port 443.",
      why: "Network rules match on IP, protocol and port (layer 4). They're processed after DNAT and before application rules, by rule collection group priority, then rule collection priority.",
      link: href("fwpolicies", "afwp-hub", "network"),
      linkLabel: "Open afwp-hub network rules",
      done: (c) => {
        const fw = fwOf(c.t);
        return !!fw && evaluateFirewall(c.t, fw, { srcIp: "10.1.1.4", dstIp: "10.2.1.4", protocol: "Tcp", port: 443 }).action === "Allow";
      },
    },
    {
      id: "prove-fw",
      title: "Prove spoke to spoke works through the firewall",
      todo: "Test web01 to 10.2.1.4 on TCP 443 once more, then open afw-hub's Logs.",
      why: "The path now goes through afw-hub, and the log names the rule that allowed it. No IP forwarding switch was needed: the firewall is built to forward.",
      link: href("troubleshoot"),
      linkLabel: "Open Connection troubleshoot",
      done: (c) => c.visited.includes("pass-via:afw-hub:vm-web01:10.2.1.4"),
    },
    {
      id: "dnat",
      title: "Publish app02 with DNAT",
      todo: "In afwp-hub, DNAT rules: add a rule collection with a rule from * to 203.0.113.10 port 8443, TCP, translated to 10.2.1.4 port 443.",
      why: "DNAT rules are processed first and only for traffic to the firewall's public IP. A matching DNAT rule also lets the translated traffic through.",
      link: href("fwpolicies", "afwp-hub", "dnat"),
      linkLabel: "Open afwp-hub DNAT rules",
      done: (c) => {
        const fw = fwOf(c.t);
        return !!fw && evaluateFirewall(c.t, fw, { srcIp: "198.51.100.10", dstIp: "203.0.113.10", protocol: "Tcp", port: 8443 }).translated?.ip === "10.2.1.4";
      },
    },
    {
      id: "test-inbound",
      title: "Test from the internet",
      todo: "In Connection troubleshoot pick the Internet as the source and test 203.0.113.10 on TCP 8443.",
      why: "Inbound DNAT traffic is also SNATed to a firewall private IP, so app02 replies to the firewall and the flow stays symmetric even without special routes.",
      link: href("troubleshoot"),
      linkLabel: "Open Connection troubleshoot",
      done: (c) => c.visited.includes(`pass:${INTERNET_SOURCE}:203.0.113.10`),
    },
  ],
};

const BLOB = "stpacketwalklab.blob.core.windows.net";
const labPublicIp = (t: Topology) => { const sa = t.storageAccounts?.find((x) => x.id === "st-lab"); return sa ? storagePublicIp(t, sa) : ""; };

export const DNS_LAB: Lab = {
  id: "private-endpoint-dns",
  title: "The spoke can't resolve the private endpoint",
  goal: "Storage account stpacketwalklab only allows private access, through private endpoint pe-stpacketwalklab-blob in the hub. web01 in spoke 1 still can't use it. Find out why with nslookup and curl from web01's terminal, fix it, and prove web01 reaches the blob endpoint privately.",
  hint: "Compare what web01 and the hub get back for the blob name. A private DNS zone only answers for virtual networks linked to it, and peering doesn't share links.",
  doneText: "web01 resolves the storage account to its private endpoint and connects over the peering.",
  template: dnsLab,
  steps: [
    {
      id: "lookup-public",
      title: "Look the name up from web01",
      todo: `Open web01's Terminal and run nslookup ${BLOB}.`,
      why: "The public name is a CNAME to stpacketwalklab.privatelink.blob.core.windows.net. Spoke 1 isn't linked to the privatelink zone, so public DNS answers with the account's public IP.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => c.visited.includes(`dns:vm-web01:${BLOB}:${labPublicIp(c.t)}`),
    },
    {
      id: "curl-denied",
      title: "See the public endpoint refuse you",
      todo: `In the same terminal run curl https://${BLOB}/.`,
      why: "web01 reaches the public endpoint, but with public network access disabled the storage account refuses it (403). Name resolution decided which path you took.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => c.visited.some((v) => v.startsWith("fail-at:") && v.endsWith(`:vm-web01:${labPublicIp(c.t)}`)),
    },
    {
      id: "read-zone",
      title: "Check the zone's links",
      todo: "Open private DNS zone privatelink.blob.core.windows.net and look at its virtual network links.",
      why: "The endpoint's zone group wrote the A record into this zone, but the zone is linked only to vnet-hub. Peered networks don't inherit a zone link.",
      link: href("dnszones", "pdz-blob", "links"),
      linkLabel: "Open the zone's virtual network links",
      done: (c) => c.visited.includes("dnszones/pdz-blob/links"),
    },
    {
      id: "link-spoke",
      title: "Link the zone to spoke 1",
      todo: "Add a virtual network link from privatelink.blob.core.windows.net to vnet-spoke1 (autoregistration off).",
      why: "Each virtual network that should resolve the private endpoint needs its own link (or a central DNS server, such as a DNS Private Resolver in the hub).",
      link: href("dnszones", "pdz-blob", "links"),
      linkLabel: "Open the zone's virtual network links",
      done: (c) => !!c.t.privateDnsZones?.find((z) => z.id === "pdz-blob")?.links.some((l) => l.vnetId === "vnet-spoke1"),
    },
    {
      id: "lookup-private",
      title: "Resolve it again",
      todo: `Run nslookup ${BLOB} from web01 once more.`,
      why: "Now the linked zone answers the CNAME target with the endpoint's private IP, 10.0.3.4.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => c.visited.includes(`dns:vm-web01:${BLOB}:10.0.3.4`),
    },
    {
      id: "curl-private",
      title: "Connect privately",
      todo: `Run curl https://${BLOB}/ from web01.`,
      why: "The private endpoint publishes a /32 route into peered networks, so web01 reaches 10.0.3.4 straight over the peering. Same name, private path.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => c.visited.includes("pass:vm-web01:10.0.3.4"),
    },
  ],
};

// Learn (private-dns-privatednszone, "Private DNS zone resolution"): a VNet that uses a custom
// DNS server doesn't query the private zones linked to it; the DNS server must forward to
// 168.63.129.16, which answers with the zones linked to the DNS server's own VNet.
// Learn (private-endpoint-dns-integration, "Virtual network and on-premises workloads using a DNS
// forwarder"): the forwarder needs a conditional forwarder for the public zone, such as
// blob.core.windows.net, pointing at 168.63.129.16.
export const CUSTOM_DNS_LAB: Lab = {
  id: "custom-dns-forwarder",
  title: "Custom DNS server forgets the private zone",
  goal: "Spoke 1 now uses dns01 in the hub as its DNS server. The privatelink zone is linked to both the hub and spoke 1, yet web01 gets the storage account's public IP again. Find out why, fix dns01, and prove web01 reaches the blob endpoint privately.",
  hint: "With custom DNS servers set, the zones linked to spoke 1 aren't asked at all. Follow the query: who does web01 ask, and where does that server send it?",
  doneText: "dns01 forwards blob.core.windows.net to Azure DNS, so web01 resolves the private endpoint and connects over the peering.",
  template: customDnsLab,
  steps: [
    {
      id: "lookup-public",
      title: "Look the name up from web01",
      todo: `Open web01's Terminal and run nslookup ${BLOB}.`,
      why: "The answer is the public IP even though the zone is linked to spoke 1. Note the Server line: web01 didn't ask Azure DNS.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => c.visited.includes(`dns:vm-web01:${BLOB}:${labPublicIp(c.t)}`),
    },
    {
      id: "read-vnet-dns",
      title: "Check spoke 1's DNS servers",
      todo: "Open vnet-spoke1 and look at its DNS servers setting.",
      why: "Spoke 1 hands out 10.0.4.4 (dns01) instead of Azure-provided DNS. Once a VNet uses custom DNS servers, the private zones linked to it are never queried, so the spoke 1 link does nothing here.",
      link: href("vnets", "vnet-spoke1", "dns"),
      linkLabel: "Open spoke 1's DNS servers",
      done: (c) => c.visited.includes("vnets/vnet-spoke1/dns"),
    },
    {
      id: "read-dns01",
      title: "Look at dns01's DNS server role",
      todo: "Open dns01's Networking page and look at its DNS server role.",
      why: "dns01 has no forwarders, so it resolves everything from the internet's root hints. Public DNS only knows the public endpoint.",
      link: href("vms", "vm-dns01", "networking"),
      linkLabel: "Open dns01's networking",
      done: (c) => c.visited.includes("vms/vm-dns01/networking"),
    },
    {
      id: "add-forwarder",
      title: "Forward blob names to Azure DNS",
      todo: "On dns01 add a conditional forwarder for blob.core.windows.net to 168.63.129.16, and save.",
      why: "168.63.129.16 is only reachable from inside Azure and answers with the zones linked to the asking server's VNet: dns01 is in the hub, which is linked to privatelink.blob.core.windows.net. Forward the public zone so the CNAME chase lands there too.",
      link: href("vms", "vm-dns01", "networking"),
      linkLabel: "Open dns01's networking",
      done: (c) => resolveForVnet(c.t, "vnet-spoke1", BLOB).addresses.includes("10.0.3.4"),
    },
    {
      id: "lookup-private",
      title: "Resolve it again",
      todo: `Run nslookup ${BLOB} from web01 once more.`,
      why: "dns01 now sends the query to Azure DNS from the hub, and the hub's zone link answers with 10.0.3.4.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => c.visited.includes(`dns:vm-web01:${BLOB}:10.0.3.4`),
    },
    {
      id: "curl-private",
      title: "Connect privately",
      todo: `Run curl https://${BLOB}/ from web01.`,
      why: "Name resolution picked the private endpoint, and its /32 route in the peered spoke carries web01 straight to 10.0.3.4.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => c.visited.includes("pass:vm-web01:10.0.3.4"),
    },
  ],
};

// Learn (virtual-network-manage-peering, Permissions): peering needs Network Contributor (or
// virtualNetworkPeerings/write) and, on the remote network, virtualNetworks/peer/action; without
// read access the remote VNet isn't listed and you use "I know my resource ID".
const HUB_ID = resourceScopeByName("vnets", "vnet-hub");
const noraCanPeerHub = (t: Topology) =>
  checkAccess(t, "user-nora", "Microsoft.Network/virtualNetworks/peer/action", HUB_ID).allowed &&
  checkAccess(t, "user-nora", "Microsoft.Network/virtualNetworks/virtualNetworkPeerings/write", `${HUB_ID}/virtualNetworkPeerings/hub-to-spoke3`).allowed;

export const RBAC_LAB: Lab = {
  id: "rbac-peering",
  title: "Nora can't peer to the hub",
  goal: "Nora Network runs the new vnet-spoke3 and needs it peered with vnet-hub. As Nora, the hub isn't even listed, and the peering is refused. Find out why, give her just enough access, and have Nora create the peering herself.",
  hint: "A peering is two links. Creating one needs rights on your own VNet and peer/action on the remote one. Compare what Nora's role covers with what the hub needs.",
  doneText: "Nora created the spoke 3 to hub peering herself, with a role scoped to the hub network rather than the whole resource group.",
  template: rbacLab,
  steps: [
    {
      id: "see-as-nora",
      title: "Sign in as Nora and look around",
      todo: "Use the account menu at the top right to sign in as Nora Network, then open Virtual networks.",
      why: "ARM only returns resources you can read. Nora's Network Contributor role is assigned on vnet-spoke3 alone, so that's the only network she sees.",
      link: href("vnets"),
      linkLabel: "Open Virtual networks",
      done: (c) => c.visited.includes("seen:vnets:user-nora"),
    },
    {
      id: "try-peering",
      title: "Try to peer spoke 3 with the hub",
      todo: `As Nora, open vnet-spoke3, Peerings, + Add. Tick "I know my resource ID", paste ${HUB_ID} and select Add.`,
      why: "The portal can't list a network you can't read, so you give its resource ID. ARM then checks virtualNetworkPeerings/write on both networks and virtualNetworks/peer/action on the remote one, and refuses with AuthorizationFailed.",
      link: href("vnets", "vnet-spoke3", "peerings"),
      linkLabel: "Open vnet-spoke3 peerings",
      done: (c) => c.visited.includes("denied:Microsoft.Network/virtualNetworks/peer/action"),
    },
    {
      id: "check-access",
      title: "Check Nora's access to the hub as an admin",
      todo: "Sign in as Lab Admin, open vnet-hub, Access control (IAM), and use Check access for Nora.",
      why: "Check access lists every role that applies at this scope, inherited ones included. Nora has nothing on vnet-hub: her group's assignment sits on vnet-spoke3.",
      link: href("vnets", "vnet-hub", "iam"),
      linkLabel: "Open vnet-hub access control",
      done: (c) => c.visited.includes("signin:user-admin") && c.visited.includes("vnets/vnet-hub/iam"),
    },
    {
      id: "grant",
      title: "Grant just enough access",
      todo: "On vnet-hub's Access control (IAM), add a role assignment: Network Contributor for Nora Network (or the Network Team group), scoped to vnet-hub.",
      why: "Least privilege: scoping the role to the hub network gives peer/action and peerings/write there without opening up the rest of the resource group. (A custom role with only those actions would be tighter still; custom roles aren't simulated yet.)",
      link: href("vnets", "vnet-hub", "iam"),
      linkLabel: "Open vnet-hub access control",
      done: (c) => noraCanPeerHub(c.t),
    },
    {
      id: "peer-as-nora",
      title: "Peer it as Nora",
      todo: "Sign in as Nora again, open vnet-spoke3, Peerings, + Add, pick vnet-hub (now listed) and select Add.",
      why: "Role assignments apply straight away here (in Azure they can take a few minutes to propagate). Both links are created, so the peering shows Connected.",
      link: href("vnets", "vnet-spoke3", "peerings"),
      linkLabel: "Open vnet-spoke3 peerings",
      done: (c) => peeringState(c.t, "vnet-spoke3", "vnet-hub") === "Connected" && c.visited.some((v) => v === "peered-by:user-nora:vnet-spoke3:vnet-hub" || v === "peered-by:user-nora:vnet-hub:vnet-spoke3"),
    },
  ],
};

// Lab 6. The policy must still be On and still apply to Victor's portal sign-in, so switching it
// off or excluding him doesn't count as a fix.
const victorPolicyEnforced = (t: Topology) => {
  const d = directoryOf(t);
  const p = (d.caPolicies ?? []).find((x) => x.id === "ca-server-admins");
  return !!p && p.state === "On" && p.controls.includes("compliantDevice") && evaluatePolicy(d, p, portalSignIn(d, "user-victor")).applies;
};
const victorPcCompliant = (t: Topology) => {
  const d = directoryOf(t);
  const pc = devicesOf(d).find((x) => x.id === "dev-victor-pc");
  return !!pc && evaluateDevice(d, pc).state === "Compliant";
};

export const CA_LAB: Lab = {
  id: "ca-compliant-device",
  title: "Victor is blocked from the Azure portal",
  goal: "Victor VM is in the Server Admins group, which must use a compliant device for Azure management. Since that policy was switched on, his sign-in to the portal fails with AADSTS53000. Find the policy and the reason, fix his PC rather than weakening the policy, and have Victor sign in.",
  hint: "What If shows which policies apply to a sign-in and which control isn't met. The device's compliance comes from Intune: look at which settings of its compliance policy it fails.",
  doneText: "Victor signs in to the portal from a compliant VICTOR-PC, and the policy still protects Azure management for Server Admins.",
  template: caLab,
  steps: [
    {
      id: "reproduce",
      title: "Sign in as Victor",
      todo: "Use the account menu at the top right to sign in as Victor VM.",
      why: "Signing in to the Azure portal is a sign-in to Windows Azure Service Management API, so Conditional Access evaluates every enabled policy for it. A policy he can't satisfy stops the sign-in with an AADSTS error.",
      link: href("directory", "ca"),
      linkLabel: "Open Conditional Access policies",
      done: (c) => c.visited.includes("signin-blocked:user-victor"),
    },
    {
      id: "whatif",
      title: "Find the policy with What If",
      todo: "In Directory, What If, simulate Victor VM signing in to Windows Azure Service Management API from VICTOR-PC.",
      why: "What If evaluates enabled and report-only policies for a sign-in you describe, without the user having to try again. It lists the policies that apply, their grant controls and whether each is met.",
      link: href("directory", "whatif"),
      linkLabel: "Open What If",
      done: (c) => c.visited.includes("whatif:user-victor:azure-management:blocked"),
    },
    {
      id: "device",
      title: "See why VICTOR-PC isn't compliant",
      todo: "Open Directory, All devices, and expand VICTOR-PC to see which compliance policy settings it fails.",
      why: "\"Require device to be marked as compliant\" uses Intune's verdict. The Windows baseline requires BitLocker, Secure Boot and the firewall, and has no grace period, so one failing setting makes the device not compliant straight away.",
      link: href("directory", "devices"),
      linkLabel: "Open All devices",
      done: (c) => c.visited.includes("directory/devices"),
    },
    {
      id: "fix",
      title: "Fix the device, not the policy",
      todo: "Edit VICTOR-PC: turn BitLocker and the firewall on (what Victor or an Intune remediation would do). Leave the policy On and Victor in scope.",
      why: "Switching the policy off or excluding Victor would also unblock him, but then anyone with his password could manage Azure from any device. In Azure, the device becomes compliant at its next Intune check-in.",
      link: href("directory", "devices"),
      linkLabel: "Open All devices",
      done: (c) => victorPcCompliant(c.t) && victorPolicyEnforced(c.t),
    },
    {
      id: "signin",
      title: "Sign in as Victor again",
      todo: "Use the account menu to sign in as Victor VM. Optionally run What If again to see the policy satisfied.",
      why: "Every applying policy must be satisfied. The compliant-device policy now passes, and the MFA policy for sign-ins from outside the office prompts him for MFA.",
      link: href("directory", "whatif"),
      linkLabel: "Open What If",
      done: (c) => c.visited.includes("signin:user-victor") && victorPolicyEnforced(c.t) && evaluateSignIn(directoryOf(c.t), portalSignIn(directoryOf(c.t), "user-victor")).outcome !== "Blocked",
    },
  ],
};

// Lab 7. Least privilege: Riley gets Conditional Access Administrator through a role-assignable
// group (Learn groups-concept: "assign roles to groups"), and doesn't become Global Administrator.
const BRANCH_IP = "198.51.100.10"; // portalSignIn's simulated sign-in address
const rileyRoles = (t: Topology) => directoryRolesOf(directoryOf(t), "user-riley");
const rileyHasCaAdminViaGroup = (t: Topology) => {
  const roles = rileyRoles(t);
  return roles.some((r) => r.role.name === "Conditional Access Administrator" && !!r.viaGroupId) && !roles.some((r) => r.role.name === "Global Administrator");
};
const branchTrustedByRiley = (c: LabContext) => {
  const d = directoryOf(c.t);
  return signInLocations(d, { ip: BRANCH_IP, country: "GB" }).some((l) => l.trusted && c.visited.includes(`created-by:user-riley:namedLocations:${l.id}`));
};

export const ENTRA_ROLES_LAB: Lab = {
  id: "entra-roles-delegate",
  title: "The helpdesk can't add a trusted location",
  goal: "The team has moved into a branch office on 198.51.100.0/24 and wants it trusted for Conditional Access. Riley Helpdesk is asked to add it as a named location, but Microsoft Entra refuses. Find out why, delegate just enough with a role-assignable group, and have Riley add the location herself.",
  hint: "Azure RBAC roles and Microsoft Entra roles are separate. Look at which Entra role Riley holds and which roles include the named locations permission.",
  doneText: "Riley added the branch office as a trusted location herself, using Conditional Access Administrator held through a role-assignable group, not Global Administrator.",
  template: entraRolesLab,
  steps: [
    {
      id: "signin-riley",
      title: "Sign in as Riley",
      todo: "Use the account menu at the top right to sign in as Riley Helpdesk, then open Directory, Named locations.",
      why: "Riley holds User Administrator, a Microsoft Entra role for users and groups. Entra roles govern the directory; Azure RBAC roles (her Reader assignment) govern Azure resources.",
      link: href("directory", "locations"),
      linkLabel: "Open Named locations",
      done: (c) => c.visited.includes("signin:user-riley") && c.visited.includes("directory/locations"),
    },
    {
      id: "try-create",
      title: "Try to add the branch office",
      todo: "As Riley, open Named locations to add the branch office (198.51.100.0/24, trusted). Read the error you get.",
      why: "Microsoft Graph checks the caller's Entra roles first. Named locations aren't visible to the default user role, and User Administrator includes neither namedLocations/standard/read nor namedLocations/create, so Graph answers Authorization_RequestDenied.",
      link: href("directory", "locations"),
      linkLabel: "Open Named locations",
      done: (c) => c.visited.includes("denied:microsoft.directory/namedLocations/create") || c.visited.includes("denied:microsoft.directory/namedLocations/standard/read"),
    },
    {
      id: "read-roles",
      title: "Find a role that fits",
      todo: "Sign in as Lab Admin and open Directory, Roles and administrators. Compare Conditional Access Administrator, Security Administrator and Global Administrator.",
      why: "All three can manage named locations. Conditional Access Administrator is the least privileged: it covers Conditional Access policies and named locations and nothing else.",
      link: href("directory", "roles"),
      linkLabel: "Open Roles and administrators",
      done: (c) => c.visited.includes("signin:user-admin") && c.visited.includes("directory/roles"),
    },
    {
      id: "delegate",
      title: "Delegate through a role-assignable group",
      todo: "As Lab Admin, create a security group CA Admins with \"Microsoft Entra roles can be assigned to the group\" set to Yes and Riley as a member. Then assign Conditional Access Administrator to the group.",
      why: "Only role-assignable groups can hold Entra roles, and only Privileged Role Administrators or Global Administrators can create them or change their members, so a User Administrator can't add herself. The setting can't be changed after creation.",
      link: href("directory", "groups"),
      linkLabel: "Open Groups",
      done: (c) => rileyHasCaAdminViaGroup(c.t),
    },
    {
      id: "create-as-riley",
      title: "Add the location as Riley",
      todo: "Sign in as Riley again and create the trusted Branch office location (198.51.100.0/24).",
      why: "Riley now holds Conditional Access Administrator through the group. Her next portal sign-in comes from 198.51.100.10, inside a trusted location, so the MFA-outside-trusted-locations policy no longer applies.",
      link: href("directory", "locations"),
      linkLabel: "Open Named locations",
      done: (c) => rileyHasCaAdminViaGroup(c.t) && branchTrustedByRiley(c),
    },
  ],
};


const connected = (t: Topology, a: string, b: string) => peeringState(t, a, b) === "Connected";

// Learn virtual-network-peering-overview: traffic flows only once both links exist (peering
// status Connected; one link alone is Initiated, see virtual-network-manage-peering), and
// "virtual network peering is nontransitive": a VNet peered with B doesn't reach B's peers.
export const PEERING_LAB: Lab = {
  id: "peer-two-vnets",
  title: "Peer two VNets so A can ping B",
  goal: "a01 in vnet-a can't ping b01 (10.20.1.4) in vnet-b. Connect the two networks, prove the ping works, then find out whether a01 can also reach c01 (10.30.1.4) in vnet-c, which is peered with vnet-b.",
  hint: "Separate virtual networks can't talk until they're peered. Then check whether a peering carries you further than the network at its other end.",
  doneText: "a01 reaches b01 and c01 over direct peerings. Peering isn't transitive: each pair of networks that must talk needs its own peering, or a hub that routes for them (see the hub labs).",
  template: peeringLab,
  steps: [
    {
      id: "see-failure",
      title: "See the ping fail",
      todo: "Open a01's Terminal and run ping 10.20.1.4.",
      why: "vnet-a and vnet-b are separate networks with no connection between them, so the ping times out.",
      link: href("vms", "vm-a01", "terminal"),
      linkLabel: "Open a01's terminal",
      done: (c) => c.visited.some((v) => v.startsWith("fail-at:") && v.endsWith(":vm-a01:10.20.1.4")),
    },
    {
      id: "read-routes-b",
      title: "Find the route that drops it",
      todo: "Open a01's Effective routes and answer the question there: which route does 10.20.1.4 match?",
      why: "vnet-a only knows its own address space. 10.20.1.4 falls in Azure's 10.0.0.0/8 system route, whose next hop is None, so the packet is dropped.",
      link: href("vms", "vm-a01", "routes"),
      linkLabel: "Open a01's effective routes",
      done: (c) => c.visited.includes("answer:read-routes-b"),
      routeQuestion: { vmId: "vm-a01", ip: "10.20.1.4", target: "b01" },
    },
    {
      id: "peer-ab",
      title: "Peer vnet-a with vnet-b",
      todo: "On vnet-a's Peerings tab, add a peering to vnet-b. The portal creates both links, one in each network.",
      why: "A peering is two links. With only one, its status is Initiated and no traffic flows; with both it's Connected and each side gets a VNetPeering route to the other's address space.",
      link: href("vnets", "vnet-a", "peerings"),
      linkLabel: "Open vnet-a peerings",
      done: (c) => connected(c.t, "vnet-a", "vnet-b"),
    },
    {
      id: "ping-b",
      title: "Ping b01 again",
      todo: "Run ping 10.20.1.4 from a01 once more.",
      why: "10.20.0.0/16 is now a VNetPeering route, longer than 10.0.0.0/8, so it wins. Peered traffic stays on Microsoft's backbone, private IP to private IP.",
      link: href("vms", "vm-a01", "terminal"),
      linkLabel: "Open a01's terminal",
      done: (c) => c.visited.includes("pass:vm-a01:10.20.1.4"),
    },
    {
      id: "try-c",
      title: "Try to reach vnet-c through vnet-b",
      todo: "vnet-b is already peered with vnet-c. From a01, run ping 10.30.1.4 (c01).",
      why: "It fails. A peering only connects the two networks at its ends: vnet-a learns vnet-b's address space, not the networks vnet-b is peered with.",
      link: href("vms", "vm-a01", "terminal"),
      linkLabel: "Open a01's terminal",
      done: (c) => connected(c.t, "vnet-a", "vnet-b") && c.visited.some((v) => v.startsWith("fail-at:") && v.endsWith(":vm-a01:10.30.1.4")),
    },
    {
      id: "read-routes-c",
      title: "See that peering isn't transitive",
      todo: "Open a01's Effective routes again and answer: which route does 10.30.1.4 match?",
      why: "a01 has a route to 10.20.0.0/16 but none to 10.30.0.0/16, so 10.30.1.4 still falls in 10.0.0.0/8 with next hop None. Peering is nontransitive.",
      link: href("vms", "vm-a01", "routes"),
      linkLabel: "Open a01's effective routes",
      done: (c) => c.visited.includes("answer:read-routes-c"),
      routeQuestion: { vmId: "vm-a01", ip: "10.30.1.4", target: "c01" },
    },
    {
      id: "peer-ac",
      title: "Peer vnet-a with vnet-c",
      todo: "Add a peering from vnet-a to vnet-c.",
      why: "The simple fix is a direct peering. With many networks that becomes a mesh, which is why larger designs use a hub with a firewall or NVA and route tables instead.",
      link: href("vnets", "vnet-a", "peerings"),
      linkLabel: "Open vnet-a peerings",
      done: (c) => connected(c.t, "vnet-a", "vnet-c"),
    },
    {
      id: "ping-c",
      title: "Prove a01 reaches c01",
      todo: "Run ping 10.30.1.4 from a01.",
      why: "Now vnet-a has its own VNetPeering route to 10.30.0.0/16, so the ping goes straight to vnet-c.",
      link: href("vms", "vm-a01", "terminal"),
      linkLabel: "Open a01's terminal",
      done: (c) => c.visited.includes("pass:vm-a01:10.30.1.4"),
    },
  ],
};

const DATA_BLOB = "stpacketwalkdata.blob.core.windows.net";
const dataPublicIp = (t: Topology) => { const sa = t.storageAccounts?.find((x) => x.id === "st-data"); return sa ? storagePublicIp(t, sa) : ""; };
/** Blob private endpoints for stpacketwalkdata in vnet-app. */
const dataEndpoints = (t: Topology) => {
  const subnets = t.vnets.find((v) => v.id === "vnet-app")?.subnets.map((s) => s.id) ?? [];
  return (t.privateEndpoints ?? []).filter((pe) => pe.storageAccountId === "st-data" && pe.subresource === "blob" && subnets.includes(pe.subnetId));
};
const dataEndpointIps = (t: Topology) => dataEndpoints(t).map((pe) => pe.privateIp).filter((ip): ip is string => !!ip);
/** An endpoint's zone group holds privatelink.blob.core.windows.net, and that zone is linked to vnet-app. */
const dataDnsWired = (t: Topology) => dataEndpoints(t).some((pe) => (pe.privateDnsZoneIds ?? []).some((zid) => {
  const z = t.privateDnsZones?.find((x) => x.id === zid);
  return z?.name.toLowerCase() === BLOB_PRIVATELINK_ZONE && z.links.some((l) => l.vnetId === "vnet-app");
}));

// Learn private-endpoint-overview / private-endpoint-dns-integration: the endpoint gets a private IP
// from the subnet; clients keep the public name, which is a CNAME to <acct>.privatelink.blob...
// The privatelink zone (A record written by the endpoint's DNS zone group) must be linked to the
// client's VNet. Learn storage-network-security: public network access Disabled leaves private
// endpoints as the only way in.
export const PRIVATE_ENDPOINT_LAB: Lab = {
  id: "private-endpoint-scratch",
  title: "Build a private endpoint from scratch",
  goal: "app01 reaches storage account stpacketwalkdata over the internet. Give the account a blob private endpoint in snet-pe with working DNS, turn off public network access, and prove app01 still connects, now to a private IP.",
  hint: "An endpoint alone isn't enough: the storage name must resolve to the endpoint's IP inside vnet-app. That needs the privatelink zone, a record in it and a link to the network.",
  doneText: "app01 resolves stpacketwalkdata to the private endpoint and connects privately, with the public endpoint closed.",
  template: privateEndpointLab,
  steps: [
    {
      id: "lookup-public",
      title: "Look the name up",
      todo: `Open app01's Terminal and run nslookup ${DATA_BLOB}.`,
      why: "With no private endpoint, the storage name resolves to the account's public IP (simulated from 192.0.2.0/24).",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => c.visited.includes(`dns:vm-app01:${DATA_BLOB}:${dataPublicIp(c.t)}`),
    },
    {
      id: "curl-public",
      title: "Connect over the internet",
      todo: `Run curl https://${DATA_BLOB}/ from app01.`,
      why: "It works, but the traffic leaves the virtual network for the account's public endpoint. That's what a private endpoint replaces.",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => c.visited.includes(`pass:vm-app01:${dataPublicIp(c.t)}`),
    },
    {
      id: "create-pe",
      title: "Create the private endpoint",
      todo: "On Private endpoints, choose + Create: storage account stpacketwalkdata, sub-resource blob, in vnet-app / snet-pe. Leave \"Integrate with private DNS zone\" ticked.",
      why: "The endpoint is a network interface in your subnet with a private IP (10.40.2.4) that maps to the storage account's blob service.",
      link: href("privateendpoints"),
      linkLabel: "Open Private endpoints",
      done: (c) => dataEndpoints(c.t).length > 0,
    },
    {
      id: "dns",
      title: "Check the DNS wiring",
      todo: "Open private DNS zone privatelink.blob.core.windows.net: it needs an A record for stpacketwalkdata and a link to vnet-app. If you didn't integrate DNS, create the zone, link it to vnet-app and add it to the endpoint's DNS configuration.",
      why: "The public name is a CNAME to stpacketwalkdata.privatelink.blob.core.windows.net. The endpoint's DNS zone group writes the A record into the zone, and the link lets vnet-app's VMs see it.",
      link: href("dnszones"),
      linkLabel: "Open private DNS zones",
      done: (c) => dataDnsWired(c.t),
    },
    {
      id: "lookup-private",
      title: "Resolve it again",
      todo: `Run nslookup ${DATA_BLOB} from app01.`,
      why: "Same name, new answer: the CNAME now lands in the linked privatelink zone, which returns the endpoint's private IP.",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => dataEndpointIps(c.t).some((ip) => c.visited.includes(`dns:vm-app01:${DATA_BLOB}:${ip}`)),
    },
    {
      id: "disable-public",
      title: "Close the public endpoint",
      todo: "On storage account stpacketwalkdata, set Public network access to Disabled.",
      why: "A private endpoint doesn't close the public one. Until public access is off, anyone the account's other settings allow can still use it from the internet.",
      link: href("storage", "st-data", "networking"),
      linkLabel: "Open stpacketwalkdata networking",
      done: (c) => c.t.storageAccounts?.find((x) => x.id === "st-data")?.publicNetworkAccess === "Disabled",
    },
    {
      id: "curl-private",
      title: "Prove it's private",
      todo: `Run curl https://${DATA_BLOB}/ from app01 once more.`,
      why: "curl uses the same name but connects to 10.40.2.4 inside vnet-app. Apps don't change their connection strings; DNS does the switch.",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => c.t.storageAccounts?.find((x) => x.id === "st-data")?.publicNetworkAccess === "Disabled" && dataEndpointIps(c.t).some((ip) => c.visited.includes(`pass:vm-app01:${ip}`)),
    },
  ],
};

const FT_FW_IP = "10.0.1.4";
const ftFw = (t: Topology) => t.firewalls?.find((f) => f.id === "afw-hub");
/** The subnet's effective route for `ip` sends it to the firewall's private IP. */
const viaFirewall = (t: Topology, subnetId: string, ip: string) => {
  const r = lookupRoute(t, subnetId, ip);
  return r?.nextHopType === "VirtualAppliance" && r.nextHopIp === FT_FW_IP;
};
const ftPinged = (c: LabContext, mark: string) => c.visited.some((v) => v.startsWith(mark) && v.endsWith(":vm-spoke1-vm:10.2.1.4"));

// Learn tutorial-firewall-deploy-portal-policy: a route table on the workload subnet with 0.0.0.0/0,
// next hop Virtual appliance, the firewall's private IP. Learn hub-spoke-network-topology / firewall
// rule-processing: spokes don't learn each other over peering; network rules aren't SNATed to
// private destinations, so both spokes need a route via the firewall or replies skip it.
export const FORCED_TUNNEL_LAB: Lab = {
  id: "force-through-firewall",
  title: "Force spoke traffic through the firewall",
  goal: "vm-spoke1 (10.1.1.4) can't ping vm-spoke2 (10.2.1.4): the spokes are peered only with the hub, and nothing routes between them. Send both spokes' traffic through Azure Firewall afw-hub (10.0.1.4), allow the ping with a firewall rule, and prove it in the firewall log.",
  hint: "Each spoke needs a route table on its workload subnet with a route to Virtual appliance 10.0.1.4. Then remember Azure Firewall denies everything no rule allows.",
  doneText: "Both spokes route through afw-hub, a network rule allows the ping, and the firewall log shows it. Every spoke you add later follows the same recipe: a route table and rules.",
  template: forcedTunnelLab,
  steps: [
    {
      id: "see-failure",
      title: "See the ping fail",
      todo: "Open vm-spoke1's Terminal and run ping 10.2.1.4.",
      why: "Both spokes are peered with the hub, but peering isn't transitive: spoke 1 has no route to spoke 2.",
      link: href("vms", "vm-spoke1-vm", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => ftPinged(c, "fail-at:"),
    },
    {
      id: "read-routes",
      title: "Find the route that drops it",
      todo: "Open vm-spoke1's Effective routes and answer the question there: which route does 10.2.1.4 match?",
      why: "10.2.1.4 falls in Azure's 10.0.0.0/8 system route, next hop None. A user-defined route is how you give it somewhere to go.",
      link: href("vms", "vm-spoke1-vm", "routes"),
      linkLabel: "Open vm-spoke1's effective routes",
      done: (c) => c.visited.includes("answer:read-routes"),
      routeQuestion: { vmId: "vm-spoke1-vm", ip: "10.2.1.4", target: "vm-spoke2" },
    },
    {
      id: "rt-spoke1",
      title: "Route spoke 1 through the firewall",
      todo: "Create a route table (say rt-spoke1) with a route 0.0.0.0/0, next hop Virtual appliance 10.0.1.4, and associate it with vnet-spoke1's snet-workload.",
      why: "A 0.0.0.0/0 user route beats every system route it overlaps, including 10.0.0.0/8 None, so all of the spoke's traffic, to other spokes and the internet, goes to the firewall. A route to 10.2.0.0/16 alone would work too, for spoke 2 only.",
      link: href("routetables"),
      linkLabel: "Open Route tables",
      done: (c) => viaFirewall(c.t, "snet-spoke1-workload", "10.2.1.4"),
    },
    {
      id: "rt-spoke2",
      title: "Route spoke 2 back the same way",
      todo: "Do the same for vnet-spoke2's snet-workload: a route table with 0.0.0.0/0 to Virtual appliance 10.0.1.4.",
      why: "Network rules don't SNAT traffic to private addresses, so vm-spoke2 sees vm-spoke1's real IP and needs its own route back through the firewall. Without it the reply skips the firewall and the flow breaks.",
      link: href("routetables"),
      linkLabel: "Open Route tables",
      done: (c) => viaFirewall(c.t, "snet-spoke2-workload", "10.1.1.4"),
    },
    {
      id: "see-deny",
      title: "See deny by default",
      todo: "Run ping 10.2.1.4 from vm-spoke1 again. Now the packet reaches afw-hub, which drops it.",
      why: "Unlike an NVA that just forwards, Azure Firewall denies all traffic that no rule allows. The trace shows the firewall log line: no rule matched.",
      link: href("vms", "vm-spoke1-vm", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => ftPinged(c, "fail-at:firewall:"),
    },
    {
      id: "network-rule",
      title: "Allow the ping with a network rule",
      todo: "In policy afwp-hub, Network rules: add an Allow rule collection with a rule from 10.1.0.0/16 to 10.2.0.0/16, protocol ICMP (or Any).",
      why: "Network rules match on addresses, protocol and port. Ping is ICMP, so a TCP-only rule wouldn't match it. Return traffic of an allowed flow needs no rule: the firewall is stateful.",
      link: href("fwpolicies", "afwp-hub", "network"),
      linkLabel: "Open afwp-hub network rules",
      done: (c) => {
        const fw = ftFw(c.t);
        return !!fw && evaluateFirewall(c.t, fw, { srcIp: "10.1.1.4", dstIp: "10.2.1.4", protocol: "Icmp" }).action === "Allow";
      },
    },
    {
      id: "prove-it",
      title: "Prove it goes through the firewall",
      todo: "Ping 10.2.1.4 from vm-spoke1 once more, then open afw-hub's Logs (or the Topology map).",
      why: "The ping now passes through afw-hub and its log names the rule that allowed it. That's the point of forcing traffic through a firewall: one place to allow, deny and see every flow between spokes.",
      link: href("vms", "vm-spoke1-vm", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => c.visited.includes("pass-via:afw-hub:vm-spoke1-vm:10.2.1.4"),
    },
  ],
};

// Learn (azure-firewall dns-settings): DNS proxy makes the firewall listen on port 53 and forward to
// Azure DNS (or custom servers); clients point their VNet's DNS servers at the firewall's private
// IP. Zones linked to the firewall's VNet answer, because Azure DNS sees the query come from there.
const FWBLOB = "stpacketwalkfw.blob.core.windows.net";
const fwPublicIp = (t: Topology) => { const sa = t.storageAccounts?.find((x) => x.id === "st-fw"); return sa ? storagePublicIp(t, sa) : ""; };
const spokeUsesProxy = (t: Topology, vnetId: string) =>
  !!t.vnets.find((v) => v.id === vnetId)?.dnsServers?.includes("10.0.1.4") && resolveForVnet(t, vnetId, FWBLOB).addresses.includes("10.0.2.4");

export const FIREWALL_DNS_LAB: Lab = {
  id: "firewall-dns-proxy",
  title: "Resolve private endpoints through the firewall's DNS proxy",
  goal: "Storage account stpacketwalkfw only allows private access, through a private endpoint in the hub (10.0.2.4). Its privatelink zone is linked to the hub only, and vm-spoke1 gets the public address. Instead of linking the zone to every spoke, make Azure Firewall afw-hub (10.0.1.4) the spokes' DNS server and prove vm-spoke1 connects privately.",
  hint: "Turn on DNS proxy in the firewall policy, then set the spokes' DNS servers to the firewall's private IP. Azure DNS answers the firewall from the hub, where the zone is linked.",
  doneText: "Both spokes resolve through afw-hub's DNS proxy, so one zone link on the hub serves every spoke. The firewall now also sees every DNS query, which FQDNs in network rules rely on.",
  template: firewallDnsLab,
  steps: [
    {
      id: "lookup-public",
      title: "Look the name up from vm-spoke1",
      todo: `Open vm-spoke1's Terminal and run nslookup ${FWBLOB}.`,
      why: "Spoke 1 uses Azure-provided DNS, and the privatelink zone isn't linked to it, so public DNS answers with the account's public IP.",
      link: href("vms", "vm-spoke1-vm", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => c.visited.includes(`dns:vm-spoke1-vm:${FWBLOB}:${fwPublicIp(c.t)}`),
    },
    {
      id: "read-zone",
      title: "Check the zone's links",
      todo: "Open private DNS zone privatelink.blob.core.windows.net and look at its virtual network links.",
      why: "Only vnet-hub is linked. You could link every spoke, but with many spokes a central resolver in the hub is easier: the firewall can be that resolver.",
      link: href("dnszones", "pdz-blob", "links"),
      linkLabel: "Open the zone's virtual network links",
      done: (c) => c.visited.includes("dnszones/pdz-blob/links"),
    },
    {
      id: "enable-proxy",
      title: "Turn on DNS proxy",
      todo: "Open firewall policy afwp-hub, DNS, set DNS proxy to Enabled (keep the default Azure DNS servers) and apply.",
      why: "DNS proxy is off by default. Turned on, the firewall listens on port 53 and forwards queries to its DNS servers, Azure DNS by default. Azure DNS sees the query come from the hub, so the hub's zone links apply.",
      link: href("fwpolicies", "afwp-hub", "dns"),
      linkLabel: "Open afwp-hub DNS settings",
      done: (c) => { const fw = ftFw(c.t); return !!fw && firewallDns(c.t, fw).proxy; },
    },
    {
      id: "spoke1-dns",
      title: "Point spoke 1 at the firewall",
      todo: "Open vnet-spoke1, DNS servers, choose Custom, enter 10.0.1.4 (afw-hub's private IP) and save.",
      why: "Clients only use the proxy if they send their queries to it. Custom DNS servers on the VNet hand the firewall's IP to every VM in it (in Azure, after a DHCP renew or restart).",
      link: href("vnets", "vnet-spoke1", "dns"),
      linkLabel: "Open spoke 1's DNS servers",
      done: (c) => spokeUsesProxy(c.t, "vnet-spoke1"),
    },
    {
      id: "lookup-private",
      title: "Resolve it again",
      todo: `Run nslookup ${FWBLOB} from vm-spoke1 once more.`,
      why: "The Server line is now 10.0.1.4. afw-hub forwarded the query to Azure DNS from the hub, and the hub's zone link answered with the private endpoint, 10.0.2.4.",
      link: href("vms", "vm-spoke1-vm", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => c.visited.includes(`dns:vm-spoke1-vm:${FWBLOB}:10.0.2.4`),
    },
    {
      id: "curl-private",
      title: "Connect privately",
      todo: `Run curl https://${FWBLOB}/ from vm-spoke1.`,
      why: "The private endpoint's /32 route reaches the peered spoke, so vm-spoke1 connects to 10.0.2.4 over the peering, and the storage account accepts it even though public access is disabled.",
      link: href("vms", "vm-spoke1-vm", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => c.visited.includes("pass:vm-spoke1-vm:10.0.2.4"),
    },
    {
      id: "spoke2-dns",
      title: "Do the same for spoke 2",
      todo: `Set vnet-spoke2's DNS servers to 10.0.1.4 too, then run nslookup ${FWBLOB} from vm-spoke2.`,
      why: "Every new spoke only needs its DNS servers set to the firewall. The zone stays linked to the hub alone.",
      link: href("vnets", "vnet-spoke2", "dns"),
      linkLabel: "Open spoke 2's DNS servers",
      done: (c) => spokeUsesProxy(c.t, "vnet-spoke2") && c.visited.includes(`dns:vm-spoke2-vm:${FWBLOB}:10.0.2.4`),
    },
  ],
};

// Learn (azure-firewall fqdn-filtering-network-rules): FQDNs in network rules filter any TCP/UDP
// protocol (NTP, SSH, RDP...), need DNS proxy, and the firewall translates the FQDN to IPs with
// its own DNS settings; no wildcards, and HTTP/S or MSSQL belong in application rules. Learn
// (dns-settings): clients that don't use the firewall as their DNS proxy "might be resolved at
// different times or return different results than those seen by the Azure Firewall".
const SFTP = "sftp.files.packetwalk.lab";
const fqdnRule = (t: Topology) => {
  const pol = t.firewallPolicies?.find((p) => p.id === "afwp-hub");
  return (pol?.ruleCollectionGroups ?? []).some((g) => g.collections.some((c) => c.kind === "Network" && c.action === "Allow"
    && c.rules.some((r) => (r.destinationFqdns ?? []).some((f) => f.trim().toLowerCase().replace(/\.$/, "") === SFTP))));
};
const sftpAllowed = (t: Topology) => {
  const fw = ftFw(t);
  return !!fw && fqdnRule(t) && evaluateFirewall(t, fw, { srcIp: "10.1.1.4", dstIp: "10.2.1.5", protocol: "Tcp", port: 22 }).action === "Allow";
};

export const FQDN_RULE_LAB: Lab = {
  id: "firewall-fqdn-rule",
  title: "Allow SSH to a server by name through the firewall",
  goal: `vm-spoke1 needs SSH (TCP 22) to the file server ${SFTP} in spoke 2, and nothing else. Both spokes already route through Azure Firewall afw-hub (10.0.1.4). Allow it with a network rule that names the server by FQDN, then find out why the firewall and vm-spoke1 don't agree on where that name points.`,
  hint: "FQDNs in network rules need DNS proxy. The firewall resolves the name itself, with its own DNS, so the client must get the same answer: point the spoke's DNS servers at the firewall.",
  doneText: "afw-hub allows SSH to the server by name, and vm-spoke1 now asks the firewall for DNS, so both always see the same address. A stale zone, a different DNS server or a cached answer can no longer split them.",
  template: fqdnRuleLab,
  steps: [
    {
      id: "lookup-client",
      title: "Ask vm-spoke1 where the server is",
      todo: `Open vm-spoke1's Terminal and run nslookup ${SFTP}.`,
      why: "vm-spoke1 uses Azure-provided DNS, which answers from the private DNS zones linked to vnet-spoke1. Note the address it gets: 10.2.1.4.",
      link: href("vms", "vm-spoke1-vm", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => c.visited.includes(`dns:vm-spoke1-vm:${SFTP}:10.2.1.4`),
    },
    {
      id: "enable-proxy",
      title: "Turn on DNS proxy",
      todo: "Open firewall policy afwp-hub, DNS, set DNS proxy to Enabled (keep Azure DNS as the server) and apply.",
      why: "A network rule that names an FQDN only works with DNS proxy on: the firewall has to resolve the name itself to know which IPs the rule allows. Azure refuses the rule without it.",
      link: href("fwpolicies", "afwp-hub", "dns"),
      linkLabel: "Open afwp-hub DNS settings",
      done: (c) => { const fw = ftFw(c.t); return !!fw && firewallDns(c.t, fw).proxy; },
    },
    {
      id: "fqdn-rule",
      title: "Allow SSH to the server by name",
      todo: `In afwp-hub, Network rules: add an Allow rule collection with a rule from 10.1.0.0/16, protocol TCP, port 22, Destination type FQDN, destination ${SFTP}.`,
      why: "Network rules can name FQDNs for any TCP or UDP protocol, like SSH, RDP or NTP. Application rules are for HTTP/S and MSSQL. The firewall turns the FQDN into IPs with its own DNS: from the hub, packetwalk.lab says 10.2.1.5.",
      link: href("fwpolicies", "afwp-hub", "network"),
      linkLabel: "Open afwp-hub network rules",
      done: (c) => sftpAllowed(c.t),
    },
    {
      id: "see-mismatch",
      title: "Connect, and get denied",
      todo: `Run nc -zv ${SFTP} 22 from vm-spoke1, then read the firewall's log line in the output (or afw-hub's Logs).`,
      why: "vm-spoke1 connects to 10.2.1.4, the address its own DNS gave it, but the rule only allows what the firewall resolved: 10.2.1.5. Spoke 1 is still linked to an old pilot zone, files.packetwalk.lab, which is more specific than packetwalk.lab and still points at the retired pilot server.",
      link: href("vms", "vm-spoke1-vm", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => sftpAllowed(c.t) && c.visited.includes("fail-at:firewall:vm-spoke1-vm:10.2.1.4"),
    },
    {
      id: "spoke1-dns",
      title: "Make spoke 1 ask the firewall",
      todo: "Open vnet-spoke1, DNS servers, choose Custom, enter 10.0.1.4 (afw-hub's private IP) and save.",
      why: "Microsoft's guidance for FQDNs in network rules: point clients at the firewall's DNS proxy, so every client gets the answer the firewall uses for its rules. Deleting the stale link would fix this one name, but only the proxy keeps them in step for good.",
      link: href("vnets", "vnet-spoke1", "dns"),
      linkLabel: "Open spoke 1's DNS servers",
      done: (c) => !!c.t.vnets.find((v) => v.id === "vnet-spoke1")?.dnsServers?.includes("10.0.1.4") && resolveForVnet(c.t, "vnet-spoke1", SFTP).addresses.includes("10.2.1.5"),
    },
    {
      id: "lookup-again",
      title: "Resolve it again",
      todo: `Run nslookup ${SFTP} from vm-spoke1 once more.`,
      why: "The Server line is now 10.0.1.4. The firewall forwarded the query to Azure DNS from the hub, so vm-spoke1 gets 10.2.1.5: the same answer the rule uses.",
      link: href("vms", "vm-spoke1-vm", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => c.visited.includes(`dns:vm-spoke1-vm:${SFTP}:10.2.1.5`),
    },
    {
      id: "connect",
      title: "Connect through the firewall",
      todo: `Run nc -zv ${SFTP} 22 from vm-spoke1 again.`,
      why: "Now the client and the firewall agree on 10.2.1.5, so the FQDN rule matches and afw-hub's log names it. Network rules match on IPs only: if two names shared one IP, the rule couldn't tell them apart (application rules can, using the TLS SNI).",
      link: href("vms", "vm-spoke1-vm", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => c.visited.includes("pass-via:afw-hub:vm-spoke1-vm:10.2.1.5"),
    },
  ],
};

// Learn (network-security-group-how-it-works): inbound traffic is checked against the subnet's NSG
// first, then the NIC's; outbound the NIC's first. Within an NSG rules are processed by priority
// (lowest number first) and processing stops at the first match. Both NSGs must allow a flow.
// Learn (diagnose-network-traffic-filter-problem): read a VM's effective security rules to see
// every rule that applies to its NIC, from both NSGs, including the default rules.
const APP = "10.50.2.4";
const WEB = "10.50.1.4";
const appVm = (t: Topology) => t.vms.find((v) => v.id === "vm-app01");
const appCheck = (t: Topology, level: "Subnet" | "Network interface") => {
  const vm = appVm(t);
  if (!vm) return undefined;
  return securityVerdict(t, vm, { srcIp: WEB, dstIp: APP, protocol: "Tcp", port: 8080 }, "Inbound").checks.find((c) => c.level === level);
};
const subnetAllows = (t: Topology) => appCheck(t, "Subnet")?.decision.access === "Allow";
const nicAllows = (t: Topology) => appCheck(t, "Network interface")?.decision.access === "Allow";

export const NSG_LAB: Lab = {
  id: "nsg-troubleshoot",
  title: "Find the NSG rule that blocks the app",
  goal: "web01 (10.50.1.4) can't open TCP 8080 on app01 (10.50.2.4), even though an NSG rule called Allow-Web-8080 exists. Find out which rules block it, using app01's effective security rules, and fix both NSGs in its way.",
  hint: "Inbound traffic meets the subnet's NSG first, then the NIC's. In each, the lowest priority number that matches wins, and nothing after it is read.",
  doneText: "web01 reaches app01 on 8080 through both NSGs. When an allow rule \"doesn't work\", look for a deny with a lower number, in either NSG.",
  template: nsgLab,
  steps: [
    {
      id: "see-failure",
      title: "See the connection fail",
      todo: `Open web01's Terminal and run nc -zv ${APP} 8080.`,
      why: "Start from evidence. The output names the NSG and the rule that dropped the packet. NSG drops are silent, so a real client just times out.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => c.visited.includes(`denied-by:nsg-snet-app:vm-web01:${APP}`) || c.visited.includes(`fail-at:nsg:vm-web01:${APP}`),
    },
    {
      id: "read-rules",
      title: "Read app01's effective security rules",
      todo: "Open app01's Effective security rules and answer the question there: which rule decides TCP 8080 from web01?",
      why: "Effective security rules lists every rule on the NIC from both NSGs, default rules included, in the order Azure reads them. Deny-Web-Tier (200) matches any protocol from the web subnet, and 200 comes before Allow-Web-8080 (300), so the allow is never reached.",
      link: href("vms", "vm-app01", "security"),
      linkLabel: "Open app01's effective security rules",
      done: (c) => c.visited.includes("answer:read-rules"),
      securityQuestion: { vmId: "vm-app01", srcIp: WEB, dstIp: APP, protocol: "Tcp", port: 8080, direction: "Inbound", label: "TCP 8080 from web01 (10.50.1.4)" },
    },
    {
      id: "fix-priority",
      title: "Put the allow before the deny",
      todo: "Open nsg-snet-app, Inbound security rules, edit Allow-Web-8080 and give it a priority below 200, for example 150.",
      why: "Priorities run from 100 to 4096 and must be unique per direction in an NSG. A narrow allow with a lower number than a broad deny lets just that traffic through and keeps the deny for everything else from the web tier.",
      link: href("nsgs", "nsg-snet-app", "inbound"),
      linkLabel: "Open nsg-snet-app inbound rules",
      done: (c) => subnetAllows(c.t),
    },
    {
      id: "see-nic",
      title: "Try again: a second NSG",
      todo: `Run nc -zv ${APP} 8080 from web01 again, and see which NSG drops it now.`,
      why: "The subnet NSG lets it in, but app01's NIC has its own NSG, and both must allow the flow. Its custom Deny-All-Inbound (4000) beats the default AllowVnetInBound (65000), so only 443 is open.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => subnetAllows(c.t) && (c.visited.includes(`denied-by:nsg-app01-nic:vm-web01:${APP}`) || nicAllows(c.t)),
    },
    {
      id: "fix-nic",
      title: "Allow 8080 on the NIC NSG",
      todo: "Open nsg-app01-nic, Inbound security rules, and add an Allow rule: source 10.50.1.0/24, TCP, port 8080, priority below 4000 (say 1100).",
      why: "Microsoft recommends one level of NSG (usually the subnet) unless you need both, because two layers are easy to get out of step. While both exist, a flow needs an allow in each.",
      link: href("nsgs", "nsg-app01-nic", "inbound"),
      linkLabel: "Open nsg-app01-nic inbound rules",
      done: (c) => subnetAllows(c.t) && nicAllows(c.t),
    },
    {
      id: "prove-it",
      title: "Connect",
      todo: `Run nc -zv ${APP} 8080 from web01 once more (or curl http://${APP}:8080).`,
      why: "Both NSGs allow it now. Replies need no rule: NSGs are stateful, so the return traffic of an allowed flow is let back automatically.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => subnetAllows(c.t) && nicAllows(c.t) && c.visited.includes(`pass:vm-web01:${APP}`),
    },
  ],
};


const LB_FE = "10.40.2.10";
/** Both web servers pass lb-shop's health probe. */
const probesUp = (t: Topology) => {
  const lb = (t.loadBalancers ?? []).find((l) => l.id === "lb-shop");
  const probe = lb?.probes.find((p) => p.name === lb.rules[0]?.probe);
  const pool = lb?.backendPools.find((p) => p.name === lb.rules[0]?.backendPool);
  if (!lb || !probe || !pool?.vmIds.length) return false;
  return pool.vmIds.every((id) => { const vm = t.vms.find((v) => v.id === id); return !!vm && probeInstance(t, probe, vm).up; });
};

export const LB_PROBE_LAB: Lab = {
  id: "lb-health-probe",
  title: "The load balancer has no healthy backends",
  goal: `client01 (10.40.3.4) can't reach the shop through the internal load balancer lb-shop (${LB_FE}, TCP 80 to 8080 on web01 and web02), although both web servers listen on 8080 and the NSG lets the client subnet in. Find out why the load balancer sends nothing, fix it, and see one more limit of internal load balancers.`,
  hint: "Load Balancer only sends new flows to instances its health probe marks up. The probe comes from 168.63.129.16 (service tag AzureLoadBalancer), and the backend's NSGs must let it in.",
  doneText: "Both backends are probed up and client01 reaches the shop through lb-shop. A custom deny-all rule silently cuts off the health probe, so always pair it with an allow for AzureLoadBalancer. And remember: a backend can't reach the frontend of its own internal load balancer.",
  template: lbProbeLab,
  steps: [
    {
      id: "see-failure",
      title: "See the connection fail",
      todo: `Open client01's Terminal and run nc -zv ${LB_FE} 80.`,
      why: "Start from evidence. The output says where it stopped: at the load balancer, not at an NSG or the web servers.",
      link: href("vms", "vm-client01", "terminal"),
      linkLabel: "Open client01's terminal",
      done: (c) => c.visited.includes(`fail-at:loadbalancer:vm-client01:${LB_FE}`) || c.visited.includes(`pass:vm-client01:${LB_FE}`),
    },
    {
      id: "read-health",
      title: "Check the backend pool's health",
      todo: "Open lb-shop, Backend pools, and read the health of web01 and web02.",
      why: "The portal shows each instance's probe status. Down on every instance means the load balancer has nowhere to send new flows, so clients time out even though the servers are fine.",
      link: href("loadbalancers", "lb-shop", "backendpools"),
      linkLabel: "Open lb-shop's backend pools",
      done: (c) => c.visited.includes("loadbalancers/lb-shop/backendpools"),
    },
    {
      id: "which-rule",
      title: "Find the rule that blocks the probe",
      todo: "Open web01's Effective security rules and answer the question there: which rule decides the probe, TCP 8080 from 168.63.129.16?",
      why: "The default rule AllowAzureLoadBalancerInBound (65001) lets probes in, but Deny-All-Inbound (4000) has a lower number, so it's read first and the default is never reached.",
      link: href("vms", "vm-web01", "security"),
      linkLabel: "Open web01's effective security rules",
      done: (c) => c.visited.includes("answer:which-rule"),
      securityQuestion: { vmId: "vm-web01", srcIp: "168.63.129.16", dstIp: "10.40.1.4", protocol: "Tcp", port: 8080, direction: "Inbound", label: "TCP 8080 from 168.63.129.16 (the health probe)" },
    },
    {
      id: "allow-probe",
      title: "Let the health probe in",
      todo: "Open nsg-snet-web, Inbound security rules, and add an Allow rule with source service tag AzureLoadBalancer, TCP, port 8080, and a priority below 4000 (say 110).",
      why: "Use the service tag, not 168.63.129.16 typed in: AzureLoadBalancer is how NSGs name the probe source. Within seconds of the probe succeeding, the instances are marked up again.",
      link: href("nsgs", "nsg-snet-web", "inbound"),
      linkLabel: "Open nsg-snet-web inbound rules",
      done: (c) => probesUp(c.t),
    },
    {
      id: "prove-it",
      title: "Connect through the load balancer",
      todo: `Run nc -zv ${LB_FE} 80 (or curl http://${LB_FE}) from client01 again.`,
      why: "The rule sends port 80 to port 8080 on a healthy instance. Load Balancer is pass-through: web01 or web02 sees client01's own IP, which Allow-Clients-8080 lets in.",
      link: href("vms", "vm-client01", "terminal"),
      linkLabel: "Open client01's terminal",
      done: (c) => probesUp(c.t) && c.visited.includes(`pass:vm-client01:${LB_FE}`),
    },
    {
      id: "hairpin",
      title: "Try it from a backend",
      todo: `Open web01's Terminal and run nc -zv ${LB_FE} 80.`,
      why: "A backend VM can't reach the frontend of its own internal load balancer: the flow could be sent back to itself, so Azure doesn't support it. Have the app call itself directly, or put callers in a different backend pool or load balancer.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => probesUp(c.t) && c.visited.includes(`fail-at:loadbalancer:vm-web01:${LB_FE}`),
    },
  ],
};

const MYIP = WHATS_MY_IP.ip;
/** snet-app's NAT gateway, if it has one with a public IP. */
const appNat = (t: Topology) => { const ng = natGatewayForSubnet(t, "snet-app"); return ng?.publicIps.length ? ng : undefined; };
const egressFrom = (c: LabContext, ips: string[]) => ips.some((ip) => c.visited.includes(`egress:vm-app01:${ip}`));
const tunneled = (t: Topology) => lookupRoute(t, "snet-app", MYIP)?.nextHopType === "VirtualAppliance";

export const NAT_LAB: Lab = {
  id: "nat-gateway-outbound",
  title: "The app server can't reach the internet",
  goal: "app01 (10.50.1.4) sits in a private subnet and can't download updates. Give snet-app outbound internet access with a NAT gateway and check which public IP it leaves from. Then send the subnet through the hub firewall and see which outbound method wins.",
  hint: "New subnets are private: no default outbound access. A NAT gateway gives a whole subnet outbound-only internet access from its own public IPs. curl ifconfig.me shows the address you leave from.",
  doneText: "app01 reached the internet from the NAT gateway's IP, then from the firewall's once rt-app sent 0.0.0.0/0 to it: a UDR to a virtual appliance beats the subnet's NAT gateway. With a NAT gateway on AzureFirewallSubnet, the firewall's own outbound traffic leaves from that NAT gateway's IPs, so you keep one set of predictable addresses and the firewall still inspects everything.",
  template: natLab,
  steps: [
    {
      id: "see-failure",
      title: "See app01 fail to get out",
      todo: `Open app01's Terminal and run curl ifconfig.me.`,
      why: "Start from evidence. app01 has no public IP and its subnet has no outbound method, so the request has nowhere to leave from.",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => c.visited.includes(`test:vm-app01:${MYIP}`),
    },
    {
      id: "read-outbound",
      title: "Check app01's outbound method",
      todo: "Open app01, Networking, and read the Outbound internet row.",
      why: "Azure picks one way out per flow, in a fixed order: a user route to an appliance or gateway, then a NAT gateway, then an instance public IP, then load balancer outbound rules. A private subnet with none of them gets no internet at all (default outbound access is off for private subnets and is being retired).",
      link: href("vms", "vm-app01", "networking"),
      linkLabel: "Open app01's networking",
      done: (c) => c.visited.includes("vms/vm-app01/networking"),
    },
    {
      id: "add-nat",
      title: "Create a NAT gateway for snet-app",
      todo: "Create a NAT gateway (for example ng-app) with one public IP, and associate it with vnet-app / snet-app.",
      why: "A NAT gateway is per subnet: every VM in snet-app now shares its public IPs for outbound connections, and nothing from the internet can start a connection inward through it.",
      link: href("natgateways"),
      linkLabel: "Open NAT gateways",
      done: (c) => !!appNat(c.t),
    },
    {
      id: "prove-it",
      title: "Check the address you leave from",
      todo: "Run curl ifconfig.me on app01 again.",
      why: "The answer is the NAT gateway's public IP. That's the address to give a partner who allow-lists your traffic, and it stays the same however many VMs the subnet holds.",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => { const ng = appNat(c.t); return !!ng && egressFrom(c, ng.publicIps); },
    },
    {
      id: "force-tunnel",
      title: "Send snet-app through the hub firewall",
      todo: "In vnet-app, Subnets, set snet-app's route table to rt-app (0.0.0.0/0 to the firewall at 10.0.1.4). Keep the NAT gateway on the subnet.",
      why: "Security teams often want every outbound flow inspected. The portal warns that the route now takes precedence over the NAT gateway.",
      link: href("vnets", "vnet-app", "subnets"),
      linkLabel: "Open vnet-app's subnets",
      done: (c) => tunneled(c.t) && !!appNat(c.t),
    },
    {
      id: "see-precedence",
      title: "See which IP wins",
      todo: "Run curl ifconfig.me on app01 again.",
      why: "Now it leaves from afw-hub's public IP (203.0.113.20): the user route to a virtual appliance beats the NAT gateway, which no longer sees app01's internet traffic at all.",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => tunneled(c.t) && c.visited.includes("egress:vm-app01:203.0.113.20"),
    },
    {
      id: "nat-on-firewall",
      title: "Give the firewall a NAT gateway",
      todo: "Create a second NAT gateway with a public IP (for example ng-hub) on vnet-hub / AzureFirewallSubnet, then run curl ifconfig.me on app01 once more.",
      why: "A NAT gateway can't span virtual networks, so the hub needs its own. On AzureFirewallSubnet it handles the firewall's outbound traffic: app01 is still inspected by afw-hub, and leaves from ng-hub's IP. It also gives the firewall many more SNAT ports than its own public IPs.",
      link: href("natgateways"),
      linkLabel: "Open NAT gateways",
      done: (c) => {
        const fw = c.t.firewalls?.find((f) => f.id === "afw-hub");
        const eg = fw && firewallEgress(c.t, fw);
        return tunneled(c.t) && !!eg?.nat && egressFrom(c, eg.nat.publicIps);
      },
    },
  ],
};

const AGW_PRIVATE = "10.80.0.10";
const AGW_PUBLIC = "203.0.113.60";
/** Every target in agw-shop's pool is healthy for every rule's backend settings. */
const agwHealthy = (t: Topology) => {
  const gw = (t.appGateways ?? []).find((g) => g.id === "agw-shop");
  if (!gw || !gw.rules.length) return false;
  return gw.rules.every((r) => { const h = agwBackendHealth(t, gw, r.backendPool, r.backendSettings); return h.length > 0 && h.every((x) => x.healthy); });
};

export const AGW_LAB: Lab = {
  id: "app-gateway-502",
  title: "The application gateway returns 502",
  goal: `agw-shop publishes the shop on HTTP 80 (private ${AGW_PRIVATE}, public ${AGW_PUBLIC}) from web01 and web02. Both web servers listen on 80 and their NSG lets the client subnet in, yet every request gets 502 Bad Gateway. Find out why, fix it, and check the shop from the internet too.`,
  hint: "Application Gateway is a reverse proxy: it ends the client's connection and opens a new one to the backend from an address in its own subnet. Its health probes come from there too.",
  doneText: "Both backends are healthy and the shop answers 200 from client01 and from the internet. Unlike Load Balancer, Application Gateway doesn't pass the client's IP through: backends see the gateway's instance addresses (the client is in X-Forwarded-For), so backend NSGs must allow the gateway subnet. Only the gateway subnet itself needs rules for the clients.",
  template: agwLab,
  steps: [
    {
      id: "see-502",
      title: "See the 502",
      todo: `Open client01's Terminal and run curl http://${AGW_PRIVATE}.`,
      why: "The TCP connection to the listener works, so this isn't a routing or client-side NSG problem. 502 Bad Gateway is the gateway saying it has no healthy backend to send the request to.",
      link: href("vms", "vm-client01", "terminal"),
      linkLabel: "Open client01's terminal",
      done: (c) => c.visited.includes(`http:502:vm-client01:${AGW_PRIVATE}`) || c.visited.includes(`http:200:vm-client01:${AGW_PRIVATE}`),
    },
    {
      id: "read-health",
      title: "Read the backend health",
      todo: "Open agw-shop, Backend health, and read why web01 and web02 are unhealthy.",
      why: "Backend health shows each target's probe result and the reason. The probe here is the default one: GET / on the backend setting's port, every 30 seconds, from the gateway's instances.",
      link: href("appgateways", "agw-shop", "backendhealth"),
      linkLabel: "Open agw-shop's backend health",
      done: (c) => c.visited.includes("appgateways/agw-shop/backendhealth"),
    },
    {
      id: "which-rule",
      title: "Find the rule that blocks the gateway",
      todo: "Open web01's Effective security rules and answer the question there: which rule decides TCP 80 from 10.80.0.4, one of agw-shop's instances?",
      why: "Allow-Clients-80 only names snet-client. The gateway's own connections come from snet-agw, which is part of VirtualNetwork, so Deny-VNet-Inbound (4000) drops them before the default rules are read.",
      link: href("vms", "vm-web01", "security"),
      linkLabel: "Open web01's effective security rules",
      done: (c) => c.visited.includes("answer:which-rule"),
      securityQuestion: { vmId: "vm-web01", srcIp: "10.80.0.4", dstIp: "10.80.1.4", protocol: "Tcp", port: 80, direction: "Inbound", label: "TCP 80 from 10.80.0.4 (an agw-shop instance)" },
    },
    {
      id: "allow-gateway",
      title: "Let the gateway subnet in",
      todo: "Open nsg-snet-web, Inbound security rules, and add an Allow rule for TCP 80 from 10.80.0.0/24 (snet-agw) with a priority below 4000 (say 110).",
      why: "Allow the whole gateway subnet, not single addresses: instances are added and replaced as the gateway scales or is updated, and each takes a new address from the subnet.",
      link: href("nsgs", "nsg-snet-web", "inbound"),
      linkLabel: "Open nsg-snet-web inbound rules",
      done: (c) => agwHealthy(c.t),
    },
    {
      id: "prove-it",
      title: "Get a 200",
      todo: `Run curl http://${AGW_PRIVATE} on client01 again.`,
      why: "The probes now pass, so the gateway forwards the request to web01 or web02 and returns its page. The backend sees an instance address as the source, which the new rule allows.",
      link: href("vms", "vm-client01", "terminal"),
      linkLabel: "Open client01's terminal",
      done: (c) => agwHealthy(c.t) && c.visited.includes(`http:200:vm-client01:${AGW_PRIVATE}`),
    },
    {
      id: "from-internet",
      title: "Try it from the internet",
      todo: `In Connection troubleshoot, test from the Internet client to ${AGW_PUBLIC} on TCP 80.`,
      why: "The public listener uses the same pool, so it works too, and nsg-snet-web needs no Internet rule: the internet client's connection ends at the gateway. If snet-agw had an NSG, that's where you'd allow the clients (and GatewayManager on 65200-65535).",
      link: href("troubleshoot"),
      linkLabel: "Open Connection troubleshoot",
      done: (c) => agwHealthy(c.t) && c.visited.includes(`http:200:internet:${AGW_PUBLIC}`),
    },
  ],
};

// ---- WAF lab
const WAF_IP = "10.80.0.10";
const WAF_ATTACK = `curl "http://${WAF_IP}/product?id=1' or '1'='1"`;
const WAF_SEARCH = `curl "http://${WAF_IP}/search?q=sql union select tutorial"`;
/** The WAF policy that inspects requests to agw-shop's private listener, if it's enabled. */
const shopWaf = (t: Topology) => {
  const gw = (t.appGateways ?? []).find((g) => g.id === "agw-shop");
  const l = gw?.listeners.find((x) => x.frontend === "Private" && x.port === 80);
  const p = gw && gw.sku === "WAF_v2" ? effectiveWafPolicy(t, gw, l)?.policy : undefined;
  return p && (p.state ?? "Enabled") === "Enabled" ? p : undefined;
};
const wafReq = (uri: string) => ({ ...defaultRequest(WAF_IP), uri });
const blocks = (t: Topology, uri: string) => { const p = shopWaf(t); return !!p && evaluateWaf(p, wafReq(uri), "10.80.2.4").blocked; };
const wafPrevention = (t: Topology) => shopWaf(t)?.mode === "Prevention";
const ATTACK_URI = "/product?id=1'%20or%20'1'='1";
const SEARCH_URI = "/search?q=sql%20union%20select%20tutorial";
/** Prevention, the injection still blocked, the search let through, and rule 942100 still on. */
const wafTuned = (t: Topology) => wafPrevention(t) && blocks(t, ATTACK_URI) && !blocks(t, SEARCH_URI) && !(shopWaf(t)!.disabledRules ?? []).includes("942100");

export const WAF_LAB: Lab = {
  id: "waf-detection",
  title: "The WAF lets SQL injection through",
  goal: `agw-shop (private ${WAF_IP}) was moved to the WAF_v2 tier with the policy waf-shop, so the bookshop should be protected from SQL injection. It isn't: an injection on the product page still reaches web01 and web02. Make the WAF block it, without breaking the shop's search box.`,
  hint: "A WAF policy has a mode. Read the WAF log that curl prints under each answer: it names the rule that matched and the part of the request it matched in.",
  doneText: "waf-shop now blocks the injection and lets the search through. The tuning order is Learn's: start in Detection, read the logs, fix false positives with exclusions (or custom rules) for the one field that needs it, then switch to Prevention. Disabling a whole rule like 942100 would have let the injection through again, and the mandatory rule 949110 can't be disabled at all.",
  template: wafLab,
  steps: [
    {
      id: "see-detected",
      title: "Send an injection",
      todo: `Open client01's Terminal and run ${WAF_ATTACK}`,
      why: "The page comes back (200) from a backend, and the WAF log under it says 942100 matched in ARGS:id with action Detected. The WAF saw the attack and let it through anyway.",
      link: href("vms", "vm-client01", "terminal"),
      linkLabel: "Open client01's terminal",
      done: (c) => c.visited.some((m) => /^waf-match:942100:ARGS:id:(detected|blocked):vm-client01:/.test(m)),
    },
    {
      id: "read-mode",
      title: "Find out why it wasn't blocked",
      todo: "Open waf-shop, Policy settings, and read its mode.",
      why: "New WAF policies start in Detection mode: requests are inspected and logged, but nothing is blocked. That's the right way to start (you see what would be blocked before anyone is affected), but the policy has to be moved to Prevention to protect anything.",
      link: href("wafpolicies", "waf-shop", "settings"),
      linkLabel: "Open waf-shop's policy settings",
      done: (c) => c.visited.includes("wafpolicies/waf-shop/settings") || wafPrevention(c.t),
    },
    {
      id: "prevention",
      title: "Switch to Prevention",
      todo: "In waf-shop's Policy settings, change the mode to Prevention and save.",
      why: "In Prevention mode a request whose anomaly score reaches 5 is blocked by the mandatory rule 949110 with 403 Forbidden. One Critical match (942100 scores 5) is enough.",
      link: href("wafpolicies", "waf-shop", "settings"),
      linkLabel: "Open waf-shop's policy settings",
      done: (c) => wafPrevention(c.t),
    },
    {
      id: "blocked",
      title: "See the injection blocked",
      todo: `Run ${WAF_ATTACK} on client01 again.`,
      why: "Now the gateway answers 403 itself and the request never reaches a backend. The log shows 942100 (Blocked) and 949110, Inbound Anomaly Score Exceeded.",
      link: href("vms", "vm-client01", "terminal"),
      linkLabel: "Open client01's terminal",
      done: (c) => wafPrevention(c.t) && c.visited.some((m) => m.startsWith("waf-match:942100:ARGS:id:blocked:vm-client01:")),
    },
    {
      id: "false-positive",
      title: "Search the shop",
      todo: `A customer looks for a SQL book. Run ${WAF_SEARCH}`,
      why: "403 again, but this is a real customer. The log says 942100 matched in ARGS:q, the search box: the words union select look like SQL to the rule. That's a false positive, and Detection mode's logs are where you find them before switching.",
      link: href("vms", "vm-client01", "terminal"),
      linkLabel: "Open client01's terminal",
      done: (c) => c.visited.some((m) => m.startsWith("waf-match:942100:ARGS:q:blocked:vm-client01:")) || wafTuned(c.t),
    },
    {
      id: "exclude",
      title: "Exclude the search box, not the rule",
      todo: "Open waf-shop, Managed rules, and add an exclusion: RequestArgNames, Equals, q. Keep 942100 enabled and the policy in Prevention.",
      why: "An exclusion stops the managed rules from inspecting that one field, so the search works and every other field (like id on the product page) is still checked by 942100. Disabling 942100 would fix the search and let the injection back in, and 949110 can't be disabled.",
      link: href("wafpolicies", "waf-shop", "managed"),
      linkLabel: "Open waf-shop's managed rules",
      done: (c) => wafTuned(c.t),
    },
    {
      id: "prove-it",
      title: "Search again",
      todo: `Run ${WAF_SEARCH} on client01, then the injection once more.`,
      why: "The search gets 200 with nothing in the WAF log, and the injection on id is still blocked. Test both: a WAF change that fixes one request can quietly open another.",
      link: href("vms", "vm-client01", "terminal"),
      linkLabel: "Open client01's terminal",
      done: (c) => wafTuned(c.t) && c.visited.includes(`waf-uri:passed:vm-client01:${WAF_IP}/search`),
    },
  ],
};

const ORDERS = "10.60.2.4";
/** Has the deployed network got an inbound allow for TCP 8080 from web01 to app01? */
const ordersOpen = (t: Topology) => {
  const vm = t.vms.find((v) => v.name === "app01");
  return !!vm && securityVerdict(t, vm, { srcIp: "10.60.1.4", dstIp: ORDERS, protocol: "Tcp", port: 8080 }, "Inbound").allowed;
};
/** A commit after the initial one that changed main.bicep. */
const committedBicep = (t: Topology) => !!t.devops && t.devops.repo.commits.slice(0, -1).some((c) => c.changed.includes("main.bicep"));
const deployed = (c: LabContext) => c.visited.includes("pipeline-run:succeeded") && c.visited.includes("pipeline-deployed");

export const PIPELINE_LAB: Lab = {
  id: "devops-deploy-change",
  title: "Deploy a change through the pipeline",
  goal: `The orders API on app01 (${ORDERS}, TCP 8080) has to be reachable from web01. The network is managed as code: change main.bicep in the DevOps repo, commit it, and let the pipeline preview and deploy it. Then prove it from web01's terminal.`,
  hint: "In the repo, nsg-snet-app's securityRules list is what Azure gets. Copy the Allow-SSH-From-Web rule, give the copy its own name, a free priority below 4000 and port 8080.",
  doneText: "The rule went from a commit, through what-if, to Azure, and web01 reaches the orders API. That's the whole infrastructure-as-code loop: change the code, review the preview, deploy, verify.",
  template: pipelineLab,
  steps: [
    {
      id: "see-closed",
      title: "See the port closed",
      todo: `Open web01's Terminal and run nc -zv ${ORDERS} 8080.`,
      why: "Start from evidence. nsg-snet-app allows SSH from the web subnet and then denies everything else from VirtualNetwork (priority 4000 beats the default AllowVnetInBound at 65000), so 8080 times out.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => c.visited.includes(`denied-by:nsg-snet-app:vm-web01:${ORDERS}`) || c.visited.includes(`fail-at:nsg:vm-web01:${ORDERS}`) || deployed(c),
    },
    {
      id: "open-repo",
      title: "Find the NSG in the repo",
      todo: "Open the DevOps project's Files and look at main.bicep. Find the resource nsg_snet_app and its securityRules.",
      why: "The repo is the source of truth: the pipeline deploys main.bicep, not what you click in the portal. A rule added in the portal is drift, and the next deployment of this NSG puts its rules back to what the template says.",
      link: href("devops", "repos", "main.bicep"),
      linkLabel: "Open main.bicep",
      done: (c) => c.visited.includes("repo-file:main.bicep") || committedBicep(c.t),
    },
    {
      id: "commit",
      title: "Add the rule and commit it",
      todo: "Click Edit main.bicep. In nsg_snet_app's securityRules, copy the Allow-SSH-From-Web block and change the copy to name 'Allow-Web-8080', priority 110 and destinationPortRange '8080'. Write a commit message and Commit.",
      why: "Each rule needs a unique name and a unique priority (100 to 4096) per direction. 110 sits before Deny-VNet-Inbound (4000), so it's read first. A commit message says why the change was made, which the run history shows later.",
      link: href("devops", "repos", "main.bicep"),
      linkLabel: "Open main.bicep",
      done: (c) => committedBicep(c.t),
    },
    {
      id: "run",
      title: "Run the pipeline and read the what-if",
      todo: "Open Pipelines and click Run pipeline. In the run log, read the Validate stage: the what-if lists ~ Modify on nsg-snet-app. The Deploy stage then deploys it.",
      why: "What-if shows what a deployment would create (+), delete (-) or modify (~) before anything changes. In incremental mode, resources the template doesn't mention are left alone; only nsg-snet-app should change here. If it says more, stop and look.",
      link: href("devops", "pipelines"),
      linkLabel: "Open Pipelines",
      done: (c) => committedBicep(c.t) && deployed(c),
    },
    {
      id: "see-portal",
      title: "See the change in the portal",
      todo: "Open app01's Effective security rules and answer the question there: which rule decides TCP 8080 from web01 now?",
      why: "The pipeline changed Azure, so the portal shows the deployed rule. Effective security rules is how you confirm what a NIC really gets, whoever made the change.",
      link: href("vms", "vm-app01", "security"),
      linkLabel: "Open app01's effective security rules",
      done: (c) => deployed(c) && ordersOpen(c.t) && c.visited.includes("answer:see-portal"),
      securityQuestion: { vmId: "vm-app01", srcIp: "10.60.1.4", dstIp: ORDERS, protocol: "Tcp", port: 8080, direction: "Inbound", label: "TCP 8080 from web01 (10.60.1.4)" },
    },
    {
      id: "prove-it",
      title: "Prove it from web01",
      todo: `In web01's Terminal, run nc -zv ${ORDERS} 8080 (or curl http://${ORDERS}:8080).`,
      why: "A deployment that succeeded only proves Azure accepted the template. A test from the client proves the change does what it was meant to.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => deployed(c) && ordersOpen(c.t) && c.visited.includes(`pass:vm-web01:${ORDERS}`),
    },
  ],
};

const SP_NAME = automaticSpName("PacketWalk", "sc-packetwalk");
/** Can the pipeline's identity write everything main.bicep holds (network and compute) in the resource group? */
const pipelineCanDeploy = (t: Topology) => {
  const sp = t.devops?.serviceConnections.find((x) => x.name === "sc-packetwalk")?.principalId;
  return !!sp && ["Microsoft.Network/networkSecurityGroups/write", "Microsoft.Network/virtualNetworks/write", "Microsoft.Network/networkInterfaces/write", "Microsoft.Compute/virtualMachines/write"]
    .every((a) => checkAccess(t, sp, a, `${RG_SCOPE}/providers/${a.split("/").slice(0, 2).join("/")}/x`).allowed);
};

export const PIPELINE_ACCESS_LAB: Lab = {
  id: "devops-pipeline-access",
  title: "The pipeline can't deploy",
  goal: `Nora committed a rule that opens the orders API (${ORDERS}, TCP 8080) to web01, but the pipeline fails to deploy it. Find out why from the run log, give the pipeline's identity what it needs on the resource group (no more), and get the change deployed.`,
  hint: "The pipeline signs in through its service connection, as a service principal. A Bicep deployment writes every resource in the template, network and VMs alike.",
  doneText: "The pipeline's identity can now write what the template holds, and the change is deployed. When a pipeline gets AuthorizationFailed, the client and object id in the message are the service connection's identity, not you.",
  template: pipelineAccessLab,
  steps: [
    {
      id: "run-fails",
      title: "Run the pipeline",
      todo: "Open Pipelines and click Run pipeline. The Validate stage passes; the Deploy stage fails.",
      why: "What-if only previews. The deployment itself checks, before changing anything, that the caller may write every resource in the template, so nothing is half-deployed.",
      link: href("devops", "pipelines"),
      linkLabel: "Open Pipelines",
      done: (c) => c.visited.includes("pipeline-run:failed") && c.visited.some((v) => v.startsWith("pipeline-denied:Microsoft.Network/")),
    },
    {
      id: "read-error",
      title: "Read the error and find the identity",
      todo: "In the failed run's Deploy log, read the AuthorizationFailed error: which client, which action, which resource? Then open Service connections and find sc-packetwalk's identity and its roles.",
      why: `The client in the error is the service principal behind sc-packetwalk (${SP_NAME}), not the person who started the run. It holds Virtual Machine Contributor, which can write VMs and NICs but not the virtual network or the NSG.`,
      link: href("devops", "connections"),
      linkLabel: "Open Service connections",
      done: (c) => c.visited.includes("devops:connections") || pipelineCanDeploy(c.t),
    },
    {
      id: "grant",
      title: "Give the identity the missing role",
      todo: `On the resource group's Access control (IAM), add a role assignment: Network Contributor for ${SP_NAME}. Keep Virtual Machine Contributor, because the template also writes the VMs.`,
      why: "Least privilege: Network Contributor plus Virtual Machine Contributor covers what this template deploys. Contributor would work too. Owner would also let the pipeline assign roles to anyone, which a deployment pipeline shouldn't be able to do.",
      link: href("resourcegroup", "iam"),
      linkLabel: "Open the resource group's IAM",
      done: (c) => pipelineCanDeploy(c.t),
    },
    {
      id: "rerun",
      title: "Run it again",
      todo: "Run the pipeline again (Run again on the failed run, or from Pipelines). This time the Deploy stage succeeds.",
      why: "Role assignments apply to the next sign-in: each run's AzureCLI@2 step signs in afresh, so a new run picks up the new role.",
      link: href("devops", "pipelines"),
      linkLabel: "Open Pipelines",
      done: (c) => pipelineCanDeploy(c.t) && deployed(c),
    },
    {
      id: "prove-it",
      title: "Prove it from web01",
      todo: `In web01's Terminal, run nc -zv ${ORDERS} 8080.`,
      why: "The deployment succeeding shows Azure accepted it; the test shows the rule does what Nora meant.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => deployed(c) && ordersOpen(c.t) && c.visited.includes(`pass:vm-web01:${ORDERS}`),
    },
  ],
};

const TOOLS = "10.61.1.4";
/** vnet-shared, tools01 and both peerings are still there. */
const sharedIntact = (t: Topology) => t.vnets.some((v) => v.id === "vnet-shared") && t.vms.some((v) => v.id === "vm-tools01") && peeringState(t, "vnet-orders", "vnet-shared") === "Connected";
const safeCache = new Map<string, boolean>();
/**
 * Would the pipeline's deployment, as committed now, leave the shared VNet alone? Reads the mode from
 * the `az deployment group create` line and deploys main.bicep against the current network (pure,
 * nothing is kept). Either fix counts: incremental mode, or complete mode with the drift in code.
 */
const deploySafe = (t: Topology) => {
  if (!t.devops) return false;
  const yaml = repoFile(t.devops, "azure-pipelines.yml")?.content ?? "";
  const bicep = repoFile(t.devops, "main.bicep")?.content ?? "";
  const create = yaml.split("\n").find((l) => /az deployment group create/.test(l)) ?? "";
  const complete = /--mode\s+complete/i.test(create);
  const k = `${complete}|${bicep}|${JSON.stringify([t.vnets, t.peerings, t.vms])}`;
  const hit = safeCache.get(k);
  if (hit !== undefined) return hit;
  const tpl = parseNetworkText(bicep);
  const r = tpl.errors.length ? undefined : deployTemplate(t, tpl.topology, { mode: complete ? "Complete" : "Incremental" });
  const ok = !!r && !r.errors.length && sharedIntact(r.after);
  if (safeCache.size > 50) safeCache.clear();
  safeCache.set(k, ok);
  return ok;
};

export const COMPLETE_MODE_LAB: Lab = {
  id: "devops-complete-mode",
  title: "What-if wants to delete your peering",
  goal: `Nora's commit opens the orders API (${ORDERS}, TCP 8080) to web01. The pipeline now waits for your approval before it deploys to packetwalk-prod. Read its what-if before you approve: the platform team's vnet-shared (tools01, ${TOOLS}) and its peering with vnet-orders aren't in the repo. Deploy Nora's change without losing them.`,
  hint: "Look at the --mode on the az deployment group lines in azure-pipelines.yml, and at which resources the what-if marks with a minus.",
  doneText: "Nora's rule is deployed and the shared VNet, tools01 and the peering survived. Complete mode deletes whatever the template doesn't define, so drift becomes deletion. Read every what-if before approving, and prefer incremental mode (or deployment stacks) for deletes.",
  template: completeModeLab,
  steps: [
    {
      id: "run",
      title: "Run the pipeline",
      todo: "Open Pipelines and click Run pipeline. The Validate stage runs what-if; the Deploy stage then waits for approval on packetwalk-prod.",
      why: "The environment's approval check pauses the run before any deployment job touches Azure. That pause is only worth something if the approver reads what the run is about to do.",
      link: href("devops", "pipelines"),
      linkLabel: "Open Pipelines",
      done: (c) => c.visited.includes("pipeline-run:waiting") || c.visited.some((v) => v.startsWith("pipeline-rejected:")),
    },
    {
      id: "reject",
      title: "Read the what-if and reject the run",
      todo: "Open the waiting run and expand Preview changes (what-if) in the Validate stage. Besides ~ Modify on nsg-snet-app, it shows - Delete on vnet-shared, tools01, its NIC and the peering. Reject the run with a comment saying why.",
      why: "The pipeline deploys with --mode Complete: Resource Manager deletes resources in the resource group that the template doesn't define. vnet-shared was built in the portal, so it isn't in main.bicep. Its peering to vnet-orders goes with it, and web01 loses the route to tools01.",
      link: href("devops", "runs"),
      linkLabel: "Open Runs",
      done: (c) => c.visited.some((v) => v.startsWith("pipeline-rejected:")),
    },
    {
      id: "fix",
      title: "Make the deployment leave vnet-shared alone",
      todo: "Edit azure-pipelines.yml and change --mode Complete to --mode Incremental on both az deployment group lines (what-if and create), then commit. (Or keep complete mode and add vnet-shared, its subnet, tools01 and both peerings to main.bicep.)",
      why: "Incremental mode, the default, leaves resources that aren't in the template alone. Learn recommends against complete mode and points to deployment stacks for deletes. Change the what-if line too, so the preview matches what the deployment does.",
      link: href("devops", "repos", "azure-pipelines.yml"),
      linkLabel: "Open azure-pipelines.yml",
      done: (c) => deploySafe(c.t) || (c.visited.includes("pipeline-deployed") && sharedIntact(c.t) && ordersOpen(c.t)),
    },
    {
      id: "approve",
      title: "Run again, read the what-if, approve",
      todo: "Run the pipeline again. This time the what-if shows ~ Modify on nsg-snet-app and * Ignore for vnet-shared. Approve the run.",
      why: "* Ignore means the resource exists but isn't in the template, and the deployment won't touch it. Only the change Nora meant is deployed.",
      link: href("devops", "pipelines"),
      linkLabel: "Open Pipelines",
      done: (c) => c.visited.includes("pipeline-deployed") && sharedIntact(c.t) && ordersOpen(c.t),
    },
    {
      id: "prove-it",
      title: "Prove both from web01",
      todo: `In web01's Terminal, run nc -zv ${ORDERS} 8080 and ping ${TOOLS}.`,
      why: "One test proves the change works, the other that nothing else broke. Checking what you didn't mean to change is as important as checking what you did.",
      link: href("vms", "vm-web01", "terminal"),
      linkLabel: "Open web01's terminal",
      done: (c) => c.visited.includes("pipeline-deployed") && sharedIntact(c.t) && ordersOpen(c.t) && c.visited.includes(`pass:vm-web01:${ORDERS}`) && c.visited.includes(`pass:vm-web01:${TOOLS}`),
    },
  ],
};


// ---- DNS Private Resolver: spokes resolve the hub's private zone and an on-premises domain.
const RES_API = "api.internal.contoso.com";
const RES_SRV = "srv.corp.contoso.com";
/** The resolver's inbound endpoint address (10.0.0.4 unless the learner changed it). */
const resolverInbound = (t: Topology) => {
  const ep = t.dnsResolvers?.find((r) => r.id === "dnspr-hub")?.inboundEndpoints[0];
  return ep ? inboundEndpointIp(t, ep) : undefined;
};
const spokeUsesResolver = (t: Topology) => {
  const ip = resolverInbound(t);
  return !!ip && (t.vnets.find((v) => v.id === "vnet-spoke1")?.dnsServers ?? []).includes(ip);
};

export const RESOLVER_LAB: Lab = {
  id: "dns-private-resolver",
  title: "The spoke can't resolve hub or on-premises names",
  goal: `app01 in vnet-spoke1 needs two names: ${RES_API} (a private zone linked to the hub only) and ${RES_SRV} (served by dc01, the on-premises DNS server at 10.100.1.4). A DNS Private Resolver, dnspr-hub, already sits in the hub with an inbound and an outbound endpoint, but nothing uses it yet. Make both names resolve from the spoke without linking the zone to every spoke or running DNS VMs in Azure.`,
  hint: "The inbound endpoint is an IP address in the hub that answers like Azure DNS asked from the hub, so it sees the hub's zone links. A forwarding ruleset sends chosen domains out through the outbound endpoint to other DNS servers. vnet-onprem stands in for an on-premises site (VPN isn't simulated yet).",
  doneText: "The spoke now asks the resolver's inbound endpoint, which answers the hub's private zones and, because frs-hub is linked to the hub, forwards corp.contoso.com through out-01 to dc01. That's the centralized design from Learn's Private Resolver architecture guide: one set of zone links and rules in the hub, and every spoke just points its DNS servers at the inbound endpoint. On-premises DNS servers can conditionally forward Azure names to the same inbound endpoint.",
  template: resolverLab,
  steps: [
    {
      id: "see-failure",
      title: "See the hub's private name fail from the spoke",
      todo: `Open app01's Terminal and run nslookup ${RES_API}.`,
      why: "app01 uses Azure-provided DNS (168.63.129.16), which only answers from private zones linked to app01's own VNet. internal.contoso.com is linked to vnet-hub, so the spoke gets NXDOMAIN.",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => c.visited.includes(`dns:vm-app01:${RES_API}:nx`),
    },
    {
      id: "read-inbound",
      title: "Find the inbound endpoint's address",
      todo: "Open dnspr-hub, Inbound endpoints, and note in-01's IP address.",
      why: "An inbound endpoint gets a private IP in its own delegated subnet. With Dynamic allocation that's the subnet's fifth address (10.0.0.4 in 10.0.0.0/28). Queries sent there are answered as if Azure DNS were asked from the hub.",
      link: href("dnsresolvers", "dnspr-hub", "inbound"),
      linkLabel: "Open dnspr-hub's inbound endpoints",
      done: (c) => c.visited.includes("dnsresolvers/dnspr-hub/inbound"),
    },
    {
      id: "spoke-dns",
      title: "Point the spoke at the inbound endpoint",
      todo: "In vnet-spoke1, DNS servers, choose Custom and add the inbound endpoint's IP.",
      why: "Custom DNS servers on a VNet are handed to every VM by DHCP. The spoke doesn't need its own zone links any more: the hub's links answer for it.",
      link: href("vnets", "vnet-spoke1", "dns"),
      linkLabel: "Open vnet-spoke1's DNS servers",
      done: (c) => spokeUsesResolver(c.t) && resolveForVnet(c.t, "vnet-spoke1", RES_API).addresses.includes("10.0.1.4"),
    },
    {
      id: "lookup-api",
      title: "Resolve the hub's private name",
      todo: `Run nslookup ${RES_API} on app01 again.`,
      why: "The answer, 10.0.1.4, comes from the inbound endpoint (Server: 10.0.0.4). app01 may need to renew its DHCP lease in real Azure (or restart) to pick up new DNS servers.",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => spokeUsesResolver(c.t) && c.visited.includes(`dns:vm-app01:${RES_API}:10.0.1.4`),
    },
    {
      id: "see-corp-fail",
      title: "See the on-premises name fail",
      todo: `Run nslookup ${RES_SRV} on app01.`,
      why: "The inbound endpoint only knows Azure: the hub's zone links and public DNS. corp.contoso.com lives on dc01, so nothing sends the question there yet.",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => spokeUsesResolver(c.t) && c.visited.includes(`dns:vm-app01:${RES_SRV}:nx`),
    },
    {
      id: "ruleset",
      title: "Forward corp.contoso.com to dc01",
      todo: "Create a DNS forwarding ruleset (for example frs-hub) on dnspr-hub's outbound endpoint out-01, add a rule for corp.contoso.com. with destination 10.100.1.4:53, and link the ruleset to vnet-hub.",
      why: "Rules are matched on the longest domain suffix and sent from the outbound endpoint's subnet. Link the ruleset to the hub, where the inbound endpoint lives: every query arriving there is processed by it. Linking it to the spoke wouldn't help, because the spoke now uses custom DNS servers.",
      link: href("dnsrulesets"),
      linkLabel: "Open DNS forwarding rulesets",
      done: (c) => resolveForVnet(c.t, "vnet-spoke1", RES_SRV).addresses.includes("10.100.1.20"),
    },
    {
      id: "lookup-corp",
      title: "Resolve the on-premises name",
      todo: `Run nslookup ${RES_SRV} on app01 again.`,
      why: "app01 asks the inbound endpoint, the hub's ruleset matches corp.contoso.com, and out-01 forwards to dc01, which answers 10.100.1.20.",
      link: href("vms", "vm-app01", "terminal"),
      linkLabel: "Open app01's terminal",
      done: (c) => c.visited.includes(`dns:vm-app01:${RES_SRV}:10.100.1.20`),
    },
  ],
};

// ---- Route Server: an NVA advertises the spokes' ranges over BGP, but the spokes never get the routes.
const rsSessionsUp = (t: Topology) => {
  const rs = t.routeServers?.find((r) => r.id === "rs-hub");
  const st = rs ? peerStatuses(t, rs) : [];
  return st.some((p) => p.vm?.id === "vm-nva01" && p.sessions.every((s) => s.state === "Established"));
};
const rsSpokeVia = (t: Topology, subnetId: string, ip: string) => lookupRoute(t, subnetId, ip)?.nextHopIp === "10.0.2.4";

export const ROUTE_SERVER_LAB: Lab = {
  id: "route-server",
  title: "The spokes can't use the BGP appliance's routes",
  goal: "nva01 in the hub runs a BGP router (AS 65001) that advertises both spokes' ranges, 10.1.0.0/16 and 10.2.0.0/16, to Azure Route Server rs-hub. Yet vm-spoke1 can't ping vm-spoke2. Get spoke-to-spoke traffic flowing through nva01 without writing a single route table.",
  hint: "Two things are wrong. Check the BGP sessions on rs-hub's Peers tab, then think about which VNets Route Server programs its routes into: its own, and peered VNets that use it as their remote gateway.",
  doneText: "Route Server learned the spokes' ranges from nva01 over BGP and programmed them into the hub and into both spokes, because the spoke peerings use the hub's Route Server (gateway transit on the hub side, \"use remote gateways\" on the spoke side). Route Server never touches the packets: they go straight to nva01, which forwards them over the peering. Learn calls this route injection in spokes; it replaces a route table per spoke.",
  template: routeServerLab,
  steps: [
    {
      id: "see-failure",
      title: "See the failure",
      todo: "Open vm-spoke1's Terminal and run ping 10.2.1.4 (vm-spoke2).",
      why: "Start from evidence. The ping fails before it leaves vnet-spoke1.",
      link: href("vms", "vm-spoke1", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => c.visited.some((v) => v.startsWith("fail-at:") && v.endsWith(":vm-spoke1:10.2.1.4")),
    },
    {
      id: "read-routes",
      title: "Read vm-spoke1's effective routes",
      todo: "Open vm-spoke1's Effective routes and answer the question there: which route does 10.2.1.4 match?",
      why: "vnet-spoke1 is peered with the hub only, and peering isn't transitive, so 10.2.1.4 falls into Azure's 10.0.0.0/8 system route with next hop None. No route learned over BGP shows up (that would have source \"Virtual network gateway\").",
      link: href("vms", "vm-spoke1", "routes"),
      linkLabel: "Open vm-spoke1's effective routes",
      done: (c) => c.visited.includes("answer:read-routes"),
      routeQuestion: { vmId: "vm-spoke1", ip: "10.2.1.4", target: "vm-spoke2" },
    },
    {
      id: "read-peers",
      title: "Check the BGP sessions",
      todo: "Open rs-hub, Peers, and read why the sessions with nva01 aren't connected.",
      why: "Route Server only learns routes over an established BGP session, one with each of its two instances (10.0.1.4 and 10.0.1.5). Both sides must agree on the ASNs: the peer's ASN on Route Server must be the NVA's own, and the NVA must use remote AS 65515 for Route Server.",
      link: href("routeservers", "rs-hub", "peers"),
      linkLabel: "Open rs-hub's peers",
      done: (c) => c.visited.includes("routeservers/rs-hub/peers"),
    },
    {
      id: "fix-asn",
      title: "Fix the peer's ASN",
      todo: "nva01's router is AS 65001, but the peer on rs-hub says 65010. Delete peer nva01 and add it again with IP 10.0.2.4 and ASN 65001.",
      why: "A BGP peer on Route Server can't be edited in place: you delete it and add it again. With the right remote AS, both sessions come up and Route Server learns 10.1.0.0/16 and 10.2.0.0/16 with next hop 10.0.2.4.",
      link: href("routeservers", "rs-hub", "peers"),
      linkLabel: "Open rs-hub's peers",
      done: (c) => rsSessionsUp(c.t),
    },
    {
      id: "read-learned",
      title: "See what Route Server learned",
      todo: "Open rs-hub, Learned routes. Then think: vm-spoke1 still has no route to 10.2.0.0/16. Why?",
      why: "Route Server programs learned routes into the VMs of its own VNet, and of peered VNets that use it as their remote gateway. The spokes' peerings don't, so the routes stop at the hub.",
      link: href("routeservers", "rs-hub", "learned"),
      linkLabel: "Open rs-hub's learned routes",
      done: (c) => rsSessionsUp(c.t) && c.visited.includes("routeservers/rs-hub/learned"),
    },
    {
      id: "transit",
      title: "Let the spokes use the hub's Route Server",
      todo: "On vnet-hub's Peerings tab, turn on gateway transit for hub-to-spoke1 and hub-to-spoke2. Then on vnet-spoke1 and vnet-spoke2, turn on \"use the remote virtual network's gateway or Route Server\" for their peering to the hub.",
      why: "The hub side has to allow gateway transit before a spoke can use remote gateways (Azure refuses it otherwise). Each spoke then gets nva01's routes, so traffic to the other spoke goes to 10.0.2.4. Both spokes need it: the reply has to come back through nva01 too.",
      link: href("vnets", "vnet-hub", "peerings"),
      linkLabel: "Open vnet-hub's peerings",
      done: (c) => rsSpokeVia(c.t, "snet-spoke1-app", "10.2.1.4") && rsSpokeVia(c.t, "snet-spoke2-app", "10.1.1.4"),
    },
    {
      id: "prove-it",
      title: "Ping through the appliance",
      todo: "Run ping 10.2.1.4 on vm-spoke1 again.",
      why: "The ping now goes vm-spoke1, nva01, vm-spoke2, and back the same way. The spokes' effective routes show 10.2.0.0/16 and 10.1.0.0/16 with source Virtual network gateway and next hop 10.0.2.4.",
      link: href("vms", "vm-spoke1", "terminal"),
      linkLabel: "Open vm-spoke1's terminal",
      done: (c) => c.visited.includes("pass-via:vm-nva01:vm-spoke1:10.2.1.4"),
    },
  ],
};

const vpnBranchToSpoke = (t: Topology) => lookupRoute(t, "snet-branch-servers", "10.1.1.4")?.nextHopType === "VirtualNetworkGateway";
const vpnSpokeToBranch = (t: Topology) => lookupRoute(t, "snet-spoke1-app", "192.168.1.4")?.nextHopType === "VirtualNetworkGateway";

export const VPN_LAB: Lab = {
  id: "vpn-branch",
  title: "The branch office can't reach the spoke",
  goal: "A site-to-site VPN joins the branch office (vnet-branch stands in for it, with vgw-branch as its VPN device) to vnet-hub. branch01 can reach vm-hub01 over the tunnel, but not vm-spoke1 in vnet-spoke1, which is peered with the hub. Make branch01 reach vm-spoke1 through the tunnel.",
  hint: "Traffic needs a route both ways. Ask what the branch's VPN device sends into the tunnel (its local network gateway for Azure), and whether the spoke knows about the gateway in the hub at all.",
  doneText: "The branch now sends 10.1.0.0/16 into the tunnel because lgw-azure lists it (or because BGP advertises it), and vm-spoke1 has a route back to 192.168.0.0/16 because its peering uses the hub's VPN gateway (gateway transit on the hub side, \"use remote gateways\" on the spoke side). Learn's FAQ: with BGP the gateway advertises the VNet's prefixes and those of spokes using gateway transit, so new spokes appear at the branch without editing anything; with static routing every on-premises device needs the new prefix by hand.",
  template: vpnLab,
  steps: [
    {
      id: "see-hub",
      title: "The tunnel works for the hub",
      todo: "Open branch01's Terminal and run ping 10.0.1.4 (vm-hub01).",
      why: "Start from what works: both connections use the same pre-shared key, so the tunnel is up and the hub's address space is routed through it. The trace goes branch01, vgw-branch, vgw-hub, vm-hub01.",
      link: href("vms", "vm-branch01", "terminal"),
      linkLabel: "Open branch01's terminal",
      done: (c) => c.visited.includes("pass-via:vgw-hub:vm-branch01:10.0.1.4"),
    },
    {
      id: "see-failure",
      title: "But not for the spoke",
      todo: "On branch01, run ping 10.1.1.4 (vm-spoke1).",
      why: "Same tunnel, different destination. The ping fails before it leaves vnet-branch.",
      link: href("vms", "vm-branch01", "terminal"),
      linkLabel: "Open branch01's terminal",
      done: (c) => c.visited.some((v) => v.startsWith("fail-at:") && v.endsWith(":vm-branch01:10.1.1.4")),
    },
    {
      id: "read-routes",
      title: "Read branch01's effective routes",
      todo: "Open branch01's Effective routes and answer the question there: which route does 10.1.1.4 match?",
      why: "The gateway route (source Virtual network gateway) covers only 10.0.0.0/16, the prefix the branch's local network gateway for Azure lists. 10.1.1.4 falls into Azure's 10.0.0.0/8 system route with next hop None.",
      link: href("vms", "vm-branch01", "routes"),
      linkLabel: "Open branch01's effective routes",
      done: (c) => c.visited.includes("answer:read-routes"),
      routeQuestion: { vmId: "vm-branch01", ip: "10.1.1.4", target: "vm-spoke1" },
    },
    {
      id: "read-lng",
      title: "Look at the branch's view of Azure",
      todo: "Open lgw-azure, the local network gateway vgw-branch uses for its connection to the hub.",
      why: "A local network gateway lists the prefixes behind the other end of the tunnel, and they become static routes. In a real branch this is the on-premises VPN device's configuration; here vgw-branch plays that device. lgw-azure lists 10.0.0.0/16 only: nobody added the spoke.",
      link: href("localgateways", "lgw-azure"),
      linkLabel: "Open lgw-azure",
      done: (c) => c.visited.some((v) => v.startsWith("localgateways/lgw-azure")),
    },
    {
      id: "fix-branch",
      title: "Send the spoke's traffic into the tunnel",
      todo: "On lgw-azure's Configuration, add 10.1.0.0/16 to the address space. (Or, for extra credit, use BGP instead: turn BGP on for both gateways with different ASNs, give each local network gateway the other side's ASN and BGP peer IP, and turn BGP on for both connections.)",
      why: "With static routing the branch only sends what its local network gateway lists. With BGP, vgw-hub advertises its VNet and the spokes that use it, so the branch learns 10.1.0.0/16 by itself.",
      link: href("localgateways", "lgw-azure", "configuration"),
      linkLabel: "Open lgw-azure's configuration",
      done: (c) => vpnBranchToSpoke(c.t),
    },
    {
      id: "transit",
      title: "Let the spoke use the hub's gateway",
      todo: "On vnet-hub's Peerings tab, turn on gateway transit for hub-to-spoke1. Then on vnet-spoke1's Peerings tab, turn on \"use the remote virtual network's gateway or Route Server\" for spoke1-to-hub.",
      why: "Without it the VPN gateway's routes stay in vnet-hub, so vm-spoke1 has no route back to 192.168.0.0/16 and the replies are dropped (next hop None). With it, vnet-spoke1 gets the gateway's routes and the hub's gateway accepts traffic for the spoke.",
      link: href("vnets", "vnet-hub", "peerings"),
      linkLabel: "Open vnet-hub's peerings",
      done: (c) => vpnSpokeToBranch(c.t),
    },
    {
      id: "prove-it",
      title: "Ping the spoke through the tunnel",
      todo: "Run ping 10.1.1.4 on branch01 again.",
      why: "The trace now goes branch01, vgw-branch, vgw-hub, then across the peering to vm-spoke1, and back the same way.",
      link: href("vms", "vm-branch01", "terminal"),
      linkLabel: "Open branch01's terminal",
      done: (c) => c.visited.includes("pass-via:vgw-hub:vm-branch01:10.1.1.4"),
    },
  ],
};

// ---- Route Server + VPN gateway: branch-to-branch, so the branch learns the SD-WAN appliance's routes.
const B2B_SITE = "10.200.1.4";
const b2bExchange = (t: Topology) => { const rs = t.routeServers?.find((r) => r.id === "rs-hub"); return rs ? routeExchange(t, rs) : undefined; };

export const B2B_LAB: Lab = {
  id: "route-server-vpn",
  title: "The branch can't reach the SD-WAN site",
  goal: `The hub has Azure Route Server rs-hub, an SD-WAN appliance nva01 (AS 65001) that advertises the SD-WAN site 10.200.0.0/16 to it, and a VPN gateway vgw-hub with a BGP site-to-site connection to a branch office (vnet-branch stands in for the branch, vgw-branch for its VPN device; vnet-sdwan stands in for the SD-WAN site behind nva01). branch01 can't reach site01 (${B2B_SITE}). Make the branch learn the SD-WAN routes over BGP, with no static prefixes, and ping site01 through nva01.`,
  hint: "Route Server and the VPN gateway don't pass routes to each other by default. Check rs-hub's Configuration, then read what Route Server needs from the VPN gateway, and what changing the gateway does to its BGP address.",
  doneText: "With branch-to-branch on, Route Server hands nva01's routes to vgw-hub, which advertises 10.200.0.0/16 to the branch over BGP (AS path 65515 65001), and nva01 learns the branch's 192.168.0.0/16 the same way. Learn's FAQ lists the gateway requirements: active-active and ASN 65515. Going active-active gave vgw-hub BGP addresses at the start of GatewaySubnet (10.0.255.4 and .5), so the branch's local network gateway had to follow. This is how SD-WAN and VPN (or ExpressRoute) branches reach each other through an Azure hub.",
  template: branchToBranchLab,
  steps: [
    {
      id: "see-failure",
      title: "See the failure",
      todo: `Open branch01's Terminal and run ping ${B2B_SITE} (site01).`,
      why: "Start from evidence. The ping dies before it reaches the tunnel.",
      link: href("vms", "vm-branch01", "terminal"),
      linkLabel: "Open branch01's terminal",
      done: (c) => c.visited.some((v) => v.startsWith("fail-at:") && v.endsWith(`:vm-branch01:${B2B_SITE}`)),
    },
    {
      id: "read-routes",
      title: "Read branch01's effective routes",
      todo: `Open branch01's Effective routes and answer the question there: which route does ${B2B_SITE} match?`,
      why: "The branch only knows what vgw-branch learned over BGP: vnet-hub's 10.0.0.0/16. Nothing covers 10.200.0.0/16, so it falls into Azure's 10.0.0.0/8 system route with next hop None.",
      link: href("vms", "vm-branch01", "routes"),
      linkLabel: "Open branch01's effective routes",
      done: (c) => c.visited.includes("answer:read-routes"),
      routeQuestion: { vmId: "vm-branch01", ip: B2B_SITE, target: "site01" },
    },
    {
      id: "read-advertised",
      title: "See what vgw-hub advertises",
      todo: "Open vgw-hub, BGP peers, and read the Advertised routes and the note about rs-hub.",
      why: "vgw-hub advertises its VNet's 10.0.0.0/16, but not 10.200.0.0/16, even though Route Server learned it from nva01. By default Route Server doesn't propagate routes between NVAs and the virtual network gateway.",
      link: href("vpngateways", "vgw-hub", "bgp"),
      linkLabel: "Open vgw-hub's BGP peers",
      done: (c) => c.visited.includes("vpngateways/vgw-hub/bgp"),
    },
    {
      id: "enable-b2b",
      title: "Turn on branch-to-branch",
      todo: "Open rs-hub, Configuration, and turn on Branch-to-branch. Then read the Route exchange panel.",
      why: "Branch-to-branch is the switch that makes Route Server exchange routes with the VPN or ExpressRoute gateway in its VNet. It's not the whole story here: the panel says why the exchange still isn't on.",
      link: href("routeservers", "rs-hub", "configuration"),
      linkLabel: "Open rs-hub's configuration",
      done: (c) => !!c.t.routeServers?.find((r) => r.id === "rs-hub")?.branchToBranch,
    },
    {
      id: "active-active",
      title: "Make vgw-hub active-active",
      todo: "Open vgw-hub, Configuration, and turn on Active-active mode (keep the ASN at 65515).",
      why: "Learn's Route Server FAQ: \"Azure VPN gateway must be configured in active-active mode and have the ASN set to 65515.\" Active-active adds a second instance with its own public IP, and gives the gateway two BGP addresses, the first two in GatewaySubnet.",
      link: href("vpngateways", "vgw-hub", "configuration"),
      linkLabel: "Open vgw-hub's configuration",
      done: (c) => !!b2bExchange(c.t)?.active,
    },
    {
      id: "fix-lng",
      title: "Point the branch at vgw-hub's new BGP address",
      todo: "The branch's BGP session dropped. Open lgw-azure and change its BGP peer IP address from 10.0.255.30 to 10.0.255.4 (vgw-hub's instance at 203.0.113.220).",
      why: "A local network gateway tells the branch's device where Azure's BGP speaker is. Active-standby used GatewaySubnet's last usable address; active-active uses .4 and .5. With the session back up, vgw-branch learns 10.200.0.0/16 with AS path 65515 65001.",
      link: href("localgateways", "lgw-azure"),
      linkLabel: "Open lgw-azure",
      done: (c) => !!b2bExchange(c.t)?.active && lookupRoute(c.t, "snet-branch-servers", B2B_SITE)?.nextHopType === "VirtualNetworkGateway",
    },
    {
      id: "prove-it",
      title: "Ping through the appliance",
      todo: `Run ping ${B2B_SITE} on branch01 again.`,
      why: "The ping goes branch01, vgw-branch, the tunnel, vgw-hub, then rt-gateway sends it to nva01, which forwards it to site01. The reply comes back through nva01 and the tunnel. Route Server never touches the packets.",
      link: href("vms", "vm-branch01", "terminal"),
      linkLabel: "Open branch01's terminal",
      done: (c) => c.visited.includes(`pass-via:vm-nva01:vm-branch01:${B2B_SITE}`),
    },
  ],
};

// ---- ExpressRoute: an unprovisioned circuit, private peering to configure, then gateway transit for the spoke.
const erCircuitOf = (t: Topology) => t.erCircuits?.find((c) => c.id === "er-london");
const erSessionsUp = (t: Topology) => { const c = erCircuitOf(t); const e = c && circuitEdge(t, c); return !!e && e.sessions.length === 2 && e.sessions.every((s) => s.state === "Established"); };

export const ER_LAB: Lab = {
  id: "expressroute",
  title: "The office can't reach Azure over ExpressRoute",
  goal: "The office (vnet-onprem stands in for it; ce01 is its edge router, AS 65020) is meant to reach vnet-hub and vnet-spoke1 over the ExpressRoute circuit er-london, which ergw-hub is already connected to. The provider's handoff: primary link 172.16.0.0/30, secondary 172.16.0.4/30, VLAN 100. Nothing gets through yet. Make srv01 reach vm-hub01 and then vm-spoke1 over the circuit.",
  hint: "Work along the path: is the circuit provisioned by the provider, is Azure private peering configured to match ce01, and does the spoke use the hub's gateway?",
  doneText: "A circuit needs three things before traffic flows: the provider provisions it (you hand over the service key), Azure private peering is configured with your router's ASN and two /30s (your router takes the first address of each, Microsoft's edge the second, AS 12076), and a gateway connection links a VNet. Both BGP sessions should be up for the SLA. The circuit only advertises the VNets that are linked, so a spoke reaches on-premises through the hub's ExpressRoute gateway with gateway transit on the hub side and \"use remote gateways\" on the spoke side.",
  template: erLab,
  steps: [
    {
      id: "see-failure",
      title: "See the failure",
      todo: "Open srv01's Terminal and run ping 10.0.1.4 (vm-hub01).",
      why: "rt-onprem sends 10.0.0.0/8 to ce01, the edge router, but the packet dies there: ce01 has nothing to send it into.",
      link: href("vms", "vm-srv01", "terminal"),
      linkLabel: "Open srv01's terminal",
      done: (c) => c.visited.some((v) => v.startsWith("fail-at:") && v.endsWith(":vm-srv01:10.0.1.4")),
    },
    {
      id: "read-circuit",
      title: "Look at the circuit",
      todo: "Open er-london and read its Overview: provider status, private peering, connections.",
      why: "The connection to ergw-hub exists, but the provider status is Not provisioned and Azure private peering isn't configured. Learn: the provider must provision the circuit, and private peering must be configured, before a virtual network can be linked to it.",
      link: href("ercircuits", "er-london"),
      linkLabel: "Open er-london",
      done: (c) => c.visited.some((v) => v.startsWith("ercircuits/er-london")),
    },
    {
      id: "provision",
      title: "Have the provider provision the circuit",
      todo: "In Azure you would send the service key to the connectivity provider. Here, press \"Provision (simulated provider)\" on er-london's Overview.",
      why: "Until the provider finishes its side, Azure refuses private peering on the circuit. Billing starts when the service key is issued, not when the provider is done.",
      link: href("ercircuits", "er-london"),
      linkLabel: "Open er-london",
      done: (c) => erCircuitOf(c.t)?.providerState === "Provisioned",
    },
    {
      id: "peering",
      title: "Configure Azure private peering",
      todo: "On er-london's Peerings tab, set up Azure private peering from the provider's handoff: peer ASN 65020 (ce01), primary 172.16.0.0/30, secondary 172.16.0.4/30, VLAN 100. Check that both BGP sessions come up.",
      why: "In each /30 your router uses the first address and Microsoft the second, so ce01's neighbors 172.16.0.2 and 172.16.0.6 are Microsoft's edge routers (AS 12076). The peer ASN must match ce01's own ASN, or the sessions stay idle. Two sessions, one per link, are needed for the SLA.",
      link: href("ercircuits", "er-london", "peerings"),
      linkLabel: "Open er-london's peerings",
      done: (c) => erSessionsUp(c.t),
    },
    {
      id: "ping-hub",
      title: "Ping the hub over the circuit",
      todo: "Run ping 10.0.1.4 on srv01 again.",
      why: "The trace now goes srv01, ce01, the circuit, ergw-hub, vm-hub01. ce01 learned 10.0.0.0/16 from Microsoft's edge, and vnet-hub learned 192.168.0.0/16 as a \"Virtual network gateway\" route.",
      link: href("vms", "vm-srv01", "terminal"),
      linkLabel: "Open srv01's terminal",
      done: (c) => c.visited.includes("pass-via:ergw-hub:vm-srv01:10.0.1.4"),
    },
    {
      id: "spoke-fails",
      title: "But not the spoke",
      todo: "On srv01, run ping 10.1.1.4 (vm-spoke1).",
      why: "Same circuit, different VNet. Look at er-london's Route table: only 10.0.0.0/16 is advertised to ce01, because only vnet-hub is linked.",
      link: href("vms", "vm-srv01", "terminal"),
      linkLabel: "Open srv01's terminal",
      done: (c) => c.visited.some((v) => v.startsWith("fail-at:") && v.endsWith(":vm-srv01:10.1.1.4")),
    },
    {
      id: "read-routes",
      title: "Read vm-spoke1's effective routes",
      todo: "Open vm-spoke1's Effective routes and answer the question there: which route does 192.168.1.4 match?",
      why: "vnet-spoke1 doesn't get ergw-hub's routes, so 192.168.1.4 falls into Azure's 192.168.0.0/16 system route with next hop None. The way back is missing too.",
      link: href("vms", "vm-spoke1", "routes"),
      linkLabel: "Open vm-spoke1's effective routes",
      done: (c) => c.visited.includes("answer:read-routes"),
      routeQuestion: { vmId: "vm-spoke1", ip: "192.168.1.4", target: "srv01" },
    },
    {
      id: "transit",
      title: "Let the spoke use the hub's gateway",
      todo: "On vnet-hub's Peerings tab, turn on gateway transit for hub-to-spoke1. Then on vnet-spoke1's Peerings tab, turn on \"use the remote virtual network's gateway or Route Server\" for spoke1-to-hub.",
      why: "With gateway transit, the ExpressRoute gateway advertises vnet-spoke1's 10.1.0.0/16 to the office as well, and vnet-spoke1 learns 192.168.0.0/16. No second gateway or circuit connection is needed.",
      link: href("vnets", "vnet-hub", "peerings"),
      linkLabel: "Open vnet-hub's peerings",
      done: (c) => lookupRoute(c.t, "snet-spoke1-app", "192.168.1.4")?.nextHopType === "VirtualNetworkGateway" && !!erCircuitOf(c.t) && edgeRoutes(c.t, erCircuitOf(c.t)!).some((r) => r.prefix === "10.1.0.0/16"),
    },
    {
      id: "prove-it",
      title: "Ping the spoke over the circuit",
      todo: "Run ping 10.1.1.4 on srv01 again.",
      why: "The trace goes srv01, ce01, the circuit, ergw-hub, then across the peering to vm-spoke1, and back the same way.",
      link: href("vms", "vm-srv01", "terminal"),
      linkLabel: "Open srv01's terminal",
      done: (c) => c.visited.includes("pass-via:ergw-hub:vm-srv01:10.1.1.4"),
    },
  ],
};

// ---- Front Door lab
const FD_ORIGIN = "203.0.113.100";
const FD_OFFICE = "198.51.100.10";
const fdWeb01 = (t: Topology) => t.vms.find((v) => v.id === "vm-web01");
/** Is TCP 80 from `src` allowed into web01 (subnet + NIC NSGs)? */
const fdAllowed = (t: Topology, src: string) => { const vm = fdWeb01(t); return !!vm && securityVerdict(t, vm, { srcIp: src, dstIp: vm.privateIp ?? "10.70.1.4", protocol: "Tcp", port: 80 }, "Inbound").allowed; };
/** afd-shop's origin lb-web passes its health probe. */
const fdOriginUp = (t: Topology) => {
  const g = (t.frontDoors ?? []).find((p) => p.id === "afd-shop")?.originGroups.find((x) => x.name === "og-web");
  return !!g && frontDoorOriginHealth(t, g).some((o) => o.healthy && o.hostName === FD_ORIGIN);
};
/** Front Door gets in, but the rest of the internet (any address outside the office and the tag) doesn't. */
const fdLocked = (t: Topology) => fdOriginUp(t) && fdAllowed(t, FRONT_DOOR_BACKEND_IP) && !fdAllowed(t, "198.18.0.20");

export const FRONT_DOOR_LAB: Lab = {
  id: "front-door-504",
  title: "Front Door says 504",
  goal: `afd-shop puts Azure Front Door in front of the shop: its endpoint (${fdEndpointHost("shop")}) sends every path to origin group og-web, whose origin is the public load balancer lb-web (${FD_ORIGIN}). The shop works when the office browses ${FD_ORIGIN} directly, but through Front Door every request gets 504 Gateway Timeout. Fix it, then make sure Front Door is the only way in.`,
  hint: "Front Door ends the client's connection at its edge and opens a new one to the origin from its own addresses: the AzureFrontDoor.Backend service tag. Its health probes come from there too.",
  doneText: "Front Door is a reverse proxy at Microsoft's edge: the origin sees Front Door's addresses, not the client's (the client is in X-Forwarded-For), so origin NSGs must allow the AzureFrontDoor.Backend service tag. Allowing only that tag also closes the direct path, so nobody can skip Front Door (and its WAF, when you add one). Learn adds a second check because the tag is shared by every Front Door customer: the origin should also check the X-Azure-FDID header for your profile's ID (not simulated here).",
  template: frontDoorLab,
  steps: [
    {
      id: "see-504",
      title: "See the 504",
      todo: "Open afd-shop, Test a request, and send GET / (HTTP or HTTPS: route-web accepts both).",
      why: "Front Door accepted the request at its edge and matched route-web, but got no answer from the origin in time, so it returns 504 Gateway Timeout.",
      link: href("frontdoors", "afd-shop", "test"),
      linkLabel: "Open afd-shop's Test a request",
      done: (c) => c.visited.includes(`http:504:${INTERNET_SOURCE}:${FRONT_DOOR_IP}`) || c.visited.includes(`http:200:${INTERNET_SOURCE}:${FRONT_DOOR_IP}`),
    },
    {
      id: "direct",
      title: "Try the origin directly",
      todo: `In Connection troubleshoot, test from the Internet client (the office, ${FD_OFFICE}) to ${FD_ORIGIN} on TCP 80.`,
      why: "From the office the load balancer and both web servers answer, so the origin itself is fine. The difference is who's asking.",
      link: href("troubleshoot"),
      linkLabel: "Open Connection troubleshoot",
      done: (c) => c.visited.includes(`pass:${INTERNET_SOURCE}:${FD_ORIGIN}`),
    },
    {
      id: "read-health",
      title: "Read the origin health",
      todo: "Open afd-shop, Origin groups, and read why lb-web is unhealthy.",
      why: "og-web probes its origins with HEAD / over HTTP every 30 seconds; only a 200 counts as healthy. When every origin fails, Front Door still sends requests round robin across them all, which is why you get a timeout rather than an error page.",
      link: href("frontdoors", "afd-shop", "origingroups"),
      linkLabel: "Open afd-shop's origin groups",
      done: (c) => c.visited.includes("frontdoors/afd-shop/origingroups"),
    },
    {
      id: "which-rule",
      title: "Find the rule that blocks Front Door",
      todo: `Open web01's Effective security rules and answer the question there: which rule decides TCP 80 from ${FRONT_DOOR_BACKEND_IP}, one of Front Door's backend addresses?`,
      why: "Allow-Office-80 only names the office's range. Front Door's connections come from the AzureFrontDoor.Backend range, so nothing allows them and the default DenyAllInBound drops them. A public load balancer passes the client's address through, so the web subnet's NSG is the one that decides.",
      link: href("vms", "vm-web01", "security"),
      linkLabel: "Open web01's effective security rules",
      done: (c) => c.visited.includes("answer:which-rule"),
      securityQuestion: { vmId: "vm-web01", srcIp: FRONT_DOOR_BACKEND_IP, dstIp: "10.70.1.4", protocol: "Tcp", port: 80, direction: "Inbound", label: `TCP 80 from ${FRONT_DOOR_BACKEND_IP} (AzureFrontDoor.Backend)` },
    },
    {
      id: "allow-fd",
      title: "Let Front Door in",
      todo: "Open nsg-snet-web, Inbound security rules, and add an Allow rule for TCP 80 with source service tag AzureFrontDoor.Backend (say priority 110). Don't open port 80 to Internet.",
      why: "Learn's origin security guidance: allow the AzureFrontDoor.Backend service tag rather than Internet or address lists. Microsoft keeps the tag up to date as Front Door's addresses change.",
      link: href("nsgs", "nsg-snet-web", "inbound"),
      linkLabel: "Open nsg-snet-web inbound rules",
      done: (c) => fdLocked(c.t),
    },
    {
      id: "get-200",
      title: "Get a 200 through Front Door",
      todo: "Send GET / from afd-shop's Test a request again.",
      why: "The probe now gets 200, so lb-web is healthy and Front Door forwards the request over HTTP (route-web forwards HTTP only) to the load balancer, which picks web01 or web02.",
      link: href("frontdoors", "afd-shop", "test"),
      linkLabel: "Open afd-shop's Test a request",
      done: (c) => fdLocked(c.t) && c.visited.includes(`http:200:${INTERNET_SOURCE}:${FRONT_DOOR_IP}`),
    },
    {
      id: "close-direct",
      title: "Close the side door",
      todo: `Delete Allow-Office-80 from nsg-snet-web, so the office (${FD_OFFICE}) can't reach ${FD_ORIGIN} directly any more.`,
      why: "While the origin answers anyone besides Front Door, people can bypass Front Door's routing, caching and WAF by browsing the load balancer's address. Everyone, the office included, should come in through the endpoint.",
      link: href("nsgs", "nsg-snet-web", "inbound"),
      linkLabel: "Open nsg-snet-web inbound rules",
      done: (c) => fdLocked(c.t) && !fdAllowed(c.t, FD_OFFICE),
    },
    {
      id: "direct-fails",
      title: "Check the direct path is closed",
      todo: `Test from the Internet client to ${FD_ORIGIN} on TCP 80 in Connection troubleshoot again, then send one more request through Front Door.`,
      why: "The direct connection is now dropped by DenyAllInBound, while Front Door still gets through on the AzureFrontDoor.Backend rule.",
      link: href("troubleshoot"),
      linkLabel: "Open Connection troubleshoot",
      done: (c) => fdLocked(c.t) && !fdAllowed(c.t, FD_OFFICE) && c.visited.some((v) => v.startsWith("fail-at:") && v.endsWith(`:${INTERNET_SOURCE}:${FD_ORIGIN}`)),
    },
  ],
};

// ---- Governance: build a spoke in the Corp landing zone ----

const SPECIAL_SUBNETS_LZ = ["GatewaySubnet", "AzureFirewallSubnet", "AzureFirewallManagementSubnet", "RouteServerSubnet", "AzureBastionSubnet"];
/** VNets the learner built in the Corp landing zone's subscription. */
export const corpVnets = (t: Topology) => t.vnets.filter((v) => v.subscriptionId === LZ_SUBS.corp);
/** Workload subnets (not gateway/firewall ones) in Corp VNets. */
const corpWorkloadSubnets = (t: Topology) => corpVnets(t).flatMap((v) => v.subnets.filter((s) => !SPECIAL_SUBNETS_LZ.includes(s.name)));
const corpPeered = (t: Topology) => corpVnets(t).some((v) => peeringState(t, v.id, "vnet-hub") === "Connected" && link(t, v.id, "vnet-hub")?.allowForwardedTraffic);
const corpRouted = (t: Topology) => corpWorkloadSubnets(t).some((s) => { const r = lookupRoute(t, s.id, LZ_DC01); return r?.nextHopType === "VirtualAppliance" && r.nextHopIp === "10.0.1.4"; });
const LZ_DC01 = "10.10.1.4";

export const LANDING_ZONE_LAB: Lab = {
  id: "landing-zone-corp",
  title: "Build a spoke in the Corp landing zone",
  goal: `The platform team has set up Azure landing zones: management groups, a subscription per area and their policies. The app team's subscription sub-corp-app1 sits under Corp and is empty. Build its spoke the way the platform team planned (10.20.0.0/16, peered to the hub, everything through afw-hub) and prove app01 can reach the domain controller dc01 (${LZ_DC01}) in the Identity landing zone.`,
  hint: "Policies assigned to a management group apply to every subscription under it. Read what Corp inherits before you build, and expect Azure to refuse anything that breaks those rules.",
  doneText: "Azure landing zones put guardrails at the management groups, so every application landing zone gets them without asking: Landing zones refuses subnets without an NSG, and Corp refuses its own VPN, ExpressRoute or Virtual WAN gateways, so Corp workloads reach on-premises and each other only through the platform team's hub. The app team still builds its own spoke, but inside those rules, and the hub's firewall decides what crosses between landing zones.",
  template: landingZoneLab,
  steps: [
    {
      id: "read-rules",
      title: "Read what Corp inherits",
      todo: "Open the Corp management group's Policies tab and read the assignments, including the ones inherited from Landing zones.",
      why: "Azure Policy assignments are inherited down the management group tree. Corp gets Deny-Subnet-Without-Nsg from Landing zones and has its own Deny-HybridNetworking. Both have the Deny effect, so Azure refuses a request that breaks them before the resource is created.",
      link: href("managementgroups", "corp", "policies"),
      linkLabel: "Open Corp's policies",
      done: (c) => c.visited.includes("managementgroups/corp/policies"),
    },
    {
      id: "denied-nsg",
      title: "Try a subnet without an NSG",
      todo: "Create virtual network vnet-corp-app1 in sub-corp-app1 / rg-corp-app1-network: address space 10.20.0.0/16, first subnet snet-app 10.20.1.0/24, and leave its network security group empty.",
      why: "Azure answers with RequestDisallowedByPolicy and names the assignment and definition: Subnets should have a Network Security Group. Nothing was created. The policy checks every subnet in the request, including the ones inside a new virtual network.",
      link: href("vnets"),
      linkLabel: "Open virtual networks (+ Create)",
      done: (c) => c.visited.includes("policy-denied:Deny-Subnet-Without-Nsg") || corpWorkloadSubnets(c.t).some((s) => s.nsgId),
    },
    {
      id: "build-vnet",
      title: "Build the spoke with an NSG",
      todo: "Create network security group nsg-snet-app in sub-corp-app1 / rg-corp-app1-network, then create vnet-corp-app1 again with snet-app using it.",
      why: "An NSG must be in the same subscription and region as the virtual network it protects. With the NSG on the subnet, the request meets the policy and goes through. The landing zone didn't stop the app team building: it made the safe way the only way.",
      link: href("nsgs"),
      linkLabel: "Open network security groups (+ Create)",
      done: (c) => corpWorkloadSubnets(c.t).some((s) => s.nsgId),
    },
    {
      id: "denied-vpn",
      title: "Try your own VPN gateway",
      todo: "The app team wants a VPN of its own to the office. Create a virtual network gateway (VPN) in vnet-corp-app1, with a GatewaySubnet such as 10.20.255.0/27.",
      why: "Deny-HybridNetworking lists virtual network gateways, ExpressRoute and Virtual WAN resources as not allowed types in Corp. Corp landing zones reach on-premises through the connectivity hub's gateways, which the platform team runs, so routing and inspection stay in one place.",
      link: href("vpngateways"),
      linkLabel: "Open virtual network gateways (+ Create)",
      done: (c) => c.visited.includes("policy-denied:Deny-HybridNetworking"),
    },
    {
      id: "peer",
      title: "Peer the spoke to the hub",
      todo: "On vnet-hub's Peerings tab, add a peering with vnet-corp-app1 (it creates both links). Allow forwarded traffic on vnet-corp-app1's link: the firewall forwards dc01's replies into the spoke.",
      why: "The hub is in another subscription (sub-connectivity). Peering across subscriptions works the same way: each side needs its own link, and you need rights on both virtual networks. Lab Admin is Owner at the Azure Landing Zones group, so both are in reach.",
      link: href("vnets", "vnet-hub", "peerings"),
      linkLabel: "Open vnet-hub's peerings",
      done: (c) => corpPeered(c.t),
    },
    {
      id: "route",
      title: "Send the spoke's traffic through afw-hub",
      todo: "Create a route table in sub-corp-app1 / rg-corp-app1-network with 0.0.0.0/0 to virtual appliance 10.0.1.4, and attach it to snet-app.",
      why: `Peering alone would send traffic for dc01 nowhere: Identity is a different spoke, and peering isn't transitive. The default route makes afw-hub the next hop for everything, the hub-and-spoke pattern every landing zone uses, and the firewall's policy already allows 10.20.0.0/16 to reach Identity.`,
      link: href("routetables"),
      linkLabel: "Open route tables (+ Create)",
      done: (c) => corpRouted(c.t),
    },
    {
      id: "prove-it",
      title: "Ping dc01 from app01",
      todo: `Create Linux VM app01 in vnet-corp-app1 / snet-app, open its terminal and run ping ${LZ_DC01}.`,
      why: "The ping leaves the Corp landing zone through afw-hub, which allows it, and reaches dc01 in the Identity landing zone, whose own spoke default-routes the reply back through the firewall. Three subscriptions, one path, and the platform team controls the middle of it.",
      link: href("vms"),
      linkLabel: "Open virtual machines",
      done: (c) => c.t.vms.some((v) => corpWorkloadSubnets(c.t).some((s) => s.id === v.subnetId) && c.visited.includes(`pass-via:afw-hub:${v.id}:${LZ_DC01}`)),
    },
  ],
};

export const LABS: Lab[] = [PEERING_LAB, PRIVATE_ENDPOINT_LAB, FORCED_TUNNEL_LAB, FIREWALL_DNS_LAB, FQDN_RULE_LAB, NSG_LAB, LB_PROBE_LAB, NAT_LAB, AGW_LAB, WAF_LAB, RESOLVER_LAB, ROUTE_SERVER_LAB, VPN_LAB, B2B_LAB, ER_LAB, FRONT_DOOR_LAB, LANDING_ZONE_LAB, HUB_AND_SPOKE_LAB, FIREWALL_LAB, DNS_LAB, CUSTOM_DNS_LAB, RBAC_LAB, CA_LAB, ENTRA_ROLES_LAB, PIPELINE_LAB, PIPELINE_ACCESS_LAB, COMPLETE_MODE_LAB];
export const labById = (id: string | undefined) => LABS.find((l) => l.id === id) ?? LABS[0];

export function progress(lab: Lab, c: LabContext) {
  const done = lab.steps.map((s) => s.done(c));
  const current = done.findIndex((d) => !d);
  return { done, current, complete: current === -1, count: done.filter(Boolean).length };
}
