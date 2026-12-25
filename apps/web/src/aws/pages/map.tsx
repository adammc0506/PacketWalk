// The AWS network map: a card per VPC, with a column per Availability Zone and each subnet in its zone's column.
import { aws } from "@packetwalk/engine";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Empty } from "../../shared/ui";
import { useAwsStore } from "../store";

// Layout, in SVG units.
const COL = 214, GAP = 10, PAD = 14, HEAD = 56, ZONE = 24, SUB = 83, EDGE = 12;
const WIDTH = 2 * EDGE + 2 * PAD + aws.AVAILABILITY_ZONES.length * COL + (aws.AVAILABILITY_ZONES.length - 1) * GAP;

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
    const h = HEAD + ZONE + Math.max(1, ...zones.map((z) => z.length)) * (SUB + GAP) + PAD - GAP + 6;
    const card = { v, zones, y, h };
    y += h + 20;
    return card;
  });
  return (
    <div className="topo aws-map">
      <svg viewBox={`0 0 ${WIDTH} ${y - 20 + EDGE}`} role="group" aria-label="Network map">
        {cards.map(({ v, zones, y, h }) => (
          <g key={v.id} className="vnet">
            <a href={awsHref("vpcs", v.id)}>
              <title>{`VPC ${aws.labelOf(v)}: ${v.cidrs.join(", ")}`}</title>
              <rect x={EDGE} y={y} width={WIDTH - 2 * EDGE} height={h} rx="12" className="vnet-box" />
              <text x={EDGE + PAD} y={y + 24} className="vnet-name">{shown(v, 40)}</text>
              <text x={EDGE + PAD} y={y + 42} className="vnet-space">{fit(v.cidrs.join(", "), 80)}</text>
            </a>
            {zones.map((subnets, i) => {
              const x = EDGE + PAD + i * (COL + GAP);
              const top = y + HEAD;
              return (
                <g key={aws.AVAILABILITY_ZONES[i]}>
                  <rect x={x} y={top} width={COL} height={h - HEAD - PAD + 4} rx="8" className="az-box" />
                  <text x={x + 10} y={top + 17} className="az-name">{aws.AVAILABILITY_ZONES[i]}</text>
                  {subnets.length === 0 && <text x={x + 10} y={top + ZONE + 22} className="vm-empty">No subnets</text>}
                  {subnets.map((s, j) => {
                    const sy = top + ZONE + j * (SUB + GAP);
                    return (
                      <a key={s.id} href={awsHref("subnets", s.id)}>
                        <title>{`Subnet ${aws.labelOf(s)}: ${s.cidr}, ${tableText(t, s)}, ${aclText(t, s)}`}</title>
                        <rect x={x + 6} y={sy} width={COL - 12} height={SUB} rx="8" className="subnet-box" />
                        <text x={x + 16} y={sy + 20} className="subnet-name">{shown(s, 26)}</text>
                        <text x={x + 16} y={sy + 37} className="vm-ip">{s.cidr}</text>
                        <text x={x + 16} y={sy + 54} className="az-name">⇄ {fit(tableText(t, s), 28)}</text>
                        <text x={x + 16} y={sy + 71} className="az-name">⛨ {fit(aclText(t, s), 28)}</text>
                      </a>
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

export function AwsMapPage() {
  const { topology: t } = useAwsStore();
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Network map" }]} title="Network map" type="Live map of this network: click anything to open it" icon="i-map">
      {t.vpcs.length === 0 ? <Empty>Nothing to draw yet. <a href={awsHref("vpcs")}>Create a VPC</a></Empty> : (
        <>
          <p className="hint">Each subnet sits in one Availability Zone's column. ⇄ is the route table it uses, ⛨ its network ACL.</p>
          <AwsMap vpcs={t.vpcs} />
        </>
      )}
    </BladeLayout>
  );
}
