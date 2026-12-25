// Reachability Analyzer: pick two ends, and see the path between them or what blocks it. The steps and names follow
// https://docs.aws.amazon.com/vpc/latest/reachability/getting-started.html
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Empty } from "../../shared/ui";
import { useAwsStore } from "../store";

const CODES = "https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html";
const TYPES = { instance: "Instances", eni: "Network interfaces", igw: "Internet gateways", ip: "IP address" };
type EndType = keyof typeof TYPES;
const KIND: Record<aws.PathComponentKind, string> = {
  instance: "Instance", "network-interface": "Network interface", "security-group": "Security group", "network-acl": "Network ACL", "route-table": "Route table", "nat-gateway": "NAT gateway", "vpc-peering-connection": "Peering connection", "transit-gateway-attachment": "Transit gateway attachment", "transit-gateway-route-table": "Transit gateway route table", "internet-gateway": "Internet gateway", "vpc-endpoint": "VPC endpoint", "network-firewall": "Firewall",
};

/** What can be picked for a type: ids with a label. */
function choices(t: aws.AwsTopology, type: EndType): { id: string; label: string }[] {
  if (type === "instance") return t.instances.map((i) => ({ id: i.id, label: aws.labelOf(i) }));
  if (type === "eni") return t.instances.map((i) => ({ id: i.networkInterface.id, label: `${i.networkInterface.id} (${aws.nameOf(i) || i.id}, ${i.networkInterface.privateIp})` }));
  if (type === "igw") return t.internetGateways.map((g) => ({ id: g.id, label: aws.labelOf(g) }));
  return [];
}
const typeOf = (t: aws.AwsTopology, id: string): EndType => (["instance", "eni", "igw"] as const).find((k) => choices(t, k).some((c) => c.id === id)) ?? "ip";

/** The page and shown name of a component. It can be gone since the analysis, and then has no link. */
function resourceOf(t: aws.AwsTopology, { kind, id }: { kind: aws.PathComponentKind; id: string }): { href?: string; name: string } {
  const at = (page: string, r?: aws.Resource) => (r ? { href: awsHref(page, r.id), name: aws.shownName(r) } : { name: "" });
  const find = <T extends aws.Resource>(list: T[]) => list.find((r) => r.id === id);
  switch (kind) {
    case "instance": return at("instances", find(t.instances));
    case "network-interface": return at("instances", t.instances.find((i) => i.networkInterface.id === id));
    case "security-group": return at("securitygroups", find(t.securityGroups));
    case "network-acl": return at("networkacls", find(t.networkAcls));
    case "route-table": return at("routetables", find(t.routeTables));
    case "nat-gateway": return at("natgateways", find(t.natGateways));
    case "vpc-peering-connection": return at("peerings", find(t.peeringConnections));
    case "network-firewall": return at("firewalls", find(t.networkFirewalls));
    case "vpc-endpoint": return at("endpoints", find(t.vpcEndpoints));
    case "transit-gateway-attachment": return at("tgwattachments", find([...t.transitGatewayAttachments, ...t.transitGatewayVpnAttachments]));
    case "transit-gateway-route-table": return at("tgwroutetables", find(t.transitGatewayRouteTables));
    case "internet-gateway": return at("internetgateways", find(t.internetGateways));
  }
}

export function ReachabilityPage() {
  const { topology: t, analysis } = useAwsStore();
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Reachability Analyzer" }]} title="Reachability Analyzer" type="Can the configuration carry this traffic? If not, what blocks it?" icon="i-watch">
      <Equivalent cloud="aws" page="reachability" />
      {t.instances.length === 0 ? <Empty>There's nothing to analyze yet. <a href={awsHref("instances")}>Launch an instance</a> first.</Empty> : <PathForm />}
      {analysis && t.instances.length > 0 && <Result {...analysis} />}
    </BladeLayout>
  );
}

function PathForm() {
  const { topology: t, analysis, analyze } = useAwsStore();
  const last = analysis?.result.request;
  // What was analyzed last, as long as it's still there. Otherwise the first two instances, or one and an internet gateway.
  const known = last && typeOf(t, last.source) !== "ip" ? last : undefined;
  const [source, setSource] = useState(known?.source ?? t.instances[0].id);
  const [sourceType, setSourceType] = useState<EndType>(typeOf(t, source));
  const [destination, setDestination] = useState((known && (typeOf(t, known.destination) !== "ip" || /^[\d.]+$/.test(known.destination)) ? known.destination : undefined) ?? t.instances[1]?.id ?? t.internetGateways[0]?.id ?? "");
  const [destinationType, setDestinationType] = useState<EndType>(typeOf(t, destination));
  const [internetIp, setInternetIp] = useState(known?.internetIp ?? aws.INTERNET_CLIENT_IP);
  const [protocol, setProtocol] = useState<"tcp" | "udp">(known?.protocol ?? "tcp");
  const [port, setPort] = useState(String(known?.port ?? 80));
  const gateway = sourceType === "igw" || destinationType === "igw";

  const run = () => {
    const name = (type: EndType, id: string) => {
      const r = type === "igw" ? t.internetGateways.find((g) => g.id === id) : t.instances.find((i) => i.id === id || i.networkInterface.id === id);
      return (r && aws.nameOf(r)) || id;
    };
    const to = destination.trim();
    analyze({ source, destination: to, ...(gateway ? { internetIp: internetIp.trim() } : {}), protocol, port: Number(port) }, `analysis of ${name(sourceType, source)} to ${name(destinationType, to)}, ${protocol.toUpperCase()} ${Number(port)}`);
  };
  const picker = (label: string, type: EndType, value: string, set: (id: string) => void) => (type === "ip"
    ? <label>{label}<input className="mono" value={value} onChange={(e) => set(e.target.value)} placeholder="10.0.1.10" required /></label>
    : <label>{label}
      <select value={value} onChange={(e) => set(e.target.value)} required>
        {choices(t, type).length === 0 && <option value="">None yet</option>}
        {choices(t, type).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
      </select>
    </label>);
  const typePicker = (label: string, value: EndType, types: EndType[], set: (type: EndType) => void, setId: (id: string) => void) => (
    <label>{label}
      <select value={value} onChange={(e) => { const type = e.target.value as EndType; set(type); setId(choices(t, type)[0]?.id ?? ""); }}>
        {types.map((k) => <option key={k} value={k}>{TYPES[k]}</option>)}
      </select>
    </label>
  );
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run(); }}>
      <h2>Create and analyze path</h2>
      <p className="hint">Reachability Analyzer sends no packets. It reads the security groups, network ACLs and route tables, and works out whether traffic could get there and its reply could get back.</p>
      <div className="form-grid">
        {typePicker("Source type", sourceType, ["instance", "eni", "igw"], setSourceType, setSource)}
        {picker("Source", sourceType, source, setSource)}
        {typePicker("Destination type", destinationType, ["instance", "eni", "igw", "ip"], setDestinationType, setDestination)}
        {picker("Destination", destinationType, destination, setDestination)}
        {gateway && <label>Address on the internet<input className="mono" value={internetIp} onChange={(e) => setInternetIp(e.target.value)} required /></label>}
        <label>Protocol
          <select value={protocol} onChange={(e) => setProtocol(e.target.value as "tcp" | "udp")}><option value="tcp">TCP</option><option value="udp">UDP</option></select>
        </label>
        <label>Destination port<input type="number" min={0} max={65535} step={1} value={port} onChange={(e) => setPort(e.target.value)} required /></label>
      </div>
      <p className="hint">On AWS the port{gateway && " and the address on the internet"} can be left out, and each analysis costs money. Here you always fill {gateway ? "them" : "it"} in, analyses are free, and only the last one is kept, until you reload the page.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create and analyze path</button></div>
    </form>
  );
}

const STATUS = { reachable: "Reachable", "not-reachable": "Not reachable", "not-simulated": "Not simulated" };

function Result({ label, result: a, of }: { label: string; result: aws.Analysis; of: aws.AwsTopology }) {
  const { topology: t, analyze } = useAwsStore();
  const changed = of !== t;
  const e = a.explanation;
  const at = e?.kind && e.id ? { kind: e.kind, id: e.id } : undefined;
  return (
    <section className="panel analysis" aria-label="Analysis explorer">
      <h2>Analysis explorer</h2>
      {changed && <div className="banner">The network has changed since this analysis. <button type="button" className="link" onClick={() => analyze(a.request, label)}>Analyze path again</button></div>}
      <div role="status" className={`banner ${a.status === "reachable" ? "ok" : a.status === "not-reachable" ? "bad" : ""}`}><strong>{STATUS[a.status]}</strong>: {a.summary}</div>
      {a.notes.map((n) => <p key={n} className="hint">{n}</p>)}
      {e && (
        <>
          <h3>Explanations</h3>
          <p><a className="mono" href={CODES} target="_blank" rel="noreferrer">{e.code}</a>: {aws.EXPLANATIONS[e.code]}</p>
          <p>{at && <><Component of={at} />{e.path === "return" ? ", on the way back" : ""}. </>}{e.detail}</p>
          <p className="hint">This is the first thing in the way. There may be more behind it, so analyze the path again after each fix.</p>
        </>
      )}
      {a.forward.length > 0 && <Path title={a.status === "reachable" ? "Path from source to destination" : "Path from source, as far as it gets"} parts={a.forward} blocked={e?.path === "forward" ? at : undefined} />}
      {a.back.length > 0 && <Path title={a.status === "reachable" ? "Return path" : "Return path, as far as it gets"} parts={a.back} blocked={e?.path === "return" ? at : undefined} />}
      {a.status !== "not-simulated" && <p className="hint"><a href={awsHref("map")}>See this path on the network map</a></p>}
    </section>
  );
}

function Component({ of }: { of: { kind: aws.PathComponentKind; id: string } }) {
  const { topology: t } = useAwsStore();
  const { href, name } = resourceOf(t, of);
  return <>{KIND[of.kind]} {href ? <a className="mono" href={href}>{of.id}</a> : <span className="mono">{of.id}</span>}{name && of.kind !== "network-interface" && ` | ${name}`}</>;
}

function Path({ title, parts, blocked }: { title: string; parts: aws.PathComponent[]; blocked?: { kind: aws.PathComponentKind; id: string } }) {
  return (
    <>
      <h3>{title}</h3>
      <ol className="hops">
        {parts.map((p, n) => <li key={n} className="pass"><span className="dot" aria-hidden /><div><Component of={p} />{p.detail && <div className="detail">{p.detail}</div>}</div></li>)}
        {blocked && <li className="fail"><span className="dot" aria-hidden /><div><Component of={blocked} /><div className="detail">Blocked here</div></div></li>}
      </ol>
    </>
  );
}
