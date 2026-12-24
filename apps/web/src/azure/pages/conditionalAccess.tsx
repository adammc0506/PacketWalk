// Identity part 2d: Conditional Access policies, named locations and the What If tool, as
// Directory tabs. The rules (assignments ANDed, exclusions win, block wins, all applying policies
// must be satisfied, report-only not enforced) live in the engine's conditionalAccess.ts with
// their Learn citations.

import {
  ALL_RESOURCES, ALL_TRUSTED, CA_POLICY_READ, canReadCaPolicies, canReadNamedLocations, caReadDeniedMessage, NAMED_LOCATION_READ, ALL_USERS, ANY_LOCATION, CA_APPS, CA_CLIENT_APPS, CA_PLATFORMS, caAppName, caPoliciesOf, devicesOf, directoryOf, evaluateDevice,
  evaluateSignIn, GRANT_LABELS, locationTargetName, namedLocationsOf, newCaPolicy, signInLocations, signInPlatform, userTargetName,
  type CaClientApp, type CaPlatform, type CaPolicy, type CaPolicyState, type Directory, type GrantControl, type PolicyEvaluation, type SignIn, type SignInResult,
} from "@packetwalk/engine";
import { useEffect, useState, type ReactNode } from "react";
import { useStore } from "../store";
import { newId } from "../templates";
import { Cmd, Empty, failTitle } from "../ui";
import { CreatePanel } from "./create";

function useDirEdit() {
  const { tryUpdate } = useStore();
  const [errors, setErrors] = useState<string[]>([]);
  const edit = (fn: (d: Directory) => void) => setErrors(tryUpdate((x) => fn(x.directory!)));
  const banner = errors.length > 0 && (
    <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong> Nothing was changed.<ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>
  );
  return { edit, banner };
}

function StateBadge({ state }: { state: CaPolicyState }) {
  return <span className={`status ${state === "On" ? "good" : state === "Off" ? "bad" : "neutral"}`}>{state}</span>;
}

/** A list of targets with Remove buttons and an "Add" picker. */
function Targets({ label, items, options, name, onChange }: { label: string; items: string[]; options: string[]; name: (id: string) => string; onChange: (next: string[]) => void }) {
  const left = options.filter((o) => !items.includes(o));
  return (
    <div className="ca-targets">
      <div className="menu-group">{label}</div>
      <ul className="plain">
        {items.length === 0 && <li className="hint">None</li>}
        {items.map((i) => <li key={i}>{name(i)} <button type="button" className="link" aria-label={`Remove ${name(i)} from ${label}`} onClick={() => onChange(items.filter((x) => x !== i))}>Remove</button></li>)}
      </ul>
      {left.length > 0 && (
        <select value="" aria-label={`Add to ${label}`} onChange={(e) => { if (e.target.value) onChange([...items, e.target.value]); }}>
          <option value="">Add…</option>
          {left.map((o) => <option key={o} value={o}>{name(o)}</option>)}
        </select>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <div className="panel sub"><h4>{title}</h4>{children}</div>;
}

/**
 * Conditional Access isn't readable by the default user role (entraRoles.ts, Graph "List policies"):
 * without Security Reader, Global Reader, Security Administrator, Conditional Access Administrator or
 * Global Administrator the page shows the Graph error instead, and records `denied:<permission>`.
 */
function CaReadGate({ permission, children }: { permission: string; children: ReactNode }) {
  const { topology: t, user, markVisited } = useStore();
  const d = directoryOf(t);
  const ok = permission === NAMED_LOCATION_READ ? canReadNamedLocations(d, user?.id) : canReadCaPolicies(d, user?.id);
  useEffect(() => { if (!ok) markVisited(`denied:${permission}`); }, [ok, permission]); // eslint-disable-line react-hooks/exhaustive-deps
  if (ok) return <>{children}</>;
  return (
    <section className="panel" role="alert">
      <h3>You don't have access</h3>
      <p>{user?.displayName ?? "This account"} can't read {permission === NAMED_LOCATION_READ ? "named locations" : "Conditional Access policies"}. Unlike users and groups, Conditional Access isn't visible to the default user role.</p>
      <p className="mono">{caReadDeniedMessage(d, user?.id, permission)}</p>
      <p className="hint">Security Reader or Global Reader is enough to look; changing anything needs Conditional Access Administrator or Security Administrator. Switch account from the menu at the top right, or ask a Privileged Role Administrator for a role.</p>
    </section>
  );
}

// ---- Policies ----

export function CaPolicies() {
  return <CaReadGate permission={CA_POLICY_READ}><CaPoliciesInner /></CaReadGate>;
}

function CaPoliciesInner() {
  const { topology: t, tryUpdate } = useStore();
  const d = directoryOf(t);
  const policies = caPoliciesOf(d);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const { edit, banner } = useDirEdit();
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setAdding(true)}>+ New policy</Cmd></div>
      {adding && (
        <CreatePanel title="New Conditional Access policy" onClose={() => setAdding(false)} apply={() => tryUpdate((x) => {
          const dd = x.directory!;
          const id = newId("ca");
          dd.caPolicies = [...caPoliciesOf(dd), newCaPolicy(id, name.trim())];
          setOpen(id);
        })}>
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <p className="hint">The new policy starts in Report-only with no users or resources, granting access with "Require multifactor authentication". Add users and target resources, try it in What If, then turn it On.</p>
        </CreatePanel>
      )}
      {banner}
      {policies.length === 0 ? <Empty>No Conditional Access policies. Every sign-in only needs a password.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Policy name</th><th>State</th><th>Users</th><th>Target resources</th><th>Grant</th></tr></thead>
          <tbody>{policies.map((p) => (
            <tr key={p.id}>
              <td><button type="button" className="link" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? null : p.id)}>{p.name}</button></td>
              <td><StateBadge state={p.state} /></td>
              <td>{p.includeUsers.map((u) => userTargetName(d, u)).join(", ") || "—"}{p.excludeUsers.length > 0 && <span className="hint"> (excl. {p.excludeUsers.map((u) => userTargetName(d, u)).join(", ")})</span>}</td>
              <td>{p.includeApps.map(caAppName).join(", ") || "—"}</td>
              <td>{p.block ? "Block access" : p.controls.map((c) => GRANT_LABELS[c].replace(/^Require /, "")).join(p.operator === "OR" ? " or " : " and ")}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {open && policies.find((p) => p.id === open) && <PolicyEditor d={d} p={policies.find((p) => p.id === open)!} edit={edit} onDeleted={() => setOpen(null)} />}
      <p className="hint">Every condition you configure must match for a policy to apply, and an exclusion beats an inclusion. When several policies apply, all of them must be satisfied, and Block access wins. Report-only policies are evaluated and shown in What If, but never enforced.</p>
    </>
  );
}

function PolicyEditor({ d, p, edit, onDeleted }: { d: Directory; p: CaPolicy; edit: (fn: (d: Directory) => void) => void; onDeleted: () => void }) {
  const change = (fn: (x: CaPolicy) => void) => edit((dd) => { fn(dd.caPolicies!.find((y) => y.id === p.id)!); });
  const userOptions = [ALL_USERS, ...d.users.map((u) => u.id), ...d.groups.map((g) => g.id)];
  const appOptions = [ALL_RESOURCES, ...CA_APPS.map((a) => a.id)];
  const locs = namedLocationsOf(d);
  const locOptions = [ANY_LOCATION, ALL_TRUSTED, ...locs.map((l) => l.id)];
  const toggle = <T,>(list: T[], v: T, on: boolean) => (on ? [...list.filter((x) => x !== v), v] : list.filter((x) => x !== v));
  return (
    <section className="panel ca-editor" aria-label={`${p.name} settings`}>
      <div className="lab-head">
        <h3>{p.name}</h3>
        <button type="button" className="link" onClick={() => { if (confirm(`Delete policy ${p.name}?`)) { edit((dd) => { dd.caPolicies = caPoliciesOf(dd).filter((y) => y.id !== p.id); }); onDeleted(); } }}>Delete policy</button>
      </div>
      <label className="inline-label">Enable policy{" "}
        <select value={p.state} onChange={(e) => change((x) => { x.state = e.target.value as CaPolicyState; })}>
          <option>Report-only</option><option>On</option><option>Off</option>
        </select>
      </label>
      <Section title="Users">
        <div className="form-grid">
          <Targets label="Include" items={p.includeUsers} options={userOptions} name={(id) => userTargetName(d, id)} onChange={(v) => change((x) => { x.includeUsers = v; })} />
          <Targets label="Exclude" items={p.excludeUsers} options={userOptions.filter((o) => o !== ALL_USERS)} name={(id) => userTargetName(d, id)} onChange={(v) => change((x) => { x.excludeUsers = v; })} />
        </div>
      </Section>
      <Section title="Target resources">
        <div className="form-grid">
          <Targets label="Include" items={p.includeApps} options={appOptions} name={caAppName} onChange={(v) => change((x) => { x.includeApps = v; })} />
          <Targets label="Exclude" items={p.excludeApps} options={appOptions.filter((o) => o !== ALL_RESOURCES)} name={caAppName} onChange={(v) => change((x) => { x.excludeApps = v; })} />
        </div>
        <p className="hint">{CA_APPS.map((a) => `${a.name}: ${a.hint}`).join(". ")}.</p>
      </Section>
      <Section title="Network">
        <label className="inline-label"><input type="checkbox" checked={!!p.locations} onChange={(e) => change((x) => { x.locations = e.target.checked ? { include: [ANY_LOCATION], exclude: [] } : undefined; })} /> Configure</label>
        {p.locations && (
          <div className="form-grid">
            <Targets label="Include" items={p.locations.include} options={locOptions} name={(id) => locationTargetName(d, id)} onChange={(v) => change((x) => { x.locations = { ...x.locations!, include: v }; })} />
            <Targets label="Exclude" items={p.locations.exclude} options={locOptions.filter((o) => o !== ANY_LOCATION)} name={(id) => locationTargetName(d, id)} onChange={(v) => change((x) => { x.locations = { ...x.locations!, exclude: v }; })} />
          </div>
        )}
      </Section>
      <Section title="Device platforms">
        <label className="inline-label"><input type="checkbox" checked={!!p.platforms} onChange={(e) => change((x) => { x.platforms = e.target.checked ? { include: ["any"], exclude: [] } : undefined; })} /> Configure</label>
        {p.platforms && (
          <div className="form-grid">
            <fieldset className="plain"><legend>Include</legend>
              <label><input type="checkbox" checked={p.platforms.include.includes("any")} onChange={(e) => change((x) => { x.platforms = { ...x.platforms!, include: e.target.checked ? ["any"] : [] }; })} /> Any device</label>
              {CA_PLATFORMS.map((pl) => <label key={pl}><input type="checkbox" disabled={p.platforms!.include.includes("any")} checked={p.platforms!.include.includes(pl)} onChange={(e) => change((x) => { x.platforms = { ...x.platforms!, include: toggle(x.platforms!.include, pl, e.target.checked) }; })} /> {pl}</label>)}
            </fieldset>
            <fieldset className="plain"><legend>Exclude</legend>
              {CA_PLATFORMS.map((pl) => <label key={pl}><input type="checkbox" checked={p.platforms!.exclude.includes(pl)} onChange={(e) => change((x) => { x.platforms = { ...x.platforms!, exclude: toggle(x.platforms!.exclude, pl, e.target.checked) }; })} /> {pl}</label>)}
            </fieldset>
          </div>
        )}
      </Section>
      <Section title="Client apps">
        <label className="inline-label"><input type="checkbox" checked={!!p.clientApps} onChange={(e) => change((x) => { x.clientApps = e.target.checked ? [...CA_CLIENT_APPS] : undefined; })} /> Configure</label>
        {p.clientApps ? (
          <fieldset className="plain"><legend>Apply to</legend>
            {CA_CLIENT_APPS.map((c) => <label key={c}><input type="checkbox" checked={p.clientApps!.includes(c)} onChange={(e) => change((x) => { x.clientApps = toggle(x.clientApps!, c, e.target.checked); })} /> {c}{c.startsWith("Exchange") || c.startsWith("Other") ? " (legacy authentication)" : ""}</label>)}
          </fieldset>
        ) : <p className="hint">Not configured: applies to all client apps.</p>}
      </Section>
      <Section title="Grant">
        <fieldset className="plain">
          <label><input type="radio" name={`grant-${p.id}`} checked={p.block} onChange={() => change((x) => { x.block = true; })} /> Block access</label>
          <label><input type="radio" name={`grant-${p.id}`} checked={!p.block} onChange={() => change((x) => { x.block = false; })} /> Grant access</label>
        </fieldset>
        {!p.block && <>
          <fieldset className="plain">
            {(Object.keys(GRANT_LABELS) as GrantControl[]).map((c) => <label key={c}><input type="checkbox" checked={p.controls.includes(c)} onChange={(e) => change((x) => { x.controls = toggle(x.controls, c, e.target.checked); })} /> {GRANT_LABELS[c]}</label>)}
          </fieldset>
          <label className="inline-label">For multiple controls{" "}
            <select value={p.operator} onChange={(e) => change((x) => { x.operator = e.target.value as "AND" | "OR"; })}>
              <option value="AND">Require all the selected controls</option>
              <option value="OR">Require one of the selected controls</option>
            </select>
          </label>
        </>}
      </Section>
    </section>
  );
}

// ---- Named locations ----

export function NamedLocations() {
  return <CaReadGate permission={NAMED_LOCATION_READ}><NamedLocationsInner /></CaReadGate>;
}

function NamedLocationsInner() {
  const { topology: t, tryUpdate } = useStore();
  const d = directoryOf(t);
  const locs = namedLocationsOf(d);
  const [adding, setAdding] = useState<"ip" | "countries" | null>(null);
  const [name, setName] = useState("");
  const [values, setValues] = useState("");
  const [trusted, setTrusted] = useState(false);
  const { edit, banner } = useDirEdit();
  const split = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
  const change = (id: string, fn: (l: (typeof locs)[number]) => void) => edit((dd) => { fn(dd.namedLocations!.find((x) => x.id === id)!); });
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => { setAdding("ip"); setValues(""); }}>+ IP ranges location</Cmd><Cmd onClick={() => { setAdding("countries"); setValues(""); }}>+ Countries location</Cmd></div>
      {adding && (
        <CreatePanel title={adding === "ip" ? "New IP ranges location" : "New countries location"} onClose={() => setAdding(null)} apply={() => tryUpdate((x) => {
          const dd = x.directory!;
          const loc = adding === "ip"
            ? { id: newId("loc"), name: name.trim(), ipRanges: split(values), trusted }
            : { id: newId("loc"), name: name.trim(), countries: split(values).map((c) => c.toUpperCase()) };
          dd.namedLocations = [...namedLocationsOf(dd), loc];
        })}>
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          {adding === "ip" ? <>
            <label>IPv4 ranges (CIDR, one per line)<textarea className="mono" rows={3} value={values} onChange={(e) => setValues(e.target.value)} placeholder="203.0.113.0/24" /></label>
            <label className="inline-label ca-check"><input type="checkbox" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} /> Mark as trusted location</label>
          </> : <label>Countries/regions (two-letter codes)<input className="mono" value={values} onChange={(e) => setValues(e.target.value)} placeholder="GB, IE" /></label>}
        </CreatePanel>
      )}
      {banner}
      {locs.length === 0 ? <Empty>No named locations.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Name</th><th>Type</th><th>Ranges or countries</th><th>Trusted</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{locs.map((l) => (
            <tr key={l.id}>
              <td>{l.name}</td>
              <td>{l.ipRanges ? "IP ranges" : "Countries"}</td>
              <td><input className="mono" aria-label={`${l.name} ranges or countries`} key={(l.ipRanges ?? l.countries ?? []).join(", ")} defaultValue={(l.ipRanges ?? l.countries ?? []).join(", ")}
                onBlur={(e) => { const v = split(e.target.value); change(l.id, (x) => { if (x.ipRanges) x.ipRanges = v; else x.countries = v.map((c) => c.toUpperCase()); }); }} /></td>
              <td>{l.ipRanges ? <input type="checkbox" aria-label={`${l.name} trusted`} checked={!!l.trusted} onChange={(e) => change(l.id, (x) => { x.trusted = e.target.checked; })} /> : "—"}</td>
              <td><button type="button" className="link" onClick={() => {
                if (l.trusted) { alert("Locations marked as trusted can't be deleted without first removing the trusted designation."); return; }
                if (confirm(`Delete ${l.name}?`)) edit((dd) => { dd.namedLocations = namedLocationsOf(dd).filter((x) => x.id !== l.id); });
              }}>Delete</button></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <p className="hint">Only public IPv4 ranges with masks longer than /8 are accepted. Countries are matched from the sign-in IP. Trusted IP ranges count for "All trusted networks and locations".</p>
    </>
  );
}

// ---- What If ----

function Outcome({ r }: { r: SignInResult }) {
  const cls = r.outcome === "Blocked" ? "bad" : r.outcome === "Granted" ? "good" : "neutral";
  return <p><span className={`status ${cls}`}>{r.outcome}</span> {r.summary}</p>;
}

function resultText(e: PolicyEvaluation): string {
  if (e.result === "block") return "Block access";
  const controls = e.checks.map((c) => `${GRANT_LABELS[c.control]}: ${c.met ? "met" : "not met"} (${c.detail})`).join("; ");
  const head = e.result === "fail" ? "Not satisfied" : e.result === "mfa" ? "Satisfied after MFA" : "Satisfied";
  return `${head}. ${controls}`;
}

export function WhatIf() {
  return <CaReadGate permission={CA_POLICY_READ}><WhatIfInner /></CaReadGate>;
}

function WhatIfInner() {
  const { topology: t, markVisited } = useStore();
  const d = directoryOf(t);
  const devices = devicesOf(d);
  const [s, setS] = useState<SignIn>({ userId: d.users[1]?.id ?? d.users[0]?.id ?? "", appId: "azure-management", deviceId: devices[0]?.id, platform: "Windows", ip: "198.51.100.10", country: "GB", clientApp: "Browser" });
  const [result, setResult] = useState<SignInResult | null>(null);
  const set = (patch: Partial<SignIn>) => { setS({ ...s, ...patch }); setResult(null); };
  const dev = devices.find((x) => x.id === s.deviceId);
  const here = signInLocations(d, s);
  const run = () => {
    const r = evaluateSignIn(d, s);
    setResult(r);
    markVisited(`whatif:${s.userId}:${s.appId}:${r.outcome === "Blocked" ? "blocked" : "granted"}`);
  };
  const applying = result?.evaluations.filter((e) => e.applies) ?? [];
  const notApplying = result?.evaluations.filter((e) => !e.applies) ?? [];
  return (
    <>
      <section className="panel">
        <h3>Simulate a sign-in</h3>
        <div className="form-grid">
          <label>User<select value={s.userId} onChange={(e) => set({ userId: e.target.value })}>{d.users.map((u) => <option key={u.id} value={u.id}>{u.displayName}</option>)}</select></label>
          <label>Target resource<select value={s.appId} onChange={(e) => set({ appId: e.target.value })}>{CA_APPS.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
          <label>Device<select value={s.deviceId ?? ""} onChange={(e) => set({ deviceId: e.target.value || undefined })}>
            <option value="">Unregistered device</option>
            {devices.map((x) => <option key={x.id} value={x.id}>{x.displayName} ({evaluateDevice(d, x).state})</option>)}
          </select></label>
          <label>Device platform<select value={signInPlatform(d, s)} disabled={!!dev} onChange={(e) => set({ platform: e.target.value as CaPlatform })}>{CA_PLATFORMS.map((p) => <option key={p}>{p}</option>)}</select></label>
          <label>IP address<input className="mono" value={s.ip} onChange={(e) => set({ ip: e.target.value })} /></label>
          <label>Country (from the IP)<input className="mono" maxLength={2} value={s.country} onChange={(e) => set({ country: e.target.value.toUpperCase() })} /></label>
          <label>Client app<select value={s.clientApp} onChange={(e) => set({ clientApp: e.target.value as CaClientApp })}>{CA_CLIENT_APPS.map((c) => <option key={c}>{c}</option>)}</select></label>
        </div>
        <p className="hint">Named locations matched: {here.length ? here.map((l) => `${l.name}${l.trusted ? " (trusted)" : ""}`).join(", ") : "none"}.{dev ? ` ${dev.displayName} reports its own platform (${dev.platform}).` : ""}</p>
        <div className="actions"><button type="button" className="cmd primary" onClick={run}>What If</button></div>
      </section>
      {result && (
        <section className="panel" aria-live="polite">
          <h3>Result</h3>
          <Outcome r={result} />
          {result.error && <pre className="mono ca-error">{result.error}</pre>}
          <h4>Policies that will apply</h4>
          {applying.length === 0 ? <p className="hint">None.</p> : (
            <div className="grid-wrap"><table className="grid">
              <thead><tr><th>Policy</th><th>State</th><th>Grant controls</th></tr></thead>
              <tbody>{applying.map((e) => <tr key={e.policy.id}><td>{e.policy.name}</td><td><StateBadge state={e.policy.state} />{e.policy.state === "Report-only" && <span className="hint"> not enforced</span>}</td><td>{resultText(e)}</td></tr>)}</tbody>
            </table></div>
          )}
          <h4>Policies that will not apply</h4>
          {notApplying.length === 0 ? <p className="hint">None.</p> : (
            <div className="grid-wrap"><table className="grid">
              <thead><tr><th>Policy</th><th>State</th><th>Reason (first condition not satisfied)</th></tr></thead>
              <tbody>{notApplying.map((e) => <tr key={e.policy.id}><td>{e.policy.name}</td><td><StateBadge state={e.policy.state} /></td><td>{e.reason}</td></tr>)}</tbody>
            </table></div>
          )}
          <p className="hint">Policies that are Off aren't evaluated. MFA is assumed to be registered, so an MFA requirement means the user is prompted and passes.</p>
        </section>
      )}
    </>
  );
}
