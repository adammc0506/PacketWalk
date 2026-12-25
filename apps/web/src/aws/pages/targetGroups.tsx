// Target groups. Names and steps follow https://docs.aws.amazon.com/elasticloadbalancing/latest/application/create-target-group.html, target-group-register-targets.html and target-group-health-checks.html.
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Status } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, ResourceLink, useAction } from "../ui";

export const TYPE_TEXT: Record<aws.TargetGroup["targetType"], string> = { instance: "Instance", ip: "IP address" };
const STATE_TEXT = { healthy: "Healthy", unhealthy: "Unhealthy", unused: "Unused" };

/** "2 healthy, 1 unused". */
const summary = (t: aws.AwsTopology, g: aws.TargetGroup) => {
  const all = aws.targetHealth(t, g);
  return (["healthy", "unhealthy", "unused"] as const).flatMap((s) => { const n = all.filter((h) => h.state === s).length; return n ? [`${n} ${s}`] : []; }).join(", ") || "No targets";
};

export function TargetGroupsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Target groups" }]} title="Target groups" type="Where a load balancer sends requests, and how it checks that the targets are healthy" icon="i-tg"
      commands={<Cmd onClick={() => setCreating(true)}>Create target group</Cmd>}>
      <Equivalent cloud="aws" page="targetgroups" />
      {creating && <CreateTargetGroup onClose={() => setCreating(false)} />}
      {t.targetGroups.length === 0 ? <Empty>No target groups yet. Create one, register your servers in it, then let a load balancer's listener forward to it.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Port</th><th>Protocol</th><th>Target type</th><th>Load balancer</th><th>VPC</th><th>Targets</th></tr></thead>
            <tbody>{t.targetGroups.map((g) => (
              <tr key={g.id}>
                <td><a href={awsHref("targetgroups", g.id)}>{g.name}</a></td>
                <td>{g.port}</td><td>{g.protocol}</td><td>{TYPE_TEXT[g.targetType]}</td>
                <td><BalancerLink of={aws.balancerOf(t, g.id)} /></td>
                <td><VpcCell id={g.vpcId} /></td>
                <td>{summary(t, g)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

const BalancerLink = ({ of }: { of?: aws.LoadBalancer }) => (of ? <a href={awsHref("loadbalancers", of.id)}>{of.name}</a> : <>None associated</>);
function VpcCell({ id }: { id: string }) {
  const { topology: t } = useAwsStore();
  const vpc = t.vpcs.find((v) => v.id === id);
  return vpc ? <ResourceLink page="vpcs" of={vpc} /> : <>{id} (deleted)</>;
}

/** The health check's fields, as text while they're edited. */
type Draft = Record<"path" | "port" | "matcher" | "interval" | "timeout" | "healthyThreshold" | "unhealthyThreshold", string>;
const draftOf = (h: aws.HealthCheck): Draft => ({ path: h.path, port: h.port ? String(h.port) : "", matcher: h.matcher, interval: String(h.interval), timeout: String(h.timeout), healthyThreshold: String(h.healthyThreshold), unhealthyThreshold: String(h.unhealthyThreshold) });
const checkOf = (d: Draft): aws.HealthCheck => ({ path: d.path.trim(), ...(d.port.trim() ? { port: Number(d.port) } : {}), matcher: d.matcher.trim(), interval: Number(d.interval), timeout: Number(d.timeout), healthyThreshold: Number(d.healthyThreshold), unhealthyThreshold: Number(d.unhealthyThreshold) });

function HealthFields({ draft, onChange }: { draft: Draft; onChange: (d: Draft) => void }) {
  const field = (key: keyof Draft, label: string, placeholder = "") => <label>{label}<input className="mono" value={draft[key]} onChange={(e) => onChange({ ...draft, [key]: e.target.value })} placeholder={placeholder} /></label>;
  return (
    <>
      <div className="form-grid">
        {field("path", "Health check path", "/")}
        {field("port", "Health check port", "Traffic port")}
        {field("matcher", "Success codes", "200")}
        {field("healthyThreshold", "Healthy threshold")}
        {field("unhealthyThreshold", "Unhealthy threshold")}
        {field("timeout", "Timeout (seconds)")}
        {field("interval", "Interval (seconds)")}
      </div>
      <p className="hint">The load balancer sends an HTTP GET to this path on every target and compares the answer with the success codes, such as 200,202 or 200-299. PacketWalk shows the result at once: the thresholds, timeout and interval are only kept and exported.</p>
    </>
  );
}

function CreateTargetGroup({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  const [targetType, setType] = useState<aws.TargetGroup["targetType"]>("instance");
  const [port, setPort] = useState("80");
  const [draft, setDraft] = useState(draftOf(aws.DEFAULT_HEALTH_CHECK));
  if (!t.vpcs.length) return <Empty>A target group belongs to a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a></Empty>;
  const submit = () => {
    const id = run((d) => aws.createTargetGroup(d, { name, vpcId, targetType, port: Number(port), healthCheck: checkOf(draft) }));
    if (id) window.location.hash = awsHref("targetgroups", String(id), "targets");
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create target group</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Target group name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="web" /></label>
        <label>Target type<select value={targetType} onChange={(e) => setType(e.target.value as typeof targetType)}><option value="instance">Instances</option><option value="ip">IP addresses</option></select></label>
        <label>Port<input className="mono" value={port} onChange={(e) => setPort(e.target.value)} /></label>
        <label>VPC<select value={vpcId} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      <p className="hint">The protocol is HTTP. HTTPS between load balancer and targets, Lambda functions and gRPC aren't simulated. The name and target type can't change later.</p>
      <details className="panel"><summary>Health checks</summary><HealthFields draft={draft} onChange={setDraft} /></details>
      <div className="actions"><button className="cmd primary" type="submit">Create target group</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "targets", label: "Targets" }, { key: "healthchecks", label: "Health checks" }];

export function TargetGroupPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const g = t.targetGroups.find((x) => x.id === id);
  if (!g) return <AwsNotFound what="target group" page="targetgroups" list="Target groups" />;
  const l = aws.balancerOf(t, id);
  return (
    <AwsBlade page="targetgroups" list="Target groups" resource={g} type="Target group" icon="i-tg" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete target group" back={awsHref("targetgroups")} run={run} action={(d) => aws.deleteTargetGroup(d, id)} confirmText={`Delete ${aws.labelOf(g)}? Its targets keep running.`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Target group ARN", <span className="mono">{aws.targetGroupArn(g)}</span>],
            ["Target type", TYPE_TEXT[g.targetType]],
            ["Protocol : Port", `${g.protocol} : ${g.port}`],
            ["VPC", <VpcCell id={g.vpcId} />],
            ["Load balancer", <BalancerLink of={l} />],
            ["Targets", <a href={awsHref("targetgroups", id, "targets")}>{summary(t, g)}</a>],
            ["Health check", <a href={awsHref("targetgroups", id, "healthchecks")}>GET {g.healthCheck.path} on {g.healthCheck.port ? `port ${g.healthCheck.port}` : "the traffic port"}, {g.healthCheck.matcher}</a>],
            ["Load balancing algorithm", "Round robin"],
          ]} />
          <p className="hint">Cross-zone load balancing is on, as it always is by default for an Application Load Balancer: each node uses the healthy targets of every enabled zone. Turning it off, other algorithms, stickiness and slow start aren't simulated.</p>
        </>
      )}
      {tab === "targets" && <Targets group={g} />}
      {tab === "healthchecks" && <Checks key={JSON.stringify(g.healthCheck)} group={g} />}
    </AwsBlade>
  );
}

function Targets({ group: g }: { group: aws.TargetGroup }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [port, setPort] = useState(String(g.port));
  const [ids, setIds] = useState<string[]>([]);
  const [addresses, setAddresses] = useState("");
  const candidates = g.targetType === "instance" ? aws.instancesInVpc(t, g.vpcId) : [];
  const health = aws.targetHealth(t, g);
  const register = () => {
    const list = g.targetType === "ip" ? addresses.split(/[\s,]+/).filter(Boolean) : ids;
    if (run((d) => aws.registerTargets(d, g.id, list.map((id) => ({ id, port: port.trim() ? Number(port) : undefined }))))) { setIds([]); setAddresses(""); }
  };
  return (
    <>
      <Refusal error={error} onDismiss={clear} />
      {health.length === 0 ? <Empty>No registered targets. Until there's one, the load balancer answers 503 Service Unavailable.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Target</th><th>Port</th><th>Zone</th><th>Health status</th><th>Health status details</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{health.map((h) => {
            const i = t.instances.find((x) => x.id === h.target.id);
            const name = i ? aws.labelOf(i) : h.target.id;
            return (
              <tr key={`${h.target.id}:${h.target.port}`}>
                <td>{i ? <ResourceLink page="instances" of={i} /> : <span className="mono">{h.target.id}</span>}</td>
                <td>{h.target.port}</td>
                <td>{aws.targetZone(t, g, h.target) ?? "–"}</td>
                <td><Status value={STATE_TEXT[h.state]} /></td>
                <td>{h.reason && <><code>{h.reason}</code> </>}{h.detail}</td>
                <td><button type="button" className="link" aria-label={`Deregister ${name} on port ${h.target.port}`} onClick={() => run((d) => aws.deregisterTarget(d, g.id, h.target))}>Deregister</button></td>
              </tr>
            );
          })}</tbody>
        </table></div>
      )}
      <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); register(); }}>
        <h2>Register targets</h2>
        {g.targetType === "instance" ? (
          <fieldset className="aws-groups">
            <legend>Instances</legend>
            {candidates.length === 0 && <p className="hint">There are no instances in this VPC. <a href={awsHref("instances")}>Launch one</a></p>}
            {candidates.map((i) => <label key={i.id}><input type="checkbox" className="aws-check" checked={ids.includes(i.id)} onChange={(e) => setIds(e.target.checked ? [...ids, i.id] : ids.filter((x) => x !== i.id))} /> <span>{aws.labelOf(i)}, {i.networkInterface.privateIp}, {aws.subnetOf(t, i)?.az}{i.state === "stopped" ? ", stopped" : ""}</span></label>)}
          </fieldset>
        ) : <label className="aws-pick">IPv4 addresses<textarea className="mono" rows={2} value={addresses} onChange={(e) => setAddresses(e.target.value)} placeholder="10.0.1.10" /></label>}
        <label className="aws-pick">Port for the selected targets<input className="mono" value={port} onChange={(e) => setPort(e.target.value)} /></label>
        <p className="hint">{g.targetType === "ip" ? "Private addresses only: in this VPC, or in a network connected to it. " : ""}The targets' security groups have to allow the load balancer's security group on this port and on the health check port. Deregistering takes effect at once here, where AWS lets requests in flight finish first.</p>
        <div className="actions"><button className="cmd primary" type="submit">Register targets</button></div>
      </form>
    </>
  );
}

function Checks({ group: g }: { group: aws.TargetGroup }) {
  const { error, run, clear } = useAction();
  const [draft, setDraft] = useState(draftOf(g.healthCheck));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setHealthCheck(d, g.id, checkOf(draft))); }}>
      <h2>Health check settings</h2>
      <Refusal error={error} onDismiss={clear} />
      <HealthFields draft={draft} onChange={setDraft} />
      <div className="actions"><button className="cmd primary" type="submit">Save changes</button></div>
    </form>
  );
}
