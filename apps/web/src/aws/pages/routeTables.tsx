import { useState } from "react";
import { aws, ipToInt } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

export function RouteTablesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Route tables" }]} title="Route tables" type="Route tables in this Region" icon="i-rt"
      commands={<Cmd onClick={() => setCreating(true)}>Create route table</Cmd>}>
      <Equivalent cloud="aws" page="routetables" />
      {creating && <CreateRouteTable onClose={() => setCreating(false)} />}
      {t.routeTables.length === 0 ? <Empty>No route tables yet. Each VPC you create comes with a main one.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Route table ID</th><th>Explicit subnet associations</th><th>Main</th><th>VPC</th></tr></thead>
            <tbody>
              {t.routeTables.map((r) => (
                <tr key={r.id}>
                  <td><Name of={r} /></td>
                  <td className="mono"><a href={awsHref("routetables", r.id)}>{r.id}</a></td>
                  <td>{aws.associationsOf(t, r).explicit.map(aws.labelOf).join(", ") || "–"}</td>
                  <td>{aws.isMain(t, r) ? "Yes" : "No"}</td>
                  <td><ResourceLink page="vpcs" of={aws.vpcOf(t, r)} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateRouteTable({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  const [name, setName] = useState("");
  if (!t.vpcs.length) return <div className="panel"><p>A route table belongs to a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createRouteTable(d, { vpcId, name })); if (id) window.location.hash = awsHref("routetables", String(id), "associations"); }}>
      <h2>Create route table</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-route-table-01" /></label>
        <label>VPC<select value={vpcId} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Create route table</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

/** Routes, most specific first, with a box that shows which one an address would take. */
export function RoutesView({ routes }: { routes: aws.Route[] }) {
  const [ip, setIp] = useState("");
  let valid = false;
  try { ipToInt(ip.trim()); valid = /^\d+(\.\d+){3}$/.test(ip.trim()); } catch { /* still typing */ }
  const hit = valid ? aws.matchRoute(routes, ip.trim()) : undefined;
  return (
    <>
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Destination</th><th>Target</th></tr></thead>
          <tbody>{routes.map((r) => <tr key={r.destination} aria-selected={r === hit}><td className="mono">{r.destination}</td><td className="mono">{aws.targetLabel(r)}</td></tr>)}</tbody>
        </table>
      </div>
      <label className="aws-pick">Which route would an address take?<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="10.0.1.20" /></label>
      <p className="hint" role="status">
        {!ip.trim() ? "The most specific route that matches wins." : !valid ? "Type a full IPv4 address." : hit ? `${ip.trim()} takes ${hit.destination}, to ${aws.targetLabel(hit)}.` : `No route matches ${ip.trim()}, so this table has nowhere to send it.`}
      </p>
    </>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "routes", label: "Routes" }, { key: "associations", label: "Subnet associations" }];

export function RouteTablePage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const rt = t.routeTables.find((r) => r.id === id);
  if (!rt) return <AwsNotFound what="route table" page="routetables" list="Route tables" />;
  const main = aws.isMain(t, rt);
  const { explicit, implicit } = aws.associationsOf(t, rt);
  const routes = aws.routesOf(t, rt);
  const inVpc = t.subnets.filter((s) => s.vpcId === rt.vpcId);
  return (
    <AwsBlade page="routetables" list="Route tables" resource={rt} type="Route table" icon="i-rt" tabs={TABS} tab={tab}
      actions={<>
        {!main && <Cmd onClick={() => { if (confirm(`Make ${aws.labelOf(rt)} the main route table? Subnets without an association of their own will use it.`)) run((d) => aws.setMainRouteTable(d, id)); }}>Set main route table</Cmd>}
        <DeleteButton label="Delete route table" back={awsHref("routetables")} run={run} action={(d) => aws.deleteRouteTable(d, id)} confirmText={`Delete ${aws.labelOf(rt)}?`} />
      </>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <Essentials rows={[
          ["Route table ID", <span className="mono">{rt.id}</span>],
          ["VPC", <ResourceLink page="vpcs" of={aws.vpcOf(t, rt)} />],
          ["Main", main ? "Yes" : "No"],
          ["Routes", <a href={awsHref("routetables", id, "routes")}>{routes.length}</a>],
          ["Explicit subnet associations", <a href={awsHref("routetables", id, "associations")}>{explicit.length}</a>],
          ["Subnets without explicit associations", implicit.length],
        ]} />
      )}
      {tab === "routes" && (
        <>
          <RoutesView routes={routes} />
          <p className="hint">The local routes keep the VPC connected inside and follow its CIDR blocks. Adding routes comes with internet gateways and NAT gateways, which aren't built yet. Replacing a local route's target isn't simulated.</p>
        </>
      )}
      {tab === "associations" && (
        <>
          <p>Tick a subnet to associate it with this table. A subnet uses one route table at a time, so ticking it here takes it from any other.</p>
          {inVpc.length === 0 ? <Empty>This VPC has no subnets yet.</Empty> : (
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Associated here</th><th>Subnet</th><th>IPv4 CIDR</th><th>Route table in use</th></tr></thead>
                <tbody>
                  {inVpc.map((s) => {
                    const used = aws.routeTableFor(t, s);
                    return (
                      <tr key={s.id}>
                        <td><input type="checkbox" className="aws-check" aria-label={`Associate ${aws.labelOf(s)}`} checked={s.routeTableId === id} onChange={(e) => run((d) => aws.associateRouteTable(d, s.id, e.target.checked ? id : undefined))} /></td>
                        <td><ResourceLink page="subnets" of={s} /></td>
                        <td className="mono">{s.cidr}</td>
                        <td>{used?.table.id === id ? "This one" : <ResourceLink page="routetables" of={used?.table} />}{used && (used.explicit ? ", explicit" : ", as the main table")}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </AwsBlade>
  );
}
