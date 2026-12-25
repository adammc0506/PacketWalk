// What the CloudFormation and Terraform exports share: identifiers, images, and what differs from a network AWS has just made.
import { isDefaultGroup } from "./securityGroups";
import { gatewayOf } from "./internetGateways";
import { newDefaultNetworkAcl } from "./defaults";
import { routeState } from "./routes";
import { labelOf, shownName, type AwsTopology, type Instance, type NetworkAcl, type OperatingSystem, type Resource, type Route, type RouteTable, type SecurityGroup, type SecurityGroupRule, type TrafficMatch } from "./topology";

/**
 * Systems Manager public parameters that always hold the newest image's id. PacketWalk's instances have no image, and an exported one needs one.
 * Amazon Linux and Windows: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/finding-an-ami-parameter-store.html
 * Ubuntu 24.04 ("noble"): https://ubuntu.com/tutorials/build-your-cloudformation-templates-with-the-latest-ubuntu-ami
 */
export const IMAGE_PARAMETERS: Record<OperatingSystem, string> = {
  "Amazon Linux": "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
  Ubuntu: "/aws/service/canonical/ubuntu/server/noble/stable/current/amd64/hvm/ebs-gp3/ami-id",
  Windows: "/aws/service/ami-windows-latest/Windows_Server-2022-English-Full-Base",
};
/** A small x86 type, to suit the images above. PacketWalk has no instance types: it's only a default that the person deploying can change. */
export const INSTANCE_TYPE = "t3.micro";

/** Hands out names that are unique whatever their case. `spell` turns a wish into the format's own spelling. */
export function uniqueNames(spell: (wish: string) => string): (wish: string) => string {
  const taken = new Set<string>();
  return (wish) => {
    const base = spell(wish);
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}${/\d$/.test(base) ? "x" : ""}${n}`;
    taken.add(name.toLowerCase());
    return name;
  };
}

/** One name per resource id, always the same one. */
export function namesById(unique: (wish: string) => string, wish: (r: Resource) => string): (r: Resource) => string {
  const names = new Map<string, string>();
  return (r) => {
    if (!names.has(r.id)) names.set(r.id, unique(wish(r)));
    return names.get(r.id)!;
  };
}

/** For a comment: on one line, whatever the name holds. */
export const commentText = (r: Resource): string => labelOf(r).replace(/\s+/g, " ");
export const nameWords = (r: Resource): string => shownName(r).slice(0, 60);

/** Routes that can be deployed, and blackhole ones, whose target isn't there to refer to. */
export function splitRoutes(t: AwsTopology, rt: RouteTable): { active: Route[]; blackhole: Route[] } {
  return { active: rt.routes.filter((r) => routeState(t, rt, r) === "active"), blackhole: rt.routes.filter((r) => routeState(t, rt, r) === "blackhole") };
}

const traffic = ({ protocol, from, to }: TrafficMatch) => [protocol, from, to];

/** Still exactly what `newDefaultSecurityGroup` makes? Rule ids and descriptions don't count. */
export const isUntouchedDefaultGroup = (g: SecurityGroup): boolean => {
  const only = (rules: SecurityGroupRule[], peer: SecurityGroupRule["peer"]) => rules.length === 1 && rules[0].protocol === "-1" && JSON.stringify(rules[0].peer) === JSON.stringify(peer);
  return isDefaultGroup(g) && only(g.inbound, { groupId: g.id }) && only(g.outbound, { cidr: "0.0.0.0/0" });
};

/** Still exactly what `newDefaultNetworkAcl` makes? */
export const isUntouchedDefaultAcl = (acl: NetworkAcl): boolean => {
  const rules = (a: NetworkAcl) => JSON.stringify([a.inbound, a.outbound].map((list) => list.map((e) => [e.number, ...traffic(e), e.cidr, e.action])));
  return rules(acl) === rules(newDefaultNetworkAcl(acl.vpcId, acl.id));
};

/** The internet gateway an instance's public address needs, if the instance has or gets such an address. */
export const gatewayForInstance = (t: AwsTopology, i: Instance) => {
  const vpcId = t.subnets.find((s) => s.id === i.subnetId)?.vpcId;
  const wants = i.networkInterface.autoAssignPublicIp || t.elasticIps.some((e) => e.instanceId === i.id);
  return wants && vpcId ? gatewayOf(t, vpcId) : undefined;
};

