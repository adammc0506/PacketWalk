// VPC peering connections. Names and steps follow https://docs.aws.amazon.com/vpc/latest/peering/create-vpc-peering-connection.html and accept-vpc-peering-connection.html
import { useState, type ReactNode } from "react";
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
  const cidrs = (p: aws.VpcPeeringConnection, id: string) => aws.peeringEnd(t, p, id).cidrs?.join(", ") ?? "–";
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
                  <td><End peering={p} vpcId={p.requesterVpcId} /></td>
                  <td><End peering={p} vpcId={p.accepterVpcId} /></td>
                  <td className="mono">{cidrs(p, p.requesterVpcId)}</td>
                  <td className="mono">{cidrs(p, p.accepterVpcId)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

/** One of the two VPCs: a link to it, or its ID and owner when it's in another account. */
function End({ peering: p, vpcId }: { peering: aws.VpcPeeringConnection; vpcId: string }) {
  const { topology: t } = useAwsStore();
  const { mine, ownerId } = aws.peeringEnd(t, p, vpcId);
  return mine ? <ResourceLink page="vpcs" of={t.vpcs.find((v) => v.id === vpcId)} /> : <><span className="mono">{vpcId}</span> in {aws.accountLabel(t, ownerId)}</>;
}

function CreatePeering({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  const [picked, setPeer] = useState("");
  const others = t.vpcs.filter((v) => v.id !== vpcId);
  /** "For Account, to peer with a VPC in another account, choose Another account and enter the account ID": create-vpc-peering-connection.html. Offered once the organization has another account. */
  const accounts = aws.accountIds(t).filter((id) => id !== aws.currentAccountId(t) && !t.organization?.accounts.find((a) => a.id === id)?.closed);
  const [another, setAnother] = useState(false);
  const [peerOwnerId, setOwner] = useState("");
  const [typedVpc, setTypedVpc] = useState("");
  const abroad = accounts.length > 0 && (another || !others.length);
  if (!t.vpcs.length || (!others.length && !accounts.length)) return <div className="panel"><p>A peering connection needs two VPCs. <a href={awsHref("vpcs")}>Create {t.vpcs.length ? "another" : "them"} first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  const peerVpcId = abroad ? typedVpc : others.some((v) => v.id === picked) ? picked : others[0].id;
  const label = (v: aws.Vpc) => `${aws.labelOf(v)}, ${v.cidrs.join(", ")}`;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createPeeringConnection(d, { name, vpcId, peerVpcId, ...(abroad ? { peerOwnerId } : {}) })); if (id) window.location.hash = awsHref("peerings", String(id)); }}>
      <h2>Create peering connection</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-pc-01" /></label>
        <label>VPC ID (Requester)<select value={vpcId} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{label(v)}</option>)}</select></label>
        {accounts.length > 0 && <label>Account<select value={abroad ? "another" : "mine"} onChange={(e) => setAnother(e.target.value === "another")}>{others.length > 0 && <option value="mine">My account</option>}<option value="another">Another account</option></select></label>}
        {abroad && <label>Account ID<input className="mono" value={peerOwnerId} onChange={(e) => setOwner(e.target.value.trim())} list="peer-accounts" inputMode="numeric" placeholder={accounts[0]} required /></label>}
        {abroad ? <label>VPC ID (Accepter)<input className="mono" value={typedVpc} onChange={(e) => setTypedVpc(e.target.value.trim())} placeholder="vpc-1a2b3c4d" required /></label>
          : <label>VPC ID (Accepter)<select value={peerVpcId} onChange={(e) => setPeer(e.target.value)}>{others.map((v) => <option key={v.id} value={v.id}>{label(v)}</option>)}</select></label>}
      </div>
      <datalist id="peer-accounts">{accounts.map((id) => <option key={id} value={id}>{aws.accountLabel(t, id)}</option>)}</datalist>
      <p className="hint">This sends a request. {abroad ? <>Only the other account can accept it. You can't see its VPCs, so copy the ID from there: the numbers of the accounts are on the <a href={awsHref("accounts")}>AWS accounts</a> page.</> : "Somebody has to accept it, also when both VPCs are yours."} If any of their CIDR blocks overlap, the request fails. Peering with another Region isn't simulated.</p>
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
  const [asks, answers] = [p.requesterVpcId, p.accepterVpcId].map((v) => aws.peeringEnd(t, p, v));
  const abroad = !asks.mine || !answers.mine;
  const hidden = "Shown once the connection is active";
  const overlap = requester && accepter && aws.overlapBetween(requester, accepter);
  return (
    <AwsBlade page="peerings" list="Peering connections" resource={p} type="Peering connection" icon="i-peer" tabs={TABS} tab={tab}
      actions={<>
        {p.status === "pending-acceptance" && answers.mine && <Cmd onClick={() => run((d) => aws.acceptPeeringConnection(d, id))}>Accept request</Cmd>}
        {p.status === "pending-acceptance" && answers.mine && <DeleteButton label="Reject request" back={awsHref("peerings")} run={run} action={(d) => aws.rejectPeeringConnection(d, id)} confirmText={`Reject ${aws.labelOf(p)}? A rejected request can't be accepted later. AWS shows it for 2 more hours; here it's gone at once.`} />}
        {p.status === "failed"
          ? <DeleteButton label="Skip the 2 hours" back={awsHref("peerings")} run={run} action={(d) => aws.skipFailedPeering(d, id)} confirmText={`Remove ${aws.labelOf(p)} from the list? On AWS a failed connection can't be deleted, and disappears by itself after 2 hours.`} />
          : (p.status === "active" || asks.mine) && <DeleteButton label="Delete peering connection" back={awsHref("peerings")} run={run} action={(d) => aws.deletePeeringConnection(d, id)} confirmText={`Delete ${aws.labelOf(p)}? Routes to it stay and become blackholes, and security group rules that name a group on the other side become stale.`} />}
      </>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Peering connection ID", <span className="mono">{p.id}</span>],
            ["Status", PEERING_STATUS[p.status]],
            ["Requester VPC", <End peering={p} vpcId={p.requesterVpcId} />],
            ["Requester CIDRs", asks.cidrs ? <span className="mono">{asks.cidrs.join(", ")}</span> : hidden],
            ...(abroad ? [["Requester owner ID", <span className="mono">{asks.ownerId}</span>]] as [string, ReactNode][] : []),
            ["Accepter VPC", <End peering={p} vpcId={p.accepterVpcId} />],
            ["Accepter CIDRs", answers.cidrs ? <span className="mono">{answers.cidrs.join(", ")}</span> : p.status === "failed" ? "–" : hidden],
            ...(abroad ? [["Accepter owner ID", <span className="mono">{answers.ownerId}</span>]] as [string, ReactNode][] : []),
          ]} />
          {p.status === "failed" && <div className="banner bad aws-after">{overlap ? <>The CIDR blocks <span className="mono">{overlap[0]}</span> and <span className="mono">{overlap[1]}</span> overlap.</> : "The CIDR blocks of the two VPCs overlapped."} VPCs with matching or overlapping blocks can't be peered, even if you only want to use the others. A failed connection can't be accepted or deleted: AWS removes it after 2 hours.</div>}
          {p.status === "pending-acceptance" && <div className="banner aws-after">{!abroad ? "Waiting for the owner of the accepter VPC to accept. Both VPCs are yours here, so choose Accept request." : answers.mine ? `The account ${aws.accountLabel(t, asks.ownerId)} asks for this connection. Accept it only from an account you know and trust: once it's active and routed, that VPC can send traffic to yours.` : `Waiting for the account ${aws.accountLabel(t, answers.ownerId)} to accept. You can't do that for it: switch to a role there, open Peering connections and choose Accept request.`} AWS lets a request expire after 7 days; here it waits.</div>}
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
  const sides = [p.requesterVpcId, p.accepterVpcId].map((v) => aws.peeringEnd(t, p, v).mine);
  const idle = (!!p.requesterDnsResolution && !works.requester) || (!!p.accepterDnsResolution && !works.accepter);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setPeeringDnsResolution(d, p.id, { requester, accepter })); }}>
      <h2>Edit DNS settings</h2>
      <Refusal error={error} onDismiss={clear} />
      {idle && <div className="banner">These settings have no effect now: both VPCs need DNS resolution and DNS hostnames enabled.</div>}
      {sides[0] ? <Toggle checked={requester} onChange={setRequester} label="Requester DNS resolution" /> : <p>Requester DNS resolution: {p.requesterDnsResolution ? "on" : "off"}. Only the requester's account can change it.</p>}
      <p className="hint">Allow accepter VPC to resolve the DNS of requester VPC.</p>
      {sides[1] ? <Toggle checked={accepter} onChange={setAccepter} label="Accepter DNS resolution" /> : <p>Accepter DNS resolution: {p.accepterDnsResolution ? "on" : "off"}. Only the accepter's account can change it.</p>}
      <p className="hint">Allow requester VPC to resolve the DNS of accepter VPC.</p>
      <p className="hint">This is about public DNS names. Asked from the other VPC, they give the instance's public address, so the traffic goes over the internet. With this on they give its private address, so it takes the peering connection. Private DNS names resolve without it, unless the VPC has addresses outside 10.0.0.0/8, 172.16.0.0/12 and 192.168.0.0/16: then they need it too.</p>
      <div className="actions"><button className="cmd primary" type="submit" disabled={requester === !!p.requesterDnsResolution && accepter === !!p.accepterDnsResolution}>Save changes</button></div>
    </form>
  );
}

/** The CIDR blocks of the VPC at the other end that a table sends over this connection, all or part of them. */
const reached = (t: aws.AwsTopology, p: aws.VpcPeeringConnection, rt: aws.RouteTable) =>
  aws.peeringEnd(t, p, aws.otherVpcId(p, rt.vpcId)).cidrs?.filter((c) => rt.routes.some((r) => r.target.type === "vpc-peering-connection" && r.target.id === p.id && cidrsOverlap(r.destination, c))) ?? [];

/** Accepted, but traffic needs a route on both sides. */
function NextSteps({ peering: p }: { peering: aws.VpcPeeringConnection }) {
  const { topology: t } = useAwsStore();
  const mine = [p.requesterVpcId, p.accepterVpcId].filter((v) => aws.peeringEnd(t, p, v).mine);
  const bare = mine.filter((v) => !t.routeTables.some((r) => r.vpcId === v && reached(t, p, r).length));
  if (!bare.length) return null;
  return (
    <div className="banner aws-after">
      Active, but {bare.length === 2 ? "no route leads to it yet" : <>nothing in {aws.labelOf(t.vpcs.find((v) => v.id === bare[0])!)} has a route to it yet</>}. AWS doesn't add routes for you, and both VPCs need one: for the request, and for the reply.{mine.length === 1 && " The other account adds its own."} <a href={awsHref("peerings", p.id, "routetables")}>Modify my route tables now</a>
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
        const peer = aws.peeringEnd(t, p, aws.otherVpcId(p, vpcId));
        if (!vpc) return aws.peeringEnd(t, p, vpcId).mine ? null : <p key={vpcId} className="hint">The route tables of <span className="mono">{vpcId}</span> are in the account {aws.accountLabel(t, aws.peeringEnd(t, p, vpcId).ownerId)}. Its owner adds the route back.</p>;
        return (
          <section key={vpcId}>
            <h2 className="section-title">In {aws.nameOf(vpc) || vpc.id}, to reach {peer.cidrs?.join(", ") ?? peer.vpcId}</h2>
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
