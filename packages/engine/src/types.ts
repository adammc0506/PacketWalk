// Topology model. Field names follow Azure's where practical so click-ops, IaC and the
// engine all speak the same language. Everything is plain JSON so it can be saved and shared.

export type Cidr = string;
export type Protocol = "Tcp" | "Udp" | "Icmp";
export type NsgProtocol = Protocol | "*";
export type Direction = "Inbound" | "Outbound";
export type Access = "Allow" | "Deny";

export interface Subnet {
  id: string;
  name: string;
  prefix: Cidr;
  nsgId?: string;
  routeTableId?: string;
  /** Azure's "default outbound access". New VNets default to private subnets (false). */
  defaultOutboundAccess?: boolean;
}

export interface VNet {
  id: string;
  name: string;
  addressSpaces: Cidr[];
  subnets: Subnet[];
}

/** One side of a peering. Azure needs a link in each direction before traffic flows. */
export interface PeeringLink {
  id: string;
  name: string;
  localVnetId: string;
  remoteVnetId: string;
  allowVirtualNetworkAccess?: boolean; // default true
  allowForwardedTraffic?: boolean; // default false
}

export interface NsgRule {
  name: string;
  priority: number;
  direction: Direction;
  access: Access;
  protocol: NsgProtocol;
  /** CIDR, IP, "*" or a service tag: VirtualNetwork, Internet, AzureLoadBalancer. */
  source: string;
  sourcePorts?: string;
  destination: string;
  /** "*", "443", "80,443" or "1000-2000". */
  destinationPorts: string;
}

export interface Nsg {
  id: string;
  name: string;
  rules: NsgRule[];
}

export type NextHopType = "VirtualAppliance" | "VirtualNetworkGateway" | "Internet" | "None" | "VnetLocal";

export interface Route {
  name: string;
  prefix: Cidr;
  nextHopType: NextHopType;
  nextHopIp?: string;
}

export interface RouteTable {
  id: string;
  name: string;
  routes: Route[];
  /** "Propagate gateway routes" off. Kept for when gateways arrive. */
  disableBgpRoutePropagation?: boolean;
}

export interface Listener {
  protocol: Exclude<Protocol, "Icmp">;
  port: number;
  /** Optional text returned to curl. */
  body?: string;
}

/** A lightweight test machine: one NIC, an IP and the ports it answers on. */
export interface Vm {
  id: string;
  name: string;
  os?: "Windows" | "Linux";
  subnetId: string;
  /** Static IP; left empty, the engine assigns the next free address like Azure's dynamic allocation. */
  privateIp?: string;
  nicNsgId?: string;
  /** Lets the NIC forward traffic not addressed to it, so the VM can act as an appliance (NVA). */
  ipForwarding?: boolean;
  listeners?: Listener[];
  /** OS firewall blocks ICMP echo. */
  blocksIcmp?: boolean;
}

export interface Topology {
  vnets: VNet[];
  peerings: PeeringLink[];
  nsgs: Nsg[];
  routeTables: RouteTable[];
  vms: Vm[];
}

export function emptyTopology(): Topology {
  return { vnets: [], peerings: [], nsgs: [], routeTables: [], vms: [] };
}
