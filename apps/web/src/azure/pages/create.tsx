import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { CreateErCircuit } from "./expressRoute";
import { CreateFrontDoor } from "./frontDoor";
import { BLOB_PRIVATELINK_ZONE, inLabResourceGroup, LAB_LOCATION, LOCATIONS, placementLike, placementOf, RESOURCE_GROUP, resourceGroupsOf, SPECIAL_SUBNETS, SUBSCRIPTION_ID, subscriptionName, subscriptionsOf, type Topology } from "@packetwalk/engine";
import { failTitle } from "../ui";
import { useStore } from "../store";
import { defaultGroups, newId } from "../templates";
import type { TypeKey } from "./lists";
import { CreateLoadBalancer } from "./loadBalancer";
import { CreateNatGateway } from "./natGateway";
import { CreateRouteServer } from "./routeServer";
import { CreateConnection, CreateLocalGateway, CreateVpnGateway } from "./vpnGateway";
import { CreateAppGateway } from "./appGateway";
import { CreateWafPolicy } from "./wafPolicy";
import { CreateDnsResolver, CreateDnsRuleset } from "./dnsResolver";

/** Shared create panel: runs a validated update and shows Azure-style errors if it's refused. */
export function CreatePanel({ title, onClose, apply, children, submit: submitLabel = "Create" }: { title: string; onClose: () => void; apply: () => string[]; children: ReactNode; submit?: string }) {
  const [errors, setErrors] = useState<string[]>([]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const errs = apply();
    if (errs.length) setErrors(errs);
    else onClose();
  };
  return (
    <form className="panel" onSubmit={submit}>
      <h3>{title}</h3>
      {errors.length > 0 && (
        <div className="banner bad" role="alert">
          <strong>{failTitle(errors)}</strong> Nothing was changed.
          <ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul>
        </div>
      )}
      <div className="form-grid">{children}</div>
      <div className="actions"><button className="cmd primary" type="submit">{submitLabel}</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function CreateForm({ kind, onClose }: { kind: TypeKey; onClose: () => void }) {
  if (kind === "vnets") return <CreateVnet onClose={onClose} />;
  if (kind === "vms") return <CreateVm onClose={onClose} />;
  if (kind === "nsgs") return <CreateNamed onClose={onClose} kind="nsgs" />;
  if (kind === "firewalls") return <CreateFirewall onClose={onClose} />;
  if (kind === "fwpolicies") return <CreatePolicy onClose={onClose} />;
  if (kind === "dnszones") return <CreateDnsZone onClose={onClose} />;
  if (kind === "storage") return <CreateStorage onClose={onClose} />;
  if (kind === "privateendpoints") return <CreatePrivateEndpoint onClose={onClose} />;
  if (kind === "loadbalancers") return <CreateLoadBalancer onClose={onClose} />;
  if (kind === "natgateways") return <CreateNatGateway onClose={onClose} />;
  if (kind === "appgateways") return <CreateAppGateway onClose={onClose} />;
  if (kind === "wafpolicies") return <CreateWafPolicy onClose={onClose} />;
  if (kind === "dnsresolvers") return <CreateDnsResolver onClose={onClose} />;
  if (kind === "dnsrulesets") return <CreateDnsRuleset onClose={onClose} />;
  if (kind === "routeservers") return <CreateRouteServer onClose={onClose} />;
  if (kind === "vpngateways") return <CreateVpnGateway onClose={onClose} />;
  if (kind === "localgateways") return <CreateLocalGateway onClose={onClose} />;
  if (kind === "connections") return <CreateConnection onClose={onClose} />;
  if (kind === "ercircuits") return <CreateErCircuit onClose={onClose} />;
  if (kind === "frontdoors") return <CreateFrontDoor onClose={onClose} />;
  return <CreateNamed onClose={onClose} kind="routetables" />;
}

function CreatePolicy({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const [name, setName] = useState(`afwp-${(t.firewallPolicies?.length ?? 0) + 1}`);
  const rt = useRegionAndTag();
  return (
    <CreatePanel title="Create firewall policy" onClose={onClose} apply={() => tryUpdate((d) => {
      (d.firewallPolicies ??= []).push({ id: newId("afwp"), name: name.trim(), ...rt.meta, ruleCollectionGroups: defaultGroups() });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      {rt.fields}
      <p className="hint">Starts with the three default rule collection groups (DNAT 100, network 200, application 300) and no rules, so everything is denied.</p>
    </CreatePanel>
  );
}

function CreateFirewall({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const [vnetId, setVnetId] = useState(t.vnets[0]?.id ?? "");
  const vnet = t.vnets.find((v) => v.id === vnetId);
  const hasSubnet = !!vnet?.subnets.some((s) => s.name === "AzureFirewallSubnet");
  const octets = vnet?.addressSpaces[0]?.split(".") ?? ["10", "0"];
  const [range, setRange] = useState("");
  const [name, setName] = useState(`afw-${(t.firewalls?.length ?? 0) + 1}`);
  const policies = t.firewallPolicies ?? [];
  const [policyId, setPolicyId] = useState(policies[0]?.id ?? "new");
  const [policyName, setPolicyName] = useState(`afwp-${policies.length + 1}`);
  const used = new Set((t.firewalls ?? []).map((f) => f.publicIp));
  const pip = [...Array(200).keys()].map((i) => `203.0.113.${i + 10}`).find((ip) => !used.has(ip)) ?? "203.0.113.250";
  if (!t.vnets.length) return <div className="panel"><p>Create a virtual network first.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  const suggested = `${octets[0]}.${octets[1]}.250.0/26`;
  return (
    <CreatePanel title="Create firewall (Standard)" onClose={onClose} apply={() => tryUpdate((d) => {
      const v = d.vnets.find((x) => x.id === vnetId)!;
      let sn = v.subnets.find((s) => s.name === "AzureFirewallSubnet");
      if (!sn) { sn = { id: newId("snet"), name: "AzureFirewallSubnet", prefix: (range || suggested).trim() }; v.subnets.push(sn); }
      let pid = policyId;
      if (pid === "new") { pid = newId("afwp"); (d.firewallPolicies ??= []).push({ id: pid, name: policyName.trim(), ruleCollectionGroups: defaultGroups() }); }
      (d.firewalls ??= []).push({ id: newId("afw"), name: name.trim(), ...placementLike(v), subnetId: sn.id, publicIp: pip, policyId: pid });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Virtual network<select value={vnetId} onChange={(e) => setVnetId(e.target.value)}>{t.vnets.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
      {!hasSubnet && <label>AzureFirewallSubnet range (/26 or larger)<input className="mono" value={range} placeholder={suggested} onChange={(e) => setRange(e.target.value)} /></label>}
      <label>Firewall policy
        <select value={policyId} onChange={(e) => setPolicyId(e.target.value)}>
          {policies.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          <option value="new">Create new…</option>
        </select>
      </label>
      {policyId === "new" && <label>New policy name<input value={policyName} onChange={(e) => setPolicyName(e.target.value)} required /></label>}
      <p className="hint">Gets a new Standard public IP ({pip}, simulated) and the first usable address in AzureFirewallSubnet as its private IP.{!hasSubnet ? " The subnet is created for you." : ""} It goes in the virtual network's subscription, resource group and region.</p>
    </CreatePanel>
  );
}

/** Subscription and resource group, as on the portal's Basics tab. Default = the lab's rg-packetwalk. */
export function usePlacement() {
  const { topology: t } = useStore();
  const groups = resourceGroupsOf(t);
  const multiSub = subscriptionsOf(t).length > 1;
  const [key, setKey] = useState(`${SUBSCRIPTION_ID}/${RESOURCE_GROUP}`);
  const g = groups.find((x) => `${x.subscriptionId}/${x.name}` === key) ?? groups[0];
  const field = groups.length > 1 ? (
    <label>{multiSub ? "Subscription / resource group" : "Resource group"}
      <select value={key} onChange={(e) => setKey(e.target.value)}>
        {groups.map((x) => <option key={`${x.subscriptionId}/${x.name}`} value={`${x.subscriptionId}/${x.name}`}>{multiSub ? `${subscriptionName(t, x.subscriptionId)} / ${x.name}` : x.name}</option>)}
      </select>
    </label>
  ) : null;
  const meta: { subscriptionId?: string; resourceGroup?: string } = !g || inLabResourceGroup({ subscriptionId: g.subscriptionId, resourceGroup: g.name }) ? {} : { subscriptionId: g.subscriptionId, resourceGroup: g.name };
  return { field, meta };
}

/** Placement, region and an optional tag, as on the portal's Basics and Tags tabs. */
export function useRegionAndTag() {
  const place = usePlacement();
  const [location, setLocation] = useState(LAB_LOCATION);
  const [tag, setTag] = useState("");
  const fields = <>
    {place.field}
    <label>Region<select value={location} onChange={(e) => setLocation(e.target.value)}>{LOCATIONS.map((l) => <option key={l}>{l}</option>)}</select></label>
    <label>Tags (optional, name=value, comma separated)<input className="mono" value={tag} onChange={(e) => setTag(e.target.value)} placeholder="costCenter=1234" /></label>
  </>;
  const tags = Object.fromEntries(tag.split(",").map((p) => p.split("=")).filter(([k]) => k?.trim()).map(([k, ...v]) => [k.trim(), v.join("=").trim()]));
  const meta = { ...place.meta, ...(location !== LAB_LOCATION ? { location } : {}), ...(Object.keys(tags).length ? { tags } : {}) };
  return { fields, meta, setLocation };
}

/**
 * NSGs a subnet of a VNet with this placement and region can use. Learn (virtual-network-manage-subnet, subnet
 * settings): the network security group must exist "in the same subscription and location as the virtual network".
 */
export function nsgsFor(t: Topology, vnet: { subscriptionId?: string; location?: string }) {
  const sub = placementOf(vnet).subscriptionId;
  const loc = vnet.location || LAB_LOCATION;
  return t.nsgs.filter((n) => placementOf(n).subscriptionId === sub && ((n as { location?: string }).location || LAB_LOCATION) === loc);
}

function CreateVnet({ onClose }: { onClose: () => void }) {
  const rt = useRegionAndTag();
  const { topology: t, tryUpdate } = useStore();
  // Suggest the next free 10.x.0.0/16, so the default never overlaps.
  const used = new Set(t.vnets.flatMap((v) => v.addressSpaces.map((a) => a.split(".")[1])));
  const x = [...Array(250).keys()].find((i) => !used.has(String(i))) ?? 250;
  const [name, setName] = useState(`vnet-${t.vnets.length + 1}`);
  const [space, setSpace] = useState(`10.${x}.0.0/16`);
  const [subnet, setSubnet] = useState("snet-default");
  const [prefix, setPrefix] = useState(`10.${x}.1.0/24`);
  const [nsgId, setNsgId] = useState("");
  const nsgs = nsgsFor(t, rt.meta);
  return (
    <CreatePanel title="Create virtual network" onClose={onClose} apply={() => tryUpdate((d) => {
      const nsg = nsgs.some((n) => n.id === nsgId) ? nsgId : undefined;
      d.vnets.push({ id: newId("vnet"), name: name.trim(), ...rt.meta, addressSpaces: [space.trim()], subnets: subnet ? [{ id: newId("snet"), name: subnet.trim(), prefix: prefix.trim(), ...(nsg ? { nsgId: nsg } : {}) }] : [] });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>IPv4 address space<input className="mono" value={space} onChange={(e) => setSpace(e.target.value)} required /></label>
      <label>First subnet name<input value={subnet} onChange={(e) => setSubnet(e.target.value)} /></label>
      <label>First subnet range<input className="mono" value={prefix} onChange={(e) => setPrefix(e.target.value)} /></label>
      {subnet && <label>First subnet network security group
        <select value={nsgs.some((n) => n.id === nsgId) ? nsgId : ""} onChange={(e) => setNsgId(e.target.value)}>
          <option value="">None</option>
          {nsgs.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
        </select>
      </label>}
      {rt.fields}
    </CreatePanel>
  );
}

function CreateVm({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const rt = useRegionAndTag();
  const subnets = t.vnets.flatMap((v) => v.subnets.map((s) => ({ id: s.id, label: `${v.name} / ${s.name} (${s.prefix})` })));
  const [name, setName] = useState(`vm${String(t.vms.length + 1).padStart(2, "0")}`);
  const [os, setOs] = useState<"Linux" | "Windows">("Linux");
  const [subnetId, setSubnetId] = useState(subnets[0]?.id ?? "");
  const [ip, setIp] = useState("");
  const [ports, setPorts] = useState("80,443");
  // Learn (virtual-network-network-interface): the VM, its NIC and the VNet share a region and subscription.
  const vnetOf = (id: string) => t.vnets.find((v) => v.subnets.some((s) => s.id === id));
  const { setLocation } = rt;
  useEffect(() => { const v = vnetOf(subnetId); if (v) setLocation(v.location ?? LAB_LOCATION); }, [subnetId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!subnets.length) return <div className="panel"><p>Create a virtual network with a subnet first.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  return (
    <CreatePanel title="Create virtual machine (test machine)" onClose={onClose} apply={() => tryUpdate((d) => {
      d.vms.push({
        id: newId("vm"), name: name.trim(), os, subnetId, ...rt.meta, privateIp: ip.trim() || undefined,
        listeners: ports.split(",").map((p) => Number(p.trim())).filter((p) => p > 0 && p < 65536).map((port) => ({ protocol: "Tcp" as const, port })),
      });
    })}>
      <label>Virtual machine name<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={64} /></label>
      <label>Image<select value={os} onChange={(e) => setOs(e.target.value as "Linux" | "Windows")}><option>Linux</option><option>Windows</option></select></label>
      <label>Virtual network / subnet<select value={subnetId} onChange={(e) => setSubnetId(e.target.value)}>{subnets.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
      <label>Private IP (blank = dynamic)<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="next free address" /></label>
      <label>Listening TCP ports<input className="mono" value={ports} onChange={(e) => setPorts(e.target.value)} /></label>
      {rt.fields}
    </CreatePanel>
  );
}

function CreateNamed({ onClose, kind }: { onClose: () => void; kind: "nsgs" | "routetables" }) {
  const { topology: t, tryUpdate } = useStore();
  const isNsg = kind === "nsgs";
  const place = usePlacement();
  const [name, setName] = useState(isNsg ? `nsg-${t.nsgs.length + 1}` : `rt-${t.routeTables.length + 1}`);
  return (
    <CreatePanel title={isNsg ? "Create network security group" : "Create route table"} onClose={onClose} apply={() => tryUpdate((d) => {
      if (isNsg) d.nsgs.push({ id: newId("nsg"), name: name.trim(), ...place.meta, rules: [] });
      else d.routeTables.push({ id: newId("rt"), name: name.trim(), ...place.meta, routes: [] });
    })}>
      {place.field}
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
    </CreatePanel>
  );
}

function CreateDnsZone({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const [name, setName] = useState((t.privateDnsZones ?? []).some((z) => z.name === "contoso.internal") ? "" : "contoso.internal");
  const [vnetId, setVnetId] = useState("");
  const [reg, setReg] = useState(false);
  const place = usePlacement();
  return (
    <CreatePanel title="Create private DNS zone" onClose={onClose} apply={() => tryUpdate((d) => {
      const v = d.vnets.find((x) => x.id === vnetId);
      (d.privateDnsZones ??= []).push({ id: newId("pdz"), name: name.trim().toLowerCase().replace(/\.$/, ""), ...place.meta, records: [], links: v ? [{ name: `link-${v.name}`, vnetId: v.id, registrationEnabled: reg || undefined }] : [] });
    })}>
      {place.field}
      <label>Name<input className="mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="contoso.internal" required /></label>
      <label>Link to virtual network (optional)
        <select value={vnetId} onChange={(e) => setVnetId(e.target.value)}>
          <option value="">Don't link yet</option>
          {t.vnets.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
      </label>
      {vnetId && <label className="inline-check"><input type="checkbox" checked={reg} onChange={(e) => setReg(e.target.checked)} /> Enable autoregistration</label>}
      <p className="hint">Private DNS zones are global. A zone needs at least two labels, and only linked virtual networks can resolve its names.</p>
    </CreatePanel>
  );
}

function CreateStorage({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const n = (t.storageAccounts?.length ?? 0) + 1;
  const [name, setName] = useState(`stpacketwalk${String(n).padStart(2, "0")}`);
  const [pna, setPna] = useState<"Enabled" | "Disabled">("Enabled");
  const rt = useRegionAndTag();
  return (
    <CreatePanel title="Create storage account" onClose={onClose} apply={() => tryUpdate((d) => {
      (d.storageAccounts ??= []).push({ id: newId("st"), name: name.trim(), ...rt.meta, publicNetworkAccess: pna === "Disabled" ? "Disabled" : undefined });
    })}>
      <label>Storage account name<input className="mono" value={name} onChange={(e) => setName(e.target.value)} required maxLength={24} /></label>
      <p className="hint">3 to 24 lowercase letters and numbers. Blob endpoint: <code>{name.trim() || "name"}.blob.core.windows.net</code></p>
      <label>Public network access
        <select value={pna} onChange={(e) => setPna(e.target.value as "Enabled" | "Disabled")}>
          <option value="Enabled">Enabled from all networks</option>
          <option value="Disabled">Disabled (private endpoints only)</option>
        </select>
      </label>
      <p className="hint">Simulated as StorageV2, Standard LRS, HTTPS only. Only the blob service is modelled.</p>
      {rt.fields}
    </CreatePanel>
  );
}

function CreatePrivateEndpoint({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const accounts = t.storageAccounts ?? [];
  const subnets = t.vnets.flatMap((v) => v.subnets.filter((s) => SPECIAL_SUBNETS[s.name] === undefined).map((s) => ({ id: s.id, vnetId: v.id, label: `${v.name} / ${s.name} (${s.prefix})` })));
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const acct = accounts.find((a) => a.id === accountId);
  const [name, setName] = useState(acct ? `pe-${acct.name}` : "pe-1");
  const [subnetId, setSubnetId] = useState(subnets[0]?.id ?? "");
  const [integrate, setIntegrate] = useState(true);
  if (!accounts.length) return <div className="panel"><p>Create a storage account first: a private endpoint connects to a resource.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  if (!subnets.length) return <div className="panel"><p>Create a virtual network with a subnet first.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  const vnetId = subnets.find((s) => s.id === subnetId)?.vnetId;
  const vnetName = t.vnets.find((v) => v.id === vnetId)?.name;
  return (
    <CreatePanel title="Create private endpoint" onClose={onClose} apply={() => tryUpdate((d) => {
      let zoneIds: string[] = [];
      if (integrate && vnetId) {
        // As the portal does: use (or create) privatelink.blob.core.windows.net and link it to the endpoint's VNet.
        const zones = (d.privateDnsZones ??= []);
        let z = zones.find((x) => x.name.toLowerCase() === BLOB_PRIVATELINK_ZONE);
        if (!z) { z = { id: newId("pdz"), name: BLOB_PRIVATELINK_ZONE, records: [], links: [] }; zones.push(z); }
        if (!z.links.some((l) => l.vnetId === vnetId)) {
          const v = d.vnets.find((x) => x.id === vnetId)!;
          let ln = `link-${v.name}`;
          while (z.links.some((l) => l.name === ln)) ln += "-1";
          z.links.push({ name: ln, vnetId });
        }
        zoneIds = [z.id];
      }
      // Learn (private-endpoint-overview): same region and subscription as the virtual network; PacketWalk keeps its resource group too.
      (d.privateEndpoints ??= []).push({ id: newId("pe"), name: name.trim(), ...placementLike(d.vnets.find((x) => x.id === vnetId)), subnetId, storageAccountId: accountId, subresource: "blob", privateDnsZoneIds: zoneIds.length ? zoneIds : undefined });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Resource (storage account)
        <select value={accountId} onChange={(e) => { setAccountId(e.target.value); setName(`pe-${accounts.find((a) => a.id === e.target.value)?.name ?? "1"}`); }}>
          {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </label>
      <label>Target sub-resource<select value="blob" disabled><option value="blob">blob</option></select></label>
      <label>Virtual network / subnet<select value={subnetId} onChange={(e) => setSubnetId(e.target.value)}>{subnets.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
      <label className="inline-check"><input type="checkbox" checked={integrate} onChange={(e) => setIntegrate(e.target.checked)} /> Integrate with private DNS zone</label>
      <p className="hint">{integrate
        ? `Uses ${BLOB_PRIVATELINK_ZONE} (created if missing), links it to ${vnetName ?? "the endpoint's virtual network"} and adds a DNS zone group so the endpoint's A record is written for you. Other virtual networks still need their own link.`
        : "Without a zone, clients keep resolving the storage name to its public endpoint until you add DNS yourself."} The endpoint gets the next free IP in the subnet and goes in the virtual network's subscription, resource group and region.</p>
    </CreatePanel>
  );
}
