// Application Load Balancers. Names and steps follow https://docs.aws.amazon.com/elasticloadbalancing/latest/application/create-application-load-balancer.html, load-balancer-subnets.html ("Network mapping", "Edit subnets"), create-listener.html and listener-rules.html.
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Status } from "../../shared/ui";
import { httpMark } from "../lastTest";
import { useAwsStore } from "../store";
import { GroupPicker, picked, ZonePicker, zonesOf } from "./pickers";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, ResourceLink, useAction } from "../ui";

const SCHEME = { "internet-facing": "Internet-facing", internal: "Internal" };

export function LoadBalancersPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Load balancers" }]} title="Load balancers" type="Application Load Balancers: one address in front of several servers" icon="i-lb"
      commands={<Cmd onClick={() => setCreating(true)}>Create load balancer</Cmd>}>
      <Equivalent cloud="aws" page="loadbalancers" />
      {creating && <CreateLoadBalancer onClose={() => setCreating(false)} />}
      {t.loadBalancers.length === 0 ? <Empty>No load balancers yet. Make a <a href={awsHref("targetgroups")}>target group</a> with your servers first, then a load balancer that forwards to it.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>State</th><th>Type</th><th>Scheme</th><th>VPC</th><th>Availability Zones</th><th>DNS name</th></tr></thead>
            <tbody>{t.loadBalancers.map((l) => (
              <tr key={l.id}>
                <td><a href={awsHref("loadbalancers", l.id)}>{l.name}</a></td>
                <td><Status value="Active" /></td><td>application</td><td>{SCHEME[l.scheme]}</td>
                <td><ResourceLink page="vpcs" of={t.vpcs.find((v) => v.id === l.vpcId)} /></td>
                <td>{aws.loadBalancerSubnets(t, l).map((s) => s.az).join(", ")}</td>
                <td className="mono">{aws.loadBalancerDnsName(l)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <p className="hint">Network Load Balancers and HTTPS listeners aren't simulated yet.</p>
    </BladeLayout>
  );
}

/** The target groups a load balancer may forward to: of its VPC, and not used by another one. */
const groupsFor = (t: aws.AwsTopology, vpcId: string, own?: string) => t.targetGroups.filter((g) => g.vpcId === vpcId && [undefined, own].includes(aws.balancerOf(t, g.id)?.id));

function CreateLoadBalancer({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [scheme, setScheme] = useState<aws.LoadBalancer["scheme"]>("internet-facing");
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  const [zones, setZones] = useState<Record<string, string>>();
  const [ticked, setTicked] = useState<string[]>();
  const [port, setPort] = useState("80");
  const [target, setTarget] = useState<string>();
  if (!t.vpcs.length) return <Empty>A load balancer belongs to a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a></Empty>;
  // Until something else is picked: a public subnet of each zone for an internet-facing one, a private one for an internal one, and the VPC's default group, which AWS preselects.
  const wanted = (s: aws.Subnet) => aws.isPublicSubnet(t, s) === (scheme === "internet-facing");
  const own = t.subnets.filter((s) => s.vpcId === vpcId);
  const chosen = zones ?? { ...zonesOf(own.some(wanted) ? own.filter(wanted) : own) };
  const groups = ticked ?? t.securityGroups.filter((g) => g.vpcId === vpcId && aws.isDefaultGroup(g)).map((g) => g.id);
  const choices = groupsFor(t, vpcId);
  const targetGroupId = target ?? choices[0]?.id ?? "";
  const submit = () => {
    const id = run((d) => aws.createLoadBalancer(d, { name, scheme, vpcId, subnetIds: picked(t, vpcId, chosen), securityGroupIds: groups, listener: targetGroupId ? { port: Number(port), targetGroupId } : undefined }));
    if (id) window.location.hash = awsHref("loadbalancers", String(id));
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create Application Load Balancer</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Load balancer name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="shop" /></label>
        <label>Scheme<select value={scheme} onChange={(e) => setScheme(e.target.value as typeof scheme)}><option value="internet-facing">Internet-facing</option><option value="internal">Internal</option></select></label>
        <label>VPC<select value={vpcId} onChange={(e) => { setVpc(e.target.value); setZones(undefined); setTicked(undefined); setTarget(undefined); }}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      <ZonePicker vpcId={vpcId} value={chosen} onChange={setZones} />
      <p className="hint">At least two zones. {scheme === "internet-facing" ? "An internet-facing load balancer belongs in public subnets, also when its targets are in private ones." : "The nodes of an internal load balancer have only private addresses."} Only targets in the zones you enable get requests.</p>
      <GroupPicker vpcId={vpcId} value={groups} onChange={setTicked} />
      <p className="hint">They have to let clients in on the listener's port, and let the load balancer out to its targets. A VPC's default group lets in only its own members.</p>
      <div className="form-grid">
        <label>Listener port (HTTP)<input className="mono" value={port} onChange={(e) => setPort(e.target.value)} /></label>
        <label>Default action: forward to<select value={targetGroupId} onChange={(e) => setTarget(e.target.value)}>{choices.map((g) => <option key={g.id} value={g.id}>{g.name}, port {g.port}</option>)}<option value="">No listener yet</option></select></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Create load balancer</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "listeners", label: "Listeners and rules" }, { key: "network", label: "Network mapping" }, { key: "security", label: "Security" }, { key: "test", label: "Test" }];

export function LoadBalancerPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const l = t.loadBalancers.find((x) => x.id === id);
  if (!l) return <AwsNotFound what="load balancer" page="loadbalancers" list="Load balancers" />;
  const at = (key: string, text: string) => <a href={awsHref("loadbalancers", id, key)}>{text}</a>;
  return (
    <AwsBlade page="loadbalancers" list="Load balancers" resource={l} type="Application Load Balancer" icon="i-lb" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete load balancer" back={awsHref("loadbalancers")} run={run} action={(d) => aws.deleteLoadBalancer(d, id)} confirmText={`Delete ${aws.labelOf(l)}? Its listeners go too. Its target groups and targets stay.`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && aws.loadBalancerWarnings(t, l).map((w) => <div key={w} className="banner warn">{w}</div>)}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Load balancer type", "Application"],
            ["Status", <Status value="Active" />],
            ["Scheme", SCHEME[l.scheme]],
            ["DNS name", <span className="mono">{aws.loadBalancerDnsName(l)}</span>],
            ["Load balancer ARN", <span className="mono">{aws.loadBalancerArn(l)}</span>],
            ["VPC", <ResourceLink page="vpcs" of={t.vpcs.find((v) => v.id === l.vpcId)} />],
            ["Availability Zones", at("network", aws.loadBalancerSubnets(t, l).map((s) => s.az).join(", "))],
            ["Listeners", at("listeners", l.listeners.map((x) => `HTTP:${x.port}`).join(", ") || "None")],
            ["Security groups", at("security", String(l.securityGroupIds.length))],
          ]} />
          <p className="hint">The DNS name gives {l.scheme === "internal" ? "the private addresses of its nodes, wherever you ask" : "the public addresses of its nodes"}. On AWS those change over time, so always use the name. Try it with <code>curl</code> in an instance's terminal, or on the {at("test", "Test tab")}. A CNAME record in a private hosted zone can lead to it; alias records aren't simulated.</p>
        </>
      )}
      {tab === "listeners" && <Listeners balancer={l} />}
      {tab === "network" && <Network key={JSON.stringify(l.interfaces)} balancer={l} />}
      {tab === "security" && <Security key={l.securityGroupIds.join()} balancer={l} />}
      {tab === "test" && <Test balancer={l} />}
    </AwsBlade>
  );
}

// -- Listeners and rules

interface ActionDraft { type: aws.ListenerAction["type"]; targetGroupId: string; statusCode: string; contentType: string; messageBody: string }
const draftOf = (a: aws.ListenerAction | undefined, first = ""): ActionDraft => ({ type: "forward", targetGroupId: first, statusCode: "503", contentType: "text/plain", messageBody: "", ...a });
const actionOf = (d: ActionDraft): aws.ListenerAction => (d.type === "forward" ? { type: "forward", targetGroupId: d.targetGroupId } : { type: "fixed-response", statusCode: d.statusCode.trim(), contentType: d.contentType, messageBody: d.messageBody });

function ActionFields({ balancer: l, draft, onChange }: { balancer: aws.LoadBalancer; draft: ActionDraft; onChange: (d: ActionDraft) => void }) {
  const { topology: t } = useAwsStore();
  const groups = groupsFor(t, l.vpcId, l.id);
  return (
    <div className="form-grid">
      <label>Action<select value={draft.type} onChange={(e) => onChange({ ...draft, type: e.target.value as ActionDraft["type"] })}><option value="forward">Forward to a target group</option><option value="fixed-response">Return fixed response</option></select></label>
      {draft.type === "forward" ? (
        <label>Target group<select value={draft.targetGroupId} onChange={(e) => onChange({ ...draft, targetGroupId: e.target.value })} required>{!groups.length && <option value="">None free in this VPC</option>}{groups.map((g) => <option key={g.id} value={g.id}>{g.name}, port {g.port}</option>)}</select></label>
      ) : (
        <>
          <label>Response code<input className="mono" value={draft.statusCode} onChange={(e) => onChange({ ...draft, statusCode: e.target.value })} /></label>
          <label>Content type<select value={draft.contentType} onChange={(e) => onChange({ ...draft, contentType: e.target.value })}>{aws.CONTENT_TYPES.map((x) => <option key={x}>{x}</option>)}</select></label>
          <label>Response body (optional)<textarea rows={2} value={draft.messageBody} onChange={(e) => onChange({ ...draft, messageBody: e.target.value })} /></label>
        </>
      )}
    </div>
  );
}

function ActionText({ action: a }: { action: aws.ListenerAction }) {
  const { topology: t } = useAwsStore();
  if (a.type === "fixed-response") return <>Return fixed response {a.statusCode}</>;
  const g = t.targetGroups.find((x) => x.id === a.targetGroupId);
  return <>Forward to {g ? <a href={awsHref("targetgroups", g.id, "targets")}>{g.name}</a> : a.targetGroupId}</>;
}

function Listeners({ balancer: l }: { balancer: aws.LoadBalancer }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [port, setPort] = useState(l.listeners.some((x) => x.port === 80) ? "8080" : "80");
  const [draft, setDraft] = useState(() => draftOf(undefined, groupsFor(t, l.vpcId, l.id)[0]?.id));
  return (
    <>
      {l.listeners.map((x) => <ListenerPanel key={x.id} balancer={l} listener={x} />)}
      <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.createListener(d, l.id, { port: Number(port), action: actionOf(draft) })); }}>
        <h2>Add listener</h2>
        <Refusal error={error} onDismiss={clear} />
        <label className="aws-pick">HTTP port<input className="mono" value={port} onChange={(e) => setPort(e.target.value)} /></label>
        <ActionFields balancer={l} draft={draft} onChange={setDraft} />
        <p className="hint">The security group has to allow this port as well. HTTPS listeners, redirects, and forwarding to several target groups by weight aren't simulated.</p>
        <div className="actions"><button className="cmd primary" type="submit">Add listener</button></div>
      </form>
    </>
  );
}

function ListenerPanel({ balancer: l, listener: x }: { balancer: aws.LoadBalancer; listener: aws.Listener }) {
  const { error, run, clear } = useAction();
  /** The rule being edited, "new" for one being added, or "default". */
  const [editing, setEditing] = useState<string>();
  const name = `HTTP:${x.port}`;
  const rule = x.rules.find((r) => r.id === editing);
  return (
    <section className="panel aws-after" aria-label={`Listener ${name}`}>
      <h2>{name}</h2>
      <Refusal error={error} onDismiss={clear} />
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Priority</th><th>If</th><th>Then</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>
          {x.rules.map((r) => (
            <tr key={r.id}>
              <td>{r.priority}</td>
              <td>{[r.hosts.length ? `Host is ${r.hosts.join(" or ")}` : "", r.paths.length ? `Path is ${r.paths.join(" or ")}` : ""].filter(Boolean).join(", and ")}</td>
              <td><ActionText action={r.action} /></td>
              <td className="rule-actions"><button type="button" className="link" aria-label={`Edit rule ${r.priority} of ${name}`} onClick={() => setEditing(r.id)}>Edit</button><button type="button" className="link" aria-label={`Delete rule ${r.priority} of ${name}`} onClick={() => run((d) => aws.deleteListenerRule(d, l.id, x.id, r.id))}>Delete</button></td>
            </tr>
          ))}
          <tr><td>Last (default)</td><td>No other rule matches</td><td><ActionText action={x.defaultAction} /></td><td><button type="button" className="link" aria-label={`Edit the default rule of ${name}`} onClick={() => setEditing("default")}>Edit</button></td></tr>
        </tbody>
      </table></div>
      <div className="actions">
        <button type="button" className="cmd" onClick={() => setEditing("new")}>Add rule</button>
        <button type="button" className="cmd" onClick={() => { if (confirm(`Delete the listener ${name} and its rules?`)) run((d) => aws.deleteListener(d, l.id, x.id)); }}>Delete listener</button>
      </div>
      {editing === "default" && <DefaultForm balancer={l} listener={x} onClose={() => setEditing(undefined)} />}
      {(editing === "new" || rule) && <RuleForm key={editing} balancer={l} listener={x} rule={rule} onClose={() => setEditing(undefined)} />}
    </section>
  );
}

function DefaultForm({ balancer: l, listener: x, onClose }: { balancer: aws.LoadBalancer; listener: aws.Listener; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [draft, setDraft] = useState(() => draftOf(x.defaultAction, groupsFor(t, l.vpcId, l.id)[0]?.id));
  return (
    <form className="aws-after" onSubmit={(e) => { e.preventDefault(); if (run((d) => aws.setDefaultAction(d, l.id, x.id, actionOf(draft)))) onClose(); }}>
      <h3>Default rule</h3>
      <Refusal error={error} />
      <ActionFields balancer={l} draft={draft} onChange={setDraft} />
      <div className="actions"><button className="cmd primary" type="submit">Save default rule</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

function RuleForm({ balancer: l, listener: x, rule, onClose }: { balancer: aws.LoadBalancer; listener: aws.Listener; rule?: aws.ListenerRule; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [priority, setPriority] = useState(String(rule?.priority ?? Math.max(0, ...x.rules.map((r) => r.priority)) + 1));
  const [hosts, setHosts] = useState(rule?.hosts.join("\n") ?? "");
  const [paths, setPaths] = useState(rule?.paths.join("\n") ?? "");
  const [draft, setDraft] = useState(() => draftOf(rule?.action, groupsFor(t, l.vpcId, l.id)[0]?.id));
  const save = () => run((d) => aws.saveListenerRule(d, l.id, x.id, { priority: Number(priority), hosts: hosts.split(/\s+/), paths: paths.split(/\s+/), action: actionOf(draft) }, rule?.id));
  return (
    <form className="aws-after" onSubmit={(e) => { e.preventDefault(); if (save()) onClose(); }}>
      <h3>{rule ? `Rule ${rule.priority}` : "Add rule"}</h3>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Priority<input className="mono" value={priority} onChange={(e) => setPriority(e.target.value)} /></label>
        <label>Host header is<textarea className="mono" rows={2} value={hosts} onChange={(e) => setHosts(e.target.value)} placeholder="*.example.com" /></label>
        <label>Path is<textarea className="mono" rows={2} value={paths} onChange={(e) => setPaths(e.target.value)} placeholder="/api/*" /></label>
      </div>
      <p className="hint">One pattern on each line. * stands for any characters, ? for exactly one. Paths are case-sensitive and host names aren't. With both filled in, both have to match. The lowest priority that matches wins. Conditions on headers, methods, query strings and source addresses aren't simulated.</p>
      <ActionFields balancer={l} draft={draft} onChange={setDraft} />
      <div className="actions"><button className="cmd primary" type="submit">Save rule</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

// -- Network mapping and security

function Network({ balancer: l }: { balancer: aws.LoadBalancer }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [zones, setZones] = useState(zonesOf(aws.loadBalancerSubnets(t, l)));
  return (
    <>
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Availability Zone</th><th>Subnet</th><th>Network interface</th><th>Private IPv4 address</th><th>Public IPv4 address</th></tr></thead>
        <tbody>{l.interfaces.map((n) => { const s = t.subnets.find((x) => x.id === n.subnetId); return <tr key={n.id}><td>{s?.az}</td><td><ResourceLink page="subnets" of={s} /></td><td className="mono">{n.id}</td><td className="mono">{n.privateIp}</td><td className="mono">{n.publicIp ?? "–"}</td></tr>; })}</tbody>
      </table></div>
      <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setLoadBalancerSubnets(d, l.id, picked(t, l.vpcId, zones))); }}>
        <h2>Edit subnets</h2>
        <Refusal error={error} onDismiss={clear} />
        <ZonePicker vpcId={l.vpcId} value={zones} onChange={setZones} />
        <p className="hint">At least two zones. Targets in a zone that isn't enabled stay registered, but get no requests. On AWS a node can be replaced and more can be added as traffic grows; here there's one in each zone, and it keeps its addresses.</p>
        <div className="actions"><button className="cmd primary" type="submit">Save changes</button></div>
      </form>
    </>
  );
}

function Security({ balancer: l }: { balancer: aws.LoadBalancer }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [ids, setIds] = useState(l.securityGroupIds);
  return (
    <>
      <p>Uses {l.securityGroupIds.map((id, n) => <span key={id}>{n > 0 && ", "}<ResourceLink page="securitygroups" of={t.securityGroups.find((g) => g.id === id)} /></span>)}.</p>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setLoadBalancerSecurityGroups(d, l.id, ids)); }}>
        <h2>Edit security groups</h2>
        <Refusal error={error} onDismiss={clear} />
        <GroupPicker vpcId={l.vpcId} value={ids} onChange={setIds} />
        <p className="hint">Inbound: clients on the listener ports. Outbound: the targets, on their traffic port and health check port. To keep everyone else away from the targets, let their security group allow only this load balancer's group as the source.</p>
        <div className="actions"><button className="cmd primary" type="submit">Save changes</button></div>
      </form>
    </>
  );
}

// -- Test. PacketWalk's own: a browser anywhere, without needing an instance.

function Test({ balancer: l }: { balancer: aws.LoadBalancer }) {
  const { topology: t, recordTest, markVisited } = useAwsStore();
  const [source, setSource] = useState(l.scheme === "internal" ? t.instances[0]?.id ?? aws.INTERNET : aws.INTERNET);
  const [port, setPort] = useState(String(l.listeners[0]?.port ?? 80));
  const [host, setHost] = useState("");
  const [uri, setUri] = useState("/");
  const [turn, setTurn] = useState(0);
  const [result, setResult] = useState<ReturnType<typeof aws.requestToLoadBalancer>>();
  const send = () => {
    const path = `/${uri.trim().replace(/^\/+/, "")}`;
    const r = aws.requestToLoadBalancer(t, l, { source, port: Number(port), host: host.trim() || aws.loadBalancerDnsName(l), uri: path, turn });
    const from = source === aws.INTERNET ? "Internet" : aws.nameOf(t.instances.find((i) => i.id === source)!) || source;
    recordTest({ label: `${from}: GET ${path} from ${l.name}`, request: r.request, trace: r.trace });
    if (r.answer) markVisited(httpMark(source, { loadBalancerId: l.id, status: r.answer.status }));
    setTurn(turn + 1);
    setResult(r);
  };
  const a = result?.answer;
  const good = !!a && a.status < 400;
  return (
    <>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <h2>Send a request (simulated)</h2>
        <div className="form-grid">
          <label>From<select value={source} onChange={(e) => setSource(e.target.value)}><option value={aws.INTERNET}>A browser on the internet</option>{t.instances.map((i) => <option key={i.id} value={i.id}>{aws.labelOf(i)}</option>)}</select></label>
          <label>Port<input className="mono" type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} required /></label>
          <label>Path<input className="mono" value={uri} onChange={(e) => setUri(e.target.value)} /></label>
          <label>Host header (optional)<input className="mono" value={host} onChange={(e) => setHost(e.target.value)} placeholder="The DNS name" /></label>
        </div>
        <p className="hint">Send it again to see the next healthy target take its turn. Requests go to the node in the first zone.</p>
        <div className="actions"><button className="cmd primary" type="submit">Send request</button></div>
      </form>
      {result && (
        <section className="panel" aria-label="Result">
          <div role="status" className={`banner ${good ? "ok" : "bad"}`}><strong>{a ? `HTTP ${aws.statusLine(a.status)}` : "No answer"}</strong>{a ? `, from ${a.from === "target" ? "a target" : "the load balancer itself"}` : ""}: {a ? a.why : result.trace.summary}</div>
          {a?.body && <p className="mono">{a.body}</p>}
          <h3>Step by step</h3>
          <ol className="hops">{result.trace.steps.map((s, n) => <li key={n} className={s.verdict}><span className="dot" aria-hidden /><div>{s.resource}<div className="detail">{s.detail}</div></div></li>)}</ol>
          <p className="hint">{a?.backend && "Two connections: the client's ends at the load balancer, which makes its own to the target. "}<a href={awsHref("map")}>See this on the network map</a></p>
        </section>
      )}
    </>
  );
}
