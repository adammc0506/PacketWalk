// Transit gateways, their attachments and their route tables. Names and steps follow the transit gateway guide: https://docs.aws.amazon.com/pdfs/vpc/latest/tgw/vpc-tgw.pdf
import { useState } from "react";
import { aws, cidrContains, ipToInt } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { picked, ZonePicker, zonesOf } from "./pickers";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

const byId = <T extends aws.Resource>(list: T[], id?: string) => list.find((r) => r.id === id);
/** What an attachment connects: a VPC with its blocks, a VPN connection, or a Direct Connect gateway. */
function resourceLabel(t: aws.AwsTopology, a: aws.AnyTgwAttachment): string {
  if (aws.isVpnAttachment(a)) { const c = aws.connectionOf(t, a); return c ? `VPN ${aws.nameOf(c) || c.id}` : a.vpnConnectionId; }
  if (aws.isDxAttachment(a)) return `Direct Connect ${t.dxGateways.find((g) => g.id === a.dxGatewayId)?.name ?? a.dxGatewayId}`;
  const v = byId(t.vpcs, a.vpcId);
  if (!v && aws.attachedAcross(a)) return `${a.vpcId} in ${aws.accountLabel(t, aws.ownerOf(a))}`;
  return v ? `${aws.nameOf(v) || v.id}, ${v.cidrs.join(", ")}` : a.vpcId;
}
const Resource = ({ of: a }: { of: aws.AnyTgwAttachment }) => { const { topology: t } = useAwsStore(); return aws.isVpnAttachment(a) ? <ResourceLink page="vpnconnections" of={aws.connectionOf(t, a)} /> : aws.isDxAttachment(a) ? <ResourceLink page="dxgateways" of={byId(t.dxGateways, a.dxGatewayId)} /> : byId(t.vpcs, a.vpcId) || !aws.attachedAcross(a) ? <ResourceLink page="vpcs" of={byId(t.vpcs, a.vpcId)} /> : <><span className="mono">{a.vpcId}</span> in {aws.accountLabel(t, aws.ownerOf(a))}</>; };
/** The transit gateway: a link, also to one that's shared with this account, or only its ID and owner once it isn't any more. */
function Gateway({ of: a }: { of: aws.AnyTgwAttachment }) {
  const { topology: t } = useAwsStore();
  const g = byId(aws.usableTgws(t), a.transitGatewayId);
  return <>{g ? <ResourceLink page="transitgateways" of={g} /> : <span className="mono">{a.transitGatewayId}</span>}{aws.isVpcAttachment(a) && aws.gatewayOwner(a) !== aws.currentAccountId(t) && ` in ${aws.accountLabel(t, aws.gatewayOwner(a))}`}</>;
}
const stateOf = (a: aws.AnyTgwAttachment) => (aws.isVpcAttachment(a) && a.status ? "Pending acceptance" : "Available");
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

// -- Transit gateways

export function TransitGatewaysPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  const shared = aws.sharedTransitGateways(t);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Transit gateways" }]} title="Transit gateways" type="Routers that connect many VPCs" icon="i-tgw"
      commands={<Cmd onClick={() => setCreating(true)}>Create transit gateway</Cmd>}>
      <Equivalent cloud="aws" page="transitgateways" />
      {creating && <CreateTransitGateway onClose={() => setCreating(false)} />}
      {shared.length > 0 && (
        <>
          <h2 className="section-title">Shared with you</h2>
          <div className="grid-wrap"><table className="grid"><thead><tr><th>Transit gateway ID</th><th>Owner</th><th>Your attached VPCs</th></tr></thead>
            <tbody>{shared.map((g) => <tr key={g.id}><td className="mono"><a href={awsHref("transitgateways", g.id)}>{g.id}</a></td><td>{aws.accountLabel(t, aws.ownerOf(g))}</td><td>{aws.attachmentsOf(t, g.id).map((a) => resourceLabel(t, a)).join("; ") || "None"}</td></tr>)}</tbody></table></div>
          <h2 className="section-title">Yours</h2>
        </>
      )}
      {t.transitGateways.length === 0 ? <Empty>No transit gateways yet. Create one, attach your VPCs to it, then add a route to it in each VPC.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Transit gateway ID</th><th>State</th><th>Attached VPCs</th><th>Route tables</th></tr></thead>
            <tbody>
              {t.transitGateways.map((g) => (
                <tr key={g.id}>
                  <td><Name of={g} /></td>
                  <td className="mono"><a href={awsHref("transitgateways", g.id)}>{g.id}</a></td>
                  <td>Available</td>
                  <td>{aws.attachmentsOf(t, g.id).map((a) => { const v = byId(t.vpcs, a.vpcId); return v ? aws.nameOf(v) || v.id : a.vpcId; }).join(", ") || "None"}</td>
                  <td>{aws.tgwTablesOf(t, g.id).length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateTransitGateway({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [association, setAssociation] = useState(true);
  const [propagation, setPropagation] = useState(true);
  const [vpnEcmp, setVpnEcmp] = useState(true);
  const [autoAccept, setAutoAccept] = useState(false);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createTransitGateway(d, { name, description, defaultAssociation: association, defaultPropagation: propagation, vpnEcmp, autoAccept })); if (id) window.location.hash = awsHref("transitgateways", String(id)); }}>
      <h2>Create transit gateway</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name tag (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-tgw" /></label>
        <label>Description (optional)<input value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      </div>
      <label className="check"><input type="checkbox" checked={association} onChange={(e) => setAssociation(e.target.checked)} /> Default route table association</label>
      <label className="check"><input type="checkbox" checked={propagation} onChange={(e) => setPropagation(e.target.checked)} /> Default route table propagation</label>
      <label className="check"><input type="checkbox" checked={vpnEcmp} onChange={(e) => setVpnEcmp(e.target.checked)} /> VPN ECMP support</label>
      <label className="check"><input type="checkbox" checked={autoAccept} onChange={(e) => setAutoAccept(e.target.checked)} /> Auto accept shared attachments</label>
      <p className="hint">With both on, every VPC you attach can reach every other one, once the VPCs have routes. Turn them off to decide per attachment. With both off, no route table is created. VPN ECMP support shares traffic between VPN connections, and their tunnels, that advertise the same blocks with BGP. The ASN is 64512, the default. The last one is for a transit gateway you <a href={awsHref("resourceshares")}>share with other accounts</a>: without it you accept each of their attachments yourself. Direct Connect, peering, multicast and security group referencing aren't simulated. DNS support is always on, as it is by default.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create transit gateway</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function TransitGatewayPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const g = byId(t.transitGateways, id), foreign = byId(aws.sharedTransitGateways(t), id);
  if (foreign) return <SharedGatewayPage gateway={foreign} tab={tab} />;
  if (!g) return <AwsNotFound what="transit gateway" page="transitgateways" list="Transit gateways" />;
  const attachments = aws.allAttachmentsOf(t, id), shares = t.resourceShares.filter((s) => s.transitGatewayIds.includes(id));
  const waiting = aws.attachmentsOf(t, id).filter((a) => a.status);
  const table = (tableId?: string) => (tableId ? <ResourceLink page="tgwroutetables" of={byId(t.transitGatewayRouteTables, tableId)} /> : "None: off");
  return (
    <AwsBlade page="transitgateways" list="Transit gateways" resource={g} type="Transit gateway" icon="i-tgw" tabs={[{ key: "details", label: "Details" }, { key: "attachments", label: "Attachments" }, { key: "routetables", label: "Route tables" }]} tab={tab}
      actions={<><Cmd onClick={() => run((d) => aws.modifyTransitGateway(d, id, { autoAccept: !g.autoAccept }))}>{g.autoAccept ? "Stop accepting shared attachments automatically" : "Accept shared attachments automatically"}</Cmd><DeleteButton label="Delete transit gateway" back={awsHref("transitgateways")} run={run} action={(d) => aws.deleteTransitGateway(d, id)} confirmText={`Delete ${aws.labelOf(g)}? Its route tables are deleted with it.`} /></>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Transit gateway ID", <span className="mono">{g.id}</span>],
            ["State", "Available"],
            ["Description", g.description || "–"],
            ["Amazon ASN", aws.TGW_ASN],
            ["VPN ECMP support", g.vpnEcmp === false ? "Disable" : "Enable"],
            ["Auto accept shared attachments", g.autoAccept ? "Enable" : "Disable"],
            ["Shared with other accounts", shares.length ? shares.map((s, i) => <span key={s.id}>{i > 0 && ", "}<a href={awsHref("resourceshares", s.id)}>{s.name}</a></span>) : <a href={awsHref("resourceshares")}>No</a>],
            ["Association route table (default)", table(g.associationDefaultRouteTableId)],
            ["Propagation route table (default)", table(g.propagationDefaultRouteTableId)],
            ["Attachments", <a href={awsHref("transitgateways", id, "attachments")}>{attachments.length}</a>],
          ]} />
          {waiting.length > 0 && <div className="banner aws-after">{waiting.length === 1 ? "An attachment waits" : `${waiting.length} attachments wait`} for you to accept {waiting.length === 1 ? "it" : "them"}: {waiting.map((a, i) => <span key={a.id}>{i > 0 && ", "}<a href={awsHref("tgwattachments", a.id)}>{a.id}</a></span>)}</div>}
          <NextSteps tgw={g} />
        </>
      )}
      {tab === "attachments" && <AttachmentsOf tgw={g} />}
      {tab === "routetables" && <TablesOf tgw={g} />}
    </AwsBlade>
  );
}

/** What another account sees of a transit gateway that's shared with it: https://docs.aws.amazon.com/vpc/latest/tgw/working-with-transit-gateways.html */
function SharedGatewayPage({ gateway: g, tab }: { gateway: aws.TransitGateway; tab: string }) {
  const { topology: t } = useAwsStore();
  const owner = aws.accountLabel(t, aws.ownerOf(g)), tabs = [{ key: "details", label: "Details" }, { key: "attachments", label: "Attachments" }];
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Transit gateways", to: awsHref("transitgateways") }, { label: g.id }]} title={g.id} type={`Transit gateway shared by ${owner}`} icon="i-tgw" menu={tabs} active={tab} tabHref={(k) => awsHref("transitgateways", g.id, k)}>
      {!tabs.some((x) => x.key === tab) && <Empty>There's no tab at this address.</Empty>}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Transit gateway ID", <span className="mono">{g.id}</span>], ["State", "Available"], ["Owner", owner], ["Description", g.description || "–"], ["Amazon ASN", aws.TGW_ASN], ["VPN ECMP support", g.vpnEcmp === false ? "Disable" : "Enable"],
            ["Auto accept shared attachments", g.autoAccept ? "Enable" : "Disable"], ["Your attachments", <a href={awsHref("transitgateways", g.id, "attachments")}>{aws.attachmentsOf(t, g.id).length}</a>],
          ]} />
          <p className="hint aws-after">You can attach your VPCs to it, and delete those attachments. Its route tables are the owner's: they decide which other VPCs yours can reach, and you can't see them. The owner's tags aren't visible here either.{!g.autoAccept && " The owner has to accept each attachment."}</p>
        </>
      )}
      {tab === "attachments" && <AttachmentsOf tgw={g} />}
    </BladeLayout>
  );
}

function NextSteps({ tgw }: { tgw: aws.TransitGateway }) {
  const { topology: t } = useAwsStore();
  const attachments = aws.liveAttachmentsOf(t, tgw.id), vpns = aws.vpnAttachmentsOf(t, tgw.id), direct = aws.dxAttachmentsOf(t, tgw.id);
  if (attachments.length + vpns.length + direct.length < 2) return <div className="banner aws-after">{direct.length ? "Only a Direct Connect gateway is attached. A VPC gives it somewhere to send traffic." : vpns.length ? "Only a VPN connection is attached. A VPC gives it somewhere to send traffic." : attachments.length ? "One VPC is attached. A second one gives it somewhere to send traffic." : "Nothing is attached yet."} <a href={awsHref("transitgateways", tgw.id, "attachments")}>Attach a VPC</a></div>;
  const bare = attachments.flatMap((a) => t.vpcs.filter((v) => v.id === a.vpcId && !aws.tablesWithTgw(t, tgw.id).some((r) => r.vpcId === v.id)));
  if (!bare.length) return null;
  return <div className="banner aws-after">AWS doesn't add routes to your VPCs for you. No route table in {bare.map((v, i) => <span key={v.id}>{i > 0 && ", "}<a href={awsHref("routetables", v.mainRouteTableId, "routes")}>{aws.nameOf(v) || v.id}</a></span>)} leads to this transit gateway yet.</div>;
}

function AttachmentsOf({ tgw }: { tgw: aws.TransitGateway }) {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setCreating(true)}>Create transit gateway attachment</Cmd></div>
      {creating && <CreateAttachment tgwId={tgw.id} onClose={() => setCreating(false)} />}
      <AttachmentGrid list={aws.allAttachmentsOf(t, tgw.id)} />
    </>
  );
}

function TablesOf({ tgw }: { tgw: aws.TransitGateway }) {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setCreating(true)}>Create transit gateway route table</Cmd></div>
      {creating && <CreateTable tgwId={tgw.id} onClose={() => setCreating(false)} />}
      <TableGrid list={aws.tgwTablesOf(t, tgw.id)} />
    </>
  );
}

// -- Attachments

export function AttachmentsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Transit gateway attachments" }]} title="Transit gateway attachments" type="What's connected to your transit gateways" icon="i-tgw"
      commands={<Cmd onClick={() => setCreating(true)}>Create transit gateway attachment</Cmd>}>
      {creating && <CreateAttachment onClose={() => setCreating(false)} />}
      <AttachmentGrid list={aws.everyAttachment(t)} />
    </BladeLayout>
  );
}

function AttachmentGrid({ list }: { list: aws.AnyTgwAttachment[] }) {
  const { topology: t } = useAwsStore();
  if (!list.length) return <Empty>No attachments yet. An attachment connects a VPC to a transit gateway, through one subnet in each Availability Zone you choose.</Empty>;
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Name</th><th>Transit gateway attachment ID</th><th>State</th><th>Transit gateway</th><th>Resource type</th><th>Resource</th><th>Availability Zones</th><th>Associated route table</th></tr></thead>
        <tbody>
          {list.map((a) => (
            <tr key={a.id}>
              <td><Name of={a} /></td>
              <td className="mono"><a href={awsHref("tgwattachments", a.id)}>{a.id}</a></td>
              <td>{stateOf(a)}</td>
              <td><Gateway of={a} /></td>
              <td>{aws.isVpnAttachment(a) ? "VPN" : aws.isDxAttachment(a) ? "Direct Connect Gateway" : "VPC"}</td>
              <td><Resource of={a} /></td>
              <td>{(aws.isVpcAttachment(a) && aws.attachmentSubnets(t, a).map((s) => s.az).join(", ")) || "–"}</td>
              <td>{theirs(t, a) ? "The owner's choice" : a.routeTableId ? <ResourceLink page="tgwroutetables" of={byId(t.transitGatewayRouteTables, a.routeTableId)} /> : "None"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The transit gateway is another account's, and so are its route tables. */
const theirs = (t: aws.AwsTopology, a: aws.AnyTgwAttachment) => aws.isVpcAttachment(a) && aws.gatewayOwner(a) !== aws.currentAccountId(t);

function CreateAttachment({ tgwId, onClose }: { tgwId?: string; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const gateways = aws.usableTgws(t);
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [transitGatewayId, setTgw] = useState(tgwId ?? gateways[0]?.id ?? "");
  const foreign = gateways.find((g) => g.id === transitGatewayId && !t.transitGateways.includes(g));
  const [vpcId, setVpc] = useState((t.vpcs.find((v) => !aws.attachmentBetween(t, transitGatewayId, v.id)) ?? t.vpcs[0])?.id ?? "");
  const [zones, setZones] = useState<Record<string, string>>();
  const [applianceMode, setAppliance] = useState(false);
  // "For Attachment type, choose VPN": https://docs.aws.amazon.com/vpc/latest/tgw/create-vpn-attachment.html
  const [vpn, setVpn] = useState(false);
  const [cgw, setCgw] = useState(t.customerGateways[0]?.id ?? "");
  const [fixed, setFixed] = useState(false);
  if (!gateways.length || !t.vpcs.length) return <div className="panel"><p>An attachment connects a VPC to a transit gateway. <a href={awsHref(t.vpcs.length ? "transitgateways" : "vpcs")}>Create a {t.vpcs.length ? "transit gateway" : "VPC"} first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  // The first subnet of each zone until one is picked.
  const chosen = zones ?? zonesOf(t.subnets.filter((s) => s.vpcId === vpcId));
  return (
    <form className="panel" onSubmit={(e) => {
      e.preventDefault();
      if (vpn) { const made = run((d) => aws.createVpnConnection(d, { name, transitGatewayId, customerGatewayId: cgw, staticRoutesOnly: fixed })); if (made) window.location.hash = awsHref("vpnconnections", String(made), "tunnels"); return; }
      const id = run((d) => aws.createVpcAttachment(d, { name, transitGatewayId, vpcId, subnetIds: picked(t, vpcId, chosen), applianceMode })); if (id) window.location.hash = awsHref("tgwattachments", String(id)); }}>
      <h2>Create transit gateway attachment</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name tag (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-tgw-attachment" /></label>
        <label>Transit gateway ID<select value={transitGatewayId} onChange={(e) => setTgw(e.target.value)}>{gateways.map((g) => <option key={g.id} value={g.id}>{aws.labelOf(g)}{!t.transitGateways.includes(g) && ` of ${aws.accountLabel(t, aws.ownerOf(g))}`}</option>)}</select></label>
        <label>Attachment type<select value={vpn ? "vpn" : "vpc"} onChange={(e) => setVpn(e.target.value === "vpn")}><option value="vpc">VPC</option><option value="vpn">VPN</option></select></label>
        {vpn && t.customerGateways.length > 0 && <label>Customer gateway ID<select value={cgw} onChange={(e) => setCgw(e.target.value)}>{t.customerGateways.map((g) => <option key={g.id} value={g.id}>{aws.labelOf(g)}</option>)}</select></label>}
        {vpn && <label>Routing options<select value={fixed ? "static" : "dynamic"} onChange={(e) => setFixed(e.target.value === "static")}><option value="dynamic">Dynamic (requires BGP)</option><option value="static">Static</option></select></label>}
        {!vpn && <label>VPC ID<select value={vpcId} onChange={(e) => { setVpc(e.target.value); setZones(undefined); }}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}, {v.cidrs.join(", ")}</option>)}</select></label>}
      </div>
      {vpn ? <p className="hint">This creates a Site-to-Site VPN connection, and the attachment comes with it. {!t.customerGateways.length ? <>It needs a <a href={awsHref("customergateways")}>customer gateway</a> for your own site first.</> : fixed ? "With static routing nothing is propagated: add static routes for your own network to the transit gateway's route tables afterwards." : "With BGP your device and the transit gateway tell each other their routes, once a tunnel is up."}</p> : <>
      {foreign && !foreign.autoAccept && <div className="banner">The account {aws.accountLabel(t, aws.ownerOf(foreign))} has to accept this attachment before it carries traffic.</div>}
      <ZonePicker vpcId={vpcId} value={chosen} onChange={setZones} />
      <label className="check"><input type="checkbox" checked={applianceMode} onChange={(e) => setAppliance(e.target.checked)} /> Appliance mode support</label>
      <p className="hint">The transit gateway takes one address in each subnet you pick, and serves that whole Availability Zone. Anything in a zone you leave out can't reach it. AWS recommends a small subnet of its own for this, such as a /28. Appliance mode is for a VPC with a firewall that must see both directions of a connection. For Direct Connect, associate the transit gateway with a <a href={awsHref("dxgateways")}>Direct Connect gateway</a> instead. Peering attachments aren't simulated.</p></>}
      <div className="actions"><button className="cmd primary" type="submit">Create transit gateway attachment</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function AttachmentPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const a = byId(t.transitGatewayAttachments, id);
  const vpn = byId(t.transitGatewayVpnAttachments, id);
  if (vpn) return <VpnAttachmentPage attachment={vpn} tab={tab} />;
  const direct = byId(t.transitGatewayDxAttachments, id);
  if (direct) return <DxAttachmentPage attachment={direct} tab={tab} />;
  if (!a) return <AwsNotFound what="transit gateway attachment" page="tgwattachments" list="Transit gateway attachments" />;
  const vpc = byId(t.vpcs, a.vpcId);
  /** Between two accounts: this one has the VPC, or the transit gateway. */
  const across = aws.attachedAcross(a), guest = theirs(t, a), other = aws.accountLabel(t, guest ? aws.gatewayOwner(a) : aws.ownerOf(a));
  const blocked = aws.propagationBlocked(t, a);
  const tables = aws.tgwTablesOf(t, a.transitGatewayId).filter((r) => r.propagatingIds.includes(id));
  const covered = aws.attachmentSubnets(t, a).map((s) => s.az);
  const left = [...new Set(t.instances.flatMap((i) => t.subnets.filter((s) => s.id === i.subnetId && s.vpcId === a.vpcId && !covered.includes(s.az)).map((s) => s.az)))].sort();
  return (
    <AwsBlade page="tgwattachments" list="Transit gateway attachments" resource={a} type="Transit gateway attachment" icon="i-tgw" tabs={[{ key: "details", label: "Details" }, ...(vpc ? [{ key: "subnets", label: "Subnets and options" }] : [])]} tab={tab}
      actions={<>{a.status && !guest && <Cmd onClick={() => run((d) => aws.acceptVpcAttachment(d, id))}>Accept transit gateway attachment</Cmd>}{a.status && !guest && <DeleteButton label="Reject transit gateway attachment" back={awsHref("tgwattachments")} run={run} action={(d) => aws.rejectVpcAttachment(d, id)} confirmText={`Reject ${aws.labelOf(a)}? AWS shows it for 2 more hours; here it's gone at once.`} />}<DeleteButton label="Delete transit gateway attachment" back={awsHref("tgwattachments")} run={run} action={(d) => aws.deleteVpcAttachment(d, id)} confirmText={`Delete ${aws.labelOf(a)}? Routes to it stay, in the VPC and as static routes in the transit gateway, and become blackholes.`} /></>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Transit gateway attachment ID", <span className="mono">{a.id}</span>],
            ["State", stateOf(a)],
            ["Transit gateway", <Gateway of={a} />],
            ["Resource type", "VPC"],
            ["VPC", <Resource of={a} />],
            // An attachment has its VPC's ID, owner and subnets, and no CIDR blocks: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_TransitGatewayVpcAttachment.html
            ["VPC CIDRs", vpc ? <span className="mono">{vpc.cidrs.join(", ")}</span> : "Not visible from this account. Once it propagates, they're in your route tables"],
            ...(vpc ? [["Availability Zones", covered.join(", ")]] as [string, string][] : []),
            ["Appliance mode support", a.applianceMode ? "Enable" : "Disable"],
            ["Associated route table", guest ? `The choice of ${other}` : a.routeTableId ? <ResourceLink page="tgwroutetables" of={byId(t.transitGatewayRouteTables, a.routeTableId)} /> : "None"],
            ["Propagates to", guest ? `The choice of ${other}` : tables.length ? tables.map((r, i) => <span key={r.id}>{i > 0 && ", "}<ResourceLink page="tgwroutetables" of={r} /></span>) : "None"],
          ]} />
          {a.status && <div className="banner aws-after">{guest ? <>Waiting for {other}, who owns the transit gateway, to accept it. You can't do that for them: switch to a role there and open this attachment. Until then it carries nothing, and no route can lead to it.</> : <>The account {other} asks to attach its VPC to your transit gateway. Accept it only from an account you know: with the default route tables on, that VPC and yours can then reach each other.</>}</div>}
          {!a.status && !guest && !a.routeTableId && <div className="banner aws-after">No route table is associated, so whatever comes from this VPC is dropped. Open a <a href={awsHref("tgwroutetables")}>transit gateway route table</a> and create an association.</div>}
          {blocked && <div className="banner bad aws-after">The VPC's CIDR blocks overlap those of {byId(t.vpcs, blocked.id) ? aws.labelOf(blocked) : "another VPC"}, attached before it. Its routes aren't propagated to any route table.</div>}
          {left.length > 0 && !a.status && <div className="banner aws-after">There are instances in {left.join(" and ")}, where this attachment has no subnet. They can't reach the transit gateway. <a href={awsHref("tgwattachments", id, "subnets")}>Add a subnet there</a></div>}
          <p className="hint aws-after">{guest ? "Your VPC needs a route to the transit gateway, once the attachment is available. What it can reach from there is up to the owner's route tables." : "The associated table routes what comes from this VPC. The tables it propagates to learn how to reach it."}{across && " Either account can delete this attachment. Changing it isn't simulated: AWS's documentation doesn't say which of the two may."}</p>
        </>
      )}
      {tab === "subnets" && vpc && <ModifyAttachment key={JSON.stringify([a.interfaces, a.applianceMode])} attachment={a} run={run} />}
    </AwsBlade>
  );
}

/** Its connection makes and deletes it, so there's little to do here: https://docs.aws.amazon.com/vpc/latest/tgw/delete-vpn-attachment.html */
function VpnAttachmentPage({ attachment: a, tab }: { attachment: aws.TransitGatewayVpnAttachment; tab: string }) {
  const { topology: t } = useAwsStore();
  const c = aws.connectionOf(t, a);
  const tables = aws.tgwTablesOf(t, a.transitGatewayId).filter((r) => r.propagatingIds.includes(a.id));
  const fixedIn = aws.tgwTablesOf(t, a.transitGatewayId).filter((r) => r.routes.some((x) => x.attachmentId === a.id));
  const site = c && aws.customerGatewayOf(t, c)?.site.cidrs.join(", ");
  return (
    <AwsBlade page="tgwattachments" list="Transit gateway attachments" resource={a} type="Transit gateway attachment" icon="i-tgw" tabs={[{ key: "details", label: "Details" }]} tab={tab} actions={null}>
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Transit gateway attachment ID", <span className="mono">{a.id}</span>],
            ["State", "Available"],
            ["Transit gateway", <ResourceLink page="transitgateways" of={byId(t.transitGateways, a.transitGatewayId)} />],
            ["Resource type", "VPN"],
            ["VPN connection", <Resource of={a} />],
            ["Status of the connection", c && aws.connectionUp(c) ? "Up" : "Down"],
            ["Routing", c?.staticRoutesOnly ? "Static" : "Dynamic (BGP)"],
            ["Associated route table", a.routeTableId ? <ResourceLink page="tgwroutetables" of={byId(t.transitGatewayRouteTables, a.routeTableId)} /> : "None"],
            ["Propagates to", tables.length ? tables.map((r, i) => <span key={r.id}>{i > 0 && ", "}<ResourceLink page="tgwroutetables" of={r} /></span>) : "None"],
          ]} />
          {!a.routeTableId && <div className="banner aws-after">No route table is associated, so whatever comes from on premises is dropped. Open a <a href={awsHref("tgwroutetables")}>transit gateway route table</a> and create an association.</div>}
          {c?.staticRoutesOnly && !fixedIn.length && <div className="banner aws-after">The connection uses static routing, so it propagates nothing. Until a <a href={awsHref("transitgateways", a.transitGatewayId, "routetables")}>route table of the transit gateway</a> has a static route to this attachment{site ? `, for ${site}` : ""}, nothing goes on premises.</div>}
          <p className="hint aws-after">The attachment comes and goes with its VPN connection: to delete it, delete the <a href={awsHref("vpnconnections", a.vpnConnectionId)}>connection</a>. The associated table routes what comes from on premises, and with BGP the customer gateway device learns the routes in it.</p>
        </>
      )}
    </AwsBlade>
  );
}

/** The association with a Direct Connect gateway makes and deletes it: https://docs.aws.amazon.com/directconnect/latest/UserGuide/associate-tgw-with-direct-connect-gateway.html */
function DxAttachmentPage({ attachment: a, tab }: { attachment: aws.TransitGatewayDxAttachment; tab: string }) {
  const { topology: t } = useAwsStore();
  const vifs = aws.vifsOfDxGateway(t, a.dxGatewayId), up = vifs.some((v) => aws.vifUp(t, v));
  const tables = aws.tgwTablesOf(t, a.transitGatewayId).filter((r) => r.propagatingIds.includes(a.id));
  return (
    <AwsBlade page="tgwattachments" list="Transit gateway attachments" resource={a} type="Transit gateway attachment" icon="i-tgw" tabs={[{ key: "details", label: "Details" }]} tab={tab} actions={null}>
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Transit gateway attachment ID", <span className="mono">{a.id}</span>],
            ["State", "Available"],
            ["Transit gateway", <ResourceLink page="transitgateways" of={byId(t.transitGateways, a.transitGatewayId)} />],
            ["Resource type", "Direct Connect Gateway"],
            ["Direct Connect gateway", <Resource of={a} />],
            ["Virtual interfaces", vifs.length ? vifs.map((v, i) => <span key={v.id}>{i > 0 && ", "}<ResourceLink page="virtualinterfaces" of={v} /> ({aws.vifUp(t, v) ? "available" : "down"})</span>) : "None"],
            ["Allowed prefixes", <span className="mono">{a.allowedPrefixes.join(", ")}</span>],
            ["Associated route table", a.routeTableId ? <ResourceLink page="tgwroutetables" of={byId(t.transitGatewayRouteTables, a.routeTableId)} /> : "None"],
            ["Propagates to", tables.length ? tables.map((r, i) => <span key={r.id}>{i > 0 && ", "}<ResourceLink page="tgwroutetables" of={r} /></span>) : "None"],
          ]} />
          {!a.routeTableId && <div className="banner aws-after">No route table is associated, so whatever comes from on premises is dropped. Open a <a href={awsHref("tgwroutetables")}>transit gateway route table</a> and create an association.</div>}
          {!up && <div className="banner aws-after">{vifs.length ? "No virtual interface is up" : "The Direct Connect gateway has no virtual interface yet"}, so nothing is learned from on premises. <a href={awsHref("virtualinterfaces")}>Go to virtual interfaces</a></div>}
          <p className="hint aws-after">The attachment comes and goes with the association: to delete it, disassociate the transit gateway in the <a href={awsHref("dxgateways", a.dxGatewayId, "associations")}>Direct Connect gateway</a>. The associated table routes what comes from on premises. The other way it isn't this table but the allowed prefixes that decide what on premises learns.</p>
        </>
      )}
    </AwsBlade>
  );
}

function ModifyAttachment({ attachment: a, run }: { attachment: aws.TransitGatewayAttachment; run: ReturnType<typeof useAction>["run"] }) {
  const { topology: t } = useAwsStore();
  const now = zonesOf(aws.attachmentSubnets(t, a));
  const [zones, setZones] = useState(now);
  const [applianceMode, setAppliance] = useState(a.applianceMode);
  return (
    <>
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Subnet</th><th>Availability Zone</th><th>Network interface</th><th>Private IPv4 address</th></tr></thead>
          <tbody>
            {a.interfaces.map((n) => (
              <tr key={n.id}><td><ResourceLink page="subnets" of={byId(t.subnets, n.subnetId)} /></td><td>{byId(t.subnets, n.subnetId)?.az}</td><td className="mono">{n.id}</td><td className="mono">{n.privateIp}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      {aws.attachedAcross(a) ? <p className="hint">Changing an attachment between two accounts isn't simulated. Delete it and create another one.</p> : <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.modifyVpcAttachment(d, a.id, { subnetIds: picked(t, a.vpcId, zones), applianceMode })); }}>
        <h2>Modify transit gateway attachment</h2>
        <ZonePicker vpcId={a.vpcId} value={zones} onChange={setZones} />
        <label className="check"><input type="checkbox" checked={applianceMode} onChange={(e) => setAppliance(e.target.checked)} /> Appliance mode support</label>
        <p className="hint">Traffic leaves the transit gateway in the zone it came from, if the attachment has a subnet there. The route table and network ACL of that subnet apply to it. In appliance mode both directions of a connection use the same zone; when source and destination are in different zones AWS picks it with a flow hash, and PacketWalk takes the sender's zone. A firewall behind this attachment needs that, or replies reach the endpoint of another zone. Without route propagation in the transit gateway route table that the attachment is associated with, AWS doesn't know the zones, and always uses the flow hash.</p>
        <div className="actions"><button className="cmd primary" type="submit">Modify transit gateway attachment</button></div>
      </form>}
    </>
  );
}

// -- Transit gateway route tables

export function TgwRouteTablesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Transit gateway route tables" }]} title="Transit gateway route tables" type="Where transit gateways send traffic" icon="i-rt"
      commands={<Cmd onClick={() => setCreating(true)}>Create transit gateway route table</Cmd>}>
      {creating && <CreateTable onClose={() => setCreating(false)} />}
      <TableGrid list={t.transitGatewayRouteTables} />
    </BladeLayout>
  );
}

const roleText = (t: aws.AwsTopology, r: aws.TransitGatewayRouteTable) => { const { association, propagation } = aws.defaultRolesOf(t, r); return [association && "association", propagation && "propagation"].filter(Boolean).join(" and "); };

function TableGrid({ list }: { list: aws.TransitGatewayRouteTable[] }) {
  const { topology: t } = useAwsStore();
  if (!list.length) return <Empty>No transit gateway route tables yet. A transit gateway comes with one, unless both of its defaults are off.</Empty>;
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Name</th><th>Transit gateway route table ID</th><th>Transit gateway</th><th>Default for</th><th>Associations</th><th>Propagations</th></tr></thead>
        <tbody>
          {list.map((r) => (
            <tr key={r.id}>
              <td><Name of={r} /></td>
              <td className="mono"><a href={awsHref("tgwroutetables", r.id)}>{r.id}</a></td>
              <td><ResourceLink page="transitgateways" of={byId(t.transitGateways, r.transitGatewayId)} /></td>
              <td>{roleText(t, r) || "–"}</td>
              <td>{aws.allAttachmentsOf(t, r.transitGatewayId).filter((a) => a.routeTableId === r.id).length}</td>
              <td>{r.propagatingIds.length}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CreateTable({ tgwId, onClose }: { tgwId?: string; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [transitGatewayId, setTgw] = useState(tgwId ?? t.transitGateways[0]?.id ?? "");
  if (!t.transitGateways.length) return <div className="panel"><p>This route table belongs to a transit gateway. <a href={awsHref("transitgateways")}>Create a transit gateway first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createTgwRouteTable(d, { name, transitGatewayId })); if (id) window.location.hash = awsHref("tgwroutetables", String(id), "associations"); }}>
      <h2>Create transit gateway route table</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name tag (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-tgw-rtb" /></label>
        <label>Transit gateway ID<select value={transitGatewayId} onChange={(e) => setTgw(e.target.value)}>{t.transitGateways.map((g) => <option key={g.id} value={g.id}>{aws.labelOf(g)}</option>)}</select></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Create transit gateway route table</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABLE_TABS = [{ key: "details", label: "Details" }, { key: "associations", label: "Associations" }, { key: "propagations", label: "Propagations" }, { key: "routes", label: "Routes" }];

export function TgwRouteTablePage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const r = byId(t.transitGatewayRouteTables, id);
  if (!r) return <AwsNotFound what="transit gateway route table" page="tgwroutetables" list="Transit gateway route tables" />;
  const all = aws.allAttachmentsOf(t, r.transitGatewayId).filter((a) => stateOf(a) === "Available");
  const associated = all.filter((a) => a.routeTableId === id), propagating = all.filter((a) => r.propagatingIds.includes(a.id));
  const { association, propagation } = aws.defaultRolesOf(t, r);
  return (
    <AwsBlade page="tgwroutetables" list="Transit gateway route tables" resource={r} type="Transit gateway route table" icon="i-rt" tabs={TABLE_TABS} tab={tab}
      actions={<DeleteButton label="Delete transit gateway route table" back={awsHref("tgwroutetables")} run={run} action={(d) => aws.deleteTgwRouteTable(d, id)} confirmText={`Delete ${aws.labelOf(r)}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <Essentials rows={[
          ["Transit gateway route table ID", <span className="mono">{r.id}</span>],
          ["State", "Available"],
          ["Transit gateway", <ResourceLink page="transitgateways" of={byId(t.transitGateways, r.transitGatewayId)} />],
          ["Default association route table", association ? "Yes" : "No"],
          ["Default propagation route table", propagation ? "Yes" : "No"],
          ["Associations", <a href={awsHref("tgwroutetables", id, "associations")}>{associated.length}</a>],
          ["Propagations", <a href={awsHref("tgwroutetables", id, "propagations")}>{propagating.length}</a>],
          ["Routes", <a href={awsHref("tgwroutetables", id, "routes")}>{aws.tgwRoutesOf(t, r).length}</a>],
        ]} />
      )}
      {tab === "associations" && (
        <>
          <p>What comes from these attachments is routed by this table. An attachment has one table at most: to move it, delete its association there first.</p>
          <Members list={associated} none="Nothing is associated with this table, so nothing uses it." what="association" onRemove={(a) => run((d) => aws.disassociateTgwRouteTable(d, id, a))} />
          <AddMember key={`a${associated.length}`} title="Create association" choices={all.filter((a) => a.routeTableId !== id)} none="Every attachment of the transit gateway is associated with this table already." onAdd={(a) => run((d) => aws.associateTgwRouteTable(d, id, a))}
            note={(a) => (a.routeTableId ? ` (now with ${aws.nameOf(byId(t.transitGatewayRouteTables, a.routeTableId)!) || a.routeTableId})` : "")} />
        </>
      )}
      {tab === "propagations" && (
        <>
          <p>These attachments put their routes in this table, so that whatever uses it can reach them: a VPC its CIDR blocks, and a VPN connection or a Direct Connect gateway what it learns with BGP. An attachment can propagate to any number of tables.</p>
          <Members list={propagating} none="No attachment propagates to this table. It only has static routes." what="propagation" onRemove={(a) => run((d) => aws.setTgwPropagation(d, id, a, false))} />
          <AddMember key={`p${propagating.length}`} title="Create propagation" choices={all.filter((a) => !r.propagatingIds.includes(a.id))} none="Every attachment of the transit gateway propagates to this table already." onAdd={(a) => run((d) => aws.setTgwPropagation(d, id, a, true))} />
        </>
      )}
      {tab === "routes" && <Routes table={r} run={run} />}
    </AwsBlade>
  );
}

const noRoutes = (c?: aws.VpnConnection) => (c?.staticRoutesOnly ? " (static routing, so no routes: add static ones to this table)" : c && !aws.connectionUp(c) ? " (down, so no routes at the moment)" : "");

function Members({ list, none, what, onRemove }: { list: aws.AnyTgwAttachment[]; none: string; what: string; onRemove: (id: string) => void }) {
  const { topology: t } = useAwsStore();
  if (!list.length) return <Empty>{none}</Empty>;
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Attachment</th><th>Resource</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>
          {list.map((a) => (
            <tr key={a.id}>
              <td><ResourceLink page="tgwattachments" of={a} /></td>
              <td>{resourceLabel(t, a)}{what === "propagation" && (aws.isVpnAttachment(a) ? noRoutes(aws.connectionOf(t, a)) : aws.isDxAttachment(a) ? !aws.vifsOfDxGateway(t, a.dxGatewayId).some((v) => aws.vifUp(t, v)) && " (no virtual interface is up, so no routes at the moment)" : aws.propagationBlocked(t, a) && " (overlaps a VPC attached before it, so no routes)")}</td>
              <td><button type="button" className="link" aria-label={`Delete the ${what} of ${resourceLabel(t, a)}`} onClick={() => onRemove(a.id)}>Delete {what}</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AddMember({ title, choices, none, note = () => "", onAdd }: { title: string; choices: aws.AnyTgwAttachment[]; none: string; note?: (a: aws.AnyTgwAttachment) => string; onAdd: (id: string) => void }) {
  const { topology: t } = useAwsStore();
  const [value, setValue] = useState("");
  if (!choices.length) return <p className="hint">{none}</p>;
  const id = choices.some((a) => a.id === value) ? value : choices[0].id;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onAdd(id); }}>
      <h2>{title}</h2>
      <label>Choose attachment<select value={id} onChange={(e) => setValue(e.target.value)}>{choices.map((a) => <option key={a.id} value={a.id}>{resourceLabel(t, a)}{note(a)}</option>)}</select></label>
      <div className="actions"><button className="cmd primary" type="submit">{title}</button></div>
    </form>
  );
}

function Routes({ table, run }: { table: aws.TransitGatewayRouteTable; run: ReturnType<typeof useAction>["run"] }) {
  const { topology: t } = useAwsStore();
  const routes = aws.tgwRoutesOf(t, table);
  const attachments = aws.allAttachmentsOf(t, table.transitGatewayId).filter((a) => stateOf(a) === "Available");
  const [destination, setDestination] = useState("");
  const [to, setTo] = useState("");
  const [ip, setIp] = useState("");
  const typed = ip.trim();
  let valid = false;
  try { ipToInt(typed); valid = /^\d+(\.\d+){3}$/.test(typed); } catch { /* still typing */ }
  const hit = valid ? routes.find((r) => cidrContains(r.destination, typed)) : undefined;
  const target = (r: aws.TgwRoute) => byId(attachments, r.attachmentId);
  const attachmentId = to === "blackhole" ? undefined : attachments.some((a) => a.id === to) ? to : attachments[0]?.id;
  return (
    <>
      {routes.length === 0 ? <Empty>No routes, so whatever comes to this table is dropped.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>CIDR</th><th>Attachment</th><th>Resource</th><th>Route type</th><th>Route state</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {routes.map((r) => (
                <tr key={r.destination} aria-selected={r === hit}>
                  <td className="mono">{r.destination}</td>
                  <td>{target(r) ? <><ResourceLink page="tgwattachments" of={target(r)} />{r.also?.map((id) => <span key={id}>, <ResourceLink page="tgwattachments" of={byId(attachments, id)} /></span>)}</> : r.attachmentId ? <span className="mono">{r.attachmentId}</span> : "–"}</td>
                  <td>{target(r) ? <Resource of={target(r)!} /> : r.attachmentId ? "Deleted" : "–"}</td>
                  <td>{r.type === "static" ? "Static" : "Propagated"}</td>
                  <td>{r.state === "active" ? "Active" : "Blackhole"}</td>
                  <td>{r.type === "static" && <button type="button" className="link" aria-label={`Delete the static route to ${r.destination}`} onClick={() => run((d) => aws.deleteTgwRoute(d, table.id, r.destination))}>Delete</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <label className="aws-pick">Which route would an address take?<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="10.2.1.10" /></label>
      <p className="hint" role="status">{!typed ? "The most specific route that matches wins. For the same block, a static route beats a propagated one, and a VPC's beats one from on premises, where Direct Connect comes before VPN." : !valid ? "Type a full IPv4 address." : !hit ? `No route matches ${typed}, so it's dropped.` : hit.state === "blackhole" ? `${typed} takes ${hit.destination}, a blackhole: it's dropped.` : `${typed} takes ${hit.destination}, to ${resourceLabel(t, target(hit)!)}.`}</p>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); if (run((d) => aws.createTgwRoute(d, table.id, { destination, attachmentId }))) setDestination(""); }}>
        <h2>Create static route</h2>
        <div className="form-grid">
          <label>CIDR<input className="mono" value={destination} onChange={(e) => setDestination(e.target.value)} placeholder="0.0.0.0/0" required /></label>
          <label>Choose attachment<select value={attachmentId ?? "blackhole"} onChange={(e) => setTo(e.target.value)}>
            {attachments.map((a) => <option key={a.id} value={a.id}>{resourceLabel(t, a)}</option>)}
            <option value="blackhole">None: a blackhole, which drops what matches</option>
          </select></label>
        </div>
        <p className="hint">This table has {plural(routes.filter((r) => r.type === "propagated").length, "propagated route")}. Those follow the attachments and can't be deleted here: delete the propagation instead. Prefix lists aren't simulated in this table.</p>
        <div className="actions"><button className="cmd primary" type="submit">Create static route</button></div>
      </form>
    </>
  );
}
