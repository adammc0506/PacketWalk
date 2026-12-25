import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

const modeText = (n: aws.NatGateway) => (n.availabilityMode === "zonal" ? "Zonal" : "Regional");
const typeText = (n: aws.NatGateway) => (aws.isPrivateNat(n) ? "Private" : "Public");
/** The public addresses it uses now. */
const publicIps = (t: aws.AwsTopology, n: aws.NatGateway) => (aws.isPrivateNat(n) ? [] : n.availabilityMode === "zonal" ? [aws.natElasticIp(t, n)?.publicIp ?? "–"] : aws.coveredZones(t, n).map((z) => z.publicIp));

export function NatGatewaysPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "NAT gateways" }]} title="NAT gateways" type="A way out to the internet for private subnets, and no way in" icon="i-nat"
      commands={<Cmd onClick={() => setCreating(true)}>Create NAT gateway</Cmd>}>
      <Equivalent cloud="aws" page="natgateways" />
      {creating && <CreateNatGateway onClose={() => setCreating(false)} />}
      <NatGatewayTable list={t.natGateways} />
      <p className="hint">AWS charges for every hour a NAT gateway exists and for the data it processes. Here they're free.</p>
    </BladeLayout>
  );
}

function NatGatewayTable({ list }: { list: aws.NatGateway[] }) {
  const { topology: t } = useAwsStore();
  if (!list.length) return <Empty>No NAT gateways yet. Create one, then send a private subnet's 0.0.0.0/0 route to it.</Empty>;
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Name</th><th>NAT gateway ID</th><th>Availability mode</th><th>Connectivity type</th><th>Public IPv4 address</th><th>Private IPv4 address</th><th>VPC</th><th>Subnet</th></tr></thead>
        <tbody>
          {list.map((n) => (
            <tr key={n.id}>
              <td><Name of={n} /></td>
              <td className="mono"><a href={awsHref("natgateways", n.id)}>{n.id}</a></td>
              <td>{modeText(n)}</td>
              <td>{typeText(n)}</td>
              <td className="mono">{publicIps(t, n).join(", ") || "–"}</td>
              <td className="mono">{n.availabilityMode === "zonal" ? n.privateIp : "–"}</td>
              <td><ResourceLink page="vpcs" of={aws.vpcOf(t, n)} /></td>
              <td>{n.availabilityMode === "zonal" ? <ResourceLink page="subnets" of={aws.natSubnetOf(t, n)} /> : "–"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The console's fields: https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-working-with.html and nat-gateways-regional.html */
function CreateNatGateway({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"zonal" | "regional">("zonal");
  const [subnetId, setSubnet] = useState((t.subnets.find((s) => aws.isPublicSubnet(t, s)) ?? t.subnets[0])?.id ?? "");
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  const [isPrivate, setPrivate] = useState(false);
  const [picked, setPicked] = useState("");
  const [privateIp, setPrivateIp] = useState("");
  if (!t.vpcs.length) return <div className="panel"><p>A NAT gateway belongs to a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  const free = t.elasticIps.filter((e) => !e.instanceId && !e.natGatewayId && !e.loadBalancerId);
  const allocationId = (free.find((e) => e.id === picked) ?? free[0])?.id;
  const subnet = t.subnets.find((s) => s.id === subnetId);
  const submit = () => {
    const id = run((d) => aws.createNatGateway(d, mode === "zonal" ? { name, subnetId, privateIp, ...(isPrivate ? { connectivityType: "private" } : { allocationId }) } : { availabilityMode: "regional", name, vpcId }));
    if (id) window.location.hash = awsHref("natgateways", String(id));
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create NAT gateway</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-nat-gateway-01" /></label>
        <label>Availability mode<select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}><option value="zonal">Zonal</option><option value="regional">Regional</option></select></label>
        {mode === "zonal" ? (
          <>
            <label>Subnet<select value={subnetId} onChange={(e) => setSubnet(e.target.value)}>
              {!t.subnets.length && <option value="">No subnets yet</option>}
              {t.subnets.map((s) => <option key={s.id} value={s.id}>{aws.labelOf(s)}, {s.az}, {aws.isPublicSubnet(t, s) ? "public" : "private"}</option>)}
            </select></label>
            <label>Connectivity type<select value={isPrivate ? "private" : "public"} onChange={(e) => setPrivate(e.target.value === "private")}><option value="public">Public</option><option value="private">Private</option></select></label>
            {!isPrivate && <label>Elastic IP allocation ID<select value={allocationId ?? ""} onChange={(e) => setPicked(e.target.value)}>
              {!free.length && <option value="">None free: allocate one</option>}
              {free.map((e) => <option key={e.id} value={e.id}>{e.publicIp} ({e.id})</option>)}
            </select></label>}
            <label>Private IP address (optional)<input className="mono" value={privateIp} onChange={(e) => setPrivateIp(e.target.value)} placeholder="Leave blank to let AWS choose" /></label>
          </>
        ) : (
          <label>VPC<select value={vpcId} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
        )}
      </div>
      {mode === "zonal" && !isPrivate && subnet && !aws.leadsToInternetGateway(t, subnet) && <div className="banner">That subnet is private: its route table has no route to an internet gateway. AWS lets you create the NAT gateway there, but it can't reach the internet.</div>}
      <p className="hint">{mode === "zonal" && isPrivate
        ? "A private NAT gateway has no Elastic IP address and doesn't lead to the internet. It hides a subnet's addresses behind its own on the way to other VPCs, through a transit gateway. That's how networks whose addresses overlap can still talk."
        : mode === "zonal"
        ? "A zonal NAT gateway lives in one public subnet, so in one Availability Zone, and needs an Elastic IP address. If that zone fails, subnets in other zones that use it lose the internet too, so AWS suggests one per zone."
        : "A regional NAT gateway serves the whole VPC. It needs no public subnet, and AWS gives it a public address in each Availability Zone where the VPC has network interfaces."}{mode === "zonal" && isPrivate ? "" : " The VPC needs an internet gateway either way."}</p>
      <p className="hint">Not simulated: more than one address, and the regional mode's manual method.</p>
      <div className="actions">
        <button className="cmd primary" type="submit">Create NAT gateway</button>
        {mode === "zonal" && !isPrivate && <button className="cmd" type="button" onClick={() => { const id = run((d) => aws.allocateAddress(d)); if (id) setPicked(String(id)); }}>Allocate Elastic IP</button>}
        <button className="cmd" type="button" onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

export function NatGatewayPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const n = t.natGateways.find((x) => x.id === id);
  if (!n) return <AwsNotFound what="NAT gateway" page="natgateways" list="NAT gateways" />;
  const tables = t.routeTables.filter((r) => r.routes.some((x) => x.target.type === "nat-gateway" && x.target.id === id));
  const eip = aws.natElasticIp(t, n);
  const wayOut = aws.natWayOut(t, n);
  const vpc = aws.vpcOf(t, n);
  const where: [string, React.ReactNode][] = n.availabilityMode === "zonal"
    ? [
      ["Subnet", <ResourceLink page="subnets" of={aws.natSubnetOf(t, n)} />],
      ["Availability Zone", aws.natSubnetOf(t, n)?.az ?? "–"],
      ["Primary public IPv4 address", eip ? <a className="mono" href={awsHref("elasticips", eip.id)}>{eip.publicIp}</a> : "–"],
      ["Primary private IPv4 address", <span className="mono">{n.privateIp}</span>],
      ["Primary network interface ID", <span className="mono">{n.networkInterfaceId}</span>],
    ]
    : [["IP allocation method", "Automatic"]];
  return (
    <AwsBlade page="natgateways" list="NAT gateways" resource={n} type="NAT gateway" icon="i-nat" tabs={[{ key: "details", label: "Details" }]} tab={tab}
      actions={<DeleteButton label="Delete NAT gateway" back={awsHref("natgateways")} run={run} action={(d) => aws.deleteNatGateway(d, id)}
        confirmText={`Delete ${aws.labelOf(n)}?${tables.length ? " Routes to it stay, but become blackholes." : ""}${eip ? ` The Elastic IP address ${eip.publicIp} stays in your account.` : ""}`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["NAT gateway ID", <span className="mono">{n.id}</span>],
            ["Availability mode", modeText(n)],
            ["Connectivity type", typeText(n)],
            ["State", "Available"],
            ["VPC", <ResourceLink page="vpcs" of={vpc} />],
            ...where,
            ["Routes to it in", tables.length ? tables.map((r, i) => <span key={r.id}>{i > 0 && ", "}<ResourceLink page="routetables" of={r} /></span>) : "No route table"],
          ]} />
          {!wayOut && !aws.isPrivateNat(n) && n.availabilityMode === "zonal" && <div className="banner aws-after">It can't reach the internet: its subnet <ResourceLink page="subnets" of={aws.natSubnetOf(t, n)} /> has no route to an internet gateway. A zonal NAT gateway belongs in a public subnet. "Available" says nothing about that.</div>}
          {tables.length === 0 && <p className="aws-after">No route uses it yet. In the route table of a private subnet, add a route for {aws.isPrivateNat(n) ? "the other network's addresses" : "0.0.0.0/0"} to it. <a href={awsHref("routetables")}>Go to Route tables</a></p>}
          {n.availabilityMode === "regional" && <RegionalDetails nat={n} wayOut={wayOut} />}
          <p className="hint aws-after">{aws.isPrivateNat(n) ? "It gives instances a way to start connections to other VPCs through a transit gateway: they appear there with the NAT gateway's private address. Nothing there can start one back. Its subnet's route table needs the route to the transit gateway." : "It gives instances that have no public address a way to start connections to the internet: they appear there with the NAT gateway's public address. Nothing on the internet can start one back."} A NAT gateway has no security groups{n.availabilityMode === "zonal" ? "; the network ACL of its subnet applies to it" : ""}.</p>
        </>
      )}
    </AwsBlade>
  );
}

function RegionalDetails({ nat, wayOut }: { nat: aws.RegionalNatGateway; wayOut?: aws.InternetGateway }) {
  const { topology: t } = useAwsStore();
  const zones = aws.coveredZones(t, nat);
  return (
    <>
      <h2 className="section-title">Availability Zones it covers</h2>
      {zones.length === 0 ? <Empty>None yet. It expands to a zone once the VPC has a network interface there, such as an instance's.</Empty> : (
        <div className="grid-wrap"><table className="grid"><thead><tr><th>Availability Zone</th><th>Public IPv4 address</th></tr></thead>
          <tbody>{zones.map((z) => <tr key={z.az}><td>{z.az}</td><td className="mono">{z.publicIp}</td></tr>)}</tbody>
        </table></div>
      )}
      <p className="hint">Expanding to a new zone can take AWS up to 60 minutes, and until then another zone handles its traffic. Here it's immediate. AWS manages these addresses, so they aren't on your Elastic IPs page.</p>
      <h2 className="section-title">Its own route table</h2>
      <div className="grid-wrap"><table className="grid"><thead><tr><th>Destination</th><th>Target</th></tr></thead>
        <tbody><tr><td className="mono">0.0.0.0/0</td><td><ResourceLink page="internetgateways" of={wayOut} /></td></tr></tbody>
      </table></div>
      <p className="hint">AWS adds this route, which is why no public subnet is needed. Adding routes here, to send traffic through a firewall for example, isn't simulated.</p>
    </>
  );
}
