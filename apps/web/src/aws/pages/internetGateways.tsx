import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

/** The console's words for it: https://docs.aws.amazon.com/vpc/latest/userguide/working-with-igw.html */
const attachment = (g: aws.InternetGateway) => (g.vpcId ? "Attached" : "Detached");

export function InternetGatewaysPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Internet gateways" }]} title="Internet gateways" type="A VPC's connection to the internet" icon="i-igw"
      commands={<Cmd onClick={() => setCreating(true)}>Create internet gateway</Cmd>}>
      <Equivalent cloud="aws" page="internetgateways" />
      {creating && <CreateInternetGateway onClose={() => setCreating(false)} />}
      {t.internetGateways.length === 0 ? <Empty>No internet gateways yet. Create one, attach it to a VPC, then add a route to it.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Internet gateway ID</th><th>State</th><th>VPC</th></tr></thead>
            <tbody>
              {t.internetGateways.map((g) => (
                <tr key={g.id}>
                  <td><Name of={g} /></td>
                  <td className="mono"><a href={awsHref("internetgateways", g.id)}>{g.id}</a></td>
                  <td>{attachment(g)}</td>
                  <td><ResourceLink page="vpcs" of={t.vpcs.find((v) => v.id === g.vpcId)} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateInternetGateway({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((t) => aws.createInternetGateway(t, { name })); if (id) window.location.hash = awsHref("internetgateways", String(id)); }}>
      <h2>Create internet gateway</h2>
      <Refusal error={error} />
      <div className="form-grid"><label>Name tag (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-internet-gateway-01" /></label></div>
      <p className="hint">It starts detached. Attaching it to a VPC is the next step.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create internet gateway</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function InternetGatewayPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [vpcId, setVpc] = useState("");
  const g = t.internetGateways.find((x) => x.id === id);
  if (!g) return <AwsNotFound what="internet gateway" page="internetgateways" list="Internet gateways" />;
  const vpc = t.vpcs.find((v) => v.id === g.vpcId);
  const free = t.vpcs.filter((v) => !aws.gatewayOf(t, v.id));
  const chosen = free.some((v) => v.id === vpcId) ? vpcId : free[0]?.id;
  const tables = t.routeTables.filter((r) => r.routes.some((x) => x.target.type === "internet-gateway" && x.target.id === id));
  return (
    <AwsBlade page="internetgateways" list="Internet gateways" resource={g} type="Internet gateway" icon="i-igw" tabs={[{ key: "details", label: "Details" }]} tab={tab}
      actions={<>
        {vpc && <Cmd onClick={() => { if (confirm(`Detach ${aws.labelOf(g)} from ${aws.labelOf(vpc)}? Routes to it stay, but become blackholes.${g.routeTableId ? " Its edge association with a route table goes." : ""}`)) run((d) => aws.detachInternetGateway(d, id)); }}>Detach from VPC</Cmd>}
        <DeleteButton label="Delete internet gateway" back={awsHref("internetgateways")} run={run} action={(d) => aws.deleteInternetGateway(d, id)} confirmText={`Delete ${aws.labelOf(g)}?`} />
      </>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Internet gateway ID", <span className="mono">{g.id}</span>],
            ["State", attachment(g)],
            ["VPC", vpc ? <ResourceLink page="vpcs" of={vpc} /> : "–"],
            ["Routes to it in", tables.length ? tables.map((r, i) => <span key={r.id}>{i > 0 && ", "}<ResourceLink page="routetables" of={r} /></span>) : "No route table"],
            ["Edge association", g.routeTableId ? <ResourceLink page="routetables" of={aws.gatewayTableOf(t, g)} /> : "None"],
          ]} />
          {!vpc && (chosen ? (
            <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.attachInternetGateway(d, id, chosen)); }}>
              <h2>Attach to VPC</h2>
              <label>Available VPCs<select value={chosen} onChange={(e) => setVpc(e.target.value)}>{free.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
              <p className="hint">A VPC can have one internet gateway at a time, so only VPCs without one are listed.</p>
              <div className="actions"><button className="cmd primary" type="submit">Attach internet gateway</button></div>
            </form>
          ) : <Empty>There's no VPC without an internet gateway. <a href={awsHref("vpcs")}>Create a VPC</a></Empty>)}
          {vpc && tables.length === 0 && <p>Attached, but no route uses it yet. Add a route for 0.0.0.0/0 to it in <ResourceLink page="routetables" of={t.routeTables.find((r) => r.id === vpc.mainRouteTableId)} />, or in a route table of the subnets that should be public.</p>}
          <p className="hint aws-after">Instances only know their private address. The gateway swaps it for the public one on the way out, and back on the way in, so an instance without a public address can't use it. What comes in goes straight to its destination, unless a route table with an edge association to this gateway sends it to a firewall endpoint first: see Edge associations on a route table's page.</p>
        </>
      )}
    </AwsBlade>
  );
}
