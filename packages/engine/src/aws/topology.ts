import type { Cidr } from "../shared/ip";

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
}

export interface Subnet extends Resource {
  vpcId: string;
  /** One Availability Zone, for the subnet's whole life. */
  az: string;
  cidr: Cidr;
  /** The explicit association. Without one the subnet follows the VPC's main route table. */
  routeTableId?: string;
}

/** Where a route sends traffic. Step 1.3 adds the resources behind `internet-gateway` and `nat-gateway`, and the actions that add such routes. */
export type RouteTarget = { type: "local" } | { type: "internet-gateway" | "nat-gateway"; id: string };
export interface Route { destination: Cidr; target: RouteTarget }

export interface RouteTable extends Resource {
  vpcId: string;
  /** Routes someone added. The local routes aren't stored: they always follow the VPC's CIDR blocks (see `routesOf`). */
  routes: Route[];
}

/** Everything in the simulated AWS account. */
export interface AwsTopology {
  region: string;
  vpcs: Vpc[];
  subnets: Subnet[];
  routeTables: RouteTable[];
}

export const emptyTopology = (): AwsTopology => ({ region: REGION.code, vpcs: [], subnets: [], routeTables: [] });

/** Fill in what a save from an older version lacks. Everything already in it is kept. */
export const normaliseTopology = (t: Partial<AwsTopology>): AwsTopology => ({ ...emptyTopology(), ...t });

/** The `Name` tag's value, or "" when there is none. */
export const nameOf = (r: Resource): string => r.tags.find((g) => g.key === "Name")?.value ?? "";

/** "web (subnet-0a1b...)", or just the id. */
export const labelOf = (r: Resource): string => (nameOf(r) ? `${nameOf(r)} (${r.id})` : r.id);

/** A new id in the form AWS uses, such as vpc-010e1791024eb0af9: https://docs.aws.amazon.com/cli/latest/reference/ec2/create-vpc.html */
export const newId = (prefix: "vpc" | "subnet" | "rtb"): string =>
  `${prefix}-0${Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join("")}`;
