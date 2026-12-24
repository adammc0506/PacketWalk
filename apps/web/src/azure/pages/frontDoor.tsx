import { fdEndpointHost, fdOriginEnabled, fdPriority, fdRouteEnabled, fdWeight, FD_DEFAULT_SAMPLE_SIZE, FD_DEFAULT_SUCCESSFUL_SAMPLES, FRONT_DOOR_BACKEND_PREFIX, FRONT_DOOR_IP, frontDoorOriginHealth, INTERNET_SOURCE, blobHost, walk, type FdOriginGroup, type FdProtocol, type FdRoute, type FrontDoorProfile, type Topology, type Trace } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";
import { CreatePanel, usePlacement } from "./create";
import { TraceView } from "./troubleshoot";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "endpoints", label: "Endpoints", group: "Settings" },
  { key: "origingroups", label: "Origin groups", group: "Settings" },
  { key: "routes", label: "Routes", group: "Settings" },
  { key: "test", label: "Test a request", group: "Help" },
];

const skuLabel = (p: FrontDoorProfile) => (p.sku === "Premium_AzureFrontDoor" ? "Premium" : "Standard");

/** Public addresses and host names in the lab that can be origins. */
function originChoices(t: Topology): { value: string; label: string }[] {
  return [
    ...(t.loadBalancers ?? []).flatMap((l) => l.frontends.filter((f) => f.publicIp).map((f) => ({ value: f.publicIp!, label: `${l.name} (public load balancer)` }))),
    ...(t.appGateways ?? []).filter((g) => g.publicIp).map((g) => ({ value: g.publicIp!, label: `${g.name} (application gateway)` })),
    ...(t.firewalls ?? []).map((f) => ({ value: f.publicIp, label: `${f.name} (firewall DNAT)` })),
    ...(t.storageAccounts ?? []).map((s) => ({ value: blobHost(s), label: `${s.name} (storage blob)` })),
  ];
}

export function FrontDoorPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const p = (t.frontDoors ?? []).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  if (!p) return <NotFound>Front Door profile not found.</NotFound>;
  const edit = (fn: (x: FrontDoorProfile) => void) => {
    const errs = tryUpdate((d) => fn(d.frontDoors!.find((x) => x.id === id)!));
    setErrors(errs);
    return errs;
  };
  const banner = errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>;

  return (
    <Blade crumbs={[{ label: "Front Door profiles", to: href("frontdoors") }, { label: p.name }]} title={p.name} type={`Front Door ${skuLabel(p)}`} icon="i-afd" menu={MENU} active={tab} base={["frontdoors", id]}
      commands={<DeleteCmd what={p.name} back={href("frontdoors")} blocker={() => null}
        onDelete={() => update((d) => { d.frontDoors = (d.frontDoors ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Tier", skuLabel(p)],
            ["Location", "Global"],
            ["Endpoints", p.endpoints.length ? p.endpoints.map((e) => <div key={e.name} className="mono">{fdEndpointHost(e.name)}</div>) : "None"],
            ["Origin groups", p.originGroups.length],
            ["Routes", p.routes.length],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <p className="hint">Front Door is a global HTTP(S) reverse proxy. A request reaches the nearest edge (every endpoint resolves to the simulated anycast address <span className="mono">{FRONT_DOOR_IP}</span>), its host picks the endpoint, its protocol and path pick a route, and the route's origin group picks a healthy origin by priority, then weight. Front Door opens its own connection to the origin from the <span className="mono">AzureFrontDoor.Backend</span> service tag (simulated as {FRONT_DOOR_BACKEND_PREFIX}), so origin NSGs must allow that tag. A route that matches nothing gives 404; an origin that doesn't answer gives 504.</p>
          <p className="hint">Test it under <a href={href("frontdoors", id, "test")}>Test a request</a>, from Connection troubleshoot's Internet client, or with <span className="mono">curl http://{p.endpoints[0] ? fdEndpointHost(p.endpoints[0].name) : "<endpoint>"}/</span> from a VM with outbound internet access.</p>
        </>
      )}
      {tab === "endpoints" && (
        <>
          {banner}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Endpoint</th><th>Host name</th><th>Routes</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{p.endpoints.map((e) => (
              <tr key={e.name}><td>{e.name}</td><td className="mono">{fdEndpointHost(e.name)}</td><td>{p.routes.filter((r) => r.endpoint === e.name).map((r) => r.name).join(", ") || "None"}</td>
                <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.endpoints = x.endpoints.filter((y) => y.name !== e.name); x.routes = x.routes.filter((r) => r.endpoint !== e.name); })}>Delete</button></td></tr>
            ))}</tbody>
          </table></div>
          <NameForm label="New endpoint name" button="+ Add endpoint" onAdd={(n) => edit((x) => { x.endpoints.push({ name: n }); })} />
          <p className="hint">Front Door names each endpoint <span className="mono">&lt;name&gt;-&lt;hash&gt;.z01.azurefd.net</span>. Deleting an endpoint deletes its routes. Custom domains aren't simulated yet.</p>
        </>
      )}
      {tab === "origingroups" && (
        <>
          {banner}
          {p.originGroups.map((g) => <OriginGroupPanel key={g.name} profile={p} group={g} edit={edit} />)}
          {!p.originGroups.length && <p className="hint">No origin groups yet.</p>}
          <NameForm label="New origin group name" button="+ Add origin group" onAdd={(n) => edit((x) => { x.originGroups.push({ name: n, probe: { path: "/", protocol: "Http", method: "HEAD", intervalSeconds: 30 }, origins: [] }); })} />
        </>
      )}
      {tab === "routes" && (
        <>
          {banner}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Route</th><th>Endpoint</th><th>Patterns to match</th><th>Accepted protocols</th><th>Origin group</th><th>Forwarding</th><th>Enabled</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{p.routes.map((r) => (
              <tr key={r.name}><td>{r.name}</td><td>{r.endpoint}</td><td className="mono">{r.patterns.join(", ")}</td><td>{r.protocols.map((x) => x.toUpperCase()).join(", ")}</td><td>{r.originGroup}</td><td>{r.forwardingProtocol}</td>
                <td><input type="checkbox" aria-label={`Route ${r.name} enabled`} checked={fdRouteEnabled(r)} onChange={(e) => edit((x) => { const y = x.routes.find((z) => z.name === r.name)!; y.enabled = e.target.checked ? undefined : false; })} /></td>
                <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.routes = x.routes.filter((y) => y.name !== r.name); })}>Delete</button></td></tr>
            ))}</tbody>
          </table></div>
          {!p.routes.length && <p className="hint">No routes: every request gets 404.</p>}
          <RouteForm profile={p} onAdd={(r) => edit((x) => { x.routes.push(r); })} />
          <p className="hint">Front Door matches the most specific route: protocol, then path (an exact path first, then the longest wildcard such as <span className="mono">/images/*</span>). A <span className="mono">*</span> is only allowed at the end, after a slash, and patterns are case insensitive.</p>
        </>
      )}
      {tab === "test" && <TestRequest profile={p} />}
    </Blade>
  );
}

function NameForm({ label, button, onAdd }: { label: string; button: string; onAdd: (name: string) => string[] }) {
  const [v, setV] = useState("");
  return (
    <form className="actions" onSubmit={(e) => { e.preventDefault(); if (v.trim() && !onAdd(v.trim()).length) setV(""); }}>
      <input aria-label={label} placeholder={label} value={v} onChange={(e) => setV(e.target.value)} />
      <button className="cmd" type="submit" disabled={!v.trim()}>{button}</button>
    </form>
  );
}

function OriginGroupPanel({ profile, group, edit }: { profile: FrontDoorProfile; group: FdOriginGroup; edit: (fn: (x: FrontDoorProfile) => void) => string[] }) {
  const { topology: t } = useStore();
  const health = frontDoorOriginHealth(t, group);
  const g = (x: FrontDoorProfile) => x.originGroups.find((y) => y.name === group.name)!;
  const probe = group.probe;
  return (
    <div className="panel">
      <h3>{group.name}</h3>
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Origin</th><th>Host name</th><th>Priority</th><th>Weight</th><th>Enabled</th><th>Health</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{group.origins.map((o) => {
          const h = health.find((x) => x.name === o.name);
          return (
            <tr key={o.name}><td>{o.name}</td><td className="mono">{o.hostName}{o.originHostHeader && o.originHostHeader !== o.hostName ? ` (host header ${o.originHostHeader})` : ""}</td><td>{fdPriority(o)}</td><td>{fdWeight(o)}</td>
              <td><input type="checkbox" aria-label={`Origin ${o.name} enabled`} checked={fdOriginEnabled(o)} onChange={(e) => edit((x) => { const y = g(x).origins.find((z) => z.name === o.name)!; y.enabled = e.target.checked ? undefined : false; })} /></td>
              <td><Status value={!h?.enabled ? "Disabled" : h.healthy ? "Healthy" : "Unhealthy"} /><div className="hint">{h?.reason}</div></td>
              <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { g(x).origins = g(x).origins.filter((z) => z.name !== o.name); })}>Delete</button></td></tr>
          );
        })}</tbody>
      </table></div>
      {!group.origins.length && <p className="hint">No origins yet.</p>}
      <OriginForm onAdd={(o) => edit((x) => { g(x).origins.push(o); })} />
      <form className="form-grid" onSubmit={(e) => e.preventDefault()}>
        <label className="inline-check"><input type="checkbox" checked={!!probe} onChange={(e) => edit((x) => { g(x).probe = e.target.checked ? { path: "/", protocol: "Http", method: "HEAD", intervalSeconds: 30 } : undefined; })} /> Health probes enabled</label>
        {probe && <>
          <label>Probe path<input className="mono" defaultValue={probe.path} onBlur={(e) => { if (e.target.value !== probe.path) edit((x) => { g(x).probe!.path = e.target.value; }); }} /></label>
          <label>Protocol<select value={probe.protocol} onChange={(e) => edit((x) => { g(x).probe!.protocol = e.target.value as FdProtocol; })}><option value="Http">HTTP</option><option value="Https">HTTPS</option></select></label>
          <label>Method<select value={probe.method} onChange={(e) => edit((x) => { g(x).probe!.method = e.target.value as "HEAD" | "GET"; })}><option>HEAD</option><option>GET</option></select></label>
          <label>Interval (seconds)<input type="number" min={1} defaultValue={probe.intervalSeconds} onBlur={(e) => { const n = Number(e.target.value); if (n !== probe.intervalSeconds) edit((x) => { g(x).probe!.intervalSeconds = n; }); }} /></label>
        </>}
      </form>
      <p className="hint">Load balancing: sample size {group.sampleSize ?? FD_DEFAULT_SAMPLE_SIZE}, successful samples required {group.successfulSamplesRequired ?? FD_DEFAULT_SUCCESSFUL_SAMPLES}, latency sensitivity {group.additionalLatencyMs ?? 0} ms. A probe is healthy only on 200 OK, using the origin's HTTP or HTTPS port. If every origin fails, Front Door sends traffic round robin to all of them. Probes can be off only with a single enabled origin. Latency isn't simulated, so priority then weight decide.</p>
      {profile.routes.some((r) => r.originGroup === group.name) ? null : <p className="hint">No route uses this origin group yet.</p>}
    </div>
  );
}

function OriginForm({ onAdd }: { onAdd: (o: FdOriginGroup["origins"][number]) => string[] }) {
  const { topology: t } = useStore();
  const choices = originChoices(t);
  const [name, setName] = useState("");
  const [host, setHost] = useState(choices[0]?.value ?? "");
  const [priority, setPriority] = useState(1);
  const [weight, setWeight] = useState(50);
  const [listId] = useState(() => `fd-origins-${Math.random().toString(36).slice(2, 7)}`);
  return (
    <form className="form-grid" onSubmit={(e) => {
      e.preventDefault();
      const isBlob = host.trim().endsWith(".blob.core.windows.net");
      if (!onAdd({ name: name.trim(), hostName: host.trim(), priority: priority === 1 ? undefined : priority, weight: weight === 50 ? undefined : weight, ...(isBlob ? { originHostHeader: host.trim() } : {}) }).length) setName("");
    }}>
      <label>Origin name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Host name or public IP<input className="mono" list={listId} value={host} onChange={(e) => setHost(e.target.value)} required />
        <datalist id={listId}>{choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</datalist></label>
      <label>Priority<input type="number" min={1} max={5} value={priority} onChange={(e) => setPriority(Number(e.target.value))} /></label>
      <label>Weight<input type="number" min={1} max={1000} value={weight} onChange={(e) => setWeight(Number(e.target.value))} /></label>
      <div className="actions"><button className="cmd" type="submit">+ Add origin</button></div>
    </form>
  );
}

function RouteForm({ profile, onAdd }: { profile: FrontDoorProfile; onAdd: (r: FdRoute) => string[] }) {
  const [name, setName] = useState(`route-${profile.routes.length + 1}`);
  const [endpoint, setEndpoint] = useState(profile.endpoints[0]?.name ?? "");
  const [group, setGroup] = useState(profile.originGroups[0]?.name ?? "");
  const [patterns, setPatterns] = useState("/*");
  const [http, setHttp] = useState(true);
  const [https, setHttps] = useState(true);
  const [fwd, setFwd] = useState<FdRoute["forwardingProtocol"]>("MatchRequest");
  if (!profile.endpoints.length || !profile.originGroups.length) return <p className="hint">Add an endpoint and an origin group before adding a route.</p>;
  return (
    <form className="panel" onSubmit={(e) => {
      e.preventDefault();
      const r: FdRoute = { name: name.trim(), endpoint, originGroup: group, patterns: patterns.split(",").map((x) => x.trim()).filter(Boolean), protocols: [...(http ? ["Http" as const] : []), ...(https ? ["Https" as const] : [])], forwardingProtocol: fwd };
      if (!onAdd(r).length) setName(`route-${profile.routes.length + 2}`);
    }}>
      <h3>Add a route</h3>
      <div className="form-grid">
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
        <label>Endpoint<select value={endpoint} onChange={(e) => setEndpoint(e.target.value)}>{profile.endpoints.map((x) => <option key={x.name}>{x.name}</option>)}</select></label>
        <label>Patterns to match (comma separated)<input className="mono" value={patterns} onChange={(e) => setPatterns(e.target.value)} /></label>
        <fieldset className="plain"><legend>Accepted protocols</legend>
          <label className="inline-check"><input type="checkbox" checked={http} onChange={(e) => setHttp(e.target.checked)} /> HTTP</label>
          <label className="inline-check"><input type="checkbox" checked={https} onChange={(e) => setHttps(e.target.checked)} /> HTTPS</label>
        </fieldset>
        <label>Origin group<select value={group} onChange={(e) => setGroup(e.target.value)}>{profile.originGroups.map((x) => <option key={x.name}>{x.name}</option>)}</select></label>
        <label>Forwarding protocol<select value={fwd} onChange={(e) => setFwd(e.target.value as FdRoute["forwardingProtocol"])}><option value="HttpOnly">HTTP only</option><option value="HttpsOnly">HTTPS only</option><option value="MatchRequest">Match incoming request</option></select></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Add route</button></div>
    </form>
  );
}

function TestRequest({ profile }: { profile: FrontDoorProfile }) {
  const { topology: t, recordTest } = useStore();
  const [endpoint, setEndpoint] = useState(profile.endpoints[0]?.name ?? "");
  const [proto, setProto] = useState<FdProtocol>("Https");
  const [path, setPath] = useState("/");
  const [trace, setTrace] = useState<Trace | null>(null);
  if (!profile.endpoints.length) return <p className="hint">Add an endpoint first.</p>;
  const host = fdEndpointHost(endpoint);
  const run = () => {
    const port = proto === "Https" ? 443 : 80;
    const uri = (path.trim() || "/").replace(/ /g, "%20");
    const r = walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: FRONT_DOOR_IP, protocol: "Tcp", port, fqdn: host, http: { method: "GET", uri, headers: { host, "user-agent": "curl/8.5.0", accept: "*/*" } } });
    setTrace(r);
    recordTest(INTERNET_SOURCE, FRONT_DOOR_IP, `Internet → ${host}${uri} ${proto.toUpperCase()}`, r);
  };
  return (
    <div className="stack">
      <form className="panel" onSubmit={(e) => { e.preventDefault(); run(); }}>
        <p className="hint">Sends a GET from the Internet client to an endpoint and follows it through route matching, origin selection and Front Door's connection to the origin.</p>
        <div className="form-grid">
          <label>Endpoint<select value={endpoint} onChange={(e) => setEndpoint(e.target.value)}>{profile.endpoints.map((x) => <option key={x.name} value={x.name}>{fdEndpointHost(x.name)}</option>)}</select></label>
          <label>Protocol<select value={proto} onChange={(e) => setProto(e.target.value as FdProtocol)}><option value="Https">HTTPS (443)</option><option value="Http">HTTP (80)</option></select></label>
          <label>Path and query<input className="mono" value={path} onChange={(e) => setPath(e.target.value)} /></label>
        </div>
        <div className="actions"><button className="cmd primary" type="submit">Send request</button></div>
      </form>
      {trace && <>
        {trace.gateway && <div className={`banner ${trace.gateway.status === 200 ? "ok" : "bad"}`}><strong>HTTP {trace.gateway.status}</strong>: {trace.gateway.detail}</div>}
        <TraceView trace={trace} />
      </>}
    </div>
  );
}

export function CreateFrontDoor({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const choices = originChoices(t);
  const [name, setName] = useState(`afd-${(t.frontDoors?.length ?? 0) + 1}`);
  const [sku, setSku] = useState<FrontDoorProfile["sku"]>("Standard_AzureFrontDoor");
  const [endpoint, setEndpoint] = useState("web");
  const [origin, setOrigin] = useState(choices[0]?.value ?? "");
  const place = usePlacement();
  return (
    <CreatePanel title="Create Front Door profile (quick create)" onClose={onClose} apply={() => tryUpdate((d) => {
      const host = origin.trim();
      const isBlob = host.endsWith(".blob.core.windows.net");
      (d.frontDoors ??= []).push({
        id: newId("afd"), name: name.trim(), ...place.meta, sku,
        endpoints: [{ name: endpoint.trim() }],
        originGroups: host ? [{ name: "default-origin-group", probe: { path: "/", protocol: "Http", method: "HEAD", intervalSeconds: 30 }, origins: [{ name: "default-origin", hostName: host, ...(isBlob ? { originHostHeader: host } : {}) }] }] : [],
        routes: host ? [{ name: "default-route", endpoint: endpoint.trim(), originGroup: "default-origin-group", patterns: ["/*"], protocols: ["Http", "Https"], forwardingProtocol: "MatchRequest" }] : [],
      });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Tier<select value={sku} onChange={(e) => setSku(e.target.value as FrontDoorProfile["sku"])}><option value="Standard_AzureFrontDoor">Standard</option><option value="Premium_AzureFrontDoor">Premium</option></select></label>
      <label>Endpoint name<input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} required /></label>
      <label>Origin host name (optional)<input className="mono" list="fd-create-origins" value={origin} onChange={(e) => setOrigin(e.target.value)} placeholder="203.0.113.100" />
        <datalist id="fd-create-origins">{choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</datalist></label>
      <p className="hint">Like the portal's quick create: one endpoint, one origin group with health probes (HEAD / over HTTP every 30 seconds) and one route for <span className="mono">/*</span> on HTTP and HTTPS. Premium's Private Link origins and WAF aren't simulated yet.</p>
      {place.field}
    </CreatePanel>
  );
}
