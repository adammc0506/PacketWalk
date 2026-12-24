import { AZURE_DNS, DNS_RESOLVER_DELEGATION, inboundEndpointIp, rulesetForVnet, resolverEndpointInSubnet, findSubnet, firewallDns, firewallPrivateIp, peeredVnets, peeringState, resourceScopeByName, validate, vnetByResourceId, type PrivateEndpointNetworkPolicies, type Topology } from "@packetwalk/engine";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { nsgsFor } from "./create";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, Toggle, failTitle , NotFound } from "../ui";
import { useState } from "react";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "subnets", label: "Subnets", group: "Settings" },
  { key: "peerings", label: "Peerings", group: "Settings" },
  { key: "dns", label: "DNS servers", group: "Settings" },
  { key: "devices", label: "Connected devices", group: "Settings" },
];

export function VnetPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const vnet = t.vnets.find((v) => v.id === id);
  const [peering, setPeering] = useState(false);
  const [peerErrs, setPeerErrs] = useState<string[]>([]);
  if (!vnet) return <NotFound>Virtual network not found.</NotFound>;
  const base = ["vnets", id];
  const crumbs = [{ label: "Virtual networks", to: href("vnets") }, { label: vnet.name }];
  const links = t.peerings.filter((p) => p.localVnetId === id);
  const vms = t.vms.filter((m) => vnet.subnets.some((s) => s.id === m.subnetId));
  const pes = (t.privateEndpoints ?? []).filter((p) => vnet.subnets.some((s) => s.id === p.subnetId));
  const devices = [
    ...vms.map((m) => ({ id: m.id, name: m.name, to: href("vms", m.id), type: "Network interface", ip: m.privateIp, subnetId: m.subnetId })),
    ...pes.map((p) => ({ id: p.id, name: `${p.name}.nic`, to: href("privateendpoints", p.id), type: "Private endpoint", ip: p.privateIp, subnetId: p.subnetId })),
  ];

  return (
    <Blade crumbs={crumbs} title={vnet.name} type="Virtual network" icon="i-vnet" menu={MENU} active={tab} base={base}
      commands={<DeleteCmd what={`${vnet.name} and its peerings`} back={href("vnets")}
        blocker={() => (devices.length ? `${vnet.name} has ${devices.length} connected device(s). Delete or move them first: Azure won't delete a virtual network with subnets in use.` : null)}
        onDelete={() => update((d) => {
          d.vnets = d.vnets.filter((v) => v.id !== id);
          // Peerings on both sides go too (Azure leaves the remote side Disconnected; here it's removed to keep the lab tidy).
          d.peerings = d.peerings.filter((p) => p.localVnetId !== id && p.remoteVnetId !== id);
          // Its private DNS zone links go with it.
          for (const z of d.privateDnsZones ?? []) z.links = z.links.filter((l) => l.vnetId !== id);
        })} />}>
      {tab === "overview" && (
        <Essentials rows={[
          ["Address space", vnet.addressSpaces.join(", ")],
          ["Subnets", vnet.subnets.length],
          ["Peerings", links.length],
          ["Connected devices", devices.length],
          ["DNS servers", vnet.dnsServers?.length ? <a href={href("vnets", id, "dns")}>{vnet.dnsServers.join(", ")}</a> : "Azure provided DNS service"],
          ["Provisioning state", <Status value="Succeeded" />],
        ]} />
      )}
      {tab === "dns" && <DnsServers key={id} t={t} vnetId={id} tryUpdate={tryUpdate} />}
      {tab === "subnets" && <Subnets t={t} vnetId={id} update={update} tryUpdate={tryUpdate} />}
      {tab === "peerings" && (
        <>
          <div className="commandbar"><Cmd onClick={() => setPeering(true)}>+ Add</Cmd></div>
          {peering && <AddPeering t={t} vnetId={id} tryUpdate={tryUpdate} onClose={() => setPeering(false)} />}
          <p className="hint">Each peering has a link on both sides. Traffic only flows when both links exist (Connected).</p>
          {peerErrs.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(peerErrs)}</strong><ul>{peerErrs.map((e) => <li key={e}>{e}</li>)}</ul></div>}
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Name</th><th>Remote virtual network</th><th>Peering status</th><th>Allow forwarded traffic</th><th>Allow gateway or Route Server transit</th><th>Use remote gateway or Route Server</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {links.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td><a href={href("vnets", p.remoteVnetId)}>{t.vnets.find((v) => v.id === p.remoteVnetId)?.name}</a></td>
                    <td><Status value={peeringState(t, p.localVnetId, p.remoteVnetId) === "Connected" ? "Connected" : "Initiated"} /></td>
                    <td>
                      <Toggle label="" ariaLabel={`Allow forwarded traffic on ${p.name}`} checked={!!p.allowForwardedTraffic} onChange={(v) => update((d) => { d.peerings.find((x) => x.id === p.id)!.allowForwardedTraffic = v; })} />
                    </td>
                    <td>
                      <Toggle label="" ariaLabel={`Allow gateway or Route Server in ${vnet.name} to forward traffic on ${p.name}`} checked={!!p.allowGatewayTransit} onChange={(v) => setPeerErrs(tryUpdate((d) => { d.peerings.find((x) => x.id === p.id)!.allowGatewayTransit = v || undefined; }))} />
                    </td>
                    <td>
                      <Toggle label="" ariaLabel={`Use the remote virtual network's gateway or Route Server on ${p.name}`} checked={!!p.useRemoteGateways} onChange={(v) => setPeerErrs(tryUpdate((d) => { d.peerings.find((x) => x.id === p.id)!.useRemoteGateways = v || undefined; }))} />
                    </td>
                    <td><button type="button" className="link" onClick={() => { if (confirm(`Delete peering ${p.name}? The other side stays and shows as Initiated until you delete or re-create this one.`)) update((d) => { d.peerings = d.peerings.filter((x) => x.id !== p.id); }); }}>Delete</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {links.length === 0 && <Empty>No peerings.</Empty>}
          {links.length > 0 && <p className="hint">Gateway transit lets the peered VNet use this VNet's gateway or Route Server (this VNet must have one). "Use remote gateway or Route Server" makes this VNet learn the remote VPN gateway's and Route Server's routes; the remote side must allow transit first, and only one of a VNet's peerings can use it.</p>}
        </>
      )}
      {tab === "devices" && (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Device</th><th>Type</th><th>IP address</th><th>Subnet</th></tr></thead>
            <tbody>
              {devices.map((m) => (
                <tr key={m.id}>
                  <td><a href={m.to}>{m.name}</a></td>
                  <td>{m.type}</td>
                  <td className="mono">{m.ip}</td>
                  <td>{vnet.subnets.find((s) => s.id === m.subnetId)?.name}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Blade>
  );
}

type Edit = (e: (d: Topology) => void) => void;
type TryEdit = (e: (d: Topology) => void) => string[];

function Subnets({ t, vnetId, update, tryUpdate }: { t: Topology; vnetId: string; update: Edit; tryUpdate: TryEdit }) {
  const vnet = t.vnets.find((v) => v.id === vnetId)!;
  const [adding, setAdding] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [name, setName] = useState("snet-new");
  const [prefix, setPrefix] = useState("");
  const [newNsg, setNewNsg] = useState("");
  const nsgChoices = nsgsFor(t, vnet);
  const setSubnet = (sid: string, field: "nsgId" | "routeTableId", value: string) =>
    update((d) => {
      const s = d.vnets.find((v) => v.id === vnetId)!.subnets.find((x) => x.id === sid)!;
      s[field] = value || undefined;
    });
  return (
    <>
      <div className="commandbar">
        <Cmd onClick={() => { setAdding(true); setErrors([]); }}>+ Subnet</Cmd>
      </div>
      {adding && (
        <form className="panel" onSubmit={(e) => {
          e.preventDefault();
          const errs = tryUpdate((d) => { d.vnets.find((v) => v.id === vnetId)!.subnets.push({ id: newId("snet"), name: name.trim(), prefix: prefix.trim(), ...(nsgChoices.some((n) => n.id === newNsg) ? { nsgId: newNsg } : {}) }); });
          setErrors(errs);
          if (!errs.length) setAdding(false);
        }}>
          <h3>Add subnet</h3>
          {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((x) => <li key={x}>{x}</li>)}</ul></div>}
          <p className="hint">Special names: AzureFirewallSubnet (/26 or larger), GatewaySubnet, AzureBastionSubnet (/26), RouteServerSubnet (/26).</p>
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <label>Subnet address range<input className="mono" placeholder="10.0.2.0/24" value={prefix} onChange={(e) => setPrefix(e.target.value)} required  /></label>
          <label>Network security group<select value={newNsg} onChange={(e) => setNewNsg(e.target.value)}><option value="">None</option>{nsgChoices.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}</select></label>
          <div className="actions"><button className="cmd primary" type="submit">Save</button><button className="cmd" type="button" onClick={() => setAdding(false)}>Cancel</button></div>
        </form>
      )}
      {!adding && errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Name</th><th>IPv4</th><th>Network security group</th><th>Route table</th><th>NAT gateway</th><th>Delegated to</th><th>Private endpoint network policies</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {vnet.subnets.map((s) => (
              <tr key={s.id}>
                <td>{s.name}</td>
                <td className="mono">{s.prefix}</td>
                <td>
                  <select aria-label={`NSG for ${s.name}`} value={s.nsgId ?? ""} onChange={(e) => setSubnet(s.id, "nsgId", e.target.value)}>
                    <option value="">None</option>
                    {t.nsgs.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
                  </select>
                </td>
                <td>
                  <select aria-label={`Route table for ${s.name}`} value={s.routeTableId ?? ""} onChange={(e) => setSubnet(s.id, "routeTableId", e.target.value)}>
                    <option value="">None</option>
                    {t.routeTables.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </select>
                </td>
                <td>
                  <select aria-label={`NAT gateway for ${s.name}`} value={s.natGatewayId ?? ""} onChange={(e) => {
                    const v = e.target.value;
                    setErrors(tryUpdate((d) => { d.vnets.find((x) => x.id === vnetId)!.subnets.find((x) => x.id === s.id)!.natGatewayId = v || undefined; }));
                  }}>
                    <option value="">None</option>
                    {(t.natGateways ?? []).map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
                  </select>
                </td>
                <td>
                  <select aria-label={`Subnet delegation for ${s.name}`} value={s.delegations?.[0] ?? ""} onChange={(e) => {
                    const v = e.target.value;
                    setErrors(tryUpdate((d) => { d.vnets.find((x) => x.id === vnetId)!.subnets.find((x) => x.id === s.id)!.delegations = v ? [v] : undefined; }));
                  }}>
                    <option value="">None</option>
                    <option value={DNS_RESOLVER_DELEGATION}>{DNS_RESOLVER_DELEGATION}</option>
                  </select>
                </td>
                <td>
                  <select aria-label={`Private endpoint network policies for ${s.name}`} value={s.privateEndpointNetworkPolicies ?? "Disabled"}
                    onChange={(e) => update((d) => { const x = d.vnets.find((v) => v.id === vnetId)!.subnets.find((y) => y.id === s.id)!; x.privateEndpointNetworkPolicies = e.target.value === "Disabled" ? undefined : e.target.value as PrivateEndpointNetworkPolicies; })}>
                    <option value="Disabled">Disabled</option>
                    <option value="NetworkSecurityGroupEnabled">Network security groups</option>
                    <option value="RouteTableEnabled">Route tables</option>
                    <option value="Enabled">Both</option>
                  </select>
                </td>
                <td><button type="button" className="link" onClick={() => {
                  const inUse = t.vms.filter((m) => m.subnetId === s.id).length + (t.privateEndpoints ?? []).filter((p) => p.subnetId === s.id).length;
                  if (inUse) { alert(`${s.name} has ${inUse} network interface(s) in it. Azure won't delete a subnet that's in use.`); return; }
                  const ep = resolverEndpointInSubnet(t, s.id);
                  if (ep) { alert(`${s.name} is used by ${ep.kind} endpoint ${ep.resolver.name}/${ep.name}. Delete the endpoint first.`); return; }
                  if (confirm(`Delete subnet ${s.name}?`)) update((d) => { const v = d.vnets.find((x) => x.id === vnetId)!; v.subnets = v.subnets.filter((x) => x.id !== s.id); });
                }}>Delete</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function AddPeering({ t, vnetId, tryUpdate, onClose }: { t: Topology; vnetId: string; tryUpdate: TryEdit; onClose: () => void }) {
  const { canSee } = useStore();
  const local = t.vnets.find((v) => v.id === vnetId)!;
  const unpeered = t.vnets.filter((v) => v.id !== vnetId && !t.peerings.some((p) => p.localVnetId === vnetId && p.remoteVnetId === v.id));
  // Learn (virtual-network-manage-peering): the list only holds VNets you can read; without read
  // access you tick "I know my resource ID" and paste the remote VNet's resource ID.
  const candidates = unpeered.filter((v) => canSee("vnets", v.id));
  const [byId, setById] = useState(candidates.length === 0);
  const [resourceId, setResourceId] = useState("");
  const [remoteId, setRemoteId] = useState(candidates[0]?.id ?? "");
  const remote = byId ? vnetByResourceId(t, resourceId) : t.vnets.find((v) => v.id === remoteId);
  const short = (n: string) => n.replace(/^vnet-/, "");
  const [fwdLocal, setFwdLocal] = useState(false);
  const [fwdRemote, setFwdRemote] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  if (!unpeered.length) return <div className="panel"><p>{local.name} is already peered with every other virtual network.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  return (
    <form className="panel" onSubmit={(e) => {
      e.preventDefault();
      if (!remote) { setErrors([byId ? `Resource ID '${resourceId.trim()}' isn't a virtual network in this lab. It looks like ${resourceScopeByName("vnets", "<name>")}.` : "Pick a remote virtual network."]); return; }
      if (remote.id === local.id) { setErrors(["A virtual network can't be peered with itself."]); return; }
      if (t.peerings.some((p) => p.localVnetId === local.id && p.remoteVnetId === remote.id)) { setErrors([`${local.name} is already peered with that virtual network.`]); return; }
      const errs = tryUpdate((d) => {
        d.peerings.push({ id: newId("peer"), name: `${short(local.name)}-to-${short(remote.name)}`, localVnetId: local.id, remoteVnetId: remote.id, allowForwardedTraffic: fwdLocal });
        d.peerings.push({ id: newId("peer"), name: `${short(remote.name)}-to-${short(local.name)}`, localVnetId: remote.id, remoteVnetId: local.id, allowForwardedTraffic: fwdRemote });
      });
      setErrors(errs);
      if (!errs.length) onClose();
    }}>
      <h3>Add peering</h3>
      <p className="hint">Creates both links, like the portal does. Peering isn't transitive and the address spaces mustn't overlap.</p>
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong> Nothing was created.<ul>{errors.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      <label className="inline-check"><input type="checkbox" checked={byId} onChange={(e) => setById(e.target.checked)} /> I know my resource ID</label>
      {byId ? (
        <label>Resource ID
          <input className="mono" value={resourceId} onChange={(e) => setResourceId(e.target.value)} placeholder={resourceScopeByName("vnets", "vnet-name")} spellCheck={false} />
        </label>
      ) : candidates.length ? (
        <label>Remote virtual network
          <select value={remoteId} onChange={(e) => setRemoteId(e.target.value)}>{candidates.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.addressSpaces.join(", ")})</option>)}</select>
        </label>
      ) : <p className="hint">You can't read any other virtual network, so none are listed. Use the remote network's resource ID.</p>}
      <Toggle label={`Allow forwarded traffic into ${local.name}`} checked={fwdLocal} onChange={setFwdLocal} />
      <Toggle label={`Allow forwarded traffic into ${remote && (canSee("vnets", remote.id) || !byId) ? remote.name : "the remote network"}`} checked={fwdRemote} onChange={setFwdRemote} />
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

/**
 * VNet "DNS servers" setting (dhcpOptions.dnsServers). Learn
 * (virtual-networks-name-resolution-for-vms-and-role-instances): with custom servers, private DNS
 * zones linked to this VNet aren't queried unless the server forwards to 168.63.129.16, and VMs
 * pick up a change when they renew their DHCP lease.
 */
function DnsServers({ t, vnetId, tryUpdate }: { t: Topology; vnetId: string; tryUpdate: TryEdit }) {
  const vnet = t.vnets.find((v) => v.id === vnetId)!;
  const [custom, setCustom] = useState(!!vnet.dnsServers?.length);
  const [list, setList] = useState((vnet.dnsServers ?? []).join("\n"));
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const reach = new Set([vnetId, ...peeredVnets(t, vnetId).map((v) => v.id)]);
  const servers = t.vms.filter((m) => m.dnsServer && m.privateIp);
  const warnings = validate(t).filter((i) => i.severity === "warning" && i.resource === vnet.name && /DNS server/.test(i.message));
  const overrides = t.vms.filter((m) => m.nicDnsServers?.length && findSubnet(t, m.subnetId)?.vnet.id === vnetId);
  const save = () => {
    const ips = custom ? list.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean) : [];
    if (custom && !ips.length) { setErrors(["Add at least one DNS server IP address, or choose Default (Azure-provided)."]); return; }
    const errs = tryUpdate((d) => { const v = d.vnets.find((x) => x.id === vnetId)!; if (ips.length) v.dnsServers = ips; else delete v.dnsServers; });
    setErrors(errs);
    setSaved(!errs.length);
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <h3>DNS servers</h3>
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      {saved && !errors.length && <div className="banner ok" role="status">Saved. In Azure, VMs pick this up when they renew their DHCP lease (ipconfig /renew or a restart); here it applies straight away.</div>}
      <fieldset className="plain">
        <legend className="sr-only">DNS servers</legend>
        <label className="inline-check"><input type="radio" name="dns-mode" checked={!custom} onChange={() => { setCustom(false); setSaved(false); }} /> Default (Azure-provided)</label>
        <label className="inline-check"><input type="radio" name="dns-mode" checked={custom} onChange={() => { setCustom(true); setSaved(false); }} /> Custom</label>
      </fieldset>
      {custom && (
        <>
          <label>DNS server IP addresses (one per line, tried in order)
            <textarea className="mono" rows={3} value={list} placeholder="10.0.1.10" onChange={(e) => { setList(e.target.value); setSaved(false); }} />
          </label>
          {servers.length > 0 && (
            <p className="hint">DNS servers in this lab: {servers.map((m, i) => {
              const where = findSubnet(t, m.subnetId)?.vnet;
              return <span key={m.id}>{i > 0 && ", "}<a href={href("vms", m.id, "networking")}>{m.name}</a> <span className="mono">{m.privateIp}</span>{where && !reach.has(where.id) ? " (not reachable from here)" : ""}</span>;
            })}. You can also add <span className="mono">{AZURE_DNS}</span>.</p>
          )}
          {servers.length === 0 && <p className="hint">No VM runs a DNS server yet. Turn on the DNS server role on a VM's Networking tab.</p>}
          {(t.firewalls ?? []).length > 0 && (
            <p className="hint">Azure Firewall DNS proxy: {(t.firewalls ?? []).map((f, i) => {
              const d = firewallDns(t, f);
              return <span key={f.id}>{i > 0 && ", "}<a href={href("firewalls", f.id)}>{f.name}</a> <span className="mono">{firewallPrivateIp(t, f)}</span> ({d.policy ? <a href={href("fwpolicies", d.policy.id, "dns")}>{d.proxy ? "proxy on" : "proxy off"}</a> : "no policy"})</span>;
            })}.</p>
          )}
          {(t.dnsResolvers ?? []).some((r) => r.inboundEndpoints.length) && (
            <p className="hint">DNS private resolver inbound endpoints: {(t.dnsResolvers ?? []).flatMap((r) => r.inboundEndpoints.map((ep) => ({ r, ep }))).map(({ r, ep }, i) => (
              <span key={ep.id}>{i > 0 && ", "}<a href={href("dnsresolvers", r.id, "inbound")}>{r.name}/{ep.name}</a> <span className="mono">{inboundEndpointIp(t, ep)}</span>{!reach.has(r.vnetId) ? " (not reachable from here)" : ""}</span>
            ))}.</p>
          )}
        </>
      )}
      {(() => { const rs = rulesetForVnet(t, vnetId); return rs ? <p className="hint">Linked to DNS forwarding ruleset <a href={href("dnsrulesets", rs.ruleset.id)}>{rs.ruleset.name}</a>: {custom ? "it only applies while this virtual network uses Azure-provided DNS." : "queries Azure DNS can't answer from linked private zones are matched against its rules first."}</p> : null; })()}
      <p className="hint">With custom DNS servers, Azure stops querying the private DNS zones linked to this virtual network for its VMs and gives them the placeholder DNS suffix reddog.microsoft.com. Private zones only resolve if the DNS server forwards to {AZURE_DNS}, and then it's the zones linked to the DNS server's own virtual network that answer. Queries to a custom DNS server are normal UDP 53 traffic, so NSGs and route tables on the way can block them; queries to Azure DNS can only be blocked by an NSG rule using the AzurePlatformDNS tag.</p>
      {overrides.length > 0 && <p className="hint">Not used by {overrides.map((m, i) => <span key={m.id}>{i > 0 && ", "}<a href={href("vms", m.id, "networking")}>{m.name}</a></span>)}: {overrides.length === 1 ? "its network interface sets" : "their network interfaces set"} DNS servers, which override this setting.</p>}
      {warnings.map((w) => <div key={w.message} className="banner bad" role="note">{w.message}</div>)}
      <div className="actions"><button className="cmd primary" type="submit">Save</button></div>
    </form>
  );
}
