import { blobHost, BLOB_PRIVATELINK_ZONE, endpointPolicies, findSubnet, resolveForVnet, storagePublicIp } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { Blade, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";

const ST_MENU = [
  { key: "overview", label: "Overview" },
  { key: "networking", label: "Networking", group: "Security + networking" },
];

/** How the blob name resolves from each virtual network: the heart of private endpoint DNS. */
function ResolutionTable({ host }: { host: string }) {
  const { topology: t } = useStore();
  if (!t.vnets.length) return null;
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>From virtual network</th><th>{host} resolves to</th><th>Answered by</th></tr></thead>
        <tbody>
          {t.vnets.map((v) => {
            const a = resolveForVnet(t, v.id, host);
            const via = v.dnsServers?.length ? `${t.vms.find((m) => m.privateIp === a.server)?.name ?? a.server}: ` : "";
            const by = via + (!a.ok ? (a.reason ?? "NXDOMAIN") : a.source === "private-zone" ? `Private DNS zone ${a.zone} (private endpoint)` : (a.note ?? "Public DNS"));
            return (
              <tr key={v.id}>
                <td><a href={href("vnets", v.id)}>{v.name}</a></td>
                <td className="mono">{a.ok ? a.addresses.join(", ") : a.timedOut ? "Timed out" : "NXDOMAIN"}</td>
                <td>{by}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function StoragePage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update } = useStore();
  const sa = t.storageAccounts?.find((s) => s.id === id);
  if (!sa) return <NotFound>Storage account not found.</NotFound>;
  const pes = (t.privateEndpoints ?? []).filter((p) => p.storageAccountId === id);
  const host = blobHost(sa);
  const sampleVm = t.vms[0];
  return (
    <Blade crumbs={[{ label: "Storage accounts", to: href("storage") }, { label: sa.name }]} title={sa.name} type="Storage account" icon="i-st" menu={ST_MENU} active={tab} base={["storage", id]}
      commands={<DeleteCmd what={sa.name} back={href("storage")}
        // Azure would delete the account and leave its private endpoints Disconnected; PacketWalk asks you to remove them first.
        blocker={() => (pes.length ? `${sa.name} has private endpoints (${pes.map((p) => p.name).join(", ")}). Delete them first: in Azure they'd be left Disconnected.` : null)}
        onDelete={() => update((d) => { d.storageAccounts = (d.storageAccounts ?? []).filter((s) => s.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Blob service endpoint", <span className="mono">https://{host}/</span>],
            ["Public endpoint IP (simulated)", <span className="mono">{storagePublicIp(t, sa)}</span>],
            ["Performance / replication", "Standard / LRS"],
            ["Public network access", <Status value={sa.publicNetworkAccess ?? "Enabled"} />],
            ["Private endpoints", pes.length ? pes.map((p) => <a key={p.id} href={href("privateendpoints", p.id)} style={{ marginRight: 8 }}>{p.name}</a>) : "None"],
            ["Secure transfer required", "Enabled"],
          ]} />
          <h2 className="section-title">Name resolution from each network</h2>
          <ResolutionTable host={host} />
          <div className="panel">
            <h3>How the private endpoint is found</h3>
            <p>With a private endpoint, public DNS answers <code>{host}</code> with a CNAME to <code>{sa.name}.{BLOB_PRIVATELINK_ZONE}</code>. Networks linked to the <code>{BLOB_PRIVATELINK_ZONE}</code> private DNS zone get the endpoint's private IP; every other network gets the public endpoint.</p>
            {sampleVm && <p>Try it: open <a href={href("vms", sampleVm.id, "terminal")}>{sampleVm.name}'s terminal</a> and run <code>nslookup {host}</code>, then <code>curl https://{host}/</code>.</p>}
          </div>
        </>
      )}
      {tab === "networking" && (
        <>
          <div className="panel">
            <h3>Public network access</h3>
            <label>Public network access
              <select aria-label="Public network access" value={sa.publicNetworkAccess ?? "Enabled"} onChange={(e) => update((d) => { d.storageAccounts!.find((s) => s.id === id)!.publicNetworkAccess = e.target.value === "Disabled" ? "Disabled" : undefined; })}>
                <option value="Enabled">Enabled from all networks</option>
                <option value="Disabled">Disabled</option>
              </select>
            </label>
            <p className="hint">Creating a private endpoint doesn't block the public endpoint. Disable public network access to allow only private endpoints; requests that reach the public endpoint then get 403 AuthorizationFailure.</p>
          </div>
          <h2 className="section-title">Private endpoint connections <a className="small-link" href={href("privateendpoints")}>+ Private endpoint</a></h2>
          {pes.length ? (
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Connection name</th><th>Connection state</th><th>Private endpoint</th><th>Sub-resource</th><th>IP</th></tr></thead>
                <tbody>
                  {pes.map((p) => (
                    <tr key={p.id}>
                      <td>{p.name}</td><td><Status value="Approved" /></td>
                      <td><a href={href("privateendpoints", p.id)}>{p.name}</a></td><td>{p.subresource}</td><td className="mono">{p.privateIp}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty>No private endpoints. Create one from Private endpoints to reach this account on a private IP.</Empty>}
        </>
      )}
    </Blade>
  );
}

const PE_MENU = [
  { key: "overview", label: "Overview" },
  { key: "dns", label: "DNS configuration", group: "Settings" },
];

export function PrivateEndpointPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const pe = t.privateEndpoints?.find((p) => p.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [zoneId, setZoneId] = useState("");
  if (!pe) return <NotFound>Private endpoint not found.</NotFound>;
  const loc = findSubnet(t, pe.subnetId);
  const sa = t.storageAccounts?.find((s) => s.id === pe.storageAccountId);
  const zones = t.privateDnsZones ?? [];
  const inGroup = (pe.privateDnsZoneIds ?? []).map((zid) => zones.find((z) => z.id === zid)).filter((z) => !!z);
  const candidates = zones.filter((z) => !(pe.privateDnsZoneIds ?? []).includes(z.id));
  const pol = endpointPolicies(loc?.subnet);
  const editPe = (fn: (p: NonNullable<typeof pe>) => void) => setErrors(tryUpdate((d) => fn(d.privateEndpoints!.find((p) => p.id === id)!)));
  return (
    <Blade crumbs={[{ label: "Private endpoints", to: href("privateendpoints") }, { label: pe.name }]} title={pe.name} type="Private endpoint" icon="i-pe" menu={PE_MENU} active={tab} base={["privateendpoints", id]}
      commands={<DeleteCmd what={pe.name} back={href("privateendpoints")} blocker={() => null}
        onDelete={() => update((d) => { d.privateEndpoints = (d.privateEndpoints ?? []).filter((p) => p.id !== id); })} />}>
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong> Nothing was saved.<ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Virtual network/subnet", loc ? <><a href={href("vnets", loc.vnet.id)}>{loc.vnet.name}</a> / {loc.subnet.name}</> : "(deleted)"],
            ["Network interface", `${pe.name}.nic`],
            ["Private IP", <span className="mono">{pe.privateIp ?? "—"}</span>],
            ["Resource", sa ? <a href={href("storage", sa.id)}>{sa.name}</a> : "(deleted)"],
            ["Target sub-resource", pe.subresource],
            ["Connection status", <Status value="Approved" />],
            ["Subnet network policies", pol.value === "Disabled" ? "Disabled (NSGs and route overrides don't apply)" : pol.value],
          ]} />
          <div className="panel">
            <h3>What this endpoint changes</h3>
            <ul className="plain">
              <li>A <code>{pe.privateIp}/32</code> route with next hop <em>InterfaceEndpoint</em> appears in {loc?.vnet.name ?? "its network"} and directly peered networks.</li>
              <li>Only TCP and UDP reach it: <code>ping</code> never answers. Test with <code>Test-NetConnection -Port 443</code>, <code>nc -zv</code> or <code>curl</code>.</li>
              <li>It replies straight to the client, ignoring route tables, so an NVA or firewall in front of it must SNAT.</li>
              <li>Subnet NSGs and route-table overrides apply only when network policies are enabled on <a href={href("vnets", loc?.vnet.id ?? "", "subnets")}>the subnet</a>.</li>
            </ul>
          </div>
        </>
      )}
      {tab === "dns" && (
        <>
          <h2 className="section-title">Customer visible FQDNs</h2>
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>FQDN</th><th>IP addresses</th></tr></thead>
              <tbody>{sa && <tr><td className="mono">{blobHost(sa)}</td><td className="mono">{pe.privateIp}</td></tr>}</tbody>
            </table>
          </div>
          <h2 className="section-title">Configuration name: DNS zone group</h2>
          {inGroup.length ? (
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Private DNS zone</th><th>Record</th><th>Linked to</th><th><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {inGroup.map((z) => (
                    <tr key={z.id}>
                      <td><a href={href("dnszones", z.id)}>{z.name}</a></td>
                      <td className="mono">{sa?.name} A {pe.privateIp}</td>
                      <td>{z.links.length ? z.links.map((l) => t.vnets.find((v) => v.id === l.vnetId)?.name).join(", ") : "Nothing (no virtual network links)"}</td>
                      <td className="row-actions"><button type="button" className="link" onClick={() => editPe((p) => { p.privateDnsZoneIds = (p.privateDnsZoneIds ?? []).filter((x) => x !== z.id); })}>Remove</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty>No DNS zone group: no private DNS zone gets an A record for this endpoint, so clients keep resolving the public endpoint (or NXDOMAIN where a privatelink zone is linked).</Empty>}
          {candidates.length > 0 && (
            <form className="panel" onSubmit={(e) => { e.preventDefault(); if (zoneId) editPe((p) => { p.privateDnsZoneIds = [...(p.privateDnsZoneIds ?? []), zoneId]; }); setZoneId(""); }}>
              <h3>Add a zone to the group</h3>
              <label>Private DNS zone
                <select value={zoneId} onChange={(e) => setZoneId(e.target.value)} required>
                  <option value="">Select a zone</option>
                  {candidates.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                </select>
              </label>
              <div className="actions"><button className="cmd primary" type="submit">Add</button></div>
            </form>
          )}
          <p className="hint">The zone group writes the record; each network that should reach the endpoint privately needs a virtual network link on the zone.</p>
        </>
      )}
    </Blade>
  );
}
