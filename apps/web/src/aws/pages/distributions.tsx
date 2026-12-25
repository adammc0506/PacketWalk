// CloudFront distributions. Names and steps follow https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/: DownloadDistValuesGeneral.html, DownloadDistValuesOrigin.html, DownloadDistValuesCacheBehavior.html, HowToDeleteDistribution.html and restrict-access-to-load-balancer.html.
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Status } from "../../shared/ui";
import { useAwsStore } from "../store";
import { Verdict } from "./wafVerdict";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, useAction } from "../ui";

const VIEWER = { "allow-all": "HTTP and HTTPS", "redirect-to-https": "Redirect HTTP to HTTPS", "https-only": "HTTPS only" };
const PROTOCOL = { "http-only": "HTTP only", "https-only": "HTTPS only", "match-viewer": "Match viewer" };
const METHODS = { read: "GET, HEAD", "read-options": "GET, HEAD, OPTIONS", all: "GET, HEAD, OPTIONS, PUT, POST, PATCH, DELETE" };
const Options = ({ of }: { of: Record<string, string> }) => <>{Object.entries(of).map(([k, label]) => <option key={k} value={k}>{label}</option>)}</>;

export function DistributionsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Distributions" }]} title="Distributions" type="Amazon CloudFront: one name at the edge of AWS's network, in front of load balancers and buckets" icon="i-cdn"
      commands={<Cmd onClick={() => setCreating(true)}>Create distribution</Cmd>}>
      <Equivalent cloud="aws" page="distributions" />
      {creating && <CreateDistribution onClose={() => setCreating(false)} />}
      {t.distributions.length === 0 ? <Empty>No distributions yet. Create one in front of an internet-facing <a href={awsHref("loadbalancers")}>Application Load Balancer</a> or a <a href={awsHref("buckets")}>bucket</a>.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>ID</th><th>Name</th><th>Domain name</th><th>Origins</th><th>Status</th></tr></thead>
            <tbody>{t.distributions.map((d) => <tr key={d.id}><td className="mono"><a href={awsHref("distributions", d.id)}>{d.id}</a></td><td><Name of={d} /></td><td className="mono">{d.domainName}</td><td>{d.origins.map((o) => o.id).join(", ")}</td><td><Status value={d.enabled ? "Enabled" : "Disabled"} /></td></tr>)}</tbody>
          </table>
        </div>
      )}
      <p className="hint">CloudFront is a global service: a distribution belongs to no Region and no VPC. PacketWalk shows which behavior a request matches, what the origin gets, and which errors come back. Caching, your own domain names and certificates, and functions aren't simulated.</p>
    </BladeLayout>
  );
}

// -- Origins

interface OriginDraft { source: string; id: string; path: string; protocol: keyof typeof PROTOCOL; httpPort: string; httpsPort: string; accessControl: boolean; headers: aws.CustomHeader[] }
/** Values are "lb <id>" and "s3 <name>". */
const sourcesOf = (t: aws.AwsTopology) => [...t.loadBalancers.filter((l) => !aws.isNetwork(l)).map((l) => ({ value: `lb ${l.id}`, label: `${l.name} (load balancer${l.scheme === "internal" ? ", internal" : ""})` })), ...t.buckets.map((b) => ({ value: `s3 ${b.id}`, label: `${b.id} (bucket)` }))];
const newOrigin = (source: string): OriginDraft => ({ source, id: "", path: "", protocol: "http-only", httpPort: "80", httpsPort: "443", accessControl: true, headers: [] });
/** The origin in a draft, or undefined when nothing is chosen. */
function originOf(t: aws.AwsTopology, d: OriginDraft): aws.DistributionOrigin | undefined {
  const [kind, ref] = d.source.split(" ");
  const more = { ...(d.id.trim() ? { id: d.id.trim() } : {}), path: d.path };
  if (kind === "s3") return aws.bucketOrigin(ref, { ...more, accessControl: d.accessControl });
  const l = t.loadBalancers.find((x) => x.id === ref);
  return l && aws.loadBalancerOrigin(l, { ...more, protocol: d.protocol, httpPort: Number(d.httpPort), httpsPort: Number(d.httpsPort), customHeaders: d.headers });
}

function OriginFields({ draft: d, onChange, named }: { draft: OriginDraft; onChange: (d: OriginDraft) => void; /** Its name can't change any more. */ named?: boolean }) {
  const { topology: t } = useAwsStore();
  const set = (c: Partial<OriginDraft>) => onChange({ ...d, ...c });
  const bucket = d.source.startsWith("s3 ");
  const sources = sourcesOf(t);
  return (
    <>
      <div className="form-grid">
        <label>Origin domain<select value={d.source} onChange={(e) => set({ source: e.target.value })}>{!sources.some((s) => s.value === d.source) && <option value={d.source}>Choose one</option>}{sources.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}</select></label>
        {!named && <label>Origin name (optional)<input value={d.id} onChange={(e) => set({ id: e.target.value })} placeholder="The domain name" /></label>}
        <label>Origin path (optional)<input className="mono" value={d.path} onChange={(e) => set({ path: e.target.value })} placeholder="/production" /></label>
        {!bucket && <label>Protocol<select value={d.protocol} onChange={(e) => set({ protocol: e.target.value as OriginDraft["protocol"] })}><Options of={PROTOCOL} /></select></label>}
        {!bucket && <label>HTTP port<input className="mono" value={d.httpPort} onChange={(e) => set({ httpPort: e.target.value })} /></label>}
        {!bucket && d.protocol !== "http-only" && <label>HTTPS port<input className="mono" value={d.httpsPort} onChange={(e) => set({ httpsPort: e.target.value })} /></label>}
      </div>
      {!bucket && d.headers.map((h, n) => {
        const change = (to: Partial<aws.CustomHeader>) => set({ headers: d.headers.map((x, k) => (k === n ? { ...x, ...to } : x)) });
        return (
          <fieldset className="aws-groups waf-statement" key={n}><legend>Custom header {n + 1}</legend>
            <div className="form-grid">
              <label>Header name<input className="mono" value={h.name} onChange={(e) => change({ name: e.target.value })} placeholder="X-Custom-Header" /></label>
              <label>Value<input className="mono" value={h.value} onChange={(e) => change({ value: e.target.value })} placeholder="random-value-1234567890" /></label>
            </div>
            <button type="button" className="link" aria-label={`Remove custom header ${n + 1}`} onClick={() => set({ headers: d.headers.filter((_, k) => k !== n) })}>Remove</button>
          </fieldset>
        );
      })}
      {!bucket && <div className="actions"><button type="button" className="cmd" onClick={() => set({ headers: [...d.headers, { name: "", value: "" }] })}>Add custom header</button></div>}
      {bucket && <fieldset className="aws-groups"><legend>Origin access</legend><label><input type="checkbox" className="aws-check" checked={d.accessControl} onChange={(e) => set({ accessControl: e.target.checked })} /> <span>Origin access control: CloudFront signs its requests</span></label></fieldset>}
      <p className="hint">{bucket ? "Buckets block public access, so CloudFront needs origin access control and a bucket policy that lets this distribution read." : "CloudFront connects over the internet, so the load balancer has to be internet-facing and let CloudFront in. Listeners here take only HTTP. On AWS, use HTTPS for this connection too. CloudFront adds custom headers to every request it sends here, in place of a visitor's header with the same name."}</p>
    </>
  );
}

const policyPart = (o?: aws.DistributionOrigin) => (o?.type === "bucket" ? { methods: "read" as const, originRequestPolicy: undefined } : { methods: "all" as const, originRequestPolicy: "AllViewer" as const });

function CreateDistribution({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [root, setRoot] = useState("");
  const [viewerProtocol, setViewer] = useState<aws.CacheBehavior["viewerProtocol"]>("redirect-to-https");
  const [draft, setDraft] = useState(() => newOrigin(sourcesOf(t)[0]?.value ?? ""));
  const [allow, setAllow] = useState(true);
  if (!sourcesOf(t).length) return <Empty>A distribution needs an origin. Create an <a href={awsHref("loadbalancers")}>Application Load Balancer</a> or a <a href={awsHref("buckets")}>bucket</a> first.</Empty>;
  const bucket = draft.source.startsWith("s3 ");
  const submit = () => { const origin = originOf(t, draft); const id = origin && run((d) => aws.createDistribution(d, { name, defaultRootObject: root, origin, behavior: { viewerProtocol }, updateBucketPolicy: bucket && allow })); if (id) window.location.hash = awsHref("distributions", String(id)); };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create distribution</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Distribution name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="shop" /></label>
        <label>Default root object (optional)<input className="mono" value={root} onChange={(e) => setRoot(e.target.value)} placeholder="index.html" /></label>
        <label>Viewer protocol policy<select value={viewerProtocol} onChange={(e) => setViewer(e.target.value as typeof viewerProtocol)}><Options of={VIEWER} /></select></label>
      </div>
      <h3>Origin</h3>
      <OriginFields draft={draft} onChange={setDraft} />
      {bucket && draft.accessControl && <label className="aws-tick"><input type="checkbox" className="aws-check" checked={allow} onChange={(e) => setAllow(e.target.checked)} /> <span>Also update the bucket policy, so that this distribution may read</span></label>}
      <p className="hint">Every path goes to this origin at first. Add more origins and behaviors afterwards. It works at once here; AWS takes some minutes to deploy it.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create distribution</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "general", label: "General" }, { key: "origins", label: "Origins" }, { key: "behaviors", label: "Behaviors" }, { key: "test", label: "Test" }];

export function DistributionPage({ id, tab = "general" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const d = t.distributions.find((x) => x.id === id);
  if (!d) return <AwsNotFound what="distribution" page="distributions" list="Distributions" />;
  return (
    <AwsBlade page="distributions" list="Distributions" resource={d} type="Distribution" icon="i-cdn" tabs={TABS} tab={tab}
      actions={<><Cmd onClick={() => run((x) => aws.setDistributionEnabled(x, id, !d.enabled))}>{d.enabled ? "Disable" : "Enable"}</Cmd><DeleteButton label="Delete distribution" back={awsHref("distributions")} run={run} action={(x) => aws.deleteDistribution(x, id)} confirmText={`Delete ${aws.labelOf(d)}? It can't be recovered.`} /></>}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && !d.enabled && <div className="banner warn">Disabled: CloudFront takes no requests for it. Only a disabled distribution can be deleted.</div>}
      {tab !== "tags" && aws.distributionWarnings(t, d).map((w) => <div key={w} className="banner warn">{w}</div>)}
      {tab === "general" && (
        <>
          <Essentials rows={[
            ["Distribution domain name", <span className="mono">{d.domainName}</span>], ["ARN", <span className="mono">{aws.distributionArn(d)}</span>], ["Status", <Status value={d.enabled ? "Enabled" : "Disabled"} />],
            ["Description", d.comment ?? "–"], ["Default root object", d.defaultRootObject ? <span className="mono">{d.defaultRootObject}</span> : "–"],
            ["Origins", <a href={awsHref("distributions", id, "origins")}>{d.origins.length}</a>], ["Behaviors", <a href={awsHref("distributions", id, "behaviors")}>{d.behaviors.length + 1}</a>],
          ]} />
          <Protection distribution={d} />
          <Settings key={`${d.comment}|${d.defaultRootObject}`} distribution={d} />
          <p className="hint">Visitors use the domain name, with CloudFront's own certificate. Try it on the <a href={awsHref("distributions", id, "test")}>Test tab</a>, or with <code>curl https://{d.domainName}/</code> in an instance's terminal.</p>
        </>
      )}
      {tab === "origins" && <Origins distribution={d} />}
      {tab === "behaviors" && <Behaviors distribution={d} />}
      {tab === "test" && <Test distribution={d} />}
    </AwsBlade>
  );
}

/** "Associate a global protection pack (web ACL) with a Amazon CloudFront distribution": https://docs.aws.amazon.com/waf/latest/developerguide/web-acl-associating-aws-resource.html */
function Protection({ distribution: d }: { distribution: aws.Distribution }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const own = t.webAcls.filter((a) => aws.scopeOf(a) === "cloudfront");
  return (
    <section className="panel aws-after" aria-label="AWS WAF">
      <h2>AWS WAF</h2>
      <Refusal error={error} onDismiss={clear} />
      {own.length > 0 && <label className="aws-pick">Web ACL<select value={d.webAclId ?? ""} onChange={(e) => { const to = e.target.value || undefined; run((x) => aws.setDistributionWebAcl(x, d.id, to)); }}><option value="">None</option>{own.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>}
      <p className="hint">{d.webAclId ? <><a href={awsHref("webacls", d.webAclId, "rules")}>Its rules</a> look at every request before CloudFront does anything else with it. A blocked one gets 403 at the edge.</> : own.length ? "A web ACL looks at requests at the edge, before they reach your origins." : <>To block requests at the edge, <a href={awsHref("webacls")}>create a web ACL</a> for CloudFront distributions. A regional one can't be used here.</>} That it also comes before the redirect to HTTPS is PacketWalk's choice: AWS's documentation doesn't say.</p>
    </section>
  );
}

function Settings({ distribution: d }: { distribution: aws.Distribution }) {
  const { error, run, clear } = useAction();
  const [comment, setComment] = useState(d.comment ?? "");
  const [root, setRoot] = useState(d.defaultRootObject ?? "");
  return (
    <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((t) => aws.updateDistribution(t, d.id, { comment, defaultRootObject: root })); }}>
      <h2>Edit settings</h2>
      <Refusal error={error} onDismiss={clear} />
      <div className="form-grid">
        <label>Description<input value={comment} onChange={(e) => setComment(e.target.value)} /></label>
        <label>Default root object<input className="mono" value={root} onChange={(e) => setRoot(e.target.value)} placeholder="index.html" /></label>
      </div>
      <p className="hint">The default root object is what a visitor gets for <code>/</code>, and only there: <code>/images/</code> doesn't get one.</p>
      <div className="actions"><button className="cmd primary" type="submit">Save changes</button></div>
    </form>
  );
}

function OriginLink({ origin: o }: { origin: aws.DistributionOrigin }) {
  const { topology: t } = useAwsStore();
  const to = o.type === "bucket" ? (aws.originBucket(t, o) ? awsHref("buckets", aws.originBucketName(o)) : undefined) : aws.originBalancer(t, o) && awsHref("loadbalancers", aws.originBalancer(t, o)!.id);
  return to ? <a className="mono" href={to}>{o.domainName}</a> : <><span className="mono">{o.domainName}</span> (deleted)</>;
}

function Origins({ distribution: d }: { distribution: aws.Distribution }) {
  const { error, run, clear } = useAction();
  /** The origin being edited, or "" for a new one. */
  const [editing, setEditing] = useState<string>();
  const edited = d.origins.find((o) => o.id === editing);
  return (
    <>
      <Refusal error={error} onDismiss={clear} />
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Origin name</th><th>Origin domain</th><th>Path</th><th>Access</th><th>Behaviors</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{d.origins.map((o) => (
          <tr key={o.id}>
            <td>{o.id}</td><td><OriginLink origin={o} /></td><td className="mono">{o.path ?? "–"}</td>
            <td>{o.type === "bucket" ? (o.accessControl ? "Origin access control" : "Unsigned") : `${PROTOCOL[o.protocol]}, port ${o.protocol === "http-only" ? o.httpPort : o.protocol === "https-only" ? o.httpsPort : `${o.httpPort} or ${o.httpsPort}`}${o.customHeaders?.length ? `. Adds ${o.customHeaders.map((h) => h.name).join(", ")}` : ""}`}</td>
            <td>{aws.behaviorsOfOrigin(d, o.id).map((p) => (p === "*" ? "Default (*)" : p)).join(", ") || "None"}</td>
            <td className="rule-actions"><button type="button" className="link" aria-label={`Edit origin ${o.id}`} onClick={() => setEditing(o.id)}>Edit</button><button type="button" className="link" aria-label={`Delete origin ${o.id}`} onClick={() => run((t) => aws.deleteOrigin(t, d.id, o.id))}>Delete</button></td>
          </tr>
        ))}</tbody>
      </table></div>
      <div className="actions"><button type="button" className="cmd" onClick={() => setEditing("")}>Create origin</button></div>
      {(editing === "" || edited) && <OriginForm key={editing} distribution={d} origin={edited} onClose={() => setEditing(undefined)} />}
      <KeepOut distribution={d} />
    </>
  );
}

/** How to keep visitors from going round CloudFront, for the load balancers behind it. */
function KeepOut({ distribution: d }: { distribution: aws.Distribution }) {
  const { topology: t } = useAwsStore();
  const list = aws.CLOUDFRONT_LIST;
  const behind = [...new Set(d.origins.flatMap((o) => aws.originBalancer(t, o) ?? []))];
  if (!behind.length) return null;
  /** Rules that let in more than CloudFront. */
  const open = (l: aws.LoadBalancer) => t.securityGroups.filter((g) => l.securityGroupIds.includes(g.id)).some((g) => g.inbound.some((r) => !("prefixListId" in r.peer && r.peer.prefixListId === list.id)));
  return (
    <section className="panel aws-after" aria-label="Keep visitors from going round CloudFront">
      <h2>Keep visitors from going round CloudFront</h2>
      <h3>1. Let in only CloudFront</h3>
      {behind.map((l) => <p key={l.id}><a href={awsHref("loadbalancers", l.id, "security")}>{l.name}</a>: {open(l) ? "its security groups let in more than CloudFront, so people can also reach it directly." : "its security groups let in nothing but CloudFront."}</p>)}
      <p className="hint">In the load balancer's security group, allow the listener's port from the prefix list <a href={awsHref("prefixlists", list.id)}>{list.name}</a>, and remove the rule for everyone. The list holds the addresses CloudFront connects from, and counts as {list.maxEntries} of the {aws.QUOTAS.rulesPerSecurityGroup} rules.</p>
      <h3>2. Check a secret header</h3>
      {d.origins.map((o) => { const c = aws.headerCheck(t, o); return c && <p key={o.id}>{o.id}: {o.type === "load-balancer" && o.customHeaders?.length ? `a request for / gets ${aws.statusLine(c.given.status)} with the custom header${o.customHeaders.length > 1 ? "s" : ""}, and ${aws.statusLine(c.missing.status)} without.${c.missing.status < 400 ? " So the load balancer doesn't check yet." : ""}` : "CloudFront adds no custom header to its requests yet."}</p>; })}
      <p className="hint">Other people's distributions come from the same addresses. So let CloudFront add a header that only you know: edit the origin and add a custom header with a random name and value. Then, on the load balancer's Listeners tab, add a rule with that HTTP header that forwards to your targets, and let the default rule return a fixed response 403. A rule in the load balancer's web ACL can check the header as well. Treat the header like a password: change it now and then, and on AWS send it over HTTPS only.</p>
    </section>
  );
}

function OriginForm({ distribution: d, origin: o, onClose }: { distribution: aws.Distribution; origin?: aws.DistributionOrigin; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [draft, setDraft] = useState<OriginDraft>(() => {
    if (!o) return newOrigin(sourcesOf(t)[0]?.value ?? "");
    const base = { ...newOrigin(o.type === "bucket" ? `s3 ${aws.originBucketName(o)}` : `lb ${aws.originBalancer(t, o)?.id ?? ""}`), id: o.id, path: o.path ?? "" };
    return o.type === "bucket" ? { ...base, accessControl: o.accessControl } : { ...base, headers: o.customHeaders ?? [], protocol: o.protocol, httpPort: String(o.httpPort), httpsPort: String(o.httpsPort) };
  });
  const origin = originOf(t, draft);
  return (
    <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); if (origin && run((x) => aws.saveOrigin(x, d.id, origin, o?.id))) onClose(); }}>
      <h2>{o ? `Edit origin ${o.id}` : "Create origin"}</h2>
      <Refusal error={error} />
      <OriginFields draft={draft} onChange={setDraft} named={!!o} />
      <div className="actions"><button className="cmd primary" type="submit" disabled={!origin}>Save origin</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

// -- Behaviors

function Behaviors({ distribution: d }: { distribution: aws.Distribution }) {
  const { error, run, clear } = useAction();
  /** A behavior's number, "new" or "default". */
  const [editing, setEditing] = useState<number | "new" | "default">();
  const rows = [...d.behaviors, { ...d.defaultBehavior, pathPattern: "Default (*)" }];
  const last = d.behaviors.length;
  return (
    <>
      <p className="hint">CloudFront compares a request's path with these from the top. The first match counts, and the default behavior takes the rest.</p>
      <Refusal error={error} onDismiss={clear} />
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Precedence</th><th>Path pattern</th><th>Origin</th><th>Viewer protocol policy</th><th>Methods</th><th>Origin request policy</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{rows.map((b, n) => (
          <tr key={n}>
            <td>{n}</td><td className="mono">{b.pathPattern}</td><td>{b.originId}</td><td>{VIEWER[b.viewerProtocol]}</td><td>{b.methods === "all" ? "All" : METHODS[b.methods]}</td><td>{b.originRequestPolicy ?? "–"}</td>
            <td className="rule-actions">
              <button type="button" className="link" aria-label={`Edit behavior ${b.pathPattern}`} onClick={() => setEditing(n === last ? "default" : n)}>Edit</button>
              {n < last && <>
                <button type="button" className="link" aria-label={`Move ${b.pathPattern} up`} disabled={n === 0} onClick={() => { setEditing(undefined); run((t) => aws.moveBehavior(t, d.id, n, -1)); }}>Up</button>
                <button type="button" className="link" aria-label={`Move ${b.pathPattern} down`} disabled={n === last - 1} onClick={() => { setEditing(undefined); run((t) => aws.moveBehavior(t, d.id, n, 1)); }}>Down</button>
                <button type="button" className="link" aria-label={`Delete behavior ${b.pathPattern}`} onClick={() => { setEditing(undefined); run((t) => aws.deleteBehavior(t, d.id, n)); }}>Delete</button>
              </>}
            </td>
          </tr>
        ))}</tbody>
      </table></div>
      <div className="actions"><button type="button" className="cmd" onClick={() => setEditing("new")}>Create behavior</button></div>
      {editing !== undefined && <BehaviorForm key={String(editing)} distribution={d} at={editing} onClose={() => setEditing(undefined)} />}
    </>
  );
}

function BehaviorForm({ distribution: d, at, onClose }: { distribution: aws.Distribution; at: number | "new" | "default"; onClose: () => void }) {
  const { error, run } = useAction();
  const old = at === "default" ? { ...d.defaultBehavior, pathPattern: "" } : at === "new" ? undefined : d.behaviors[at];
  const [b, setB] = useState<aws.CacheBehavior & { pathPattern: string }>(old ?? { pathPattern: "", originId: d.origins[0].id, viewerProtocol: "redirect-to-https", ...policyPart(d.origins[0]) });
  const set = (c: Partial<typeof b>) => setB({ ...b, ...c });
  const bucket = d.origins.find((o) => o.id === b.originId)?.type === "bucket";
  const { pathPattern: _p, ...behavior } = b;
  const save = () => run((t) => (at === "default" ? aws.setDefaultBehavior(t, d.id, behavior) : aws.saveBehavior(t, d.id, b, at === "new" ? undefined : at)));
  return (
    <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); if (save()) onClose(); }}>
      <h2>{at === "default" ? "Edit the default behavior" : old ? `Edit behavior ${old.pathPattern}` : "Create behavior"}</h2>
      <Refusal error={error} />
      <div className="form-grid">
        {at !== "default" && <label>Path pattern<input className="mono" value={b.pathPattern} onChange={(e) => set({ pathPattern: e.target.value })} placeholder="/images/*" /></label>}
        <label>Origin<select value={b.originId} onChange={(e) => set({ originId: e.target.value, ...policyPart(d.origins.find((o) => o.id === e.target.value)) })}>{d.origins.map((o) => <option key={o.id}>{o.id}</option>)}</select></label>
        <label>Viewer protocol policy<select value={b.viewerProtocol} onChange={(e) => set({ viewerProtocol: e.target.value as aws.CacheBehavior["viewerProtocol"] })}><Options of={VIEWER} /></select></label>
        <label>Allowed HTTP methods<select value={b.methods} onChange={(e) => set({ methods: e.target.value as aws.CacheBehavior["methods"] })}><Options of={METHODS} /></select></label>
        {!bucket && <label>Origin request policy<select value={b.originRequestPolicy ?? ""} onChange={(e) => set({ originRequestPolicy: (e.target.value || undefined) as aws.CacheBehavior["originRequestPolicy"] })}><option value="">None</option><option>AllViewer</option><option>AllViewerExceptHostHeader</option></select></label>}
      </div>
      <p className="hint">* stands for any characters, slashes too, and ? for exactly one. Case matters, the first slash doesn't, and query strings don't count. {!bucket && "Without an origin request policy the origin gets no query string, cookies or visitor's headers, and the origin's own name as the Host header. AllViewer sends all of them, with the distribution's name as the host."}</p>
      <div className="actions"><button className="cmd primary" type="submit">Save behavior</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

// -- Test. PacketWalk's own: a browser anywhere, without needing an instance.

function Test({ distribution: d }: { distribution: aws.Distribution }) {
  const { topology: t, recordTest } = useAwsStore();
  const [source, setSource] = useState<string>(aws.INTERNET);
  const [scheme, setScheme] = useState<aws.EdgeRequest["scheme"]>("https");
  const [method, setMethod] = useState("GET");
  const [uri, setUri] = useState("/");
  const [body, setBody] = useState("");
  const [turn, setTurn] = useState(0);
  const [result, setResult] = useState<ReturnType<typeof aws.requestToDistribution>>();
  const send = () => {
    // A browser encodes what an address can't hold.
    const path = `/${uri.trim().replace(/^\//, "").replace(/[\s"<>]/g, encodeURIComponent)}`;
    const r = aws.requestToDistribution(t, d, { source, scheme, uri: path, turn, details: { method, ...(d.webAclId && body && method !== "GET" ? { body } : {}) } });
    // The map shows CloudFront's own connection, or the instance's when it never got that far.
    const shown = r.answer?.backend ?? r.way;
    if (shown) recordTest({ label: `${r.answer?.backend ? "CloudFront" : aws.nameOf(t.instances.find((i) => i.id === source)!) || source}: ${method} ${path} for ${aws.nameOf(d) || d.id}`, request: shown.request, trace: shown.trace });
    setTurn(turn + 1);
    setResult(r);
  };
  const a = result?.answer;
  const trace = a?.backend?.trace ?? result?.way?.trace;
  return (
    <>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <h2>Send a request (simulated)</h2>
        <div className="form-grid">
          <label>From<select value={source} onChange={(e) => setSource(e.target.value)}><option value={aws.INTERNET}>A browser on the internet</option>{t.instances.map((i) => <option key={i.id} value={i.id}>{aws.labelOf(i)}</option>)}</select></label>
          <label>Protocol<select value={scheme} onChange={(e) => setScheme(e.target.value as typeof scheme)}><option value="https">HTTPS</option><option value="http">HTTP</option></select></label>
          <label>Method<select value={method} onChange={(e) => setMethod(e.target.value)}>{["GET", "HEAD", "POST", "DELETE"].map((m) => <option key={m}>{m}</option>)}</select></label>
          <label>Path<input className="mono" value={uri} onChange={(e) => setUri(e.target.value)} /></label>
          {d.webAclId && method !== "GET" && <label>Body (optional)<input className="mono" value={body} onChange={(e) => setBody(e.target.value)} placeholder="user=ann&comment=hello" /></label>}
        </div>
        <p className="hint">PacketWalk caches nothing: every request goes to the origin.{d.webAclId && <> The web ACL inspects each one first. Try <code>/?q=' OR '1'='1</code>.</>}</p>
        <div className="actions"><button className="cmd primary" type="submit">Send request</button></div>
      </form>
      {result && (
        <section className="panel" aria-label="Result">
          <div role="status" className={`banner ${a?.status && a.status < 400 ? "ok" : "bad"}`}><strong>{a?.status ? `HTTP ${aws.statusLine(a.status)}` : "No answer"}</strong>{a?.status ? `, from ${a.from === "origin" ? "the origin" : "CloudFront itself"}` : ""}: {a ? a.why : result.way!.trace.summary}</div>
          <Verdict waf={a?.waf} where=" at the edge" />
          <Verdict waf={a?.backend?.answer?.waf} where=" on the load balancer" />
          {a?.pathPattern && <Essentials rows={[["Behavior", a.pathPattern === "*" ? "Default (*)" : <span className="mono">{a.pathPattern}</span>], ["Origin", a.origin?.id ?? "Not asked"], ["The origin gets", a.sent ? <span className="mono">{a.sent.scheme}://{a.sent.host}{a.sent.uri}</span> : "–"]]} />}
          {a?.body && <p className="mono">{a.body}</p>}
          {trace && <>
            <h3>{a?.backend ? "From CloudFront to the origin, step by step" : "From the instance to CloudFront, step by step"}</h3>
            <ol className="hops">{trace.steps.map((s, n) => <li key={n} className={s.verdict}><span className="dot" aria-hidden /><div>{s.resource}<div className="detail">{s.detail}</div></div></li>)}</ol>
            <p className="hint"><a href={awsHref("map")}>See this on the network map</a></p>
          </>}
        </section>
      )}
    </>
  );
}
