import { findSubnet, isPrivateLinkZone, zoneRecords, type DnsRecordSet, type DnsRecordType, type PrivateDnsVnetLink } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "recordsets", label: "Recordsets", group: "DNS Management" },
  { key: "links", label: "Virtual network links", group: "DNS Management" },
];

function Errors({ errors }: { errors: string[] }) {
  if (!errors.length) return null;
  return <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong> Nothing was saved.<ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>;
}

export function DnsZonePage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const zone = t.privateDnsZones?.find((z) => z.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [form, setForm] = useState<null | "add" | { edit: string }>(null);
  const [linking, setLinking] = useState(false);
  if (!zone) return <NotFound>Private DNS zone not found.</NotFound>;
  const records = zoneRecords(t, zone);
  const vnetName = (vid: string) => t.vnets.find((v) => v.id === vid)?.name ?? "(deleted)";
  const edit = (fn: (z: NonNullable<typeof zone>) => void) => tryUpdate((d) => fn(d.privateDnsZones!.find((z) => z.id === id)!));
  const firstRec = records.find((r) => !r.name.includes("*"));
  const sampleName = firstRec ? (firstRec.name === "@" ? zone.name : `${firstRec.name}.${zone.name}`) : `name.${zone.name}`;
  const pl = isPrivateLinkZone(zone.name);
  const sampleVm = t.vms.find((v) => zone.links.some((l) => l.vnetId === findSubnet(t, v.subnetId)?.vnet.id));

  return (
    <Blade crumbs={[{ label: "Private DNS zones", to: href("dnszones") }, { label: zone.name }]} title={zone.name} type="Private DNS zone" icon="i-dns" menu={MENU} active={tab} base={["dnszones", id]}
      commands={<DeleteCmd what={zone.name} back={href("dnszones")}
        // Learn (troubleshoot-private-dns-zone-deletion-migration-failure): deletion is rejected while any link exists.
        blocker={() => (zone.links.length ? `${zone.name} can not be deleted because it has virtual network links (${zone.links.length}). Delete the links first.` : null)}
        onDelete={() => update((d) => {
          d.privateDnsZones = (d.privateDnsZones ?? []).filter((z) => z.id !== id);
          // Private endpoint DNS zone groups lose the zone too.
          for (const pe of d.privateEndpoints ?? []) if (pe.privateDnsZoneIds) pe.privateDnsZoneIds = pe.privateDnsZoneIds.filter((z) => z !== id);
        })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Location", "Global"],
            ["Record sets", records.length],
            ["Virtual network links", zone.links.length ? zone.links.map((l) => vnetName(l.vnetId)).join(", ") : "None"],
            ["Autoregistration", zone.links.filter((l) => l.registrationEnabled).map((l) => vnetName(l.vnetId)).join(", ") || "Off"],
            ...(pl ? [["Fallback to internet", zone.links.filter((l) => l.resolutionPolicy === "NxDomainRedirect").map((l) => vnetName(l.vnetId)).join(", ") || "Off"] as [string, string]] : []),
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <div className="panel">
            <h3>How this zone answers</h3>
            <p>Only virtual networks linked to this zone can resolve its names; peering doesn't share links. For a linked network the zone is authoritative, so a name with no record gets NXDOMAIN rather than a public answer.</p>
            {sampleVm
              ? <p>Try it: open <a href={href("vms", sampleVm.id, "terminal")}>{sampleVm.name}'s terminal</a> and run <code>nslookup {sampleName}</code>.</p>
              : <p>Link a virtual network on the <a href={href("dnszones", id, "links")}>Virtual network links</a> page, then try <code>nslookup</code> from a VM's terminal.</p>}
          </div>
        </>
      )}
      {tab === "recordsets" && (
        <>
          <div className="commandbar"><Cmd onClick={() => { setErrors([]); setForm("add"); }}>+ Add</Cmd></div>
          <Errors errors={errors} />
          {form && (() => {
            const current = typeof form === "object" ? zone.records.find((r) => `${r.type}:${r.name}` === form.edit) : undefined;
            return (
              <RecordForm key={typeof form === "object" ? form.edit : "add"} zoneName={zone.name} initial={current} onCancel={() => { setForm(null); setErrors([]); }}
                onSave={(r) => {
                  const errs = edit((z) => { z.records = current ? z.records.map((x) => (x.type === current.type && x.name === current.name ? r : x)) : [...z.records, r]; });
                  setErrors(errs);
                  if (!errs.length) setForm(null);
                }} />
            );
          })()}
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Name</th><th>Type</th><th>TTL</th><th>Value</th><th>Auto registered</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {records.map((r) => (
                  <tr key={`${r.type}:${r.name}:${r.auto ? "a" : "m"}`}>
                    <td>{r.name}</td><td>{r.type}</td><td>{r.ttl ?? (r.auto ? "—" : 3600)}</td><td className="mono">{r.values.join(", ")}{r.managedBy && <span className="hint"> (from private endpoint <a href={href("privateendpoints", t.privateEndpoints?.find((p) => p.name === r.managedBy)?.id ?? "")}>{r.managedBy}</a>)</span>}</td><td>{r.auto ? "True" : "False"}</td>
                    <td className="row-actions">
                      {!r.auto && !r.managedBy && <>
                        <button type="button" className="link" onClick={() => { setErrors([]); setForm({ edit: `${r.type}:${r.name}` }); }}>Edit</button>
                        <button type="button" className="link" onClick={() => update((d) => { const z = d.privateDnsZones!.find((x) => x.id === id)!; z.records = z.records.filter((x) => !(x.type === r.type && x.name === r.name)); })}>Delete</button>
                      </>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!records.length && <Empty>No record sets yet. Add an A record, or link a virtual network with autoregistration so its VMs register themselves.</Empty>}
          <p className="hint">The SOA record at @ is managed by Azure and isn't shown. Autoregistered records come from VMs in networks linked with autoregistration and go away when the VM does.</p>
        </>
      )}
      {tab === "links" && (
        <>
          <div className="commandbar"><Cmd onClick={() => { setErrors([]); setLinking(true); }}>+ Add</Cmd></div>
          <Errors errors={errors} />
          {linking && <LinkForm privateLink={pl} vnets={t.vnets.map((v) => ({ id: v.id, name: v.name }))} n={zone.links.length + 1} linked={zone.links.map((l) => l.vnetId)} onCancel={() => { setLinking(false); setErrors([]); }}
            onSave={(l) => { const errs = edit((z) => { z.links.push(l); }); setErrors(errs); if (!errs.length) setLinking(false); }} />}
          {zone.links.length ? (
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Link name</th><th>Virtual network</th><th>Autoregistration</th>{pl && <th>Fallback to internet</th>}<th>Link status</th><th><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {zone.links.map((l) => (
                    <tr key={l.name}>
                      <td>{l.name}</td>
                      <td><a href={href("vnets", l.vnetId)}>{vnetName(l.vnetId)}</a></td>
                      <td>
                        <label className="inline-check">
                          <input type="checkbox" checked={!!l.registrationEnabled} aria-label={`Autoregistration for ${l.name}`}
                            onChange={(e) => setErrors(edit((z) => { z.links.find((x) => x.name === l.name)!.registrationEnabled = e.target.checked; }))} />
                          {l.registrationEnabled ? "Enabled" : "Disabled"}
                        </label>
                      </td>
                      {pl && (
                        <td>
                          <label className="inline-check">
                            <input type="checkbox" checked={l.resolutionPolicy === "NxDomainRedirect"} aria-label={`Fallback to internet for ${l.name}`}
                              onChange={(e) => setErrors(edit((z) => { z.links.find((x) => x.name === l.name)!.resolutionPolicy = e.target.checked ? "NxDomainRedirect" : undefined; }))} />
                            {l.resolutionPolicy === "NxDomainRedirect" ? "NxDomainRedirect" : "Default"}
                          </label>
                        </td>
                      )}
                      <td><Status value="Completed" /></td>
                      <td className="row-actions"><button type="button" className="link" onClick={() => update((d) => { const z = d.privateDnsZones!.find((x) => x.id === id)!; z.links = z.links.filter((x) => x.name !== l.name); })}>Delete</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty>Not linked to any virtual network, so nothing can resolve its names yet.</Empty>}
          <p className="hint">A virtual network can be linked to many zones but can have autoregistration on only one.</p>
          {pl && <p className="hint">Fallback to internet (resolution policy NxDomainRedirect) is for Private Link zones only. When this zone has no record for a name, Azure retries the public name instead of answering NXDOMAIN, so a resource whose endpoint lives in another network or tenant still resolves, to its public endpoint.</p>}
        </>
      )}
    </Blade>
  );
}

function RecordForm({ zoneName, initial, onSave, onCancel }: { zoneName: string; initial?: DnsRecordSet; onSave: (r: DnsRecordSet) => void; onCancel: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [type, setType] = useState<DnsRecordType>(initial?.type ?? "A");
  const [ttl, setTtl] = useState(String(initial?.ttl ?? 3600));
  const [values, setValues] = useState(initial?.values.join(", ") ?? "");
  return (
    <form className="panel" onSubmit={(e) => {
      e.preventDefault();
      onSave({ name: name.trim() || "@", type, ttl: Number(ttl), values: values.split(",").map((v) => v.trim()).filter(Boolean) });
    }}>
      <h3>{initial ? `Edit record set ${initial.name}` : "Add record set"}</h3>
      <div className="form-grid">
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="www, * or @" disabled={!!initial} /></label>
        <p className="hint">{(name.trim() || "@") === "@" ? zoneName : `${name.trim()}.${zoneName}`}</p>
        <label>Type
          <select value={type} onChange={(e) => setType(e.target.value as DnsRecordType)} disabled={!!initial}>
            <option value="A">A – IPv4 address</option>
            <option value="CNAME">CNAME – alias to another name</option>
          </select>
        </label>
        <label>TTL (seconds)<input className="mono" inputMode="numeric" value={ttl} onChange={(e) => setTtl(e.target.value)} required /></label>
        <label>{type === "A" ? "IP addresses (comma separated)" : "Alias (target name)"}<input className="mono" value={values} onChange={(e) => setValues(e.target.value)} placeholder={type === "A" ? "10.0.1.4" : `app.${zoneName}`} required /></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">{initial ? "Save" : "Add"}</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function LinkForm({ vnets, n, linked = [], privateLink, onSave, onCancel }: { vnets: { id: string; name: string }[]; n: number; linked?: string[]; privateLink?: boolean; onSave: (l: PrivateDnsVnetLink) => void; onCancel: () => void }) {
  // Start on the first network that isn't linked yet; Azure allows one link per VNet per zone.
  const first = vnets.find((v) => !linked.includes(v.id)) ?? vnets[0];
  const [vnetId, setVnetId] = useState(first?.id ?? "");
  const [name, setName] = useState(`link-${first?.name ?? n}`);
  const [reg, setReg] = useState(false);
  const [fallback, setFallback] = useState(false);
  if (!vnets.length) return <div className="panel"><p>Create a virtual network first.</p><button className="cmd" type="button" onClick={onCancel}>Close</button></div>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave({ name: name.trim(), vnetId, registrationEnabled: reg || undefined, resolutionPolicy: privateLink && fallback ? "NxDomainRedirect" : undefined }); }}>
      <h3>Add virtual network link</h3>
      <div className="form-grid">
        <label>Virtual network
          <select value={vnetId} onChange={(e) => { setVnetId(e.target.value); setName(`link-${vnets.find((v) => v.id === e.target.value)?.name ?? n}`); }}>
            {vnets.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </label>
        <label>Link name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
        <label className="inline-check"><input type="checkbox" checked={reg} onChange={(e) => setReg(e.target.checked)} /> Enable autoregistration</label>
        {privateLink && <label className="inline-check"><input type="checkbox" checked={fallback} onChange={(e) => setFallback(e.target.checked)} /> Enable fallback to internet</label>}
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Create</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
