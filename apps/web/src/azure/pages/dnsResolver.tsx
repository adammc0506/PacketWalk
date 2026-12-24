import { DNS_RESOLVER_DELEGATION, findSubnet, placementLike, forwardingRulesets, inboundEndpointIp, matchForwardingRule, outboundEndpointById, RESOLVER_LIMITS, resolveForVnet, resolverEndpointInSubnet, rulesetForVnet, type DnsForwardingRule, type DnsForwardingRuleset, type DnsResolver, type Topology } from "@packetwalk/engine";
import { useState, type ReactNode } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";
import { CreatePanel } from "./create";

// Learn: dns-private-resolver-overview, private-resolver-endpoints-rulesets (rules are cited in the
// engine's resolver.ts).

const RESOLVER_MENU = [
  { key: "overview", label: "Overview" },
  { key: "inbound", label: "Inbound endpoints", group: "Settings" },
  { key: "outbound", label: "Outbound endpoints", group: "Settings" },
  { key: "rulesets", label: "DNS forwarding rulesets", group: "Settings" },
];

const Banner = ({ errors }: { errors: string[] }) => errors.length ? <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div> : null;

/** Subnets of a VNet an endpoint could use: not already used by another endpoint. */
function freeSubnets(t: Topology, vnetId: string) {
  const vnet = t.vnets.find((v) => v.id === vnetId);
  return (vnet?.subnets ?? []).filter((s) => !resolverEndpointInSubnet(t, s.id));
}

/** Delegates the subnet to Microsoft.Network/dnsResolvers (what the portal does for a new endpoint subnet). */
function delegate(d: Topology, subnetId: string) {
  const s = findSubnet(d, subnetId)?.subnet;
  if (s && !(s.delegations ?? []).includes(DNS_RESOLVER_DELEGATION)) s.delegations = [DNS_RESOLVER_DELEGATION];
}

const rulesetsUsing = (t: Topology, r: DnsResolver) => forwardingRulesets(t).filter((rs) => rs.outboundEndpointIds.some((id) => r.outboundEndpoints.some((e) => e.id === id)));

export function DnsResolverPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const r = (t.dnsResolvers ?? []).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  if (!r) return <NotFound>DNS private resolver not found.</NotFound>;
  const vnet = t.vnets.find((v) => v.id === r.vnetId);
  const edit = (fn: (x: DnsResolver, d: Topology) => void) => setErrors(tryUpdate((d) => fn(d.dnsResolvers!.find((x) => x.id === id)!, d)));
  const sets = rulesetsUsing(t, r);
  const subnetName = (sid: string) => findSubnet(t, sid)?.subnet;

  return (
    <Blade crumbs={[{ label: "DNS private resolvers", to: href("dnsresolvers") }, { label: r.name }]} title={r.name} type="DNS private resolver" icon="i-dnspr" menu={RESOLVER_MENU} active={tab} base={["dnsresolvers", id]}
      commands={<DeleteCmd what={r.name} back={href("dnsresolvers")}
        blocker={() => sets.length ? `Rulesets ${sets.map((s) => s.name).join(", ")} use ${r.name}'s outbound endpoints. Delete the rulesets (and their virtual network links) first.` : null}
        onDelete={() => update((d) => { d.dnsResolvers = (d.dnsResolvers ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Virtual network", vnet ? <a href={href("vnets", vnet.id)}>{vnet.name}</a> : "—"],
            ["Inbound endpoints", r.inboundEndpoints.length ? r.inboundEndpoints.map((e) => `${e.name} (${inboundEndpointIp(t, e) ?? "?"})`).join(", ") : "None"],
            ["Outbound endpoints", r.outboundEndpoints.map((e) => e.name).join(", ") || "None"],
            ["DNS forwarding rulesets", sets.length ? <>{sets.map((s, i) => <span key={s.id}>{i > 0 && ", "}<a href={href("dnsrulesets", s.id)}>{s.name}</a></span>)}</> : "None"],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <p className="hint">A DNS private resolver answers DNS inside {vnet?.name ?? "its virtual network"} without DNS server VMs. Its <strong>inbound endpoint</strong> is an IP address that answers like Azure DNS (168.63.129.16) does from {vnet?.name ?? "the resolver's VNet"}: private DNS zones linked there resolve, so on-premises servers and other VNets can point at it. Its <strong>outbound endpoint</strong> sends queries out through <strong>DNS forwarding rulesets</strong>: a VNet linked to a ruleset (and using Azure-provided DNS) has names that match a rule forwarded to the rule's DNS servers, after its own linked private zones are checked. Each endpoint needs its own subnet, /28 to /24, delegated to {DNS_RESOLVER_DELEGATION}.</p>
        </>
      )}
      {tab === "inbound" && (
        <>
          <Banner errors={errors} />
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Subnet</th><th>IP address</th><th>Allocation</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{r.inboundEndpoints.map((e) => (
              <tr key={e.id}><td>{e.name}</td><td>{subnetName(e.subnetId)?.name ?? "(deleted)"} <span className="mono">{subnetName(e.subnetId)?.prefix}</span></td><td className="mono">{inboundEndpointIp(t, e)}</td><td>{e.privateIp ? "Static" : "Dynamic"}</td>
                <td className="row-actions"><button type="button" className="link" onClick={() => { if (confirm(`Delete inbound endpoint ${e.name}?`)) edit((x) => { x.inboundEndpoints = x.inboundEndpoints.filter((y) => y.id !== e.id); }); }}>Delete</button></td></tr>
            ))}</tbody>
          </table></div>
          {!r.inboundEndpoints.length && <p className="hint">No inbound endpoints.</p>}
          {r.inboundEndpoints.length < RESOLVER_LIMITS.inbound && <AddEndpoint t={t} r={r} kind="inbound" onAdd={(name, sid, ip, del) => edit((x, d) => { if (del) delegate(d, sid); x.inboundEndpoints.push({ id: newId("in"), name, subnetId: sid, ...(ip ? { privateIp: ip } : {}) }); })} />}
          <p className="hint">Dynamic allocation takes the subnet's fifth address (for example 10.10.0.4 in 10.10.0.0/28); a static address can't be one Azure reserves. Use the IP as a VNet's or NIC's DNS server, as a DNS server VM's forwarder, or from a VM's terminal with <span className="mono">nslookup &lt;name&gt; &lt;IP&gt;</span>. Queries to it are normal UDP 53 traffic, so NSGs on its subnet apply.</p>
        </>
      )}
      {tab === "outbound" && (
        <>
          <Banner errors={errors} />
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Subnet</th><th>Used by rulesets</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{r.outboundEndpoints.map((e) => {
              const using = forwardingRulesets(t).filter((rs) => rs.outboundEndpointIds.includes(e.id));
              return (
                <tr key={e.id}><td>{e.name}</td><td>{subnetName(e.subnetId)?.name ?? "(deleted)"} <span className="mono">{subnetName(e.subnetId)?.prefix}</span></td>
                  <td>{using.length ? using.map((s, i) => <span key={s.id}>{i > 0 && ", "}<a href={href("dnsrulesets", s.id)}>{s.name}</a></span>) : "None"}</td>
                  <td className="row-actions"><button type="button" className="link" onClick={() => {
                    if (using.length) { setErrors([`You can't delete an outbound endpoint unless you first delete the DNS forwarding ruleset and the virtual network links under it (${using.map((s) => s.name).join(", ")}).`]); return; }
                    if (confirm(`Delete outbound endpoint ${e.name}?`)) edit((x) => { x.outboundEndpoints = x.outboundEndpoints.filter((y) => y.id !== e.id); });
                  }}>Delete</button></td></tr>
              );
            })}</tbody>
          </table></div>
          {!r.outboundEndpoints.length && <p className="hint">No outbound endpoints. A forwarding ruleset needs one.</p>}
          {r.outboundEndpoints.length < RESOLVER_LIMITS.outbound && <AddEndpoint t={t} r={r} kind="outbound" onAdd={(name, sid, _ip, del) => edit((x, d) => { if (del) delegate(d, sid); x.outboundEndpoints.push({ id: newId("out"), name, subnetId: sid }); })} />}
          <p className="hint">An outbound endpoint has no IP address you use directly: forwarding rulesets send their queries out through it. Each can serve up to {RESOLVER_LIMITS.rulesetsPerOutbound} rulesets.</p>
        </>
      )}
      {tab === "rulesets" && (
        <>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Ruleset</th><th>Rules</th><th>Linked virtual networks</th></tr></thead>
            <tbody>{sets.map((s) => <tr key={s.id}><td><a href={href("dnsrulesets", s.id)}>{s.name}</a></td><td>{s.rules.length}</td><td>{s.vnetLinks.map((l) => t.vnets.find((v) => v.id === l.vnetId)?.name ?? "?").join(", ") || "None"}</td></tr>)}</tbody>
          </table></div>
          {!sets.length && <p className="hint">No rulesets use this resolver yet. Create one under <a href={href("dnsrulesets")}>DNS forwarding rulesets</a>.</p>}
        </>
      )}
    </Blade>
  );
}

function AddEndpoint({ t, r, kind, onAdd }: { t: Topology; r: DnsResolver; kind: "inbound" | "outbound"; onAdd: (name: string, subnetId: string, ip: string | undefined, delegateIt: boolean) => void }) {
  const subnets = freeSubnets(t, r.vnetId);
  const count = kind === "inbound" ? r.inboundEndpoints.length : r.outboundEndpoints.length;
  const [name, setName] = useState(`${kind === "inbound" ? "in" : "out"}-${String(count + 1).padStart(2, "0")}`);
  const [sid, setSid] = useState(subnets[0]?.id ?? "");
  const [stat, setStat] = useState(false);
  const [ip, setIp] = useState("");
  const [del, setDel] = useState(true);
  if (!subnets.length) return <p className="hint">Every subnet in the resolver's virtual network is already used by an endpoint. Add a /28 subnet on the virtual network's Subnets tab.</p>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onAdd(name.trim(), sid, stat ? ip.trim() : undefined, del); }}>
      <h3>Add {kind} endpoint</h3>
      <div className="form-grid">
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
        <label>Subnet<select value={sid} onChange={(e) => setSid(e.target.value)}>{subnets.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.prefix}){s.delegations?.includes(DNS_RESOLVER_DELEGATION) ? " - delegated" : ""}</option>)}</select></label>
        {kind === "inbound" && (
          <label>IP address assignment<select value={stat ? "static" : "dynamic"} onChange={(e) => setStat(e.target.value === "static")}><option value="dynamic">Dynamic</option><option value="static">Static</option></select></label>
        )}
        {kind === "inbound" && stat && <label>IP address<input className="mono" value={ip} placeholder="10.0.0.4" onChange={(e) => setIp(e.target.value)} required /></label>}
      </div>
      <label className="inline-check"><input type="checkbox" checked={del} onChange={(e) => setDel(e.target.checked)} /> Delegate the subnet to {DNS_RESOLVER_DELEGATION}</label>
      <div className="actions"><button className="cmd primary" type="submit">Add</button></div>
    </form>
  );
}

const RULESET_MENU = [
  { key: "overview", label: "Overview" },
  { key: "rules", label: "DNS forwarding rules", group: "Settings" },
  { key: "links", label: "Virtual network links", group: "Settings" },
];

/** "10.100.1.4:53, 10.100.1.5:53" */
const targets = (r: DnsForwardingRule) => r.targetDnsServers.map((x) => `${x.ipAddress}:${x.port ?? 53}`).join(", ");

/** Parses "10.0.0.4" / "10.0.0.4:53" lines. */
function parseTargets(text: string) {
  return text.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean).map((x) => {
    const [ip, port] = x.split(":");
    return port ? { ipAddress: ip, port: Number(port) } : { ipAddress: ip, port: 53 };
  });
}

export function DnsRulesetPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const rs = forwardingRulesets(t).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ index: number; rule: DnsForwardingRule } | null>(null);
  if (!rs) return <NotFound>DNS forwarding ruleset not found.</NotFound>;
  const edit = (fn: (x: DnsForwardingRuleset) => void) => { const errs = tryUpdate((d) => fn(d.dnsForwardingRulesets!.find((x) => x.id === id)!)); setErrors(errs); return errs; };
  const obs = rs.outboundEndpointIds.map((oid) => outboundEndpointById(t, oid)).filter((x): x is NonNullable<typeof x> => !!x);
  const warnings = (t: Topology): ReactNode => {
    const custom = rs.vnetLinks.filter((l) => t.vnets.find((v) => v.id === l.vnetId)?.dnsServers?.some((s) => s.trim()));
    return custom.length ? <p className="hint">{custom.map((l) => t.vnets.find((v) => v.id === l.vnetId)!.name).join(", ")} {custom.length > 1 ? "use" : "uses"} custom DNS servers, so {custom.length > 1 ? "their" : "its"} VMs don't use this ruleset.</p> : null;
  };

  return (
    <Blade crumbs={[{ label: "DNS forwarding rulesets", to: href("dnsrulesets") }, { label: rs.name }]} title={rs.name} type="DNS forwarding ruleset" icon="i-dnsfrs" menu={RULESET_MENU} active={tab} base={["dnsrulesets", id]}
      commands={<DeleteCmd what={rs.name} back={href("dnsrulesets")}
        blocker={() => rs.vnetLinks.length ? `${rs.name} still has virtual network links (${rs.vnetLinks.map((l) => l.name).join(", ")}). Delete the links first.` : null}
        onDelete={() => update((d) => { d.dnsForwardingRulesets = (d.dnsForwardingRulesets ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Outbound endpoints", obs.length ? <>{obs.map((o, i) => <span key={o.endpoint.id}>{i > 0 && ", "}<a href={href("dnsresolvers", o.resolver.id, "outbound")}>{o.resolver.name}/{o.endpoint.name}</a></span>)}</> : "None"],
            ["Rules", rs.rules.length],
            ["Virtual network links", rs.vnetLinks.length],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <p className="hint">For a linked virtual network that uses Azure-provided DNS, Azure checks its linked private DNS zones first, then this ruleset: a name ending in a rule's domain (the longest match wins; "." matches everything except domains reserved for Azure services, like windows.net) is forwarded from the outbound endpoint to the rule's DNS servers, first one first. No match means Azure DNS answers as usual.</p>
          {warnings(t)}
          <TestName t={t} rs={rs} />
        </>
      )}
      {tab === "rules" && (
        <>
          <Banner errors={errors} />
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Domain name</th><th>Destination IP:port</th><th>State</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{rs.rules.map((r, i) => (
              <tr key={r.name + i}><td>{r.name}</td><td className="mono">{r.domainName}</td><td className="mono">{targets(r)}</td>
                <td><button type="button" className="link" onClick={() => edit((x) => { x.rules[i].state = (r.state ?? "Enabled") === "Enabled" ? "Disabled" : undefined; })}>{r.state ?? "Enabled"}</button></td>
                <td className="row-actions">
                  <button type="button" className="link" onClick={() => setEditing({ index: i, rule: r })}>Edit</button>{" "}
                  <button type="button" className="link" onClick={() => { if (confirm(`Delete rule ${r.name}?`)) edit((x) => { x.rules.splice(i, 1); }); }}>Delete</button>
                </td></tr>
            ))}</tbody>
          </table></div>
          {!rs.rules.length && <p className="hint">No rules: nothing is forwarded.</p>}
          {editing ? <RuleForm key={editing.index} rule={editing.rule} onCancel={() => setEditing(null)} onSave={(rule) => { if (!edit((x) => { if (editing.index < 0) x.rules.push(rule); else x.rules[editing.index] = rule; }).length) setEditing(null); }} />
            : rs.rules.length < RESOLVER_LIMITS.rules && <div className="commandbar"><Cmd onClick={() => setEditing({ index: -1, rule: { name: `rule${rs.rules.length + 1}`, domainName: "", targetDnsServers: [] } })}>+ Add rule</Cmd></div>}
          <p className="hint">Domain names end with a dot (contoso.com.); "." alone is a wildcard. Up to {RESOLVER_LIMITS.targets} destinations per rule, tried in order when one doesn't respond. 168.63.129.16 can't be a destination. Don't point a rule at a resolver inbound endpoint in a virtual network this ruleset is linked to: that's a DNS loop.</p>
        </>
      )}
      {tab === "links" && (
        <>
          <Banner errors={errors} />
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Link name</th><th>Virtual network</th><th>VNet DNS servers</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{rs.vnetLinks.map((l) => {
              const v = t.vnets.find((x) => x.id === l.vnetId);
              return <tr key={l.name}><td>{l.name}</td><td>{v ? <a href={href("vnets", v.id, "dns")}>{v.name}</a> : "(deleted)"}</td><td>{v?.dnsServers?.length ? `Custom: ${v.dnsServers.join(", ")} (ruleset not used by its VMs)` : "Azure-provided"}</td>
                <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.vnetLinks = x.vnetLinks.filter((y) => y.name !== l.name); })}>Delete</button></td></tr>;
            })}</tbody>
          </table></div>
          {!rs.vnetLinks.length && <p className="hint">Not linked to any virtual network: the rules aren't used yet.</p>}
          <AddLink t={t} rs={rs} onAdd={(name, vnetId) => edit((x) => { x.vnetLinks.push({ name, vnetId }); })} />
          <p className="hint">A virtual network can be linked to one ruleset. Linked networks don't need to be peered with the resolver's network. Up to {RESOLVER_LIMITS.links} links.</p>
        </>
      )}
    </Blade>
  );
}

function RuleForm({ rule, onSave, onCancel }: { rule: DnsForwardingRule; onSave: (r: DnsForwardingRule) => void; onCancel: () => void }) {
  const [name, setName] = useState(rule.name);
  const [domain, setDomain] = useState(rule.domainName);
  const [dest, setDest] = useState(targets(rule).replace(/, /g, "\n"));
  const [enabled, setEnabled] = useState((rule.state ?? "Enabled") === "Enabled");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave({ name: name.trim(), domainName: domain.trim(), targetDnsServers: parseTargets(dest), ...(enabled ? {} : { state: "Disabled" as const }) }); }}>
      <h3>{rule.domainName ? `Edit rule ${rule.name}` : "Add rule"}</h3>
      <div className="form-grid">
        <label>Rule name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
        <label>Domain name<input className="mono" value={domain} placeholder="corp.contoso.com." onChange={(e) => setDomain(e.target.value)} required /></label>
        <label>Destination IP:port (one per line)<textarea className="mono" rows={3} value={dest} placeholder="10.100.1.4:53" onChange={(e) => setDest(e.target.value)} /></label>
      </div>
      <label className="inline-check"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enabled</label>
      <div className="actions"><button className="cmd primary" type="submit">Save</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function AddLink({ t, rs, onAdd }: { t: Topology; rs: DnsForwardingRuleset; onAdd: (name: string, vnetId: string) => void }) {
  const options = t.vnets.filter((v) => !rs.vnetLinks.some((l) => l.vnetId === v.id));
  const [vnetId, setVnetId] = useState(options[0]?.id ?? "");
  const [name, setName] = useState("");
  if (!options.length) return null;
  const v = t.vnets.find((x) => x.id === vnetId);
  const other = v ? rulesetForVnet(t, v.id) : undefined;
  return (
    <form className="actions" onSubmit={(e) => { e.preventDefault(); onAdd(name.trim() || `link-${v?.name.replace(/^vnet-/, "") ?? "vnet"}`, vnetId); setName(""); }}>
      <select aria-label="Virtual network to link" value={vnetId} onChange={(e) => setVnetId(e.target.value)}>{options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
      <input aria-label="Link name" placeholder={`link-${v?.name.replace(/^vnet-/, "") ?? ""}`} value={name} onChange={(e) => setName(e.target.value)} />
      <button type="submit" className="cmd">Add link</button>
      {other && <span className="hint">{v!.name} is already linked to {other.ruleset.name}.</span>}
    </form>
  );
}

/** "What happens to this name?" for one of the linked VNets. */
function TestName({ t, rs }: { t: Topology; rs: DnsForwardingRuleset }) {
  const [vnetId, setVnetId] = useState(rs.vnetLinks[0]?.vnetId ?? "");
  const [name, setName] = useState("");
  const [asked, setAsked] = useState("");
  if (!rs.vnetLinks.length) return null;
  const rule = asked ? matchForwardingRule(rs, asked) : undefined;
  const ans = asked && vnetId ? resolveForVnet(t, vnetId, asked) : undefined;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); setAsked(name.trim()); }}>
      <h3>Test a name</h3>
      <div className="form-grid">
        <label>From virtual network<select value={vnetId} onChange={(e) => setVnetId(e.target.value)}>{rs.vnetLinks.map((l) => <option key={l.name} value={l.vnetId}>{t.vnets.find((v) => v.id === l.vnetId)?.name ?? "?"}</option>)}</select></label>
        <label>Name<input className="mono" value={name} placeholder="srv.corp.contoso.com" onChange={(e) => setName(e.target.value)} /></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Resolve</button></div>
      {ans && (
        <div className={`banner ${ans.ok ? "ok" : "bad"}`} role="status">
          <strong>{ans.ok ? `${ans.name} → ${ans.addresses.join(", ")}` : `${ans.name}: no answer`}</strong>
          <p>{rule ? `Matches rule ${rule.name} (${rule.domainName}).` : "No rule in this ruleset matches."}</p>
          <ul>{ans.path.map((p, i) => <li key={i}>{p}</li>)}{!ans.ok && ans.reason && <li>{ans.reason}</li>}{ans.ok && ans.note && <li>{ans.note}</li>}</ul>
        </div>
      )}
    </form>
  );
}

export function CreateDnsResolver({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const taken = new Set((t.dnsResolvers ?? []).map((r) => r.vnetId));
  const vnets = t.vnets.filter((v) => !taken.has(v.id));
  const [name, setName] = useState(`dnspr-${(t.dnsResolvers?.length ?? 0) + 1}`);
  const [vnetId, setVnetId] = useState(vnets[0]?.id ?? "");
  const subnets = freeSubnets(t, vnetId);
  const [inSid, setInSid] = useState("");
  const [outSid, setOutSid] = useState("");
  return (
    <CreatePanel title="Create DNS private resolver" onClose={onClose} apply={() => {
      if (!vnetId) return ["Pick a virtual network (one resolver per virtual network)."];
      if (inSid && inSid === outSid) return ["Multiple DNS resolver endpoints can't share a subnet: pick two different subnets."];
      return tryUpdate((d) => {
        const r: DnsResolver = { id: newId("dnspr"), name: name.trim(), ...placementLike(d.vnets.find((v) => v.id === vnetId)), vnetId, inboundEndpoints: [], outboundEndpoints: [] };
        if (inSid) { delegate(d, inSid); r.inboundEndpoints.push({ id: newId("in"), name: "in-01", subnetId: inSid }); }
        if (outSid) { delegate(d, outSid); r.outboundEndpoints.push({ id: newId("out"), name: "out-01", subnetId: outSid }); }
        (d.dnsResolvers ??= []).push(r);
      });
    }}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Virtual network<select value={vnetId} onChange={(e) => { setVnetId(e.target.value); setInSid(""); setOutSid(""); }}>{vnets.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
      <label>Inbound endpoint subnet<select value={inSid} onChange={(e) => setInSid(e.target.value)}><option value="">None for now</option>{subnets.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.prefix})</option>)}</select></label>
      <label>Outbound endpoint subnet<select value={outSid} onChange={(e) => setOutSid(e.target.value)}><option value="">None for now</option>{subnets.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.prefix})</option>)}</select></label>
      <p className="hint">Each endpoint takes a whole subnet (/28 to /24) with nothing else in it; picking one here delegates it to {DNS_RESOLVER_DELEGATION}. The inbound endpoint gets the subnet's fifth address (dynamic). The resolver goes in its virtual network's subscription, resource group and region. {vnets.length < t.vnets.length ? "Virtual networks that already have a resolver aren't listed." : ""}</p>
    </CreatePanel>
  );
}

export function CreateDnsRuleset({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const obs = (t.dnsResolvers ?? []).flatMap((r) => r.outboundEndpoints.map((e) => ({ r, e })));
  const [name, setName] = useState(`frs-${(t.dnsForwardingRulesets?.length ?? 0) + 1}`);
  const [ob, setOb] = useState(obs[0]?.e.id ?? "");
  return (
    <CreatePanel title="Create DNS forwarding ruleset" onClose={onClose} apply={() => tryUpdate((d) => {
      (d.dnsForwardingRulesets ??= []).push({ id: newId("frs"), name: name.trim(), ...placementLike(obs.find((x) => x.e.id === ob)?.r), outboundEndpointIds: ob ? [ob] : [], rules: [], vnetLinks: [] });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Outbound endpoint<select value={ob} onChange={(e) => setOb(e.target.value)}>{obs.map(({ r, e }) => <option key={e.id} value={e.id}>{r.name} / {e.name}</option>)}</select></label>
      {!obs.length && <p className="hint">No resolver has an outbound endpoint yet. Create a DNS private resolver with an outbound endpoint first.</p>}
      <p className="hint">Add rules and virtual network links after creating it. The ruleset goes in its resolver's subscription, resource group and region.</p>
    </CreatePanel>
  );
}
