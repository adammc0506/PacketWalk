// VPC endpoints. Names and steps follow https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html ("Create a gateway endpoint", "Manage route tables", "Manage policy"),
// and create-interface-endpoint.html and interface-endpoints.html in the same guide ("Manage subnets", "Manage security groups", "Modify private DNS name").
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { GroupPicker, picked as pickedSubnets, ZonePicker, zonesOf } from "./pickers";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

export function EndpointsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Endpoints" }]} title="Endpoints" type="VPC endpoints: private ways from a VPC to AWS services" icon="i-vpce"
      commands={<Cmd onClick={() => setCreating(true)}>Create endpoint</Cmd>}>
      <Equivalent cloud="aws" page="endpoints" />
      {creating && <CreateEndpoint onClose={() => setCreating(false)} />}
      {t.vpcEndpoints.length === 0 ? <Empty>No endpoints yet. Without one, traffic to Amazon S3 leaves your VPC through an internet gateway or a NAT gateway, and a NAT gateway charges for every gigabyte.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>VPC endpoint ID</th><th>Endpoint type</th><th>Service name</th><th>VPC</th><th>Route tables</th><th>Subnets</th></tr></thead>
            <tbody>
              {t.vpcEndpoints.map((e) => (
                <tr key={e.id}>
                  <td><Name of={e} /></td>
                  <td className="mono"><a href={awsHref("endpoints", e.id)}>{e.id}</a></td>
                  <td>{e.type === "gateway" ? "Gateway" : "Interface"}</td>
                  <td className="mono">{aws.serviceOf(e.service).serviceName}</td>
                  <td><ResourceLink page="vpcs" of={aws.vpcOf(t, e)} /></td>
                  <td>{e.type === "gateway" ? e.routeTableIds.length : "–"}</td>
                  <td>{e.type === "interface" ? e.interfaces.length : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">A gateway endpoint is a route, for Amazon S3 and Amazon DynamoDB only, and AWS doesn't charge for it. An interface endpoint is a network interface with a private address in your subnets. AWS has those for many more of its services, and charges for each hour and gigabyte. Here they're simulated for Amazon S3 and Amazon SQS.</p>
    </BladeLayout>
  );
}

/** Which route tables get the endpoint route. `picked` holds their ids. */
function TableChoice({ vpcId, picked, onChange }: { vpcId: string; picked: string[]; onChange: (ids: string[]) => void }) {
  const { topology: t } = useAwsStore();
  const subnets = (r: aws.RouteTable) => { const { explicit, implicit } = aws.associationsOf(t, r); return [...explicit, ...implicit].map((s) => aws.nameOf(s) || s.id).join(", ") || "no subnets"; };
  return (
    <fieldset className="aws-groups">
      <legend>Route tables</legend>
      {t.routeTables.filter((r) => r.vpcId === vpcId).map((r) => (
        <label key={r.id}><input type="checkbox" className="aws-check" checked={picked.includes(r.id)} onChange={(e) => onChange(e.target.checked ? [...picked, r.id] : picked.filter((x) => x !== r.id))} /> <span>{aws.labelOf(r)}{aws.isMain(t, r) ? ", main" : ""}: used by {subnets(r)}</span></label>
      ))}
    </fieldset>
  );
}

type PrivateDns = aws.InterfaceEndpoint["privateDns"];
function PrivateDnsField({ service, value, onChange }: { service: aws.InterfaceService; value: PrivateDns; onChange: (v: PrivateDns) => void }) {
  const { host } = aws.serviceOf(service);
  return (
    <>
      <label className="aws-pick">Private DNS names<select value={value ?? ""} onChange={(e) => onChange((e.target.value || undefined) as PrivateDns)}>
        <option value="">Off</option>
        <option value="all">On</option>
        {service === "s3" && <option value="inbound-only">On, only for inbound endpoints</option>}
      </select></label>
      <p className="hint">{value === "all" ? <>In this VPC <span className="mono">{host}</span> gives the endpoint's private addresses, so programs use it without any change.</> : value ? "The VPC's own traffic keeps using the gateway endpoint, which it needs to have. Only queries from outside, through an inbound Resolver endpoint, get the private addresses. Those endpoints aren't simulated yet." : <><span className="mono">{host}</span> keeps giving public addresses. Only requests that use the endpoint's own DNS name go through it.</>} Private DNS names need both DNS resolution and DNS hostnames on in the VPC, and don't work in other VPCs.</p>
    </>
  );
}

type PolicyKind = "full" | aws.EndpointPolicy["effect"];
interface PolicyDraft { kind: PolicyKind; buckets: string }
const draftOf = (p?: aws.EndpointPolicy): PolicyDraft => ({ kind: p?.effect ?? "full", buckets: p?.buckets.join("\n") ?? "" });
const policyOf = (d: PolicyDraft): aws.EndpointPolicy | undefined => (d.kind === "full" ? undefined : { effect: d.kind, buckets: d.buckets.split(/[\s,]+/).filter(Boolean) });

function PolicyFields({ draft, onChange }: { draft: PolicyDraft; onChange: (d: PolicyDraft) => void }) {
  return (
    <div className="form-grid">
      <label>Policy<select value={draft.kind} onChange={(e) => onChange({ ...draft, kind: e.target.value as PolicyKind })}>
        <option value="full">Full access</option>
        <option value="Allow">Custom: allow only these buckets</option>
        <option value="Deny">Custom: deny these buckets</option>
      </select></label>
      {draft.kind !== "full" && <label>Bucket names<textarea className="mono" rows={3} value={draft.buckets} onChange={(e) => onChange({ ...draft, buckets: e.target.value })} placeholder="shop-data" required /></label>}
    </div>
  );
}

function CreateEndpoint({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  /** Its type and service in one, as in the console's list of services. */
  const [offer, setOffer] = useState("gateway s3");
  const [type, service] = offer.split(" ") as [aws.VpcEndpoint["type"], aws.EndpointService];
  const [zones, setZones] = useState<Record<string, string>>();
  const [ticked, setTicked] = useState<string[]>();
  const [privateDns, setPrivateDns] = useState<PrivateDns>();
  const [tables, setTables] = useState<string[]>([]);
  const [policy, setPolicy] = useState(draftOf());
  if (!t.vpcs.length) return <Empty>An endpoint belongs to a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a></Empty>;
  // The first subnet of each zone, and the VPC's default group, until something else is picked.
  const chosen = zones ?? zonesOf(t.subnets.filter((s) => s.vpcId === vpcId));
  const groups = ticked ?? t.securityGroups.filter((g) => g.vpcId === vpcId && aws.isDefaultGroup(g)).map((g) => g.id);
  const submit = () => {
    const custom = service === "s3" ? policyOf(policy) : undefined;
    const id = run((d) => type === "gateway" ? aws.createVpcEndpoint(d, { name, vpcId, service, routeTableIds: tables, policy: custom })
      : aws.createInterfaceEndpoint(d, { name, vpcId, service: service as aws.InterfaceService, subnetIds: pickedSubnets(t, vpcId, chosen), securityGroupIds: groups, privateDns, policy: custom }));
    if (id) window.location.hash = awsHref("endpoints", String(id));
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create endpoint</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="s3-endpoint" /></label>
        <label>Service<select value={offer} onChange={(e) => { setOffer(e.target.value); setPrivateDns(e.target.value === "interface sqs" ? "all" : undefined); }}>
          {aws.AWS_SERVICES.map((s) => <option key={s.key} value={`gateway ${s.key}`}>{s.serviceName} (Gateway)</option>)}
          {aws.INTERFACE_SERVICES.map((key) => <option key={key} value={`interface ${key}`}>{aws.serviceOf(key).serviceName} (Interface)</option>)}
        </select></label>
        <label>VPC<select value={vpcId} onChange={(e) => { setVpc(e.target.value); setTables([]); setZones(undefined); setTicked(undefined); }}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      {type === "gateway" ? (
        <>
          <TableChoice vpcId={vpcId} picked={tables} onChange={setTables} />
          <p className="hint">AWS adds a route to the service in each table you tick. Only instances in subnets that use one of those tables go through the endpoint, so tick the tables of the subnets that need it.</p>
        </>
      ) : (
        <>
          <PrivateDnsField service={service as aws.InterfaceService} value={privateDns} onChange={setPrivateDns} />
          <ZonePicker vpcId={vpcId} value={chosen} onChange={setZones} />
          <p className="hint">The endpoint gets a network interface with a private address in each. Instances in every subnet can use them. AWS recommends at least two zones, so that one can fail.</p>
          <GroupPicker vpcId={vpcId} value={groups} onChange={setTicked} />
          <p className="hint">They must allow inbound HTTPS (TCP 443) from the instances that use the endpoint. A VPC's default group starts out allowing only its own members.</p>
        </>
      )}
      {service === "s3" ? <PolicyFields draft={policy} onChange={setPolicy} /> : <p className="hint">The policy is full access. Custom policies are simulated for Amazon S3 only.</p>}
      <div className="actions"><button className="cmd primary" type="submit">Create endpoint</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "routetables", label: "Route tables" }, { key: "policy", label: "Policy" }];
const INTERFACE_TABS = [{ key: "details", label: "Details" }, { key: "subnets", label: "Subnets" }, { key: "securitygroups", label: "Security groups" }, { key: "dns", label: "Private DNS names" }, { key: "policy", label: "Policy" }];

export function EndpointPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const e = t.vpcEndpoints.find((x) => x.id === id);
  if (!e) return <AwsNotFound what="endpoint" page="endpoints" list="Endpoints" />;
  return e.type === "gateway" ? <GatewayPage endpoint={e} tab={tab} /> : <InterfacePage endpoint={e} tab={tab} />;
}

function InterfacePage({ endpoint: e, tab }: { endpoint: aws.InterfaceEndpoint; tab: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const vpc = aws.vpcOf(t, e);
  const service = aws.serviceOf(e.service);
  const names = aws.endpointDnsNames(t, e);
  const off = !!vpc && !!e.privateDns && !aws.dnsNamesOn(vpc);
  return (
    <AwsBlade page="endpoints" list="Endpoints" resource={e} type="Interface endpoint" icon="i-vpce" tabs={INTERFACE_TABS} tab={tab}
      actions={<DeleteButton label="Delete VPC endpoint" back={awsHref("endpoints")} run={run} action={(d) => aws.deleteVpcEndpoint(d, e.id)} confirmText={`Delete ${aws.labelOf(e)}? Its network interfaces go too.`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && off && (
        <div className="banner warn">Its private DNS names aren't used: they need both DNS resolution and DNS hostnames on in {aws.labelOf(vpc)}. <a href={awsHref("vpcs", vpc.id, "dns")}>Edit VPC settings</a></div>
      )}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Endpoint ID", <span className="mono">{e.id}</span>],
            ["Endpoint type", "Interface"],
            ["Status", "Available"],
            ["Service name", <span className="mono">{service.serviceName}</span>],
            ["VPC", <ResourceLink page="vpcs" of={vpc} />],
            ["Private DNS names", <a href={awsHref("endpoints", e.id, "dns")}>{e.privateDns === "all" ? "On" : e.privateDns ? "On, only for inbound endpoints" : "Off"}</a>],
            ["Subnets", <a href={awsHref("endpoints", e.id, "subnets")}>{e.interfaces.length}</a>],
            ["Security groups", <a href={awsHref("endpoints", e.id, "securitygroups")}>{e.securityGroupIds.length}</a>],
            ["Policy", <a href={awsHref("endpoints", e.id, "policy")}>{e.policy ? "Custom" : "Full access"}</a>],
          ]} />
          <h2 className="section-title">DNS names</h2>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Leads to</th></tr></thead>
            <tbody>
              <tr><td className="mono">{names.regional}</td><td className="mono">{e.interfaces.map((n) => n.privateIp).join(", ")}</td></tr>
              {names.zonal.map((z, i) => <tr key={z.az}><td className="mono">{z.name}</td><td className="mono">{e.interfaces[i].privateIp}</td></tr>)}
              {e.privateDns === "all" && !off && <tr><td className="mono">{service.host}</td><td className="mono">{e.interfaces.map((n) => n.privateIp).join(", ")} (in this VPC only)</td></tr>}
            </tbody>
          </table></div>
          <p className="hint">The names with vpce in them are public: they give these private addresses wherever you ask. That only helps where the addresses can be reached, such as in this VPC, in a peered one or through a transit gateway.{e.service === "s3" && <> Put <span className="mono">bucket</span> in place of the *, as in <code>aws s3 ls s3://bucket-name --endpoint-url https://bucket.vpce-...</code></>} Interface endpoints don't answer ping: try <code>curl</code> or <code>nc -zv</code> on port 443.</p>
        </>
      )}
      {tab === "subnets" && <ManageSubnets key={JSON.stringify(e.interfaces)} endpoint={e} />}
      {tab === "securitygroups" && <ManageGroups key={e.securityGroupIds.join()} endpoint={e} />}
      {tab === "dns" && <ManageDns key={e.privateDns ?? ""} endpoint={e} />}
      {tab === "policy" && <ManagePolicy key={JSON.stringify(e.policy)} endpoint={e} />}
    </AwsBlade>
  );
}

function ManageSubnets({ endpoint: e }: { endpoint: aws.InterfaceEndpoint }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [zones, setZones] = useState(zonesOf(aws.endpointSubnets(t, e)));
  const subnetOf = (id: string) => t.subnets.find((s) => s.id === id);
  return (
    <>
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Subnet</th><th>Availability Zone</th><th>Network interface</th><th>Private IPv4 address</th></tr></thead>
        <tbody>{e.interfaces.map((n) => <tr key={n.id}><td><ResourceLink page="subnets" of={subnetOf(n.subnetId)} /></td><td>{subnetOf(n.subnetId)?.az}</td><td className="mono">{n.id}</td><td className="mono">{n.privateIp}</td></tr>)}</tbody>
      </table></div>
      <form className="panel aws-after" onSubmit={(x) => { x.preventDefault(); run((d) => aws.setEndpointSubnets(d, e.id, pickedSubnets(t, e.vpcId, zones))); }}>
        <h2>Manage subnets</h2>
        <Refusal error={error} onDismiss={clear} />
        <ZonePicker vpcId={e.vpcId} value={zones} onChange={setZones} />
        <p className="hint">A subnet you add gets a new network interface, and one you take out loses it. The others keep their address. Choosing the addresses yourself isn't simulated.</p>
        <div className="actions"><button className="cmd primary" type="submit">Modify subnets</button></div>
      </form>
    </>
  );
}

function ManageGroups({ endpoint: e }: { endpoint: aws.InterfaceEndpoint }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [ids, setIds] = useState(e.securityGroupIds);
  return (
    <>
      <p>Uses {e.securityGroupIds.map((id, n) => <span key={id}>{n > 0 && ", "}<ResourceLink page="securitygroups" of={t.securityGroups.find((g) => g.id === id)} /></span>)}. Their rules are added together.</p>
      <form className="panel" onSubmit={(x) => { x.preventDefault(); run((d) => aws.setEndpointSecurityGroups(d, e.id, ids)); }}>
        <h2>Manage security groups</h2>
        <Refusal error={error} onDismiss={clear} />
        <GroupPicker vpcId={e.vpcId} value={ids} onChange={setIds} />
        <p className="hint">An inbound rule has to allow HTTPS (TCP 443) from whatever uses the endpoint, or its connections time out. Replies need no rule.</p>
        <div className="actions"><button className="cmd primary" type="submit" disabled={[...ids].sort().join() === [...e.securityGroupIds].sort().join()}>Modify security groups</button></div>
      </form>
    </>
  );
}

function ManageDns({ endpoint: e }: { endpoint: aws.InterfaceEndpoint }) {
  const { error, run, clear } = useAction();
  const [value, setValue] = useState(e.privateDns);
  return (
    <form className="panel" onSubmit={(x) => { x.preventDefault(); run((d) => aws.setEndpointPrivateDns(d, e.id, value)); }}>
      <h2>Modify private DNS names</h2>
      <Refusal error={error} onDismiss={clear} />
      <PrivateDnsField service={e.service} value={value} onChange={setValue} />
      <p className="hint">On AWS a change can take a few minutes. Here it works at once. In another VPC, use the endpoint's own DNS name, or make a <a href={awsHref("hostedzones")}>private hosted zone</a> with the service's name and A records with the endpoint's addresses. On AWS you'd use an alias record there, which isn't simulated.</p>
      <div className="actions"><button className="cmd primary" type="submit" disabled={value === e.privateDns}>Save changes</button></div>
    </form>
  );
}

function GatewayPage({ endpoint: e, tab }: { endpoint: aws.GatewayEndpoint; tab: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const { id } = e;
  const vpc = aws.vpcOf(t, e);
  const service = aws.serviceOf(e.service);
  return (
    <AwsBlade page="endpoints" list="Endpoints" resource={e} type="Gateway endpoint" icon="i-vpce" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete VPC endpoint" back={awsHref("endpoints")} run={run} action={(d) => aws.deleteVpcEndpoint(d, id)} confirmText={`Delete ${aws.labelOf(e)}? Its routes go too.`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && vpc && !aws.dnsNamesOn(vpc) && (
        <div className="banner warn">AWS says you must enable both DNS resolution and DNS hostnames in a VPC with a gateway endpoint when it uses the Amazon DNS server. {aws.labelOf(vpc)} doesn't have both on. <a href={awsHref("vpcs", vpc.id, "dns")}>Edit VPC settings</a></div>
      )}
      {tab !== "tags" && e.routeTableIds.length === 0 && <div className="banner warn">No route table uses this endpoint, so no traffic does. <a href={awsHref("endpoints", id, "routetables")}>Choose route tables</a></div>}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Endpoint ID", <span className="mono">{e.id}</span>],
            ["Endpoint type", "Gateway"],
            ["Status", "Available"],
            ["Service name", <span className="mono">{service.serviceName}</span>],
            ["VPC", <ResourceLink page="vpcs" of={vpc} />],
            ["Prefix list", <ResourceLink page="prefixlists" of={service.list} />],
            ["Route tables", <a href={awsHref("endpoints", id, "routetables")}>{e.routeTableIds.length}</a>],
            ["Policy", <a href={awsHref("endpoints", id, "policy")}>{e.policy ? "Custom" : "Full access"}</a>],
          ]} />
          <p className="hint">Instances keep using the service's public name, <span className="mono">{service.host}</span>, and its public addresses. Only the route changes. The service then sees their private addresses. Security groups must allow outbound traffic to the prefix list, and network ACLs must allow the addresses in it, both ways. Nothing outside this VPC can use the endpoint, not even through peering or a transit gateway.</p>
        </>
      )}
      {tab === "routetables" && <ManageTables key={e.routeTableIds.join()} endpoint={e} />}
      {tab === "policy" && <ManagePolicy key={JSON.stringify(e.policy)} endpoint={e} />}
    </AwsBlade>
  );
}

function ManageTables({ endpoint: e }: { endpoint: aws.GatewayEndpoint }) {
  const { error, run, clear } = useAction();
  const [picked, setPicked] = useState(e.routeTableIds);
  const same = [...picked].sort().join() === [...e.routeTableIds].sort().join();
  return (
    <form className="panel" onSubmit={(x) => { x.preventDefault(); run((d) => aws.setEndpointRouteTables(d, e.id, picked)); }}>
      <h2>Manage route tables</h2>
      <Refusal error={error} onDismiss={clear} />
      <TableChoice vpcId={e.vpcId} picked={picked} onChange={setPicked} />
      <p className="hint">Ticking a table adds a route to <span className="mono">{aws.serviceOf(e.service).list.id}</span>, the prefix list of {aws.serviceOf(e.service).label}. You can't change or remove that route in the table itself. A table can have one endpoint route for each service. On AWS a change here breaks open connections to the service.</p>
      <div className="actions"><button className="cmd primary" type="submit" disabled={same}>Modify route tables</button></div>
    </form>
  );
}

function ManagePolicy({ endpoint: e }: { endpoint: aws.VpcEndpoint }) {
  const { error, run, clear } = useAction();
  const [draft, setDraft] = useState(draftOf(e.policy));
  return (
    <>
      <Refusal error={error} onDismiss={clear} />
      {e.service === "s3" && (
        <form className="panel" onSubmit={(x) => { x.preventDefault(); run((d) => aws.setEndpointPolicy(d, e.id, policyOf(draft))); }}>
          <h2>Manage policy</h2>
          <PolicyFields draft={draft} onChange={setDraft} />
          <p className="hint">The policy decides what may be asked for through this endpoint. It gives nobody more than they already had. It doesn't stop the connection: S3 answers with Access Denied. Try <code>aws s3 ls s3://bucket-name</code> in an instance's Terminal tab. Custom policies are kept to whole buckets here, and work at once, where AWS can take a few minutes.</p>
          <div className="actions"><button className="cmd primary" type="submit">Save</button></div>
        </form>
      )}
      {e.service !== "s3" && <p className="hint">Custom policies are simulated for Amazon S3 only.</p>}
      <pre className="code" tabIndex={0} aria-label="Endpoint policy"><code>{JSON.stringify(aws.policyDocument(e.policy), null, 2)}</code></pre>
    </>
  );
}
