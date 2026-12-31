// Application and Network Load Balancers. Names and steps follow https://docs.aws.amazon.com/elasticloadbalancing/latest/application/create-application-load-balancer.html, load-balancer-subnets.html ("Network mapping", "Edit subnets"), create-listener.html and listener-rules.html,
// and for Network Load Balancers create-network-load-balancer.html, availability-zones.html and edit-load-balancer-attributes.html in https://docs.aws.amazon.com/elasticloadbalancing/latest/network/.
import { useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Status } from "../../shared/ui";
import { httpMark } from "../lastTest";
import { useAwsStore } from "../store";
import { Verdict } from "./wafVerdict";
import { GroupPicker, picked, ZonePicker, zonesOf } from "./pickers";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, ResourceLink, useAction } from "../ui";

const SCHEME = { "internet-facing": "Internet-facing", internal: "Internal" };

export function LoadBalancersPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Load balancers" }]} title="Load balancers" type="One name in front of several servers: Application Load Balancers for HTTP, Network Load Balancers for TCP and UDP" icon="i-lb"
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
                <td><Status value="Active" /></td><td>{l.type}</td><td>{SCHEME[l.scheme]}</td>
                <td><ResourceLink page="vpcs" of={t.vpcs.find((v) => v.id === l.vpcId)} /></td>
                <td>{aws.loadBalancerSubnets(t, l).map((s) => s.az).join(", ")}</td>
                <td className="mono">{aws.loadBalancerDnsName(l)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <p className="hint">HTTPS, TLS and QUIC listeners and Gateway Load Balancers aren't simulated.</p>
    </BladeLayout>
  );
}

/** The target groups a listener may forward to: of the load balancer's VPC, with a protocol that fits, and not used by another load balancer. */
const groupsFor = (t: aws.AwsTopology, vpcId: string, protocol: aws.Listener["protocol"], own?: string) => t.targetGroups.filter((g) => g.vpcId === vpcId && aws.GROUP_PROTOCOLS[protocol].includes(g.protocol) && [undefined, own].includes(aws.balancerOf(t, g.id)?.id));

/** An Elastic IP address or a private address for each subnet picked, by subnet. Only a Network Load Balancer can have these. */
function AddressPicker({ subnetIds, scheme, value, onChange }: { subnetIds: string[]; scheme: aws.LoadBalancer["scheme"]; value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const { topology: t } = useAwsStore();
  if (!subnetIds.length) return null;
  const free = t.elasticIps.filter((e) => !e.instanceId && !e.natGatewayId && !e.loadBalancerId);
  const inside = scheme === "internal";
  return (
    <fieldset className="aws-groups">
      <legend>{inside ? "Private IPv4 addresses (optional)" : "Elastic IP addresses (optional)"}</legend>
      <div className="form-grid">
        {subnetIds.map((id) => {
          const s = t.subnets.find((x) => x.id === id)!;
          const set = (v: string) => onChange({ ...value, [id]: v });
          return (
            <label key={id}>{s.az}, {inside ? s.cidr : aws.shownName(s) || s.id}
              {inside ? <input className="mono" value={value[id] ?? ""} onChange={(e) => set(e.target.value)} placeholder="Picked by AWS" />
                : <select value={free.some((e) => e.id === value[id]) ? value[id] : ""} onChange={(e) => set(e.target.value)}><option value="">Assigned by AWS</option>{free.map((e) => <option key={e.id} value={e.id}>{e.publicIp}{aws.nameOf(e) && ` (${aws.nameOf(e)})`}</option>)}</select>}
            </label>
          );
        })}
      </div>
      <p className="hint">Either way the address of a node never changes. {inside ? "" : <>Choose your own to know it beforehand, or to keep it when the load balancer goes. <a href={awsHref("elasticips")}>Elastic IPs</a></>}</p>
    </fieldset>
  );
}
/** What `AddressPicker` gave, for the subnets still picked. */
const addressesOf = (scheme: aws.LoadBalancer["scheme"], subnetIds: string[], value: Record<string, string>): aws.StaticAddresses => {
  const given = Object.fromEntries(subnetIds.filter((id) => value[id]?.trim()).map((id) => [id, value[id].trim()]));
  return scheme === "internal" ? { privateIps: given } : { allocationIds: given };
};

const TYPES = { application: "Application Load Balancer", network: "Network Load Balancer" };
const ProtocolOptions = () => <>{aws.NETWORK_PROTOCOLS.map((p) => <option key={p}>{p}</option>)}</>;

function CreateLoadBalancer({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [type, setType] = useState<aws.LoadBalancer["type"]>("application");
  const [networkProtocol, setProtocol] = useState<aws.NetworkProtocol>("TCP");
  const [addresses, setAddresses] = useState<Record<string, string>>({});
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
  const network = type === "network";
  const protocol = network ? networkProtocol : "HTTP";
  const choices = groupsFor(t, vpcId, protocol);
  const targetGroupId = target === "" || choices.some((g) => g.id === target) ? target! : choices[0]?.id ?? "";
  const subnetIds = picked(t, vpcId, chosen);
  const submit = () => {
    const id = run((d) => aws.createLoadBalancer(d, { type, name, scheme, vpcId, subnetIds, securityGroupIds: groups, listener: targetGroupId ? { port: Number(port), protocol, targetGroupId } : undefined, ...(network ? addressesOf(scheme, subnetIds, addresses) : {}) }));
    if (id) window.location.hash = awsHref("loadbalancers", String(id));
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create {TYPES[type]}</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Load balancer type<select value={type} onChange={(e) => { setType(e.target.value as typeof type); setTarget(undefined); }}><option value="application">Application Load Balancer (HTTP)</option><option value="network">Network Load Balancer (TCP and UDP)</option></select></label>
        <label>Load balancer name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="shop" /></label>
        <label>Scheme<select value={scheme} onChange={(e) => setScheme(e.target.value as typeof scheme)}><option value="internet-facing">Internet-facing</option><option value="internal">Internal</option></select></label>
        <label>VPC<select value={vpcId} onChange={(e) => { setVpc(e.target.value); setZones(undefined); setTicked(undefined); setTarget(undefined); }}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      <ZonePicker vpcId={vpcId} value={chosen} onChange={setZones} />
      <p className="hint">{network ? "At least one zone." : "At least two zones."} {scheme === "internet-facing" ? "An internet-facing load balancer belongs in public subnets, also when its targets are in private ones." : "The nodes of an internal load balancer have only private addresses."} Only targets in the zones you enable get requests.{network && " By default each node uses only the targets in its own zone, so register some in every zone, or turn cross-zone load balancing on afterwards."}</p>
      {network && <AddressPicker subnetIds={subnetIds} scheme={scheme} value={addresses} onChange={setAddresses} />}
      <GroupPicker vpcId={vpcId} value={groups} onChange={setTicked} />
      <p className="hint">They have to let clients in on the listener's port, and let the load balancer out to its targets. A VPC's default group lets in only its own members.{network && " A Network Load Balancer can do without any, but then it can't get one later."}</p>
      <div className="form-grid">
        {network && <label>Listener protocol<select value={networkProtocol} onChange={(e) => setProtocol(e.target.value as aws.NetworkProtocol)}><ProtocolOptions /></select></label>}
        <label>{network ? "Listener port" : "Listener port (HTTP)"}<input className="mono" value={port} onChange={(e) => setPort(e.target.value)} /></label>
        <label>Default action: forward to<select value={targetGroupId} onChange={(e) => setTarget(e.target.value)}>{choices.map((g) => <option key={g.id} value={g.id}>{g.name}, port {g.port}</option>)}<option value="">No listener yet</option></select></label>
      </div>
      {!choices.length && <p className="hint">There's no free target group for {aws.GROUP_PROTOCOLS[protocol].join(" or ")} in this VPC. <a href={awsHref("targetgroups")}>Create one first</a>, or add a listener later.</p>}
      <div className="actions"><button className="cmd primary" type="submit">Create load balancer</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "listeners", label: "Listeners and rules" }, { key: "network", label: "Network mapping" }, { key: "security", label: "Security" }, { key: "test", label: "Test" }];
const NETWORK_TABS = TABS.map((x) => (x.key === "listeners" ? { ...x, label: "Listeners" } : x));

export function LoadBalancerPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const l = t.loadBalancers.find((x) => x.id === id);
  if (!l) return <AwsNotFound what="load balancer" page="loadbalancers" list="Load balancers" />;
  const webAcl = t.webAcls.find((a) => a.id === l.webAclId);
  const at = (key: string, text: string) => <a href={awsHref("loadbalancers", id, key)}>{text}</a>;
  return (
    <AwsBlade page="loadbalancers" list="Load balancers" resource={l} type={aws.typeName(l)} icon="i-lb" tabs={aws.isNetwork(l) ? NETWORK_TABS : TABS} tab={tab}
      actions={<DeleteButton label="Delete load balancer" back={awsHref("loadbalancers")} run={run} action={(d) => aws.deleteLoadBalancer(d, id)} confirmText={`Delete ${aws.labelOf(l)}? Its listeners go too. Its target groups and targets stay.`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && aws.loadBalancerWarnings(t, l).map((w) => <div key={w} className="banner warn">{w}</div>)}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Load balancer type", l.type === "network" ? "Network" : "Application"],
            ["Status", <Status value="Active" />],
            ["Scheme", SCHEME[l.scheme]],
            ["DNS name", <span className="mono">{aws.loadBalancerDnsName(l)}</span>],
            ["Load balancer ARN", <span className="mono">{aws.loadBalancerArn(l)}</span>],
            ["VPC", <ResourceLink page="vpcs" of={t.vpcs.find((v) => v.id === l.vpcId)} />],
            ["Availability Zones", at("network", aws.loadBalancerSubnets(t, l).map((s) => s.az).join(", "))],
            ["Listeners", at("listeners", l.listeners.map((x) => `${x.protocol}:${x.port}`).join(", ") || "None")],
            ["Cross-zone load balancing", aws.isNetwork(l) ? at("network", l.crossZone ? "On" : "Off") : "On"],
            ["Security groups", at("security", String(l.securityGroupIds.length))],
            ...(aws.isNetwork(l) ? [] : [["AWS WAF web ACL", webAcl ? <a href={awsHref("webacls", webAcl.id)}>{webAcl.name}</a> : <a href={awsHref("webacls")}>None</a>] as [string, ReactNode]]),
          ]} />
          <p className="hint">The DNS name gives {l.scheme === "internal" ? "the private addresses of its nodes, wherever you ask" : "the public addresses of its nodes"}. {aws.isNetwork(l) ? <>Those never change. A zone without a healthy target is left out. Put a zone in front for one node: <code>{aws.loadBalancerSubnets(t, l)[0]?.az}.{aws.loadBalancerDnsName(l)}</code>. It passes connections on without ending them, so the target answers the client itself.</> : "On AWS those change over time, so always use the name."} Try it with <code>curl</code> in an instance's terminal, or on the {at("test", "Test tab")}. A CNAME record in a private hosted zone can lead to it; alias records aren't simulated.</p>
        </>
      )}
      {tab === "listeners" && <Listeners balancer={l} />}
      {tab === "network" && aws.isNetwork(l) && <CrossZone balancer={l} />}
      {tab === "network" && <Network key={JSON.stringify(l.interfaces)} balancer={l} />}
      {tab === "security" && <Security key={l.securityGroupIds.join()} balancer={l} />}
      {tab === "test" && (aws.isNetwork(l) ? <NetworkTest balancer={l} /> : <Test balancer={l} />)}
    </AwsBlade>
  );
}

// -- Listeners and rules

interface ActionDraft { type: aws.ListenerAction["type"]; targetGroupId: string; statusCode: string; contentType: string; messageBody: string }
const draftOf = (a: aws.ListenerAction | undefined, first = ""): ActionDraft => ({ type: "forward", targetGroupId: first, statusCode: "503", contentType: "text/plain", messageBody: "", ...a });
const actionOf = (d: ActionDraft): aws.ListenerAction => (d.type === "forward" ? { type: "forward", targetGroupId: d.targetGroupId } : { type: "fixed-response", statusCode: d.statusCode.trim(), contentType: d.contentType, messageBody: d.messageBody });

function ActionFields({ balancer: l, protocol, draft, onChange }: { balancer: aws.LoadBalancer; protocol: aws.Listener["protocol"]; draft: ActionDraft; onChange: (d: ActionDraft) => void }) {
  const { topology: t } = useAwsStore();
  const groups = groupsFor(t, l.vpcId, protocol, l.id);
  return (
    <div className="form-grid">
      {!aws.isNetwork(l) && <label>Action<select value={draft.type} onChange={(e) => onChange({ ...draft, type: e.target.value as ActionDraft["type"] })}><option value="forward">Forward to a target group</option><option value="fixed-response">Return fixed response</option></select></label>}
      {draft.type === "forward" ? (
        <label>{aws.isNetwork(l) ? "Forward to target group" : "Target group"}<select value={draft.targetGroupId} onChange={(e) => onChange({ ...draft, targetGroupId: e.target.value })} required>{!groups.some((g) => g.id === draft.targetGroupId) && <option value="">{groups.length ? "Choose one" : "None free in this VPC"}</option>}{groups.map((g) => <option key={g.id} value={g.id}>{g.name}, port {g.port}</option>)}</select></label>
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
  return <>Forward to {g ? <a className="in-text" href={awsHref("targetgroups", g.id, "targets")}>{g.name}</a> : a.targetGroupId}</>;
}

function Listeners({ balancer: l }: { balancer: aws.LoadBalancer }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const network = aws.isNetwork(l);
  const [port, setPort] = useState(l.listeners.some((x) => x.port === 80) ? "8080" : "80");
  const [protocol, setProtocol] = useState<aws.Listener["protocol"]>(network ? "TCP" : "HTTP");
  const [draft, setDraft] = useState(() => draftOf(undefined, groupsFor(t, l.vpcId, protocol, l.id)[0]?.id));
  return (
    <>
      {l.listeners.map((x) => <ListenerPanel key={x.id} balancer={l} listener={x} />)}
      <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.createListener(d, l.id, { port: Number(port), protocol, action: actionOf(draft) })); }}>
        <h2>Add listener</h2>
        <Refusal error={error} onDismiss={clear} />
        {network && <label className="aws-pick">Protocol<select value={protocol} onChange={(e) => { const p = e.target.value as aws.NetworkProtocol; setProtocol(p); setDraft(draftOf(undefined, groupsFor(t, l.vpcId, p, l.id)[0]?.id)); }}><ProtocolOptions /></select></label>}
        <label className="aws-pick">{network ? "Port" : "HTTP port"}<input className="mono" value={port} onChange={(e) => setPort(e.target.value)} /></label>
        <ActionFields balancer={l} protocol={protocol} draft={draft} onChange={setDraft} />
        <p className="hint">{network ? "One listener per port: for TCP and UDP on the same one, use TCP_UDP, with a target group for TCP_UDP. If the load balancer has security groups, they have to allow the port as well. TLS and QUIC listeners aren't simulated." : "The security group has to allow this port as well. HTTPS listeners, redirects, and forwarding to several target groups by weight aren't simulated."}</p>
        <div className="actions"><button className="cmd primary" type="submit">Add listener</button></div>
      </form>
    </>
  );
}

function ListenerPanel({ balancer: l, listener: x }: { balancer: aws.LoadBalancer; listener: aws.Listener }) {
  const { error, run, clear } = useAction();
  /** The rule being edited, "new" for one being added, or "default". */
  const [editing, setEditing] = useState<string>();
  const name = `${x.protocol}:${x.port}`;
  const network = aws.isNetwork(l);
  const rule = x.rules.find((r) => r.id === editing);
  return (
    <section className="panel aws-after" aria-label={`Listener ${name}`}>
      <h2>{name}</h2>
      <Refusal error={error} onDismiss={clear} />
      <div className="grid-wrap"><table className="grid">
        <thead><tr>{!network && <><th>Priority</th><th>If</th></>}<th>{network ? "Default action" : "Then"}</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>
          {x.rules.map((r) => (
            <tr key={r.id}>
              <td>{r.priority}</td>
              <td>{[r.hosts.length ? `Host is ${r.hosts.join(" or ")}` : "", r.paths.length ? `Path is ${r.paths.join(" or ")}` : "", ...(r.headers ?? []).map((h) => `Header ${h.name} is ${h.values.join(" or ")}`)].filter(Boolean).join(", and ")}</td>
              <td><ActionText action={r.action} /></td>
              <td className="rule-actions"><button type="button" className="link" aria-label={`Edit rule ${r.priority} of ${name}`} onClick={() => setEditing(r.id)}>Edit</button><button type="button" className="link" aria-label={`Delete rule ${r.priority} of ${name}`} onClick={() => run((d) => aws.deleteListenerRule(d, l.id, x.id, r.id))}>Delete</button></td>
            </tr>
          ))}
          <tr>{!network && <><td>Last (default)</td><td>No other rule matches</td></>}<td><ActionText action={x.defaultAction} /></td><td><button type="button" className="link" aria-label={network ? `Edit the default action of ${name}` : `Edit the default rule of ${name}`} onClick={() => setEditing("default")}>Edit</button></td></tr>
        </tbody>
      </table></div>
      <div className="actions">
        {!network && <button type="button" className="cmd" onClick={() => setEditing("new")}>Add rule</button>}
        <button type="button" className="cmd" onClick={() => { if (confirm(network ? `Delete the listener ${name}?` : `Delete the listener ${name} and its rules?`)) run((d) => aws.deleteListener(d, l.id, x.id)); }}>Delete listener</button>
      </div>
      {editing === "default" && <DefaultForm balancer={l} listener={x} onClose={() => setEditing(undefined)} />}
      {(editing === "new" || rule) && <RuleForm key={editing} balancer={l} listener={x} rule={rule} onClose={() => setEditing(undefined)} />}
    </section>
  );
}

function DefaultForm({ balancer: l, listener: x, onClose }: { balancer: aws.LoadBalancer; listener: aws.Listener; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [draft, setDraft] = useState(() => draftOf(x.defaultAction, groupsFor(t, l.vpcId, x.protocol, l.id)[0]?.id));
  return (
    <form className="aws-after" onSubmit={(e) => { e.preventDefault(); if (run((d) => aws.setDefaultAction(d, l.id, x.id, actionOf(draft)))) onClose(); }}>
      <h3>{aws.isNetwork(l) ? "Default action" : "Default rule"}</h3>
      <Refusal error={error} />
      <ActionFields balancer={l} protocol={x.protocol} draft={draft} onChange={setDraft} />
      <div className="actions"><button className="cmd primary" type="submit">{aws.isNetwork(l) ? "Save default action" : "Save default rule"}</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

function RuleForm({ balancer: l, listener: x, rule, onClose }: { balancer: aws.LoadBalancer; listener: aws.Listener; rule?: aws.ListenerRule; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [priority, setPriority] = useState(String(rule?.priority ?? Math.max(0, ...x.rules.map((r) => r.priority)) + 1));
  const [hosts, setHosts] = useState(rule?.hosts.join("\n") ?? "");
  const [paths, setPaths] = useState(rule?.paths.join("\n") ?? "");
  const [draft, setDraft] = useState(() => draftOf(rule?.action, groupsFor(t, l.vpcId, x.protocol, l.id)[0]?.id));
  const [headers, setHeaders] = useState(rule?.headers?.map((h) => ({ name: h.name, values: h.values.join("\n") })) ?? []);
  const setHeader = (n: number, to: Partial<(typeof headers)[number]>) => setHeaders(headers.map((h, k) => (k === n ? { ...h, ...to } : h)));
  const save = () => run((d) => aws.saveListenerRule(d, l.id, x.id, { priority: Number(priority), hosts: hosts.split(/\s+/), paths: paths.split(/\s+/), headers: headers.map((h) => ({ name: h.name, values: h.values.split("\n") })), action: actionOf(draft) }, rule?.id));
  return (
    <form className="aws-after" onSubmit={(e) => { e.preventDefault(); if (save()) onClose(); }}>
      <h3>{rule ? `Rule ${rule.priority}` : "Add rule"}</h3>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Priority<input className="mono" value={priority} onChange={(e) => setPriority(e.target.value)} /></label>
        <label>Host header is<textarea className="mono" rows={2} value={hosts} onChange={(e) => setHosts(e.target.value)} placeholder="*.example.com" /></label>
        <label>Path is<textarea className="mono" rows={2} value={paths} onChange={(e) => setPaths(e.target.value)} placeholder="/api/*" /></label>
      </div>
      {headers.map((h, n) => (
        <fieldset className="aws-groups waf-statement" key={n}><legend>HTTP header {n + 1}</legend>
          <div className="form-grid">
            <label>Header name<input className="mono" value={h.name} onChange={(e) => setHeader(n, { name: e.target.value })} placeholder="X-Custom-Header" /></label>
            <label>Header value is<textarea className="mono" rows={2} value={h.values} onChange={(e) => setHeader(n, { values: e.target.value })} placeholder="random-value-1234567890" /></label>
          </div>
          <button type="button" className="link" aria-label={`Remove header ${n + 1}`} onClick={() => setHeaders(headers.filter((_, k) => k !== n))}>Remove</button>
        </fieldset>
      ))}
      <div className="actions"><button type="button" className="cmd" onClick={() => setHeaders([...headers, { name: "", values: "" }])}>Add HTTP header condition</button></div>
      <p className="hint">One pattern on each line. * stands for any characters, ? for exactly one. Paths are case-sensitive; host names and headers aren't. Every condition you fill in has to match. The lowest priority that matches wins. Conditions on methods, query strings and source addresses aren't simulated.</p>
      <ActionFields balancer={l} protocol={x.protocol} draft={draft} onChange={setDraft} />
      <div className="actions"><button className="cmd primary" type="submit">Save rule</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

// -- Network mapping and security

function CrossZone({ balancer: l }: { balancer: aws.LoadBalancer }) {
  const { error, run, clear } = useAction();
  return (
    <section className="panel" aria-label="Cross-zone load balancing">
      <Refusal error={error} onDismiss={clear} />
      <fieldset className="aws-groups"><legend>Between Availability Zones</legend><label><input type="checkbox" className="aws-check" checked={!!l.crossZone} onChange={(e) => { const on = e.target.checked; run((d) => aws.setLoadBalancerCrossZone(d, l.id, on)); }} /> <span>Cross-zone load balancing</span></label></fieldset>
      <p className="hint">Off, the default: each node uses only the targets in its own zone. On: every node uses the targets in all enabled zones, and AWS charges for data that crosses zones. A target group's own setting comes first.</p>
    </section>
  );
}

function Network({ balancer: l }: { balancer: aws.LoadBalancer }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [zones, setZones] = useState(zonesOf(aws.loadBalancerSubnets(t, l)));
  const [addresses, setAddresses] = useState<Record<string, string>>({});
  const network = aws.isNetwork(l);
  const subnetIds = picked(t, l.vpcId, zones);
  const added = subnetIds.filter((id) => !l.interfaces.some((n) => n.subnetId === id));
  const elastic = (ip?: string) => t.elasticIps.find((e) => e.loadBalancerId === l.id && e.publicIp === ip);
  return (
    <>
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Availability Zone</th><th>Subnet</th><th>Network interface</th><th>Private IPv4 address</th><th>Public IPv4 address</th></tr></thead>
        <tbody>{l.interfaces.map((n) => { const s = t.subnets.find((x) => x.id === n.subnetId); return <tr key={n.id}><td>{s?.az}</td><td><ResourceLink page="subnets" of={s} /></td><td className="mono">{n.id}</td><td className="mono">{n.privateIp}</td><td className="mono">{elastic(n.publicIp) ? <a href={awsHref("elasticips", elastic(n.publicIp)!.id)}>{n.publicIp}</a> : n.publicIp ?? "–"}</td></tr>; })}</tbody>
      </table></div>
      <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setLoadBalancerSubnets(d, l.id, subnetIds, network ? addressesOf(l.scheme, added, addresses) : {})); }}>
        <h2>Edit subnets</h2>
        <Refusal error={error} onDismiss={clear} />
        <ZonePicker vpcId={l.vpcId} value={zones} onChange={setZones} />
        {network && <AddressPicker subnetIds={added} scheme={l.scheme} value={addresses} onChange={setAddresses} />}
        <p className="hint">{network ? "At least one zone. Targets in a zone that isn't enabled stay registered, but get no traffic. To change a zone's subnet, first disable the zone and save, then enable it with the other subnet." : "At least two zones. Targets in a zone that isn't enabled stay registered, but get no requests. On AWS a node can be replaced and more can be added as traffic grows; here there's one in each zone, and it keeps its addresses."}</p>
        <div className="actions"><button className="cmd primary" type="submit">Save changes</button></div>
      </form>
    </>
  );
}

function Security({ balancer: l }: { balancer: aws.LoadBalancer }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [ids, setIds] = useState(l.securityGroupIds);
  if (!l.securityGroupIds.length) return <p>This Network Load Balancer was created without security groups, so it lets every client in, and it can't get any later. The targets' own security groups have to do the filtering: allow the clients' addresses if client IP preservation is on for the target group, and always the load balancer's private addresses, for the health checks.</p>;
  return (
    <>
      <p>Uses {l.securityGroupIds.map((id, n) => <span key={id}>{n > 0 && ", "}<ResourceLink page="securitygroups" of={t.securityGroups.find((g) => g.id === id)} /></span>)}.</p>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setLoadBalancerSecurityGroups(d, l.id, ids)); }}>
        <h2>Edit security groups</h2>
        <Refusal error={error} onDismiss={clear} />
        <GroupPicker vpcId={l.vpcId} value={ids} onChange={setIds} />
        <p className="hint">Inbound: clients on the listener ports. Outbound: the targets, on their traffic port and health check port. To keep everyone else away from the targets, let their security group allow only this load balancer's group as the source.{aws.isNetwork(l) && " That also works while client IP preservation is on. At least one group has to stay."}</p>
        <div className="actions"><button className="cmd primary" type="submit">Save changes</button></div>
      </form>
    </>
  );
}

// -- Test. PacketWalk's own: a browser anywhere, without needing an instance.

const Steps = ({ trace }: { trace: aws.AwsTrace }) => <ol className="hops">{trace.steps.map((s, n) => <li key={n} className={s.verdict}><span className="dot" aria-hidden /><div>{s.resource}<div className="detail">{s.detail}</div></div></li>)}</ol>;

function Test({ balancer: l }: { balancer: aws.LoadBalancer }) {
  const { topology: t, recordTest, markVisited } = useAwsStore();
  const [source, setSource] = useState(l.scheme === "internal" ? t.instances[0]?.id ?? aws.INTERNET : aws.INTERNET);
  const [port, setPort] = useState(String(l.listeners[0]?.port ?? 80));
  const [host, setHost] = useState("");
  const [uri, setUri] = useState("/");
  const [body, setBody] = useState("");
  const [agent, setAgent] = useState("Mozilla/5.0");
  const webAcl = t.webAcls.find((x) => x.id === l.webAclId);
  const [header, setHeader] = useState("");
  const looksAtHeaders = !!webAcl || l.listeners.some((x) => x.rules.some((r) => r.headers?.length));
  const [turn, setTurn] = useState(0);
  const [result, setResult] = useState<ReturnType<typeof aws.requestToLoadBalancer>>();
  const send = () => {
    // A browser encodes what an address can't hold.
    const path = `/${uri.trim().replace(/^\/+/, "").replace(/[\s"<>]/g, encodeURIComponent)}`;
    const [, name, value] = /^([^:]+):(.*)$/.exec(looksAtHeaders ? header : "") ?? [];
    const extra = name ? { [name.trim().toLowerCase()]: value.trim() } : {};
    const details = webAcl ? { method: body ? "POST" : "GET", ...(body ? { body } : {}), headers: { "user-agent": agent.trim(), ...extra } } : { headers: extra };
    const r = aws.requestToLoadBalancer(t, l, { source, port: Number(port), host: host.trim() || aws.loadBalancerDnsName(l), uri: path, turn, details });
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
          {webAcl && <label>User-Agent header<input className="mono" value={agent} onChange={(e) => setAgent(e.target.value)} /></label>}
          {looksAtHeaders && <label>Another header (optional)<input className="mono" value={header} onChange={(e) => setHeader(e.target.value)} placeholder="X-Custom-Header: value" /></label>}
          {webAcl && <label>Body, to send a form (optional)<input className="mono" value={body} onChange={(e) => setBody(e.target.value)} placeholder="user=ann&comment=hello" /></label>}
        </div>
        <p className="hint">Send it again to see the next healthy target take its turn. Requests go to the node in the first zone.{webAcl && <> The web ACL <a href={awsHref("webacls", webAcl.id, "rules")}>{webAcl.name}</a> inspects each request first. Try <code>/?q=' OR '1'='1</code> or <code>/?file=../../etc/passwd</code>.</>}</p>
        <div className="actions"><button className="cmd primary" type="submit">Send request</button></div>
      </form>
      {result && (
        <section className="panel" aria-label="Result">
          <div role="status" className={`banner ${good ? "ok" : "bad"}`}><strong>{a ? `HTTP ${aws.statusLine(a.status)}` : "No answer"}</strong>{a ? `, from ${a.from === "target" ? "a target" : "the load balancer itself"}` : ""}: {a ? a.why : result.trace.summary}</div>
          <Verdict waf={a?.waf} />
          {a?.body && <p className="mono">{a.body}</p>}
          <h3>Step by step</h3>
          <Steps trace={result.trace} />
          <p className="hint">{a?.backend && "Two connections: the client's ends at the load balancer, which makes its own to the target. "}<a href={awsHref("map")}>See this on the network map</a></p>
        </section>
      )}
    </>
  );
}

function NetworkTest({ balancer: l }: { balancer: aws.LoadBalancer }) {
  const { topology: t, recordTest } = useAwsStore();
  const [source, setSource] = useState(l.scheme === "internal" ? t.instances[0]?.id ?? aws.INTERNET : aws.INTERNET);
  const [chosen, setListener] = useState("");
  const [zone, setZone] = useState("");
  const [flow, setFlow] = useState(0);
  const [result, setResult] = useState<aws.AwsTrace>();
  /** A listener for TCP_UDP can be tested both ways. */
  const ways = l.listeners.flatMap((x) => (x.protocol === "TCP_UDP" ? ["TCP", "UDP"] : [x.protocol]).map((p) => `${p} ${x.port}`));
  if (!ways.length) return <Empty>It has no listener yet, so there's nothing to connect to. <a href={awsHref("loadbalancers", l.id, "listeners")}>Add a listener</a></Empty>;
  const way = ways.includes(chosen) ? chosen : ways[0];
  const connect = () => {
    const [p, port] = way.split(" ");
    const r = aws.connectToLoadBalancer(t, l, { source, protocol: p === "UDP" ? "udp" : "tcp", port: Number(port), zone: zone || undefined, flow });
    const from = source === aws.INTERNET ? "Internet" : aws.nameOf(t.instances.find((i) => i.id === source)!) || source;
    recordTest({ label: `${from}: ${way} on ${l.name}`, ...r });
    setFlow(flow + 1);
    setResult(r.trace);
  };
  return (
    <>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); connect(); }}>
        <h2>Make a connection (simulated)</h2>
        <div className="form-grid">
          <label>From<select value={source} onChange={(e) => setSource(e.target.value)}><option value={aws.INTERNET}>A client on the internet</option>{t.instances.map((i) => <option key={i.id} value={i.id}>{aws.labelOf(i)}</option>)}</select></label>
          <label>Listener<select value={way} onChange={(e) => setListener(e.target.value)}>{ways.map((w) => <option key={w}>{w}</option>)}</select></label>
          <label>To the node in<select value={zone} onChange={(e) => setZone(e.target.value)}><option value="">First one in DNS</option>{aws.loadBalancerSubnets(t, l).map((s) => <option key={s.az}>{s.az}</option>)}</select></label>
        </div>
        <p className="hint">AWS picks a target for each connection by a hash of its addresses, ports and TCP sequence number. Here the targets take turns: connect again for the next one.</p>
        <div className="actions"><button className="cmd primary" type="submit">Connect</button></div>
      </form>
      {result && (
        <section className="panel" aria-label="Result">
          <div role="status" className={`banner ${result.ok ? "ok" : "bad"}`}><strong>{result.ok ? "Connected" : result.symptom === "refused" ? "Connection refused" : "No answer"}</strong>: {result.summary}{result.delivered ? ` The target sees ${result.delivered.sourceIp} as the client.` : ""}</div>
          <h3>Step by step</h3>
          <Steps trace={result} />
          <p className="hint">One connection all the way: a Network Load Balancer passes it on instead of ending it. <a href={awsHref("map")}>See this on the network map</a></p>
        </section>
      )}
    </>
  );
}
