// Identity part 2c: Devices and Intune-style compliance policies, as Directory tabs.
// The rules (join types per OS, policy targeting, grace periods, most-severe status, the
// tenant-wide "no policy" setting) live in the engine's devices.ts with their Learn citations.

import {
  ALL_DEVICES, ALL_USERS, DEVICE_PLATFORMS, devicesOf, compliancePoliciesOf, directoryOf, emptyDeviceState, evaluateDevice, JOIN_TYPES, noPolicyMarkingOf,
  principalName, SETTING_LABELS, type ComplianceSettingKey, type ComplianceState, type Device, type DevicePlatform, type DeviceState, type Directory,
  type DeviceJoinType, type NoPolicyMarking,
} from "@packetwalk/engine";
import { useState } from "react";
import { useStore } from "../store";
import { newId } from "../templates";
import { Cmd, Empty, failTitle } from "../ui";
import { CreatePanel } from "./create";

export function ComplianceBadge({ state }: { state: ComplianceState }) {
  const cls = state === "Compliant" ? "good" : state === "Not compliant" ? "bad" : "neutral";
  return <span className={`status ${cls}`}>{state}</span>;
}

/** Which reported-state switches matter on each platform. */
const STATE_FIELDS: Record<DevicePlatform, [keyof DeviceState, string][]> = {
  Windows: [["encrypted", "BitLocker on"], ["secureBoot", "Secure Boot on"], ["firewallOn", "Firewall on"], ["antivirusOn", "Antivirus on and up to date"], ["passwordSet", "Password set"]],
  macOS: [["encrypted", "FileVault on"], ["firewallOn", "Firewall on"], ["passwordSet", "Password set"]],
  iOS: [["passwordSet", "Passcode set"], ["jailbroken", "Jailbroken"]],
  Android: [["encrypted", "Storage encrypted"], ["passwordSet", "Password set"], ["jailbroken", "Rooted"]],
};

const SAMPLE_VERSION: Record<DevicePlatform, string> = { Windows: "10.0.26100", macOS: "15.2", iOS: "18.1", Android: "15" };

function useDirEdit() {
  const { tryUpdate } = useStore();
  const [errors, setErrors] = useState<string[]>([]);
  const edit = (fn: (d: Directory) => void) => setErrors(tryUpdate((x) => fn(x.directory!)));
  const banner = errors.length > 0 && (
    <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong> Nothing was changed.<ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>
  );
  return { edit, banner };
}

export function Devices() {
  const { topology: t, tryUpdate } = useStore();
  const d = directoryOf(t);
  const devices = devicesOf(d);
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [platform, setPlatform] = useState<DevicePlatform>("Windows");
  const [owner, setOwner] = useState(d.users[0]?.id ?? "");
  const [join, setJoin] = useState<DeviceJoinType>("Microsoft Entra registered");
  const { edit, banner } = useDirEdit();
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setAdding(true)}>+ Add device</Cmd></div>
      {adding && (
        <CreatePanel title="Register a device" submit="Add" onClose={() => setAdding(false)} apply={() => tryUpdate((x) => {
          const dd = x.directory!;
          dd.devices = [...devicesOf(dd), { id: newId("dev"), displayName: name.trim(), platform, osVersion: SAMPLE_VERSION[platform], ownerId: owner || undefined, joinType: join, managed: true, state: { ...emptyDeviceState(), passwordSet: true } }];
        })}>
          <label>Device name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <label>Operating system<select value={platform} onChange={(e) => setPlatform(e.target.value as DevicePlatform)}>{DEVICE_PLATFORMS.map((p) => <option key={p}>{p}</option>)}</select></label>
          <label>Join type<select value={join} onChange={(e) => setJoin(e.target.value as DeviceJoinType)}>{JOIN_TYPES.map((j) => <option key={j}>{j}</option>)}</select></label>
          <label>Primary user<select value={owner} onChange={(e) => setOwner(e.target.value)}><option value="">None (shared device)</option>{d.users.map((u) => <option key={u.id} value={u.id}>{u.displayName}</option>)}</select></label>
          <p className="hint">The device is enrolled in Intune with only a password set; switch on encryption, firewall and so on afterwards to see how compliance changes. iOS and Android can only be Microsoft Entra registered; hybrid join is for domain-joined Windows.</p>
        </CreatePanel>
      )}
      {banner}
      {devices.length === 0 && <Empty>No devices.</Empty>}
      {devices.length > 0 && (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Name</th><th>OS</th><th>Version</th><th>Join type</th><th>Primary user</th><th>MDM</th><th>Compliance</th></tr></thead>
          <tbody>
            {devices.map((dev) => (
              <tr key={dev.id}>
                <td><button type="button" className="link" aria-expanded={open === dev.id} onClick={() => setOpen(open === dev.id ? null : dev.id)}>{dev.displayName}</button></td>
                <td>{dev.platform}</td>
                <td className="mono">{dev.osVersion}</td>
                <td>{dev.joinType}</td>
                <td>{dev.ownerId ? principalName(d, dev.ownerId) : "—"}</td>
                <td>{dev.managed ? "Microsoft Intune" : "None"}</td>
                <td><ComplianceBadge state={evaluateDevice(d, dev).state} /></td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {open && devices.find((x) => x.id === open) && <DeviceDetail d={d} dev={devices.find((x) => x.id === open)!} edit={edit} onDeleted={() => setOpen(null)} />}
      <p className="hint">Select a device to change what it reports and see why it is or isn't compliant. Conditional Access (Require device to be marked as compliant) uses this compliance state; try it on the What If tab.</p>
    </>
  );
}

function DeviceDetail({ d, dev, edit, onDeleted }: { d: Directory; dev: Device; edit: (fn: (d: Directory) => void) => void; onDeleted: () => void }) {
  const result = evaluateDevice(d, dev);
  const change = (fn: (x: Device) => void) => edit((dd) => { const x = dd.devices!.find((y) => y.id === dev.id)!; fn(x); });
  return (
    <section className="panel" aria-label={`${dev.displayName} details`}>
      <div className="lab-head">
        <h3>{dev.displayName}</h3>
        <button type="button" className="link" onClick={() => { if (confirm(`Delete ${dev.displayName}?`)) { edit((dd) => { dd.devices = dd.devices!.filter((y) => y.id !== dev.id); dd.groups.forEach((g) => { g.members = g.members.filter((m) => m !== dev.id); }); }); onDeleted(); } }}>Delete device</button>
      </div>
      <p><ComplianceBadge state={result.state} /> {result.reason}</p>
      {result.policies.length > 0 && (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Policy</th><th>Status</th><th>Failing settings</th></tr></thead>
          <tbody>{result.policies.map((r) => (
            <tr key={r.policy.id}><td>{r.policy.name}</td><td>{r.status === "InGracePeriod" ? "In grace period" : r.status === "NonCompliant" ? "Not compliant" : "Compliant"}</td><td>{r.failures.join("; ") || "—"}</td></tr>
          ))}</tbody>
        </table></div>
      )}
      <div className="form-grid">
        <label>Operating system<select value={dev.platform} onChange={(e) => change((x) => { x.platform = e.target.value as DevicePlatform; x.osVersion = SAMPLE_VERSION[x.platform]; })}>{DEVICE_PLATFORMS.map((p) => <option key={p}>{p}</option>)}</select></label>
        <label>OS version<input className="mono" key={dev.osVersion} defaultValue={dev.osVersion} onBlur={(e) => { if (e.target.value !== dev.osVersion) change((x) => { x.osVersion = e.target.value.trim(); }); }} /></label>
        <label>Join type<select value={dev.joinType} onChange={(e) => change((x) => { x.joinType = e.target.value as DeviceJoinType; })}>{JOIN_TYPES.map((j) => <option key={j}>{j}</option>)}</select></label>
        <label>Primary user<select value={dev.ownerId ?? ""} onChange={(e) => change((x) => { x.ownerId = e.target.value || undefined; })}><option value="">None (shared device)</option>{d.users.map((u) => <option key={u.id} value={u.id}>{u.displayName}</option>)}</select></label>
        <label>Days since it first failed a policy<input type="number" min={0} key={dev.daysNoncompliant ?? 0} defaultValue={dev.daysNoncompliant ?? 0} onBlur={(e) => { const n = Number(e.target.value); if (n !== (dev.daysNoncompliant ?? 0)) change((x) => { x.daysNoncompliant = n; }); }} /></label>
      </div>
      <fieldset className="plain device-state">
        <legend>Reported by the device</legend>
        <label><input type="checkbox" checked={dev.managed} onChange={(e) => change((x) => { x.managed = e.target.checked; })} /> Enrolled in Intune (managed)</label>
        {STATE_FIELDS[dev.platform].map(([k, label]) => (
          <label key={k}><input type="checkbox" checked={dev.state[k]} onChange={(e) => change((x) => { x.state = { ...x.state, [k]: e.target.checked }; })} /> {label}</label>
        ))}
      </fieldset>
    </section>
  );
}

export function CompliancePolicies() {
  const { topology: t, tryUpdate } = useStore();
  const d = directoryOf(t);
  const policies = compliancePoliciesOf(d);
  const devices = devicesOf(d);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [platform, setPlatform] = useState<DevicePlatform>("Windows");
  const { edit, banner } = useDirEdit();
  const targetName = (id: string) => (id === ALL_USERS ? "All users" : id === ALL_DEVICES ? "All devices" : principalName(d, id));
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setAdding(true)}>+ Create policy</Cmd></div>
      {adding && (
        <CreatePanel title="Create a compliance policy" onClose={() => setAdding(false)} apply={() => tryUpdate((x) => {
          const dd = x.directory!;
          dd.compliancePolicies = [...compliancePoliciesOf(dd), { id: newId("cp"), name: name.trim(), platform, assignments: [ALL_USERS], settings: {}, graceDays: 0 }];
        })}>
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <label>Platform<select value={platform} onChange={(e) => setPlatform(e.target.value as DevicePlatform)}>{DEVICE_PLATFORMS.map((p) => <option key={p}>{p}</option>)}</select></label>
          <p className="hint">The new policy is assigned to All users, with every setting Not configured (not evaluated) and "Mark device noncompliant" immediately.</p>
        </CreatePanel>
      )}
      {banner}
      <section className="panel">
        <h3>Compliance policy settings (tenant-wide)</h3>
        <label className="inline-label">Mark devices with no compliance policy assigned as{" "}
          <select value={noPolicyMarkingOf(d)} onChange={(e) => edit((dd) => { dd.noPolicyMarkedAs = e.target.value as NoPolicyMarking; })}>
            <option>Compliant</option><option>Not compliant</option>
          </select>
        </label>
        <p className="hint">Intune's default is Compliant. Microsoft recommends Not compliant, so a device nobody wrote a policy for can't pass a "require compliant device" check.</p>
      </section>
      {policies.length === 0 && <Empty>No compliance policies.</Empty>}
      {policies.map((p) => {
        const change = (fn: (x: typeof p) => void) => edit((dd) => { dd.compliancePolicies = compliancePoliciesOf(dd); fn(dd.compliancePolicies.find((y) => y.id === p.id)!); });
        const labels = SETTING_LABELS[p.platform];
        const evaluated = devices.map((dev) => ({ dev, r: evaluateDevice(d, dev).policies.find((x) => x.policy.id === p.id) })).filter((x) => x.r);
        const candidates = [ALL_USERS, ALL_DEVICES, ...d.groups.map((g) => g.id)].filter((id) => !p.assignments.includes(id));
        return (
          <section key={p.id} className="panel" aria-label={`Compliance policy ${p.name}`}>
            <div className="lab-head">
              <h3>{p.name} <span className="hint">({p.platform})</span></h3>
              <button type="button" className="link" onClick={() => { if (confirm(`Delete compliance policy ${p.name}?`)) edit((dd) => { dd.compliancePolicies = compliancePoliciesOf(dd).filter((y) => y.id !== p.id); }); }}>Delete policy</button>
            </div>
            <h4>Compliance settings</h4>
            <div className="form-grid">
              {(Object.keys(labels) as ComplianceSettingKey[]).map((k) => k === "minOsVersion" || k === "maxOsVersion" ? (
                <label key={k}>{labels[k]}<input className="mono" placeholder="Not configured" key={p.settings[k] ?? ""} defaultValue={p.settings[k] ?? ""} onBlur={(e) => { const v = e.target.value.trim(); if (v !== (p.settings[k] ?? "")) change((x) => { x.settings = { ...x.settings, [k]: v || undefined }; }); }} /></label>
              ) : (
                <label key={k}>{labels[k]}
                  <select value={p.settings[k] ? "on" : ""} onChange={(e) => change((x) => { x.settings = { ...x.settings, [k]: e.target.value === "on" || undefined }; })}>
                    <option value="">Not configured</option><option value="on">{k === "blockJailbroken" ? "Block" : "Require"}</option>
                  </select>
                </label>
              ))}
              <label>Mark device noncompliant after (days)<input type="number" min={0} max={365} key={p.graceDays} defaultValue={p.graceDays} onBlur={(e) => { const n = Number(e.target.value); if (n !== p.graceDays) change((x) => { x.graceDays = n; }); }} /></label>
            </div>
            <h4>Assignments</h4>
            <ul className="plain">
              {p.assignments.length === 0 && <li className="hint">Not assigned: the policy evaluates no devices.</li>}
              {p.assignments.map((a) => <li key={a}>{targetName(a)} <button type="button" className="link" aria-label={`Remove ${targetName(a)} from ${p.name}`} onClick={() => change((x) => { x.assignments = x.assignments.filter((y) => y !== a); })}>Remove</button></li>)}
            </ul>
            {candidates.length > 0 && (
              <label className="inline-label">Add group{" "}
                <select value="" aria-label={`Assign ${p.name} to a group`} onChange={(e) => { const v = e.target.value; if (v) change((x) => { x.assignments = [...x.assignments, v]; }); }}>
                  <option value="">Choose…</option>
                  {candidates.map((id) => <option key={id} value={id}>{targetName(id)}</option>)}
                </select>
              </label>
            )}
            <h4>Device status</h4>
            {evaluated.length === 0 ? <p className="hint">No managed {p.platform} device is targeted.</p> : (
              <ul className="plain">{evaluated.map(({ dev, r }) => <li key={dev.id}>{dev.displayName}: {r!.status === "InGracePeriod" ? "In grace period" : r!.status === "NonCompliant" ? "Not compliant" : "Compliant"}{r!.failures.length > 0 && <span className="hint"> ({r!.failures.join("; ")})</span>}</li>)}</ul>
            )}
          </section>
        );
      })}
      <p className="hint">Settings left Not configured aren't evaluated. A user-group assignment targets the devices whose primary user is in the group; add devices to a group (Groups tab) to target them directly. With several policies, the most severe status wins.</p>
    </>
  );
}
