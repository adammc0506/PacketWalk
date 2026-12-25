// Route 53 private hosted zones. Names and steps follow https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/hosted-zone-private-creating.html,
// hosted-zone-private-associate-vpcs.html, resource-record-sets-creating.html and resource-record-sets-values-basic.html, in the same guide.
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, ResourceLink, useAction } from "../ui";

export function HostedZonesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Hosted zones" }]} title="Hosted zones" type="Route 53 private hosted zones: domains that only your VPCs can look up" icon="i-dns"
      commands={<Cmd onClick={() => setCreating(true)}>Create hosted zone</Cmd>}>
      <Equivalent cloud="aws" page="hostedzones" />
      {creating && <CreateHostedZone onClose={() => setCreating(false)} />}
      {t.hostedZones.length === 0 ? <Empty>No hosted zones yet. Create one to give the things in your VPCs names such as db.corp.example.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Hosted zone name</th><th>Type</th><th>Record count</th><th>VPCs</th><th>Description</th><th>Hosted zone ID</th></tr></thead>
            <tbody>
              {t.hostedZones.map((z) => (
                <tr key={z.id}>
                  <td><a href={awsHref("hostedzones", z.id)}>{z.name}</a></td>
                  <td>Private</td>
                  <td>{z.records.length + 2}</td>
                  <td>{aws.vpcNames(aws.vpcsOfZone(t, z)) || "–"}</td>
                  <td>{z.comment ?? "–"}</td>
                  <td className="mono">{z.id}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">Only private hosted zones are simulated. Route 53 is a global service: a zone can serve VPCs in any Region.</p>
    </BladeLayout>
  );
}

function CreateHostedZone({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [comment, setComment] = useState("");
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  if (!t.vpcs.length) return <Empty>A private hosted zone needs a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a></Empty>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createHostedZone(d, { name, comment, vpcId })); if (id) window.location.hash = awsHref("hostedzones", String(id)); }}>
      <h2>Create private hosted zone</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Domain name<input className="mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="corp.example" required /></label>
        <label>Description (optional)<input value={comment} onChange={(e) => setComment(e.target.value)} maxLength={256} /></label>
        <label>VPC ID<select value={vpcId} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      <p className="hint">In its VPCs the zone answers for the whole domain. If you pick a name that's also on the internet, such as example.com, public names in it stop resolving there unless the zone has them too. You can add more VPCs afterwards.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create hosted zone</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "records", label: "Records" }, { key: "details", label: "Hosted zone details" }, { key: "vpcs", label: "VPCs" }];

export function HostedZonePage({ id, tab = "records" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const z = t.hostedZones.find((x) => x.id === id);
  if (!z) return <AwsNotFound what="hosted zone" page="hostedzones" list="Hosted zones" />;
  const off = aws.vpcsOfZone(t, z).filter((v) => !aws.dnsNamesOn(v));
  return (
    <AwsBlade page="hostedzones" list="Hosted zones" resource={z} type="Private hosted zone" icon="i-dns" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete zone" back={awsHref("hostedzones")} run={run} action={(d) => aws.deleteHostedZone(d, id)} confirmText={`Delete the hosted zone ${z.name}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && off.map((v) => (
        <div key={v.id} className="banner warn">{aws.labelOf(v)} can't use this zone yet: a private hosted zone needs both DNS resolution and DNS hostnames on. <a href={awsHref("vpcs", v.id, "dns")}>Edit VPC settings</a></div>
      ))}
      {tab === "records" && <Records zone={z} />}
      {tab === "details" && (
        <Essentials rows={[
          ["Hosted zone name", <span className="mono">{z.name}</span>],
          ["Hosted zone ID", <span className="mono">{z.id}</span>],
          ["Type", "Private hosted zone"],
          ["Description", z.comment ?? "–"],
          ["Record count", z.records.length + 2],
          ["VPCs", <a href={awsHref("hostedzones", id, "vpcs")}>{z.vpcIds.length}</a>],
          ["Name servers", <span className="mono">{aws.PRIVATE_ZONE_NAME_SERVERS.join(", ")}</span>],
        ]} />
      )}
      {tab === "vpcs" && <ZoneVpcs zone={z} />}
    </AwsBlade>
  );
}

function Records({ zone: z }: { zone: aws.HostedZone }) {
  const { error, run, clear } = useAction();
  const [form, setForm] = useState<{ record?: aws.DnsRecord } | null>(null);
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setForm({})}>Create record</Cmd></div>
      <Refusal error={error} onDismiss={clear} />
      {form && <RecordForm key={form.record ? `${form.record.name} ${form.record.type}` : ""} zone={z} record={form.record} onClose={() => setForm(null)} />}
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Record name</th><th>Type</th><th>Routing policy</th><th>Value/Route traffic to</th><th>TTL (seconds)</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            <tr><td className="mono">{z.name}</td><td>NS</td><td>Simple</td><td className="mono">{aws.PRIVATE_ZONE_NAME_SERVERS.map((n) => <div key={n}>{n}.</div>)}</td><td>–</td><td></td></tr>
            <tr><td className="mono">{z.name}</td><td>SOA</td><td>Simple</td><td>Made by Route 53</td><td>–</td><td></td></tr>
            {z.records.map((r) => (
              <tr key={`${r.name} ${r.type}`}>
                <td className="mono">{r.name}</td><td>{r.type}</td><td>Simple</td>
                <td className="mono">{r.values.map((v) => <div key={v}>{v}</div>)}</td><td>{r.ttl}</td>
                <td>
                  <button type="button" className="link" aria-label={`Edit ${r.name} ${r.type}`} onClick={() => setForm({ record: r })}>Edit</button>{" "}
                  <button type="button" className="link" aria-label={`Delete ${r.name} ${r.type}`} onClick={() => { setForm(null); run((t) => aws.deleteRecord(t, z.id, r.name, r.type)); }}>Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">Every zone has an NS and an SOA record. Try a name from an instance's Terminal tab: <code>nslookup name.{z.name}</code>. Of the record types, A and CNAME are simulated, with simple routing; alias records and AAAA, TXT and the others aren't. A change works at once here, and nothing is cached, so the TTL is only kept and exported. Public DNS fallback, which is off by default, isn't simulated either.</p>
    </>
  );
}

function RecordForm({ zone: z, record, onClose }: { zone: aws.HostedZone; record?: aws.DnsRecord; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState(record && record.name !== z.name ? record.name.slice(0, -z.name.length - 1) : "");
  const [type, setType] = useState<aws.DnsRecord["type"]>(record?.type ?? "A");
  const [value, setValue] = useState(record?.values.join("\n") ?? "");
  const [ttl, setTtl] = useState(String(record?.ttl ?? 300));
  const submit = () => {
    const full = name.trim() ? `${name.trim()}.${z.name}` : z.name;
    if (run((d) => aws.saveRecord(d, z.id, { name: full, type, ttl: ttl.trim() ? Number(ttl) : NaN, values: value.split(/[\s,]+/) }, record))) onClose();
  };
  const inZone = t.instances.filter((i) => z.vpcIds.includes(aws.subnetOf(t, i)?.vpcId ?? ""));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>{record ? "Edit record" : "Create record"}</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Record name<input className="mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="www" /></label>
        <label>Record type<select value={type} onChange={(e) => setType(e.target.value as aws.DnsRecord["type"])}>
          <option value="A">A: an IPv4 address</option>
          <option value="CNAME">CNAME: another domain name</option>
        </select></label>
        <label>TTL (seconds)<input className="mono" inputMode="numeric" value={ttl} onChange={(e) => setTtl(e.target.value)} required /></label>
        <label>Value<textarea className="mono" rows={3} value={value} onChange={(e) => setValue(e.target.value)} placeholder={type === "A" ? "10.0.1.10" : "db.corp.example"} required /></label>
      </div>
      <p className="hint">The record is for <span className="mono">{name.trim() ? `${name.trim()}.` : ""}{z.name}</span>. Leave the name empty for {z.name} itself, or use * for every name that has no record of its own. {type === "A" ? "One address on each line." : "One domain name, in full. A CNAME record can't be for the zone's own name, or share its name with another record."}</p>
      {type === "A" && inZone.length > 0 && <p className="hint">Instances in the zone's VPCs: {inZone.map((i) => `${aws.nameOf(i) || i.id} ${i.networkInterface.privateIp}`).join(", ")}.</p>}
      <div className="actions"><button className="cmd primary" type="submit">{record ? "Save" : "Create record"}</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

function ZoneVpcs({ zone: z }: { zone: aws.HostedZone }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const free = t.vpcs.filter((v) => !z.vpcIds.includes(v.id));
  const [picked, setPicked] = useState("");
  const vpcId = free.some((v) => v.id === picked) ? picked : free[0]?.id ?? "";
  return (
    <>
      <Refusal error={error} onDismiss={clear} />
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>VPC</th><th>Region</th><th>Uses this zone</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {z.vpcIds.map((id) => {
              const v = t.vpcs.find((x) => x.id === id);
              return (
                <tr key={id}>
                  <td>{v ? <ResourceLink page="vpcs" of={v} /> : <span className="mono">{id}</span>}</td>
                  <td>{aws.REGION.code}</td>
                  <td>{!v ? "The VPC was deleted" : aws.dnsNamesOn(v) ? "Yes" : "No, its DNS settings are off"}</td>
                  <td><button type="button" className="link" aria-label={`Remove VPC ${v ? aws.labelOf(v) : id}`} onClick={() => run((d) => aws.disassociateVpcFromZone(d, z.id, id))}>Remove VPC</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {free.length > 0 && (
        <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.associateVpcWithZone(d, z.id, vpcId)); }}>
          <h2>Add VPC</h2>
          <label>VPC ID<select value={vpcId} onChange={(e) => setPicked(e.target.value)}>{free.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
          <div className="actions"><button className="cmd primary" type="submit">Add VPC</button></div>
        </form>
      )}
      <p className="hint">The zone answers only in these VPCs. Peering or a transit gateway doesn't extend it: add the other VPC here. A VPC can have zones that overlap, such as corp.example and eu.corp.example, and then only the most specific one is asked. Two zones with the same name can't share a VPC.</p>
    </>
  );
}
