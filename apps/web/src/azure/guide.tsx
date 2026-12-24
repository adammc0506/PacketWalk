import { lookupRoute, effectiveRoutes, effectiveSecurityRules, securityVerdict, parseNetworkText, QUICK_BUILD_SYNTAX, toBicep, toQuickBuild, toTerraform, validate } from "@packetwalk/engine";
import { useEffect, useRef, useState } from "react";
import { GALLERY, galleryById } from "./gallery";
import { nextLab } from "../shared/labCatalogue";
import { labById, progress } from "./labs";
import { href, QUICK_BUILD_START, useStore } from "./store";

function useLab() {
  const { labId } = useStore();
  return labById(labId);
}

export function useProgress() {
  const { topology: t, lastTest, visited } = useStore();
  return progress(useLab(), { t, lastTest, visited });
}

/** Labs (guided or challenge) or Sandbox (free building, saved separately). */
export function ModeSwitch() {
  const { mode, setMode } = useStore();
  return (
    <div className="segmented mode-switch" role="group" aria-label="Workspace">
      <button type="button" aria-pressed={mode === "lab"} onClick={() => setMode("lab")}>Labs</button>
      <button type="button" aria-pressed={mode === "sandbox"} onClick={() => setMode("sandbox")}>Sandbox</button>
    </div>
  );
}

/** The sandbox card on Home: where it started, and the gallery to start again from. */
export function SandboxCard() {
  const { sandboxStartId, startSandbox } = useStore();
  const { sandboxQuickText } = useStore();
  const start = sandboxStartId === QUICK_BUILD_START ? { title: FORMAT_TITLE[sandboxQuickText ? parseNetworkText(sandboxQuickText).format : "quick-build"] } : galleryById(sandboxStartId);
  return (
    <div className="panel challenge">
      <div className="lab-head"><h3>Sandbox</h3></div>
      <p>Build whatever you like: there's no lab guide and nothing to tick off. Your sandbox is saved in this browser separately from the labs, so starting a lab doesn't touch it.</p>
      <p className="hint">Started from <strong>{start.title}</strong>. "Reset sandbox" returns to that starting point.</p>
      <h4>Start a new sandbox from the gallery</h4>
      <div className="gallery" role="list">
        {GALLERY.map((g) => (
          <div key={g.id} role="listitem" className={g.id === sandboxStartId ? "gallery-item active" : "gallery-item"}>
            <strong>{g.title}</strong>
            <p className="hint">{g.description}</p>
            <button type="button" className="cmd" onClick={() => { if (confirm(`Start a new sandbox from "${g.title}"? This replaces your current sandbox network. Labs aren't affected.`)) startSandbox(g.id); }}>Start from this</button>
          </div>
        ))}
      </div>
      <QuickBuild />
    </div>
  );
}

const QUICK_EXAMPLE = `# Two peered VNets, a web server and a client
vnet hub 10.0.0.0/16
subnet hub/snet-mgmt 10.0.1.0/24
vm hub/snet-mgmt jump01 windows
vnet spoke1 10.1.0.0/16
subnet spoke1/snet-web 10.1.1.0/24 nsg nsg-web
vm spoke1/snet-web web01 linux listen tcp/80,tcp/443
nsg nsg-web
rule nsg-web allow-http 100 in allow tcp 10.0.0.0/16 * 80,443
peer hub spoke1`;

const FORMAT_LABEL = { "quick-build": "quick-build text", bicep: "Bicep", terraform: "Terraform" } as const;
const FORMAT_TITLE = { "quick-build": "quick-build text", bicep: "pasted Bicep", terraform: "pasted Terraform" } as const;

/** Type a network as quick-build text or paste Bicep or Terraform, and start the sandbox from it; or copy the sandbox out. */
function QuickBuild() {
  const { topology, mode, sandboxStartId, sandboxQuickText, startSandboxFromText } = useStore();
  const [text, setText] = useState(() => (sandboxStartId === QUICK_BUILD_START && sandboxQuickText) || QUICK_EXAMPLE);
  const [checked, setChecked] = useState<{ errors: string[]; warnings: string[]; notes: string[]; summary: string; format: string } | null>(null);
  const check = () => {
    const r = parseNetworkText(text);
    const issues = validate(r.topology);
    const t = r.topology;
    const count = (n: number, what: string) => (n ? [`${n} ${what}`] : []);
    const result = {
      format: FORMAT_LABEL[r.format],
      errors: [...r.errors.map((e) => `Line ${e.line}: ${e.message}`), ...issues.filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`)],
      warnings: issues.filter((i) => i.severity === "warning").map((i) => `${i.resource}: ${i.message}`),
      notes: r.notes,
      summary: [
        `${t.vnets.length} VNet(s)`, `${t.vnets.reduce((n, v) => n + v.subnets.length, 0)} subnet(s)`, `${t.vms.length} VM(s)`, `${t.peerings.length} peering link(s)`, `${t.nsgs.length} NSG(s)`, `${t.routeTables.length} route table(s)`,
        ...count(t.firewalls?.length ?? 0, "firewall(s)"), ...count(t.firewallPolicies?.length ?? 0, "firewall policy(ies)"), ...count(t.privateDnsZones?.length ?? 0, "private DNS zone(s)"),
        ...count(t.storageAccounts?.length ?? 0, "storage account(s)"), ...count(t.privateEndpoints?.length ?? 0, "private endpoint(s)"),
        ...count(t.loadBalancers?.length ?? 0, "load balancer(s)"), ...count(t.natGateways?.length ?? 0, "NAT gateway(s)"), ...count(t.frontDoors?.length ?? 0, "Front Door profile(s)"),
        ...count(t.appGateways?.length ?? 0, "application gateway(s)"), ...count(t.wafPolicies?.length ?? 0, "WAF policy(ies)"),
        ...count(t.dnsResolvers?.length ?? 0, "DNS private resolver(s)"), ...count(t.dnsForwardingRulesets?.length ?? 0, "forwarding ruleset(s)"),
        ...count(t.routeServers?.length ?? 0, "Route Server(s)"),
        ...count(t.vpnGateways?.length ?? 0, "VPN gateway(s)"), ...count(t.vpnConnections?.length ?? 0, "VPN connection(s)"),
        ...count(t.erCircuits?.length ?? 0, "ExpressRoute circuit(s)"), ...count(t.erGateways?.length ?? 0, "ExpressRoute gateway(s)"),
        ...count(t.erConnections?.length ?? 0, "ExpressRoute connection(s)"),
      ].join(", "),
    };
    setChecked(result);
    return result;
  };
  const build = () => {
    const r = check();
    if (r.errors.length) return;
    if (confirm(`Start a new sandbox from this ${r.format} (${r.summary})? This replaces your current sandbox network. Labs aren't affected.`)) startSandboxFromText(text);
  };
  const load = (s: string) => { setText(s); setChecked(null); };
  return (
    <section className="quick-build" aria-labelledby="qb-title">
      <h4 id="qb-title">Or build from text: quick-build, Bicep or Terraform</h4>
      <p className="hint">Type quick-build statements (one per line, or separated by ";"), or paste Bicep or Terraform (azurerm): a template from Export template, or a hand-written one in the same shape. IPs left out are allocated from .4 like Azure does. The result is checked like a deployment, so overlaps, reserved subnet names and bad rules are refused.</p>
      <details>
        <summary>Quick-build statements</summary>
        <table className="grid qb-syntax">
          <thead><tr><th>Statement</th><th>Example</th></tr></thead>
          <tbody>{QUICK_BUILD_SYNTAX.map((x) => <tr key={x.syntax}><td><code>{x.syntax}</code></td><td><code>{x.example}</code></td></tr>)}</tbody>
        </table>
      </details>
      <details>
        <summary>What Bicep and Terraform can be imported</summary>
        <p className="hint">Virtual networks and subnets (inline or as child resources), peerings, NSGs and security rules, route tables and routes, network interfaces with their VMs, firewall policies with rule collection groups, Azure Firewall, private DNS zones with A/CNAME records and links, storage accounts, blob private endpoints and DNS zone groups, and Standard load balancers (internal frontends, or public ones whose public IP gets a simulated address; NIC-based pools set on the network interfaces, probes, rules), NAT gateways, and application gateways (Standard_v2 or WAF_v2, Basic rules) with their WAF policies (custom match rules, managed rule overrides, exclusions), DNS private resolvers (inbound and outbound endpoints, subnet delegations) with forwarding rulesets, rules and VNet links, Route Servers with their BGP connections, and route-based VPN gateways with local network gateways and site-to-site (IPsec) connections (pre-shared keys need a default value). In Terraform, the matching azurerm resources plus subnet/NIC/pool association resources and inline <code>subnet</code> blocks. Bicep params with defaults and vars, Terraform variables with defaults and locals, and string interpolation of them are resolved; loops (<code>[for]</code>, <code>count</code>, <code>for_each</code>), dynamic blocks and modules aren't. Other resource types are listed and skipped. Listening ports and DNS server roles are guest settings, so set them on the VM afterwards.</p>
      </details>
      <label className="sr-only" htmlFor="qb-text">Quick-build text, Bicep or Terraform</label>
      <textarea id="qb-text" className="qb-text" spellCheck={false} rows={12} value={text} onChange={(e) => load(e.target.value)} />
      <div className="actions">
        <button type="button" className="cmd primary" onClick={build}>Build sandbox</button>
        <button type="button" className="cmd" onClick={check}>Check</button>
        {mode === "sandbox" && <button type="button" className="cmd" onClick={() => load(toQuickBuild(topology))}>Copy current sandbox as text</button>}
        {mode === "sandbox" && <button type="button" className="cmd" onClick={() => load(toBicep(topology))}>Copy current sandbox as Bicep</button>}
        {mode === "sandbox" && <button type="button" className="cmd" onClick={() => load(toTerraform(topology))}>Copy current sandbox as Terraform</button>}
      </div>
      {checked && (
        <div role="status" className="qb-result">
          {checked.errors.length ? (
            <div className="banner bad"><strong>Can't build this {checked.format}: {checked.errors.length} error(s)</strong><ul>{checked.errors.map((e, i) => <li key={i}>{e}</li>)}</ul></div>
          ) : (
            <p className="hint">Looks good ({checked.format}): {checked.summary}.</p>
          )}
          {checked.warnings.length > 0 && <div className="banner warn"><strong>Warnings</strong><ul>{checked.warnings.map((e, i) => <li key={i}>{e}</li>)}</ul></div>}
          {checked.notes.length > 0 && <div className="banner info"><strong>Not imported or filled in</strong><ul>{checked.notes.map((e, i) => <li key={i}>{e}</li>)}</ul></div>}
        </div>
      )}
    </section>
  );
}

/** Start a lab (asking first, since it replaces the lab network) and go to its guide on Home. The current lab just opens. */
export function useStartLab() {
  const { labId, startLab, setMode } = useStore();
  return (id: string) => {
    if (id === labId) setMode("lab");
    else {
      if (!confirm(`Start "${labById(id).title}"? This replaces your current lab network with this lab's starting point.`)) return;
      startLab(id);
    }
    window.location.hash = href();
  };
}

/** The lab card on Home: Challenge (goal only) or Guided (step list). */
export function LabCard() {
  const { guided, setGuided, labsDone } = useStore();
  const LAB = useLab();
  const p = useProgress();
  const start = useStartLab();
  const next = p.complete ? nextLab(LAB.id, labsDone) : undefined;
  return (
    <div className="panel challenge">
      <div className="lab-head">
        <h2>Lab: {LAB.title}</h2>
        <div className="segmented" role="group" aria-label="Lab mode">
          <button type="button" aria-pressed={!guided} onClick={() => setGuided(false)}>Challenge</button>
          <button type="button" aria-pressed={guided} onClick={() => setGuided(true)}>Guided</button>
        </div>
      </div>
      <p>{LAB.goal}</p>
      {p.complete && (
        <div className="banner ok">
          <strong>Lab complete.</strong> {LAB.doneText}
          {next && <p className="lab-next"><button type="button" className="cmd primary" onClick={() => start(next)}>Next: {labById(next).title}</button></p>}
        </div>
      )}
      {!guided && (
        <>
          <p className="hint">Hint: {LAB.hint}</p>
          <p className="hint">Stuck? Switch to Guided for a step-by-step walkthrough.</p>
          <a className="cmd primary" href={href("troubleshoot")}>Open Connection troubleshoot</a>
        </>
      )}
      {guided && (
        <>
          <div className="progress" aria-label={`${p.count} of ${LAB.steps.length} steps done`}>
            <div className="bar" style={{ width: `${(p.count / LAB.steps.length) * 100}%` }} />
          </div>
          <ol className="steps">
            {LAB.steps.map((s, i) => {
              const state = p.done[i] ? "done" : i === p.current ? "current" : "todo";
              return (
                <li key={s.id} className={state}>
                  <span className="mark" aria-hidden>{p.done[i] ? "✓" : i + 1}</span>
                  <div>
                    <strong>{s.title}</strong>
                    {state === "done" && <span className="sr-only"> (done)</span>}
                    {state === "current" && (
                      <>
                        <p>{s.todo}</p>
                        <p className="why"><strong>Why: </strong>{s.why}</p>
                        <a className="cmd primary" href={s.link}>{s.linkLabel}</a>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          <p className="hint">Steps tick themselves off when PacketWalk sees the change. "Reset lab" on this page starts again.</p>
        </>
      )}
    </div>
  );
}

/** A slim bar on every other page showing the current guided step. */
export function GuideBar({ onHome }: { onHome: boolean }) {
  const { guided, setGuided, mode, markLabDone } = useStore();
  const LAB = useLab();
  const p = useProgress();
  // This bar is on every page, so it's also what remembers a finished lab (guided or not).
  useEffect(() => { if (mode === "lab" && p.complete) markLabDone(LAB.id); }, [mode, p.complete, LAB.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // When a step ticks, keep its "why" on screen so the learner sees what the change achieved.
  const [justDone, setJustDone] = useState<number | null>(null);
  const prev = useRef(p.count);
  useEffect(() => {
    if (p.count > prev.current) setJustDone(p.done.lastIndexOf(true));
    prev.current = p.count;
  }, [p.count]);
  if (!guided || onHome) return null;
  const step = p.complete ? null : LAB.steps[p.current];
  const done = justDone !== null ? LAB.steps[justDone] : null;
  return (
    <>
    {done && (
      <div className="guide-done" role="status">
        <strong>✓ {done.title}.</strong> {done.why}
        <button type="button" className="link" onClick={() => setJustDone(null)} aria-label="Dismiss">Dismiss</button>
      </div>
    )}
    <div className="guidebar" role="region" aria-label="Lab guide">
      <span className="guide-count">{p.complete ? "Lab complete" : `Step ${p.current + 1} of ${LAB.steps.length}`}</span>
      {step ? (
        <span className="guide-text"><strong>{step.title}:</strong> {step.todo}</span>
      ) : (
        <span className="guide-text">{LAB.doneText} Well done.</span>
      )}
      <span className="guide-actions">
        {step && !window.location.hash.endsWith(step.link.replace(/^#/, "")) && <a href={step.link}>Go there</a>}
        <a href={href()}>Open guide</a>
        <button type="button" className="link" onClick={() => setGuided(false)}>Hide</button>
      </span>
    </div>
    </>
  );
}

/** A step's route question on a VM's Effective routes tab: pick the route an IP matches. */
export function RouteQuestion({ vmId, subnetId }: { vmId: string; subnetId: string }) {
  const { topology: t, guided, visited, markVisited } = useStore();
  const [picked, setPicked] = useState<string | null>(null);
  const LAB = useLab();
  const p = useProgress();
  const step = LAB.steps[p.current];
  const q = step?.routeQuestion;
  if (!guided || !q || q.vmId !== vmId || visited.includes(`answer:${step.id}`)) return null;
  const active = effectiveRoutes(t, subnetId).filter((r) => r.state === "Active");
  const right = lookupRoute(t, subnetId, q.ip);
  const key = (r: { prefix: string; nextHopType: string }) => `${r.prefix} → ${r.nextHopType}`;
  const hopLabel = (h: string) => (h === "VNetPeering" ? "VNet peering" : h === "VnetLocal" ? "Virtual network" : h);
  return (
    <div className="panel question" key={step.id}>
      <h3>Question: which route does {q.ip} ({q.target}) match?</h3>
      <div className="choices" role="radiogroup" aria-label="Routes">
        {active.map((r) => (
          <button key={key(r)} type="button" role="radio" aria-checked={picked === key(r)} className={picked === key(r) ? (key(r) === (right && key(right)) ? "choice right" : "choice wrong") : "choice"}
            onClick={() => { setPicked(key(r)); if (right && key(r) === key(right)) setTimeout(() => markVisited(`answer:${step.id}`), 900); }}>
            {r.prefix} → {hopLabel(r.nextHopType)}
          </button>
        ))}
      </div>
      {picked && right && picked !== key(right) && <p className="bad-text">Not that one. Check which prefixes actually contain {q.ip}, then pick the longest.</p>}
      {picked && right && picked === key(right) && <p className="good-text">Right: {right.prefix} is the longest prefix containing {q.ip}, and its next hop is {hopLabel(right.nextHopType)}{right.nextHopType === "None" ? ", so the traffic is dropped" : ""}.</p>}
    </div>
  );
}

/** A step's security question on a VM's Effective security rules tab: pick the rule that decides a flow. */
export function SecurityQuestion({ vmId }: { vmId: string }) {
  const { topology: t, guided, visited, markVisited } = useStore();
  const [picked, setPicked] = useState<string | null>(null);
  const LAB = useLab();
  const p = useProgress();
  const step = LAB.steps[p.current];
  const q = step?.securityQuestion;
  const vm = t.vms.find((v) => v.id === vmId);
  if (!guided || !q || !vm || q.vmId !== vmId || visited.includes(`answer:${step.id}`)) return null;
  const applied = effectiveSecurityRules(t, vm);
  const ordered = q.direction === "Inbound" ? applied : [...applied].reverse();
  const choices = ordered.flatMap((e) => e.rules.filter((r) => r.direction === q.direction).map((r) => ({ key: `${e.nsg.name}/${r.name}`, nsg: e.nsg.name, rule: r })));
  const verdict = securityVerdict(t, vm, { srcIp: q.srcIp, dstIp: q.dstIp, protocol: q.protocol, port: q.port }, q.direction);
  const right = verdict.decisive ? `${verdict.decisive.nsg.name}/${verdict.decisive.decision.rule.name}` : null;
  return (
    <div className="panel question" key={step.id}>
      <h3>Question: which rule decides {q.direction.toLowerCase()} {q.label}?</h3>
      <p className="hint">Listed in the order Azure reads them for {q.direction.toLowerCase()} traffic: {ordered.map((e) => e.nsg.name).join(", then ")}.</p>
      <div className="choices" role="radiogroup" aria-label="Security rules">
        {choices.map((c) => (
          <button key={c.key} type="button" role="radio" aria-checked={picked === c.key} className={picked === c.key ? (c.key === right ? "choice right" : "choice wrong") : "choice"}
            onClick={() => { setPicked(c.key); if (c.key === right) setTimeout(() => markVisited(`answer:${step.id}`), 900); }}>
            {c.nsg}: {c.rule.priority} {c.rule.name} ({c.rule.access})
          </button>
        ))}
      </div>
      {picked && picked !== right && <p className="bad-text">Not that one. Go down the first NSG by priority and stop at the first rule whose protocol, source, destination and port all match. If it allows, carry on into the next NSG.</p>}
      {picked && picked === right && verdict.decisive && <p className="good-text">Right: {verdict.decisive.decision.rule.name} (priority {verdict.decisive.decision.rule.priority}) in {verdict.decisive.nsg.name} is the first match, so the flow is {verdict.allowed ? "allowed" : "denied"}{verdict.allowed ? "" : " and no later rule is read"}.</p>}
    </div>
  );
}
