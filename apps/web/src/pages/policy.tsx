// Governance part 2: Azure Policy. "Policy" blade with Compliance, Assignments and Definitions, an
// "Assign policy" panel, a Policies panel for scope blades and a Tags panel for every resource blade.
// Rules (curated definitions, Modify then Deny then Audit, inheritance, notScopes, DoNotEnforce): policy.ts.

import {
  assignableScopes, assignmentCompliance, defaultGovernance, effectiveEffect, LAB_LOCATION, LOCATIONS, paramValue, policyAssignmentArmId,
  memberAssignments, policyAssignmentsOf, policyDefinitionById, POLICY_DEFINITIONS, resourceLocation, resourceTags, collection, scopeCompliance, scopeName,
  allScopes, type PolicyAssignment, type PolicyEffect, type ResourceKind, type Topology,
  placementOf, subscriptionName,
} from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { Blade, Cmd, failTitle, Status } from "../ui";
import { CreatePanel } from "./create";

const MENU = [{ key: "overview", label: "Compliance" }, { key: "assignments", label: "Assignments" }, { key: "definitions", label: "Definitions" }];
const gov = (x: Topology) => (x.governance ??= defaultGovernance());
const linkFor = (link?: [string, string]) => (link ? href(link[0], link[1]) : undefined);

export function PolicyPage({ tab = "overview", arg }: { tab?: string; arg?: string }) {
  const [assigning, setAssigning] = useState(false);
  return (
    <Blade crumbs={[{ label: "Policy" }]} title="Policy" type="Azure Policy (simulated)" icon="i-policy" menu={MENU} active={tab} base={["policy"]}
      commands={<Cmd onClick={() => setAssigning(true)}>+ Assign policy</Cmd>}>
      {assigning && <AssignPolicy onClose={() => setAssigning(false)} />}
      {tab === "overview" && (arg ? <AssignmentDetail id={decodeURIComponent(arg)} /> : <ComplianceOverview />)}
      {tab === "assignments" && <AssignmentList />}
      {tab === "definitions" && <DefinitionList onAssign={() => setAssigning(true)} />}
    </Blade>
  );
}

function ComplianceOverview() {
  const { topology: t } = useStore();
  const scopes = assignableScopes(t);
  const [scope, setScope] = useState(scopes[0].scope);
  const c = scopeCompliance(t, scope);
  const pct = c.total ? Math.round(((c.total - c.nonCompliant) / c.total) * 100) : 100;
  return <>
    <label className="inline-field">Scope <select value={scope} onChange={(e) => setScope(e.target.value)}>{scopes.map((s) => <option key={s.scope} value={s.scope}>{s.label}</option>)}</select></label>
    <div className="essentials"><dl>
      <div><dt>Overall resource compliance</dt><dd><strong>{pct}%</strong> ({c.total - c.nonCompliant} of {c.total})</dd></div>
      <div><dt>Non-compliant resources</dt><dd>{c.nonCompliant}</dd></div>
      <div><dt>Assignments that apply</dt><dd>{c.byAssignment.length}</dd></div>
    </dl></div>
    {c.byAssignment.length === 0 ? <p className="hint">No policy is assigned at, above or inside this scope. Use "Assign policy" to add one.</p> : (
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Assignment</th><th>Scope</th><th>Effect</th><th>Enforcement</th><th>Compliance</th><th>Non-compliant resources</th></tr></thead>
        <tbody>{c.byAssignment.map(({ assignment: a, nonCompliant, total }) => (
          <tr key={policyAssignmentArmId(a)}>
            <td><a href={href("policy", "overview", encodeURIComponent(policyAssignmentArmId(a)))}>{a.displayName}</a></td>
            <td>{scopeName(a.scope, t)}</td>
            <td>{effectLabel(a)}</td>
            <td>{a.enforcementMode === "DoNotEnforce" ? "Disabled (DoNotEnforce)" : "Enabled"}</td>
            <td><Status value={effectiveEffect(a) === "Disabled" ? "Disabled" : nonCompliant ? "Non-compliant" : "Compliant"} /></td>
            <td>{nonCompliant} of {total}</td>
          </tr>
        ))}</tbody>
      </table></div>
    )}
    <p className="hint">Compliance is evaluated straight away here; in Azure a new assignment takes a while to show results. Deny and Modify act on new creates and updates only: existing resources are marked non-compliant, not changed.</p>
  </>;
}

/** Effect column: an initiative has none of its own, so it lists its members' effects. */
function effectLabel(a: PolicyAssignment): string {
  return policyDefinitionById(a.definitionId)?.members ? `Initiative (${memberAssignments(a).map(effectiveEffect).join(", ")})` : effectiveEffect(a);
}

function AssignmentDetail({ id }: { id: string }) {
  const { topology: t, tryUpdate } = useStore();
  const [errors, setErrors] = useState<string[]>([]);
  const a = policyAssignmentsOf(t).find((x) => policyAssignmentArmId(x).toLowerCase() === id.toLowerCase());
  if (!a) return <p>This assignment doesn't exist (it may have been deleted). <a href={href("policy", "assignments")}>All assignments</a></p>;
  const d = policyDefinitionById(a.definitionId);
  const rows = assignmentCompliance(t, a);
  const save = (fn: (x: PolicyAssignment) => void) => setErrors(tryUpdate((x) => { const y = policyAssignmentsOf(x).find((z) => policyAssignmentArmId(z) === policyAssignmentArmId(a)); if (y) fn(y); }));
  const remove = () => { const e = tryUpdate((x) => { gov(x).policyAssignments = policyAssignmentsOf(x).filter((z) => policyAssignmentArmId(z) !== policyAssignmentArmId(a)); }); if (e.length) setErrors(e); else window.location.hash = href("policy", "assignments"); };
  return <>
    <h2 className="section-title">{a.displayName}</h2>
    {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
    <div className="essentials"><dl>
      <div><dt>Definition</dt><dd>{d?.displayName ?? a.definitionId} <span className="hint">({d?.policyType}{d?.members ? " initiative" : ""})</span></dd></div>
      {d?.members && <div><dt>Policies in the initiative</dt><dd>{memberAssignments(a).map((m) => `${m.referenceId}: ${policyDefinitionById(m.definitionId)?.displayName ?? m.definitionId} (${effectiveEffect(m)})`).join("; ")}</dd></div>}
      <div><dt>Scope</dt><dd>{scopeName(a.scope, t)}</dd></div>
      <div><dt>Excluded scopes</dt><dd>{(a.notScopes ?? []).filter(Boolean).map((n) => scopeName(n, t)).join(", ") || "None"}</dd></div>
      {!d?.members && <div><dt>Effect</dt><dd>{effectiveEffect(a)}</dd></div>}
      {d?.parameters.map((p) => <div key={p.key}><dt>{p.label}</dt><dd className="mono">{paramValue(a, p.key).map((v) => (v.startsWith("/") ? scopeName(v, t) : v)).join(", ") || "(empty)"}</dd></div>)}
      <div><dt>Assignment ID</dt><dd className="mono small">{policyAssignmentArmId(a)}</dd></div>
    </dl></div>
    <div className="commandbar">
      <button type="button" className="cmd" onClick={() => save((y) => { y.enforcementMode = y.enforcementMode === "DoNotEnforce" ? undefined : "DoNotEnforce"; })}>
        {a.enforcementMode === "DoNotEnforce" ? "Enforce (policy enforcement: Enabled)" : "Stop enforcing (DoNotEnforce)"}
      </button>
      {d && d.effects.length > 1 && (
        <label className="inline-field">Effect <select value={effectiveEffect(a)} onChange={(e) => save((y) => { y.parameters = { ...y.parameters, effect: e.target.value as PolicyEffect }; })}>
          {d.effects.map((x) => <option key={x}>{x}</option>)}
        </select></label>
      )}
      {d?.parameters.filter((p) => p.allowedValues).map((p) => (
        <label key={p.key} className="inline-field">{p.label} <select value={paramValue(a, p.key)[0] ?? ""} onChange={(e) => save((y) => { y.parameters = { ...y.parameters, [p.key]: e.target.value }; })}>
          {p.allowedValues!.map((x) => <option key={x}>{x}</option>)}
        </select></label>
      ))}
      <button type="button" className="cmd" onClick={remove}>Delete assignment</button>
    </div>
    <h3>Resource compliance</h3>
    {rows.length === 0 ? <p className="hint">{effectiveEffect(a) === "Disabled" ? "The effect is Disabled, so nothing is evaluated." : "No resources in scope (or, for 'Not allowed resource types', none that break it)."}</p> : (
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Resource</th><th>Type</th><th>State</th><th>Reason</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.resource.key}>
            <td>{linkFor(r.resource.link) ? <a href={linkFor(r.resource.link)}>{r.resource.name}</a> : r.resource.name}</td>
            <td className="small">{r.resource.type}</td>
            <td><Status value={r.state === "Compliant" ? "Healthy" : "Unhealthy"} /> {r.state}</td>
            <td className="small">{r.reason ?? ""}</td>
          </tr>
        ))}</tbody>
      </table></div>
    )}
  </>;
}

function AssignmentList() {
  const { topology: t } = useStore();
  const list = policyAssignmentsOf(t);
  if (!list.length) return <p className="hint">No policy assignments yet.</p>;
  return (
    <div className="grid-wrap"><table className="grid">
      <thead><tr><th>Name</th><th>Definition</th><th>Scope</th><th>Effect</th><th>Enforcement</th></tr></thead>
      <tbody>{list.map((a) => (
        <tr key={policyAssignmentArmId(a)}>
          <td><a href={href("policy", "overview", encodeURIComponent(policyAssignmentArmId(a)))}>{a.displayName}</a></td>
          <td>{policyDefinitionById(a.definitionId)?.displayName ?? a.definitionId}</td>
          <td>{scopeName(a.scope, t)}</td>
          <td>{effectLabel(a)}</td>
          <td>{a.enforcementMode === "DoNotEnforce" ? "DoNotEnforce" : "Default"}</td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

function DefinitionList({ onAssign }: { onAssign: () => void }) {
  return <>
    <p className="hint">A curated set of real definitions: Azure built-ins, and custom definitions from the Azure landing zones reference implementation. Writing your own isn't simulated yet.</p>
    <div className="grid-wrap"><table className="grid">
      <thead><tr><th>Name</th><th>Type</th><th>Category</th><th>Effects</th><th>Description</th></tr></thead>
      <tbody>{POLICY_DEFINITIONS.map((d) => (
        <tr key={d.id}>
          <td><strong>{d.displayName}</strong><div className="hint small mono">{d.id}</div></td>
          <td>{d.policyType === "BuiltIn" ? "Built-in" : "Custom"}</td>
          <td>{d.category}</td>
          <td>{d.members ? `Initiative: ${d.members.map((m) => policyDefinitionById(m.definitionId)?.displayName ?? m.definitionId).join("; ")}` : d.effects.join(", ")}</td>
          <td className="small">{d.description} <span className="hint">Source: {d.source}. Mode: {d.mode}.</span></td>
        </tr>
      ))}</tbody>
    </table></div>
    <button type="button" className="cmd" onClick={onAssign}>Assign one</button>
  </>;
}

function AssignPolicy({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const scopes = assignableScopes(t);
  const [defId, setDefId] = useState(POLICY_DEFINITIONS[0].id);
  const d = policyDefinitionById(defId)!;
  const [scope, setScope] = useState(scopes[scopes.length - 1].scope);
  const [name, setName] = useState("");
  const [effect, setEffect] = useState<PolicyEffect | "">("");
  const [enforce, setEnforce] = useState(true);
  const [exclude, setExclude] = useState("");
  const [params, setParams] = useState<Record<string, string>>({});
  const vnets = t.vnets.map((v) => allScopes(t).find((s) => s.kind === "vnets" && s.id === v.id)?.scope).filter(Boolean) as string[];
  const excludable = allScopes(t).filter((s) => s.scope.toLowerCase().startsWith(scope.toLowerCase()) && s.scope.toLowerCase() !== scope.toLowerCase());
  return (
    <CreatePanel title="Assign policy" submit="Review + create" onClose={onClose} apply={() => tryUpdate((x) => {
      const list = (v: string | undefined) => (v ?? "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
      const p: PolicyAssignment["parameters"] = {};
      for (const q of d.parameters) {
        const raw = params[q.key] ?? (q.defaultValue ?? []).join(", ");
        if (q.list) (p as Record<string, string[]>)[q.key] = list(raw);
        else (p as Record<string, string>)[q.key] = raw.trim();
      }
      if (effect) p.effect = effect;
      const display = name.trim() || d.displayName;
      const id = display.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "assignment";
      gov(x).policyAssignments = [...policyAssignmentsOf(x), { id, displayName: display, definitionId: d.id, scope, notScopes: exclude ? [exclude] : undefined, enforcementMode: enforce ? undefined : "DoNotEnforce", parameters: p }];
    })}>
      <label>Policy definition<select value={defId} onChange={(e) => { setDefId(e.target.value); setEffect(""); setParams({}); }}>
        {POLICY_DEFINITIONS.map((x) => <option key={x.id} value={x.id}>{x.displayName}{x.members ? " (landing zones initiative)" : x.policyType === "Custom" ? " (landing zones)" : ""}</option>)}
      </select></label>
      <label>Scope<select value={scope} onChange={(e) => { setScope(e.target.value); setExclude(""); }}>{scopes.map((s) => <option key={s.scope} value={s.scope}>{s.label}</option>)}</select></label>
      <label>Exclusion (optional)<select value={exclude} onChange={(e) => setExclude(e.target.value)}>
        <option value="">None</option>
        {excludable.map((s) => <option key={s.scope} value={s.scope}>{s.label}</option>)}
      </select></label>
      <label>Assignment name<input value={name} onChange={(e) => setName(e.target.value)} placeholder={d.displayName} maxLength={128} /></label>
      {d.effects.length > 1 && <label>Effect<select value={effect || d.defaultEffect} onChange={(e) => setEffect(e.target.value as PolicyEffect)}>{d.effects.map((x) => <option key={x}>{x}</option>)}</select></label>}
      {d.parameters.map((q) => (
        <label key={q.key}>{q.label}{q.list ? " (comma separated)" : ""}
          {q.allowedValues ? (
            <select value={params[q.key] ?? (q.defaultValue ?? [])[0] ?? ""} onChange={(e) => setParams({ ...params, [q.key]: e.target.value })}>
              {q.allowedValues.map((x) => <option key={x}>{x}</option>)}
            </select>
          ) : q.key === "listOfAllowedLocations" ? (
            <select multiple value={(params[q.key] ?? "").split(",").filter(Boolean)} onChange={(e) => setParams({ ...params, [q.key]: [...e.target.selectedOptions].map((o) => o.value).join(",") })}>
              {LOCATIONS.map((l) => <option key={l}>{l}</option>)}
            </select>
          ) : q.key === "allowedVnets" ? (
            <select multiple value={(params[q.key] ?? "").split(",").filter(Boolean)} onChange={(e) => setParams({ ...params, [q.key]: [...e.target.selectedOptions].map((o) => o.value).join(",") })}>
              {vnets.map((v) => <option key={v} value={v}>{v.split("/").pop()}</option>)}
            </select>
          ) : (
            <input className="mono" value={params[q.key] ?? (q.defaultValue ?? []).join(", ")} onChange={(e) => setParams({ ...params, [q.key]: e.target.value })}
              placeholder={q.key === "listOfResourceTypesNotAllowed" ? "Microsoft.Network/publicIPAddresses" : q.key === "tagName" ? "costCenter" : ""} />
          )}
        </label>
      ))}
      <label className="check"><input type="checkbox" checked={enforce} onChange={(e) => setEnforce(e.target.checked)} /> Policy enforcement (off = DoNotEnforce: compliance only)</label>
      <p className="hint">Assigning a policy needs Microsoft.Authorization/policyAssignments/write at the scope: Owner, User Access Administrator or Resource Policy Contributor have it, Contributor doesn't.</p>
    </CreatePanel>
  );
}

/** Policies that apply at a scope (for subscription, resource group and management group blades). */
export function ScopePolicies({ scope }: { scope: string }) {
  const { topology: t } = useStore();
  const c = scopeCompliance(t, scope);
  return <>
    <p>{c.byAssignment.length ? <>{c.byAssignment.length} assignment{c.byAssignment.length > 1 ? "s apply" : " applies"} here. {c.nonCompliant} of {c.total} resources are non-compliant.</> : "No policy applies here."} <a href={href("policy")}>Open Policy</a></p>
    {c.byAssignment.length > 0 && (
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Assignment</th><th>Assigned at</th><th>Effect</th><th>Non-compliant</th></tr></thead>
        <tbody>{c.byAssignment.map(({ assignment: a, nonCompliant, total }) => (
          <tr key={policyAssignmentArmId(a)}>
            <td><a href={href("policy", "overview", encodeURIComponent(policyAssignmentArmId(a)))}>{a.displayName}</a></td>
            <td>{scopeName(a.scope, t)}{a.scope.toLowerCase() === scope.toLowerCase() ? "" : " (inherited)"}</td>
            <td>{effectLabel(a)}</td>
            <td>{nonCompliant} of {total}</td>
          </tr>
        ))}</tbody>
      </table></div>
    )}
  </>;
}

/** Tags and region of a resource (every resource blade). */
export function TagsPanel({ kind, id }: { kind: ResourceKind; id: string }) {
  const { topology: t, tryUpdate } = useStore();
  const r = collection(t, kind).find((x) => x.id === id);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  if (!r) return null;
  const tags = resourceTags(r);
  const setTags = (next: Record<string, string>) => setErrors(tryUpdate((x) => {
    const o = collection(x, kind).find((y) => y.id === id) as { tags?: Record<string, string> } | undefined;
    if (o) o.tags = Object.keys(next).length ? next : undefined;
  }));
  return <>
    <p>
      Subscription: <a href={href("subscription", placementOf(r).subscriptionId, "overview")}>{subscriptionName(t, placementOf(r).subscriptionId)}</a>
      {" · "}Resource group: <a href={href("resourcegroup", encodeURIComponent(`${placementOf(r).subscriptionId}/${placementOf(r).resourceGroup}`), "overview")}>{placementOf(r).resourceGroup}</a>
    </p>
    <p>Region: <strong>{resourceLocation(kind, r)}</strong> <span className="hint">(a resource's region is set when it's created and can't change)</span></p>
    {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong> Nothing was changed.<ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
    {Object.keys(tags).length === 0 ? <p className="hint">No tags.</p> : (
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Name</th><th>Value</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{Object.entries(tags).map(([k, v]) => (
          <tr key={k}><td className="mono">{k}</td><td className="mono">{v}</td><td><button type="button" className="link" onClick={() => { const n = { ...tags }; delete n[k]; setTags(n); }}>Delete</button></td></tr>
        ))}</tbody>
      </table></div>
    )}
    <form className="inline-form" onSubmit={(e) => { e.preventDefault(); if (!name.trim()) return; setTags({ ...tags, [name.trim()]: value.trim() }); setName(""); setValue(""); }}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="costCenter" maxLength={512} /></label>
      <label>Value<input value={value} onChange={(e) => setValue(e.target.value)} placeholder="1234" maxLength={256} /></label>
      <button type="submit" className="cmd">Add tag</button>
    </form>
    <p className="hint">Changing tags updates the resource, so Azure Policy evaluates it again (a Require-a-tag Deny assignment can refuse removing a tag). Tags and the region are written into the <a href={href("export")}>exported</a> Bicep and Terraform; a pipeline deployment sets exactly the tags its template gives the resource.</p>
  </>;
}

export { LAB_LOCATION };
