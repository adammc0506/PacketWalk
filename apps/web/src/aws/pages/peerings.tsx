// VPC peering connections. Names and steps follow https://docs.aws.amazon.com/vpc/latest/peering/create-vpc-peering-connection.html and accept-vpc-peering-connection.html
import { useState } from "react";
import { aws, cidrsOverlap } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Toggle } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

export const PEERING_STATUS: Record<aws.VpcPeeringConnection["status"], string> = { "pending-acceptance": "Pending acceptance", active: "Active", failed: "Failed" };

export function PeeringsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  const cidrs = (id: string) => t.vpcs.find((v) => v.id === id)?.cidrs.join(", ") ?? "–";
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Peering connections" }]} title="Peering connections" type="Private links between two VPCs" icon="i-peer"
      commands={<Cmd onClick={() => setCreating(true)}>Create peering connection</Cmd>}>
      <Equivalent cloud="aws" page="peerings" />
      {creating && <CreatePeering onClose={() => setCreating(false)} />}
      {t.peeringConnections.length === 0 ? <Empty>No peering connections yet. Create one between two VPCs whose CIDR blocks don't overlap.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Peering connection ID</th><th>Status</th><th>Requester VPC</th><th>Accepter VPC</th><th>Requester CIDRs</th><th>Accepter CIDRs</th></tr></thead>
            <tbody>
              {t.peeringConnections.map((p) => (
                <tr key={p.id}>
                  <td><Name of={p} /></td>
                  <td className="mono"><a href={awsHref("peerings", p.id)}>{p.id}</a></td>
                  <td>{PEERING_STATUS[p.status]}</td>
                  <td><ResourceLink page="vpcs" of={t.vpcs.find((v) => v.id === p.requesterVpcId)} /></td>
                  <td><ResourceLink page="vpcs" of={t.vpcs.find((v) => v.id === p.accepterVpcId)} /></td>
                  <td className="mono">{cidrs(p.requesterVpcId)}</td>
                  <td className="mono">{cidrs(p.accepterVpcId)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreatePeering({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  const [picked, setPeer] = useState("");
  if (t.vpcs.length < 2) return <div className="panel"><p>A peering connection needs two VPCs. <a href={awsHref("vpcs")}>Create {t.vpcs.length ? "another" : "them"} first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  const others = t.vpcs.filter((v) => v.id !== vpcId);
  const peerVpcId = others.some((v) => v.id === picked) ? picked : others[0].id;
  const label = (v: aws.Vpc) => `${aws.labelOf(v)}, ${v.cidrs.join(", ")}`;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createPeeringConnection(d, { name, vpcId, peerVpcId })); if (id) window.location.hash = awsHref("peerings", String(id)); }}>
      <h2>Create peering connection</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-pc-01" /></label>
        <label>VPC ID (Requester)<select value={vpcId} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{label(v)}</option>)}</select></label>
        <label>VPC ID (Accepter)<select value={peerVpcId} onChange={(e) => setPeer(e.target.value)}>{others.map((v) => <option key={v.id} value={v.id}>{label(v)}</option>)}</select></label>
      </div>
      <p className="hint">This sends a request. Somebody has to accept it, also when both VPCs are yours. If any of their CIDR blocks overlap, the request fails. Peering with another account or another Region isn't simulated.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create peering connection</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "dns", label: "DNS" }, { key: "routetables", label: "Route tables" }];

export function PeeringPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const p = t.peeringConnections.find((x) => x.id === id);
  if (!p) return <AwsNotFound what="peering connection" page="peerings" list="Peering connections" />;
  const requester = t.vpcs.find((v) => v.id === p.requesterVpcId);
  const accepter = t.vpcs.find((v) => v.id === p.accepterVpcId);
  const overlap = requester && accepter && aws.overlapBetween(requester, accepter);
  return (
    <AwsBlade page="peerings" list="Peering connections" resource={p} type="Peering connection" icon="i-peer" tabs={TABS} tab={tab}
      actions={<>
        {p.status === "pending-acceptance" && <Cmd onClick={() => run((d) => aws.acceptPeeringConnection(d, id))}>Accept request</Cmd>}
        {p.status === "pending-acceptance" && <DeleteButton label="Reject request" back={awsHref("peerings")} run={run} action={(d) => aws.rejectPeeringConnection(d, id)} confirmText={`Reject ${aws.labelOf(p)}? A rejected request can't be accepted later. AWS shows it for 2 more hours; here it's gone at once.`} />}
        {p.status === "failed"
          ? <DeleteButton label="Skip the 2 hours" back={awsHref("peerings")} run={run} action={(d) => aws.skipFailedPeering(d, id)} confirmText={`Remove ${aws.labelOf(p)} from the list? On AWS a failed connection can't be deleted, and disappears by itself after 2 hours.`} />
          : <DeleteButton label="Delete peering connection" back={awsHref("peerings")} run={run} action={(d) => aws.deletePeeringConnection(d, id)} confirmText={`Delete ${aws.labelOf(p)}? Routes to it stay and become blackholes, and security group rules that name a group on the other side become stale.`} />}
      </>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Peering connection ID", <span className="mono">{p.id}</span>],
            ["Status", PEERING_STATUS[p.status]],
            ["Requester VPC", <ResourceLink page="vpcs" of={requester} />],
            ["Requester CIDRs", <span className="mono">{requester?.cidrs.join(", ")}</span>],
            ["Accepter VPC", <ResourceLink page="vpcs" of={accepter} />],
            ["Accepter CIDRs", <span className="mono">{accepter?.cidrs.join(", ")}</span>],
          ]} />
          {p.status === "failed" && <div className="banner bad aws-after">{overlap ? <>The CIDR blocks <span className="mono">{overlap[0]}</span> and <span className="mono">{overlap[1]}</span> overlap.</> : "The CIDR blocks of the two VPCs overlapped."} VPCs with matching or overlapping blocks can't be peered, even if you only want to use the others. A failed connection can't be accepted or deleted: AWS removes it after 2 hours.</div>}
          {p.status === "pending-acceptance" && <div className="banner aws-after">Waiting for the owner of the accepter VPC to accept. Both VPCs are yours here, so choose Accept request. AWS lets a request expire after 7 days; here it waits.</div>}
          {p.status === "active" && <NextSteps peering={p} />}
          <p className="hint aws-after">Peering isn't transitive: it reaches the VPC at the other end and nothing behind it, not a third VPC and not its internet gateway or NAT gateway.</p>
        </>
      )}
      {tab === "dns" && <DnsSettings key={`${p.requesterDnsResolution}${p.accepterDnsResolution}`} peering={p} />}
      {tab === "routetables" && <Tables peering={p} />}
    </AwsBlade>
  );
}

/** "Edit DNS settings", with the console's own labels: https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-dns.html */
function DnsSettings({ peering: p }: { peering: aws.VpcPeeringConnection }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [requester, setRequester] = useState(!!p.requesterDnsResolution);
  const [accepter, setAccepter] = useState(!!p.accepterDnsResolution);
  const works = aws.peeringDns(t, p);
  const idle = (!!p.requesterDnsResolution && !works.requester) || (!!p.accepterDnsResolution && !works.accepter);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setPeeringDnsResolution(d, p.id, { requester, accepter })); }}>
      <h2>Edit DNS settings</h2>
      <Refusal error={error} onDismiss={clear} />
      {idle && <div className="banner">These settings have no effect now: both VPCs need DNS resolution and DNS hostnames enabled.</div>}
      <Toggle checked={requester} onChange={setRequester} label="Requester DNS resolution" />
      <p className="hint">Allow accepter VPC to resolve the DNS of requester VPC.</p>
      <Toggle checked={accepter} onChange={setAccepter} label="Accepter DNS resolution" />
      <p className="hint">Allow requester VPC to resolve the DNS of accepter VPC.</p>
      <p className="hint">This is about public DNS names. Asked from the other VPC, they give the instance's public address, so the traffic goes over the internet. With this on they give its private address, so it takes the peering connection. Private DNS names resolve without it, unless the VPC has addresses outside 10.0.0.0/8, 172.16.0.0/12 and 192.168.0.0/16: then they need it too.</p>
      <div className="actions"><button className="cmd primary" type="submit" disabled={requester === !!p.requesterDnsResolution && accepter === !!p.accepterDnsResolution}>Save changes</button></div>
    </form>
  );
}

/** The CIDR blocks of the VPC at the other end that a table sends over this connection, all or part of them. */
const reached = (t: aws.AwsTopology, p: aws.VpcPeeringConnection, rt: aws.RouteTable) =>
  t.vpcs.find((v) => v.id === aws.otherVpcId(p, rt.vpcId))?.cidrs.filter((c) => rt.routes.some((r) => r.target.type === "vpc-peering-connection" && r.target.id === p.id && cidrsOverlap(r.destination, c))) ?? [];

/** Accepted, but traffic needs a route on both sides. */
function NextSteps({ peering: p }: { peering: aws.VpcPeeringConnection }) {
  const { topology: t } = useAwsStore();
  const bare = [p.requesterVpcId, p.accepterVpcId].filter((v) => !t.routeTables.some((r) => r.vpcId === v && reached(t, p, r).length));
  if (!bare.length) return null;
  return (
    <div className="banner aws-after">
      Active, but {bare.length === 2 ? "no route leads to it yet" : <>nothing in {aws.labelOf(t.vpcs.find((v) => v.id === bare[0])!)} has a route to it yet</>}. AWS doesn't add routes for you, and both VPCs need one: for the request, and for the reply. <a href={awsHref("peerings", p.id, "routetables")}>Modify my route tables now</a>
    </div>
  );
}

function Tables({ peering: p }: { peering: aws.VpcPeeringConnection }) {
  const { topology: t } = useAwsStore();
  return (
    <>
      <p>Each side needs a route to the other VPC's CIDR block, or a part of it, with this connection as its target. Open a table to add one.</p>
      {[p.requesterVpcId, p.accepterVpcId].map((vpcId) => {
        const vpc = t.vpcs.find((v) => v.id === vpcId);
        const peer = t.vpcs.find((v) => v.id === aws.otherVpcId(p, vpcId));
        if (!vpc || !peer) return null;
        return (
          <section key={vpcId}>
            <h2 className="section-title">In {aws.nameOf(vpc) || vpc.id}, to reach {peer.cidrs.join(", ")}</h2>
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Route table</th><th>Subnets that use it</th><th>Routes to this connection</th></tr></thead>
                <tbody>
                  {t.routeTables.filter((r) => r.vpcId === vpcId).map((r) => {
                    const { explicit, implicit } = aws.associationsOf(t, r);
                    const routes = r.routes.filter((x) => x.target.type === "vpc-peering-connection" && x.target.id === p.id);
                    return (
                      <tr key={r.id}>
                        <td><a className="mono" href={awsHref("routetables", r.id, "routes")}>{r.id}</a>{aws.nameOf(r) && ` | ${aws.nameOf(r)}`}{aws.isMain(t, r) && " (main)"}</td>
                        <td>{[...explicit, ...implicit].map((s) => aws.nameOf(s) || s.id).join(", ") || "–"}</td>
                        <td className="mono">{routes.map((x) => x.destination).join(", ") || "None"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </>
  );
}
