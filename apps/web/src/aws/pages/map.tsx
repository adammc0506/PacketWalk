// The AWS network map: a card per VPC, with a column per Availability Zone and each subnet in its zone's column with its NAT gateways and instances inside.
import { aws } from "@packetwalk/engine";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Empty } from "../../shared/ui";
import { useAwsStore } from "../store";

// Layout, in SVG units.
const COL = 214, GAP = 10, PAD = 14, HEAD = 56, ZONE = 24, SUB = 83, ROW = 54, BADGE = 44, EDGE = 12;
const WIDTH = 2 * EDGE + 2 * PAD + aws.AVAILABILITY_ZONES.length * COL + (aws.AVAILABILITY_ZONES.length - 1) * GAP;

/** A subnet's height: room for its own lines, then a row per NAT gateway and instance. */
const subnetHeight = (t: aws.AwsTopology, s: aws.Subnet) => { const n = inSubnet(t, s).length + natsIn(t, s).length; return SUB + (n ? n * ROW + 4 : 0); };
const inSubnet = (t: aws.AwsTopology, s: aws.Subnet) => t.instances.filter((i) => i.subnetId === s.id);

const natsIn = (t: aws.AwsTopology, s: aws.Subnet) => t.natGateways.flatMap((n) => (n.availabilityMode === "zonal" && n.subnetId === s.id ? [n] : []));
/** Regional NAT gateways are in no subnet: they get rows of their own above the zones, three to a row. */
const regionalIn = (t: aws.AwsTopology, v: aws.Vpc) => aws.natGatewaysInVpc(t, v.id).flatMap((n) => (n.availabilityMode === "regional" ? [n] : []));
const headHeight = (t: aws.AwsTopology, v: aws.Vpc) => HEAD + Math.ceil(regionalIn(t, v).length / aws.AVAILABILITY_ZONES.length) * BADGE;

/** Shorten `text` to `max` characters; the whole of it stays in the tooltip. */
const fit = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const shown = (r: aws.Resource, max: number) => fit(aws.nameOf(r) || r.id, max);

/** "main", or the table's name with whether the subnet picked it itself. */
const tableText = (t: aws.AwsTopology, s: aws.Subnet) => {
  const used = aws.routeTableFor(t, s);
  return !used ? "no route table" : used.explicit ? `${aws.nameOf(used.table) || used.table.id}${aws.isMain(t, used.table) ? " (main)" : ""}` : "main route table";
};

/** "default", or the network ACL's name or id. */
const aclText = (t: aws.AwsTopology, s: aws.Subnet) => {
  const acl = aws.networkAclFor(t, s);
  return !acl ? "no network ACL" : aws.isDefaultAcl(t, acl) ? "default network ACL" : aws.nameOf(acl) || acl.id;
};

export function AwsMap({ vpcs }: { vpcs: aws.Vpc[] }) {
  const { topology: t } = useAwsStore();
  let y = EDGE;
  const cards = vpcs.map((v) => {
    const zones = aws.AVAILABILITY_ZONES.map((az) => t.subnets.filter((s) => s.vpcId === v.id && s.az === az));
    const head = headHeight(t, v);
    const h = head + ZONE + Math.max(SUB + GAP, ...zones.map((z) => z.reduce((sum, s) => sum + subnetHeight(t, s) + GAP, 0))) + PAD - GAP + 6;
    const card = { v, zones, y, h, head };
    y += h + 20;
    return card;
  });
  return (
    <div className="topo aws-map">
      <svg viewBox={`0 0 ${WIDTH} ${y - 20 + EDGE}`} role="group" aria-label="Network map">
        {cards.map(({ v, zones, y, h, head }) => (
          <g key={v.id} className="vnet">
            <a href={awsHref("vpcs", v.id)}>
              <title>{`VPC ${aws.labelOf(v)}: ${v.cidrs.join(", ")}`}</title>
              <rect x={EDGE} y={y} width={WIDTH - 2 * EDGE} height={h} rx="12" className="vnet-box" />
              <text x={EDGE + PAD} y={y + 24} className="vnet-name">{shown(v, 40)}</text>
              <text x={EDGE + PAD} y={y + 42} className="vnet-space">{fit(v.cidrs.join(", "), 80)}</text>
            </a>
            <GatewayBadge vpc={v} y={y} />
            {regionalIn(t, v).map((n, k) => {
              const across = aws.AVAILABILITY_ZONES.length;
              return <NatBadge key={n.id} nat={n} x={EDGE + PAD + (k % across) * (COL + GAP)} y={y + HEAD + Math.floor(k / across) * BADGE} />;
            })}
            {zones.map((subnets, i) => {
              const x = EDGE + PAD + i * (COL + GAP);
              const top = y + head;
              return (
                <g key={aws.AVAILABILITY_ZONES[i]}>
                  <rect x={x} y={top} width={COL} height={h - head - PAD + 4} rx="8" className="az-box" />
                  <text x={x + 10} y={top + 17} className="az-name">{aws.AVAILABILITY_ZONES[i]}</text>
                  {subnets.length === 0 && <text x={x + 10} y={top + ZONE + 22} className="vm-empty">No subnets</text>}
                  {subnets.map((s, j) => {
                    const sy = top + ZONE + subnets.slice(0, j).reduce((sum, above) => sum + subnetHeight(t, above) + GAP, 0);
                    const kind = aws.isPublicSubnet(t, s) ? "Public" : "Private";
                    return (
                      <g key={s.id}>
                      <a href={awsHref("subnets", s.id)}>
                        <title>{`${kind} subnet ${aws.labelOf(s)}: ${s.cidr}, ${tableText(t, s)}, ${aclText(t, s)}`}</title>
                        <rect x={x + 6} y={sy} width={COL - 12} height={subnetHeight(t, s)} rx="8" className="subnet-box" />
                        <text x={x + 16} y={sy + 20} className="subnet-name">{shown(s, 26)}</text>
                        <text x={x + 16} y={sy + 37} className="vm-ip">{s.cidr}</text>
                        <text x={x + COL - 16} y={sy + 37} textAnchor="end" className={`az-name subnet-kind ${kind.toLowerCase()}`}>{kind}</text>
                        <text x={x + 16} y={sy + 54} className="az-name">⇄ {fit(tableText(t, s), 28)}</text>
                        <text x={x + 16} y={sy + 71} className="az-name">⛨ {fit(aclText(t, s), 28)}</text>
                      </a>
                      {natsIn(t, s).map((n, k) => <NatRow key={n.id} nat={n} x={x + 12} y={sy + SUB + k * ROW} />)}
                      {inSubnet(t, s).map((n, k) => <InstanceRow key={n.id} instance={n} x={x + 12} y={sy + SUB + (natsIn(t, s).length + k) * ROW} />)}
                      </g>
                    );
                  })}
                </g>
              );
            })}
          </g>
        ))}
      </svg>
    </div>
  );
}

/** The VPC's internet gateway, on its top edge. */
function GatewayBadge({ vpc, y }: { vpc: aws.Vpc; y: number }) {
  const { topology: t } = useAwsStore();
  const igw = aws.gatewayOf(t, vpc.id);
  if (!igw) return null;
  const w = 190, x = WIDTH - EDGE - PAD - w;
  return (
    <a href={awsHref("internetgateways", igw.id)}>
      <title>{`Internet gateway ${aws.labelOf(igw)}`}</title>
      <rect x={x} y={y + 10} width={w} height={36} rx="8" className="igw-box" />
      <text x={x + 10} y={y + 25} className="az-name">Internet gateway</text>
      <text x={x + 10} y={y + 40} className="vm-ip">{shown(igw, 24)}</text>
    </a>
  );
}

function NatBadge({ nat, x, y }: { nat: aws.RegionalNatGateway; x: number; y: number }) {
  const { topology: t } = useAwsStore();
  const zones = aws.coveredZones(t, nat);
  return (
    <a href={awsHref("natgateways", nat.id)}>
      <title>{`Regional NAT gateway ${aws.labelOf(nat)}: ${zones.map((z) => `${z.az} ${z.publicIp}`).join(", ") || "covers no zones yet"}`}</title>
      <rect x={x} y={y} width={COL} height={36} rx="8" className="nat-box" />
      <text x={x + 10} y={y + 15} className="az-name">Regional NAT gateway</text>
      <text x={x + 10} y={y + 30} className="vm-ip">{shown(nat, 26)}</text>
    </a>
  );
}

function NatRow({ nat, x, y }: { nat: aws.ZonalNatGateway; x: number; y: number }) {
  const { topology: t } = useAwsStore();
  const publicIp = aws.natElasticIp(t, nat)?.publicIp;
  const stuck = !aws.natWayOut(t, nat);
  return (
    <a href={awsHref("natgateways", nat.id)} className="aws-instance">
      <title>{`NAT gateway ${aws.labelOf(nat)}: ${nat.privateIp}, public ${publicIp}${stuck ? ", no route to an internet gateway" : ""}`}</title>
      <rect x={x} y={y} width={COL - 24} height={ROW - 5} rx="6" className="nat-box" />
      <text x={x + 8} y={y + 14} className="az-name">NAT {shown(nat, 20)}</text>
      <text x={x + 8} y={y + 28} className="aws-ips">{nat.privateIp}</text>
      <text x={x + 8} y={y + 42} className="aws-ips">{stuck ? "no route to the internet" : `public ${publicIp}`}</text>
    </a>
  );
}

function InstanceRow({ instance: i, x, y }: { instance: aws.Instance; x: number; y: number }) {
  const { topology: t } = useAwsStore();
  const publicIp = aws.publicIpOf(t, i);
  const stopped = i.state === "stopped";
  return (
    <a href={awsHref("instances", i.id)} className="aws-instance">
      <title>{`Instance ${aws.labelOf(i)}: ${i.state}, ${i.networkInterface.privateIp}${publicIp ? `, public ${publicIp}` : ""}`}</title>
      <rect x={x} y={y} width={COL - 24} height={ROW - 5} rx="6" className={stopped ? "instance-box stopped" : "instance-box"} />
      <text x={x + 8} y={y + 14} className="az-name">{fit(aws.nameOf(i) || i.id, stopped ? 16 : 24)}{stopped ? " (stopped)" : ""}</text>
      <text x={x + 8} y={y + 28} className="aws-ips">{i.networkInterface.privateIp}</text>
      <text x={x + 8} y={y + 42} className="aws-ips">{publicIp ? `public ${publicIp}` : "no public address"}</text>
    </a>
  );
}

export function AwsMapPage() {
  const { topology: t } = useAwsStore();
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Network map" }]} title="Network map" type="Live map of this network: click anything to open it" icon="i-map">
      {t.vpcs.length === 0 ? <Empty>Nothing to draw yet. <a href={awsHref("vpcs")}>Create a VPC</a></Empty> : (
        <>
          <p className="hint">Each subnet sits in one Availability Zone's column. ⇄ is the route table it uses, ⛨ its network ACL. A public subnet is one whose route table has a route to an internet gateway.</p>
          <AwsMap vpcs={t.vpcs} />
        </>
      )}
    </BladeLayout>
  );
}
