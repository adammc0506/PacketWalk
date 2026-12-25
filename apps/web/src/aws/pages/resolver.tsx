// Route 53 VPC Resolver: endpoints and rules. Names and values follow https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-forwarding-inbound-queries-values.html,
// resolver-forwarding-outbound-queries-endpoint-values.html and resolver-forwarding-outbound-queries-rule-values.html, in the same guide.
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, ResourceLink, useAction } from "../ui";
import { GroupPicker } from "./pickers";

const DIRECTION = { INBOUND: "Inbound", OUTBOUND: "Outbound" } as const;
const TYPE = { FORWARD: "Forward", SYSTEM: "System" } as const;
const targetText = (r: aws.ResolverRule) => r.targets.map((x) => (x.port === 53 ? x.ip : `${x.ip}:${x.port}`)).join(", ");

// -- Endpoints

export function ResolverEndpointsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Resolver endpoints" }]} title="Resolver endpoints" type="Route 53 VPC Resolver endpoints: the way in to a VPC's DNS, and out of it to other DNS servers" icon="i-dns"
      commands={<Cmd onClick={() => setCreating(true)}>Create endpoint</Cmd>}>
      <Equivalent cloud="aws" page="resolverendpoints" />
      {creating && <CreateEndpoint onClose={() => setCreating(false)} />}
      {t.resolverEndpoints.length === 0 ? <Empty>No Resolver endpoints yet. Without one, a VPC's DNS server answers only inside that VPC, and it can't ask the DNS servers on your own network.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>ID</th><th>Direction</th><th>Host VPC</th><th>IP addresses</th><th>Rules</th></tr></thead>
            <tbody>
              {t.resolverEndpoints.map((e) => (
                <tr key={e.id}>
                  <td>{e.name ?? "–"}</td>
                  <td className="mono"><a href={awsHref("resolverendpoints", e.id)}>{e.id}</a></td>
                  <td>{DIRECTION[e.direction]}</td>
                  <td><ResourceLink page="vpcs" of={t.vpcs.find((v) => v.id === e.vpcId)} /></td>
                  <td className="mono">{e.interfaces.map((n) => n.privateIp).join(", ")}</td>
                  <td>{e.direction === "OUTBOUND" ? aws.rulesThrough(t, e.id).length : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">The console lists inbound and outbound endpoints on two pages. Not simulated: delegation endpoints, IPv6, and DNS over HTTPS.</p>
    </BladeLayout>
  );
}

const emptyAddress = (subnetId = ""): aws.ResolverAddress => ({ subnetId, ip: "" });

/** One row per IP address: its subnet, and the address itself if it's to be a certain one. */
function AddressRows({ vpcId, value, onChange, least }: { vpcId: string; value: aws.ResolverAddress[]; onChange: (v: aws.ResolverAddress[]) => void; least: number }) {
  const { topology: t } = useAwsStore();
  const subnets = t.subnets.filter((s) => s.vpcId === vpcId);
  const set = (n: number, change: Partial<aws.ResolverAddress>) => onChange(value.map((x, k) => (k === n ? { ...x, ...change } : x)));
  return (
    <>
      {value.map((a, n) => (
        <div className="form-grid" key={n}>
          <label>Subnet for IP address {n + 1}<select value={a.subnetId} onChange={(e) => set(n, { subnetId: e.target.value })} required>
            <option value="">Choose a subnet</option>
            {subnets.map((s) => <option key={s.id} value={s.id}>{aws.labelOf(s)}, {s.cidr}, {s.az}</option>)}
          </select></label>
          <label>IP address {n + 1} (optional)<input className="mono" value={a.ip ?? ""} onChange={(e) => set(n, { ip: e.target.value })} placeholder="Chosen automatically" /></label>
          {value.length > least && <button type="button" className="link" onClick={() => onChange(value.filter((_, k) => k !== n))}>Remove IP address {n + 1}</button>}
        </div>
      ))}
      <button type="button" className="cmd" onClick={() => onChange([...value, emptyAddress()])}>Add another IP address</button>
    </>
  );
}

/** A subnet in each of two zones, where there are. */
const startAddresses = (t: aws.AwsTopology, vpcId: string): aws.ResolverAddress[] => {
  const subnets = t.subnets.filter((s) => s.vpcId === vpcId);
  const first = subnets[0], second = subnets.find((s) => s.az !== first?.az) ?? first;
  return [emptyAddress(first?.id), emptyAddress(second?.id)];
};

function CreateEndpoint({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [direction, setDirection] = useState<aws.ResolverEndpoint["direction"]>("OUTBOUND");
  const [name, setName] = useState("");
  const [vpcId, setVpc] = useState(t.subnets[0]?.vpcId ?? "");
  const [groups, setGroups] = useState<string[]>([]);
  const [addresses, setAddresses] = useState(() => startAddresses(t, vpcId));
  if (!vpcId) return <Empty>A Resolver endpoint needs a VPC with a subnet. <a href={awsHref("subnets")}>Create a subnet first</a></Empty>;
  const pickVpc = (id: string) => { setVpc(id); setGroups([]); setAddresses(startAddresses(t, id)); };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createResolverEndpoint(d, { direction, name, vpcId, securityGroupIds: groups, addresses })); if (id) window.location.hash = awsHref("resolverendpoints", String(id)); }}>
      <h2>Create Resolver endpoint</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Direction<select value={direction} onChange={(e) => setDirection(e.target.value as aws.ResolverEndpoint["direction"])}>
          <option value="OUTBOUND">Outbound: from your VPCs to other DNS servers</option>
          <option value="INBOUND">Inbound: from other networks to this VPC's DNS</option>
        </select></label>
        <label>Endpoint name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="to-on-premises" /></label>
        <label>VPC<select value={vpcId} onChange={(e) => pickVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      <GroupPicker vpcId={vpcId} value={groups} onChange={setGroups} />
      <p className="hint">{direction === "INBOUND" ? "They need inbound rules for TCP and UDP port 53 from the DNS servers that will ask." : "They need outbound rules for TCP and UDP on the port of the DNS servers you forward to, usually 53."} You can't change them after you create the endpoint.</p>
      <AddressRows vpcId={vpcId} value={addresses} onChange={setAddresses} least={2} />
      <p className="hint">At least two IP addresses, and up to {aws.RESOLVER_QUOTAS.addressesPerEndpoint}. AWS recommends two or more Availability Zones. Each one is a network interface in its subnet, and they never have a public address.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create endpoint</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const ENDPOINT_TABS = { INBOUND: [{ key: "details", label: "Details" }, { key: "addresses", label: "IP addresses" }], OUTBOUND: [{ key: "details", label: "Details" }, { key: "addresses", label: "IP addresses" }, { key: "rules", label: "Rules" }] };

export function ResolverEndpointPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const e = t.resolverEndpoints.find((x) => x.id === id);
  if (!e) return <AwsNotFound what="Resolver endpoint" page="resolverendpoints" list="Resolver endpoints" />;
  const vpc = t.vpcs.find((v) => v.id === e.vpcId);
  return (
    <AwsBlade page="resolverendpoints" list="Resolver endpoints" resource={e} type={`${DIRECTION[e.direction]} Resolver endpoint`} icon="i-dns" tabs={ENDPOINT_TABS[e.direction]} tab={tab}
      actions={<DeleteButton label="Delete endpoint" back={awsHref("resolverendpoints")} run={run} action={(d) => aws.deleteResolverEndpoint(d, id)} confirmText={`Delete ${aws.labelOf(e)}? ${e.direction === "INBOUND" ? "Other networks can't ask this VPC's DNS through it any more." : "Rules that use it stop forwarding."}`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && aws.oneZone(t, e) && <div className="banner warn">All its IP addresses are in one Availability Zone. AWS recommends at least two, so that DNS keeps working when a zone fails.</div>}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["ID", <span className="mono">{e.id}</span>],
            ["Direction", DIRECTION[e.direction]],
            ["Host VPC", <ResourceLink page="vpcs" of={vpc} />],
            ["Security groups", e.securityGroupIds.map((g, i) => <span key={g}>{i > 0 && ", "}<ResourceLink page="securitygroups" of={t.securityGroups.find((x) => x.id === g)} /></span>)],
            ["IP addresses", <a className="mono" href={awsHref("resolverendpoints", id, "addresses")}>{e.interfaces.map((n) => n.privateIp).join(", ")}</a>],
            ["Endpoint type", "IPv4"],
            ["Protocols", "Do53"],
          ]} />
          <NameForm key={e.name} name={e.name} onSave={(name) => run((d) => aws.updateResolverEndpoint(d, id, { name }))} />
          <p className="hint">{e.direction === "INBOUND"
            ? <>DNS servers on other networks forward queries to these addresses, and get what an instance in {vpc ? aws.labelOf(vpc) : "the VPC"} would. Try it from an instance in a connected VPC: <code>nslookup name {e.interfaces[0].privateIp}</code>.</>
            : <>Queries leave from these addresses, so their security groups, route tables and network ACLs decide whether the DNS server gets them. Nothing is forwarded until a <a href={awsHref("resolverrules")}>rule</a> says what, and a VPC is associated with that rule.</>}</p>
        </>
      )}
      {tab === "addresses" && <Addresses key={e.interfaces.length} endpoint={e} />}
      {tab === "rules" && e.direction === "OUTBOUND" && <RuleTable rules={aws.rulesThrough(t, id)} empty="No rule forwards queries through this endpoint yet." />}
    </AwsBlade>
  );
}

function NameForm({ name, onSave }: { name?: string; onSave: (name: string) => void }) {
  const [text, setText] = useState(name ?? "");
  return (
    <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); onSave(text); }}>
      <h2>Edit name</h2>
      <label>Name<input value={text} onChange={(e) => setText(e.target.value)} /></label>
      <div className="actions"><button className="cmd primary" type="submit" disabled={text.trim() === (name ?? "")}>Save name</button></div>
    </form>
  );
}

function Addresses({ endpoint: e }: { endpoint: aws.ResolverEndpoint }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [add, setAdd] = useState<aws.ResolverAddress[]>([emptyAddress()]);
  return (
    <>
      <Refusal error={error} onDismiss={clear} />
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>IP address</th><th>Subnet</th><th>Availability Zone</th><th>Network interface ID</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {e.interfaces.map((n) => {
              const s = t.subnets.find((x) => x.id === n.subnetId);
              return (
                <tr key={n.id}>
                  <td className="mono">{n.privateIp}</td><td><ResourceLink page="subnets" of={s} /></td><td>{s?.az}</td><td className="mono">{n.id}</td>
                  <td><button type="button" className="link" aria-label={`Remove ${n.privateIp}`} onClick={() => run((d) => aws.updateResolverEndpoint(d, e.id, { removeInterfaceIds: [n.id] }))}>Remove</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <form className="panel" onSubmit={(ev) => { ev.preventDefault(); run((d) => aws.updateResolverEndpoint(d, e.id, { add })); }}>
        <h2>Add IP addresses</h2>
        <AddressRows vpcId={e.vpcId} value={add} onChange={setAdd} least={1} />
        <div className="actions"><button className="cmd primary" type="submit">Save changes</button></div>
      </form>
      <p className="hint">An endpoint always keeps at least two. An address stays the same for as long as the endpoint has it.</p>
    </>
  );
}

// -- Rules

export function ResolverRulesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Resolver rules" }]} title="Resolver rules" type="Route 53 VPC Resolver rules: which names are looked up on other DNS servers" icon="i-dns"
      commands={<Cmd onClick={() => setCreating(true)}>Create rule</Cmd>}>
      <Equivalent cloud="aws" page="resolverrules" />
      {creating && <CreateRule onClose={() => setCreating(false)} />}
      <RuleTable rules={t.resolverRules} empty="No rules of your own yet. VPC Resolver answers every query itself: from private hosted zones, for instances' names, or from public DNS." />
      <p className="hint">When several rules cover a name, the one with the most specific domain counts. AWS has rules of its own besides, which aren't listed here: for private hosted zones, for instances' names, and "Internet Resolver" for everything else. Not simulated: delegation rules, looking up names by address, and sharing rules between accounts.</p>
    </BladeLayout>
  );
}

function RuleTable({ rules, empty }: { rules: aws.ResolverRule[]; empty: string }) {
  const { topology: t } = useAwsStore();
  if (!rules.length) return <Empty>{empty}</Empty>;
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Name</th><th>ID</th><th>Type</th><th>Domain name</th><th>Target IP addresses</th><th>Outbound endpoint</th><th>VPCs that use this rule</th></tr></thead>
        <tbody>
          {rules.map((r) => (
            <tr key={r.id}>
              <td>{r.name ?? "–"}</td>
              <td className="mono"><a href={awsHref("resolverrules", r.id)}>{r.id}</a></td>
              <td>{TYPE[r.type]}</td>
              <td className="mono">{r.domain}</td>
              <td className="mono">{targetText(r) || "–"}</td>
              <td><ThroughLink rule={r} /></td>
              <td>{aws.vpcNames(aws.vpcsOfRule(t, r)) || "None"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ThroughLink({ rule: r }: { rule: aws.ResolverRule }) {
  const { topology: t } = useAwsStore();
  if (!r.resolverEndpointId) return <>–</>;
  const e = t.resolverEndpoints.find((x) => x.id === r.resolverEndpointId);
  return e ? <ResourceLink page="resolverendpoints" of={e} /> : <><span className="mono">{r.resolverEndpointId}</span> (deleted)</>;
}

/** "10.0.0.53, 10.0.1.53:5353" as targets. What isn't an address or a port is left for the engine to refuse. */
const parseTargets = (text: string): aws.ResolverTarget[] => text.split(/[\s,]+/).filter(Boolean).map((x) => { const [ip, port] = x.split(":"); return { ip, ...(port === undefined ? {} : { port: Number(port || NaN) }) }; });

function TargetFields({ endpointId, onEndpoint, targets, onTargets }: { endpointId: string; onEndpoint: (id: string) => void; targets: string; onTargets: (s: string) => void }) {
  const { topology: t } = useAwsStore();
  const servers = t.instances.filter((i) => i.dnsServer);
  return (
    <>
      <label>Outbound endpoint<select value={endpointId} onChange={(e) => onEndpoint(e.target.value)} required>
        <option value="">Choose an endpoint</option>
        {t.resolverEndpoints.filter((e) => e.direction === "OUTBOUND").map((e) => <option key={e.id} value={e.id}>{aws.labelOf(e)}</option>)}
      </select></label>
      <label>Target IP addresses<textarea className="mono" rows={2} value={targets} onChange={(e) => onTargets(e.target.value)} placeholder="10.9.1.10" required /></label>
      {servers.length > 0 && <p className="hint">DNS servers here: {servers.map((i) => `${aws.nameOf(i) || i.id} ${i.networkInterface.privateIp} (${i.dnsServer!.domain})`).join(", ")}.</p>}
    </>
  );
}

function CreateRule({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const outbound = t.resolverEndpoints.filter((e) => e.direction === "OUTBOUND");
  const [name, setName] = useState("");
  const [type, setType] = useState<aws.ResolverRule["type"]>("FORWARD");
  const [domain, setDomain] = useState("");
  const [endpointId, setEndpoint] = useState(outbound[0]?.id ?? "");
  const [targets, setTargets] = useState("");
  const [vpcIds, setVpcs] = useState<string[]>([]);
  // The console makes the rule and its associations from one form. If AWS refuses one of them, nothing is made here.
  const create = (d: aws.AwsTopology): aws.Result => {
    const made = aws.createResolverRule(d, { name, domain, type, ...(type === "FORWARD" ? { resolverEndpointId: endpointId, targets: parseTargets(targets) } : {}) });
    if (made.error) return made;
    let next = made.topology;
    for (const v of vpcIds) { const r = aws.associateResolverRule(next, made.id!, v); if (r.error) return r; next = r.topology; }
    return { topology: next, id: made.id };
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run(create); if (id) window.location.hash = awsHref("resolverrules", String(id)); }}>
      <h2>Create rule</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Rule name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="on-premises" /></label>
        <label>Rule type<select value={type} onChange={(e) => setType(e.target.value as aws.ResolverRule["type"])}>
          <option value="FORWARD">Forward: ask other DNS servers</option>
          <option value="SYSTEM">System: VPC Resolver answers itself</option>
        </select></label>
        <label>Domain name<input className="mono" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="corp.example" required /></label>
        {type === "FORWARD" && <TargetFields endpointId={endpointId} onEndpoint={setEndpoint} targets={targets} onTargets={setTargets} />}
      </div>
      {type === "FORWARD" && !outbound.length && <p className="hint">A forward rule needs an outbound endpoint. <a href={awsHref("resolverendpoints")}>Create one first</a>.</p>}
      <fieldset className="aws-groups">
        <legend>VPCs that use this rule</legend>
        {t.vpcs.map((v) => <label key={v.id}><input type="checkbox" className="aws-check" checked={vpcIds.includes(v.id)} onChange={(e) => setVpcs(e.target.checked ? [...vpcIds, v.id] : vpcIds.filter((x) => x !== v.id))} /> {aws.labelOf(v)}</label>)}
      </fieldset>
      <p className="hint">The rule covers the domain and every name below it. {type === "FORWARD" ? <>Use a dot (.) for all names. Each target is an IPv4 address on a line of its own; add a port, such as 10.9.1.10:5353, if it isn't 53.</> : <>Use it for part of a domain that another rule forwards.</>} A rule does nothing until a VPC uses it.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create rule</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const RULE_TABS = [{ key: "details", label: "Details" }, { key: "vpcs", label: "VPCs" }];

export function ResolverRulePage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const r = t.resolverRules.find((x) => x.id === id);
  if (!r) return <AwsNotFound what="Resolver rule" page="resolverrules" list="Resolver rules" />;
  const same = t.resolverRules.filter((x) => x.id !== id && x.domain === r.domain && x.vpcIds.some((v) => r.vpcIds.includes(v)));
  return (
    <AwsBlade page="resolverrules" list="Resolver rules" resource={r} type="Resolver rule" icon="i-dns" tabs={RULE_TABS} tab={tab}
      actions={<DeleteButton label="Delete rule" back={awsHref("resolverrules")} run={run} action={(d) => aws.deleteResolverRule(d, id)} confirmText={`Delete ${aws.labelOf(r)}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && !r.vpcIds.length && <div className="banner">No VPC uses this rule yet, so it does nothing. <a href={awsHref("resolverrules", id, "vpcs")}>Associate a VPC</a></div>}
      {tab !== "tags" && same.length > 0 && <div className="banner warn">{same.map(aws.labelOf).join(", ")} {same.length > 1 ? "are" : "is"} for the same domain in the same VPC. AWS says the domain might not work then. Keep one of them.</div>}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["ID", <span className="mono">{r.id}</span>],
            ["Type", TYPE[r.type]],
            ["Domain name", <span className="mono">{r.domain}</span>],
            ["Outbound endpoint", <ThroughLink rule={r} />],
            ["Target IP addresses", <span className="mono">{targetText(r) || "–"}</span>],
            ["VPCs that use this rule", <a href={awsHref("resolverrules", id, "vpcs")}>{aws.vpcNames(aws.vpcsOfRule(t, r)) || "None"}</a>],
          ]} />
          <NameForm key={r.name} name={r.name} onSave={(name) => run((d) => aws.updateResolverRule(d, id, { name }))} />
          {r.type === "FORWARD" && <EditTargets key={`${r.resolverEndpointId} ${targetText(r)}`} rule={r} />}
          <p className="hint">{r.type === "FORWARD" ? "Its VPCs send queries for this domain, and for every name below it, to the target IP addresses. A private hosted zone or rule for a more specific domain goes first." : "VPC Resolver answers for this domain itself in the VPCs that use the rule, although a rule for a broader domain forwards it."} The type and the domain can't be changed: make another rule.</p>
        </>
      )}
      {tab === "vpcs" && <RuleVpcs rule={r} />}
    </AwsBlade>
  );
}

function EditTargets({ rule: r }: { rule: aws.ResolverRule }) {
  const { error, run, clear } = useAction();
  const [endpointId, setEndpoint] = useState(r.resolverEndpointId ?? "");
  const [targets, setTargets] = useState(r.targets.map((x) => (x.port === 53 ? x.ip : `${x.ip}:${x.port}`)).join("\n"));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.updateResolverRule(d, r.id, { resolverEndpointId: endpointId, targets: parseTargets(targets) })); }}>
      <h2>Edit forwarding</h2>
      <Refusal error={error} onDismiss={clear} />
      <div className="form-grid"><TargetFields endpointId={endpointId} onEndpoint={setEndpoint} targets={targets} onTargets={setTargets} /></div>
      <div className="actions"><button className="cmd primary" type="submit">Save changes</button></div>
    </form>
  );
}

function RuleVpcs({ rule: r }: { rule: aws.ResolverRule }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const free = t.vpcs.filter((v) => !r.vpcIds.includes(v.id));
  const [picked, setPicked] = useState("");
  const vpcId = free.some((v) => v.id === picked) ? picked : free[0]?.id ?? "";
  return (
    <>
      <Refusal error={error} onDismiss={clear} />
      {r.vpcIds.length > 0 && (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>VPC</th><th>DNS resolution</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {r.vpcIds.map((id) => {
                const v = t.vpcs.find((x) => x.id === id);
                return (
                  <tr key={id}>
                    <td>{v ? <ResourceLink page="vpcs" of={v} /> : <span className="mono">{id}</span>}</td>
                    <td>{!v ? "The VPC was deleted" : v.enableDnsSupport === false ? "Off, so nothing is looked up" : "On"}</td>
                    <td><button type="button" className="link" aria-label={`Disassociate ${v ? aws.labelOf(v) : id}`} onClick={() => run((d) => aws.disassociateResolverRule(d, r.id, id))}>Disassociate</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {free.length > 0 && (
        <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.associateResolverRule(d, r.id, vpcId)); }}>
          <h2>Associate VPC</h2>
          <label>VPC<select value={vpcId} onChange={(e) => setPicked(e.target.value)}>{free.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
          <div className="actions"><button className="cmd primary" type="submit">Associate</button></div>
        </form>
      )}
      <p className="hint">A VPC doesn't have to be connected to the outbound endpoint's VPC to use the rule: VPC Resolver passes the query on. It does need a connection to reach the address it gets back. Don't associate a rule that leads to an inbound endpoint with that endpoint's own VPC: the queries would go round in a loop.</p>
    </>
  );
}
