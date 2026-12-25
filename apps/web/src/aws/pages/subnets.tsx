import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Toggle } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";
import { InstanceTable } from "./instances";
import { EntriesTable } from "./networkAcls";
import { RoutesView } from "./routeTables";

export function SubnetsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Subnets" }]} title="Subnets" type="Subnets in this Region, each in one Availability Zone" icon="i-subnet"
      commands={<Cmd onClick={() => setCreating(true)}>Create subnet</Cmd>}>
      <Equivalent cloud="aws" page="subnets" />
      {creating && <CreateSubnet onClose={() => setCreating(false)} />}
      <SubnetTable subnets={t.subnets} showVpc />
    </BladeLayout>
  );
}

export function SubnetTable({ subnets, showVpc }: { subnets: aws.Subnet[]; showVpc?: boolean }) {
  const { topology: t } = useAwsStore();
  if (!subnets.length) return <Empty>No subnets yet.</Empty>;
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Name</th><th>Subnet ID</th>{showVpc && <th>VPC</th>}<th>IPv4 CIDR</th><th>Type</th><th>Available IPv4 addresses</th><th>Availability Zone</th><th>Route table</th><th>Network ACL</th></tr></thead>
        <tbody>
          {subnets.map((s) => {
            const used = aws.routeTableFor(t, s);
            return (
              <tr key={s.id}>
                <td><Name of={s} /></td>
                <td className="mono"><a href={awsHref("subnets", s.id)}>{s.id}</a></td>
                {showVpc && <td><ResourceLink page="vpcs" of={aws.vpcOf(t, s)} /></td>}
                <td className="mono">{s.cidr}</td>
                <td>{aws.isPublicSubnet(t, s) ? "Public" : "Private"}</td>
                <td>{aws.availableAddresses(t, s).toLocaleString("en-GB")}</td>
                <td>{s.az}</td>
                <td><ResourceLink page="routetables" of={used?.table} />{used && !used.explicit && " (main)"}</td>
                <td><ResourceLink page="networkacls" of={aws.networkAclFor(t, s)} />{!s.networkAclId && " (default)"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function CreateSubnet({ vpcId, onClose }: { vpcId?: string; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [vpc, setVpc] = useState(vpcId ?? t.vpcs[0]?.id ?? "");
  const [name, setName] = useState("");
  const [az, setAz] = useState("");
  const [cidr, setCidr] = useState("");
  const chosen = t.vpcs.find((v) => v.id === vpc);
  if (!chosen) return <div className="panel"><p>A subnet needs a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); if (run((d) => aws.createSubnet(d, { vpcId: vpc, name, az, cidr }))) onClose(); }}>
      <h2>Create subnet</h2>
      <Refusal error={error} />
      <div className="form-grid">
        {!vpcId && <label>VPC ID<select value={vpc} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>}
        <label>Subnet name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-subnet-01" /></label>
        <label>Availability Zone<select value={az} onChange={(e) => setAz(e.target.value)}><option value="">No preference</option>{aws.AVAILABILITY_ZONES.map((z) => <option key={z}>{z}</option>)}</select></label>
        <label>IPv4 subnet CIDR block<input className="mono" value={cidr} onChange={(e) => setCidr(e.target.value)} required /></label>
      </div>
      <p className="hint">Between /16 and /28, inside {chosen.cidrs.join(" or ")}, and not overlapping another subnet. With no preference AWS picks a zone; PacketWalk always picks {aws.AVAILABILITY_ZONES[0]}.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create subnet</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "instances", label: "Instances" }, { key: "routetable", label: "Route table" }, { key: "networkacl", label: "Network ACL" }];

export function SubnetPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const s = t.subnets.find((x) => x.id === id);
  if (!s) return <AwsNotFound what="subnet" page="subnets" list="Subnets" />;
  const used = aws.effectiveRoutes(t, s);
  const acl = aws.networkAclFor(t, s);
  const endpoints = aws.interfaceEndpoints(t).filter((e) => e.interfaces.some((n) => n.subnetId === id));
  const resolvers = aws.resolversInSubnet(t, id);
  const balancers = t.loadBalancers.filter((l) => l.interfaces.some((n) => n.subnetId === id));
  const firewalls = t.networkFirewalls.filter((f) => f.interfaces.some((n) => n.subnetId === id));
  const nats = t.natGateways.filter((n) => n.availabilityMode === "zonal" && n.subnetId === id);
  return (
    <AwsBlade page="subnets" list="Subnets" resource={s} type="Subnet" icon="i-subnet" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete subnet" back={awsHref("subnets")} run={run} action={(d) => aws.deleteSubnet(d, id)} confirmText={`Delete ${aws.labelOf(s)}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Subnet ID", <span className="mono">{s.id}</span>],
            ["VPC", <ResourceLink page="vpcs" of={aws.vpcOf(t, s)} />],
            ["IPv4 CIDR", <span className="mono">{s.cidr}</span>],
            ["Type", aws.isPublicSubnet(t, s) ? "Public: its route table has a route to an internet gateway" : "Private: its route table has no route to an attached internet gateway"],
            ["Available IPv4 addresses", aws.availableAddresses(t, s).toLocaleString("en-GB")],
            ["Availability Zone", s.az],
            ["Route table", <ResourceLink page="routetables" of={used?.table} />],
            ["Network ACL", <ResourceLink page="networkacls" of={acl} />],
            ["NAT gateways here", nats.length ? nats.map((n, i) => <span key={n.id}>{i > 0 && ", "}<ResourceLink page="natgateways" of={n} /></span>) : "None"],
            ["Interface endpoints here", endpoints.length ? endpoints.map((e, i) => <span key={e.id}>{i > 0 && ", "}<ResourceLink page="endpoints" of={e} /></span>) : "None"],
            ["Load balancers here", balancers.length ? balancers.map((l, i) => <span key={l.id}>{i > 0 && ", "}<ResourceLink page="loadbalancers" of={l} /></span>) : "None"],
            ["Firewall endpoints here", firewalls.length ? firewalls.map((f, i) => <span key={f.id}>{i > 0 && ", "}<ResourceLink page="firewalls" of={f} /></span>) : "None"],
            ["Resolver endpoints here", resolvers.length ? resolvers.map((e, i) => <span key={e.id}>{i > 0 && ", "}<ResourceLink page="resolverendpoints" of={e} /></span>) : "None"],
          ]} />
          <div className="aws-after"><Toggle label="Auto-assign public IPv4 address" checked={!!s.mapPublicIpOnLaunch} onChange={(on) => run((d) => aws.setAutoAssignPublicIp(d, id, on))} /></div>
          <p className="hint">For instances launched here from now on, unless their launch says otherwise. It doesn't make the subnet public: only a route to an internet gateway does.</p>
          <h2 className="section-title">Reserved addresses</h2>
          <p className="hint">Five addresses in every subnet can't be given to a resource.</p>
          <div className="grid-wrap"><table className="grid"><thead><tr><th>Address</th><th>Used for</th></tr></thead>
            <tbody>{aws.reservedAddresses(s.cidr).map((r) => <tr key={r.ip}><td className="mono">{r.ip}</td><td>{r.why}</td></tr>)}</tbody>
          </table></div>
        </>
      )}
      {tab === "instances" && <InstanceTable instances={t.instances.filter((i) => i.subnetId === id)} empty="No instances in this subnet." />}
      {tab === "routetable" && used && (
        <>
          <p>
            Uses <ResourceLink page="routetables" of={used.table} />: {used.explicit ? "explicitly associated." : "the VPC's main route table, because this subnet has no association of its own."}
          </p>
          <label className="aws-pick">Edit route table association
            <select value={s.routeTableId ?? ""} onChange={(e) => run((d) => aws.associateRouteTable(d, id, e.target.value || undefined))}>
              <option value="">No explicit association (use the main one)</option>
              {t.routeTables.filter((r) => r.vpcId === s.vpcId).map((r) => <option key={r.id} value={r.id}>{aws.labelOf(r)}{aws.isMain(t, r) ? ", main" : ""}</option>)}
            </select>
          </label>
          <RoutesView table={used.table} />
        </>
      )}
      {tab === "networkacl" && acl && (
        <>
          <p>Uses <ResourceLink page="networkacls" of={acl} />{s.networkAclId ? "." : ", the VPC's default network ACL."} Its rules apply to traffic entering or leaving this subnet, not to traffic within it.</p>
          <label className="aws-pick">Edit network ACL association
            <select value={acl.id} onChange={(e) => run((d) => aws.associateNetworkAcl(d, id, e.target.value))}>
              {t.networkAcls.filter((a) => a.vpcId === s.vpcId).map((a) => <option key={a.id} value={a.id}>{aws.labelOf(a)}{aws.isDefaultAcl(t, a) ? ", default" : ""}</option>)}
            </select>
          </label>
          <h2 className="section-title">Inbound rules</h2>
          <EntriesTable acl={acl} direction="inbound" />
          <h2 className="section-title">Outbound rules</h2>
          <EntriesTable acl={acl} direction="outbound" />
        </>
      )}
    </AwsBlade>
  );
}
