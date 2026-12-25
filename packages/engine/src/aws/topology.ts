import type { Cidr } from "../shared/ip";
import { newDefaultNetworkAcl, newDefaultSecurityGroup } from "./defaults";

/**
 * The one Region PacketWalk simulates. Code, name and three Availability Zones:
 * https://docs.aws.amazon.com/global-infrastructure/latest/regions/aws-regions.html
 */
export const REGION = { code: "eu-west-2", name: "Europe (London)" } as const;

/**
 * An Availability Zone's code is its Region code followed by a letter:
 * https://docs.aws.amazon.com/global-infrastructure/latest/regions/aws-availability-zones.html
 */
export const AVAILABILITY_ZONES: string[] = ["a", "b", "c"].map((letter) => REGION.code + letter);

export interface Tag { key: string; value: string }

/** What every AWS resource here has. A resource's name is only its `Name` tag, so names can repeat or be missing: ids tell resources apart. */
export interface Resource { id: string; tags: Tag[] }

export interface Vpc extends Resource {
  /** The first is the primary CIDR block, which can't be removed; the rest are secondary. */
  cidrs: Cidr[];
  /** Every VPC has exactly one main route table. */
  mainRouteTableId: string;
  /** The network ACL used by every subnet that isn't associated with another one. */
  defaultNetworkAclId: string;
}

export interface Subnet extends Resource {
  vpcId: string;
  /** One Availability Zone, for the subnet's whole life. */
  az: string;
  cidr: Cidr;
  /** The explicit association. Without one the subnet follows the VPC's main route table. */
  routeTableId?: string;
  /** The network ACL someone associated. Without one the subnet uses the VPC's default network ACL. */
  networkAclId?: string;
}

/** Where a route sends traffic. Step 1.3 adds the resources behind `internet-gateway` and `nat-gateway`, and the actions that add such routes. */
export type RouteTarget = { type: "local" } | { type: "internet-gateway" | "nat-gateway"; id: string };
export interface Route { destination: Cidr; target: RouteTarget }

export interface RouteTable extends Resource {
  vpcId: string;
  /** Routes someone added. The local routes aren't stored: they always follow the VPC's CIDR blocks (see `routesOf`). */
  routes: Route[];
}

/** What traffic a rule is about. */
export interface TrafficMatch {
  /** "-1" for every protocol, "tcp", "udp", "icmp", or another protocol's number, such as "50". */
  protocol: string;
  /** TCP and UDP: the first and last port. ICMP: the type and the code, -1 for all. Other protocols have neither. */
  from?: number;
  to?: number;
}

/** Who a security group rule is about: exactly one of these. */
export type RulePeer = { cidr: Cidr } | { prefixListId: string } | { groupId: string };

/** Security group rules only allow. */
export interface SecurityGroupRule extends TrafficMatch { id: string; peer: RulePeer; description?: string }

export interface SecurityGroup extends Resource {
  vpcId: string;
  /** Never changes, and is unique in the VPC. The default group's is "default". It isn't the `Name` tag. */
  name: string;
  description: string;
  inbound: SecurityGroupRule[];
  outbound: SecurityGroupRule[];
}

export interface NetworkAclEntry extends TrafficMatch { number: number; cidr: Cidr; action: "allow" | "deny" }

export interface NetworkAcl extends Resource {
  vpcId: string;
  /** The numbered rules, in any order. The final `*` rule isn't stored: every network ACL has it. */
  inbound: NetworkAclEntry[];
  outbound: NetworkAclEntry[];
}

/** A customer-managed prefix list. It belongs to the Region, not to a VPC. */
export interface PrefixList extends Resource {
  name: string;
  maxEntries: number;
  entries: { cidr: Cidr; description?: string }[];
  /** Goes up by one whenever the entries change. */
  version: number;
}

export type Direction = "inbound" | "outbound";

/** Everything in the simulated AWS account. */
export interface AwsTopology {
  region: string;
  vpcs: Vpc[];
  subnets: Subnet[];
  routeTables: RouteTable[];
  securityGroups: SecurityGroup[];
  networkAcls: NetworkAcl[];
  prefixLists: PrefixList[];
}

export const emptyTopology = (): AwsTopology => ({ region: REGION.code, vpcs: [], subnets: [], routeTables: [], securityGroups: [], networkAcls: [], prefixLists: [] });

/**
 * Fill in what a save from an older version lacks. Everything already in it is kept.
 * VPCs saved before step 1.2 have no default security group or network ACL. Theirs get ids made from the VPC's, so they stay the same
 * each time the save is read.
 */
export function normaliseTopology(saved: Partial<AwsTopology>): AwsTopology {
  const t = { ...emptyTopology(), ...saved };
  const idFrom = (prefix: string, v: Vpc) => v.id.replace(/^vpc/, prefix);
  const bareAcl = t.vpcs.filter((v) => !v.defaultNetworkAclId);
  const bareGroup = t.vpcs.filter((v) => !t.securityGroups.some((g) => g.vpcId === v.id && g.name === "default"));
  if (!bareAcl.length && !bareGroup.length) return t;
  return {
    ...t,
    vpcs: t.vpcs.map((v) => (v.defaultNetworkAclId ? v : { ...v, defaultNetworkAclId: idFrom("acl", v) })),
    networkAcls: [...t.networkAcls, ...bareAcl.map((v) => newDefaultNetworkAcl(v.id, idFrom("acl", v)))],
    securityGroups: [...t.securityGroups, ...bareGroup.map((v) => newDefaultSecurityGroup(v.id, idFrom("sg", v), [`${idFrom("sgr", v).slice(0, -1)}1`, `${idFrom("sgr", v).slice(0, -1)}2`]))],
  };
}

/** The `Name` tag's value, or "" when there is none. */
export const nameOf = (r: Resource): string => r.tags.find((g) => g.key === "Name")?.value ?? "";

/** The name to show: the one a security group or prefix list was created with, or else the `Name` tag. "" when there's neither. */
export const shownName = (r: Resource & { name?: string }): string => r.name || nameOf(r);

/** "web (subnet-0a1b...)", or just the id. */
export const labelOf = (r: Resource & { name?: string }): string => (shownName(r) ? `${shownName(r)} (${r.id})` : r.id);

/** A new id in the form AWS uses, such as vpc-010e1791024eb0af9: https://docs.aws.amazon.com/cli/latest/reference/ec2/create-vpc.html */
export const newId = (prefix: "vpc" | "subnet" | "rtb" | "sg" | "sgr" | "acl" | "pl"): string =>
  `${prefix}-0${Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join("")}`;
