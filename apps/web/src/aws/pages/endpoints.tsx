// VPC endpoints: gateway endpoints for now. Names and steps follow https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html ("Create a gateway endpoint", "Manage route tables", "Manage policy").
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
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
            <thead><tr><th>Name</th><th>VPC endpoint ID</th><th>Endpoint type</th><th>Service name</th><th>VPC</th><th>Route tables</th></tr></thead>
            <tbody>
              {t.vpcEndpoints.map((e) => (
                <tr key={e.id}>
                  <td><Name of={e} /></td>
                  <td className="mono"><a href={awsHref("endpoints", e.id)}>{e.id}</a></td>
                  <td>Gateway</td>
                  <td className="mono">{aws.serviceOf(e.service).serviceName}</td>
                  <td><ResourceLink page="vpcs" of={aws.vpcOf(t, e)} /></td>
                  <td>{e.routeTableIds.length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">Only gateway endpoints are simulated so far, for Amazon S3 and Amazon DynamoDB. AWS doesn't charge for them. Interface endpoints aren't here yet.</p>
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
  const [service, setService] = useState<aws.EndpointService>("s3");
  const [tables, setTables] = useState<string[]>([]);
  const [policy, setPolicy] = useState(draftOf());
  if (!t.vpcs.length) return <Empty>An endpoint belongs to a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a></Empty>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createVpcEndpoint(d, { name, vpcId, service, routeTableIds: tables, policy: service === "s3" ? policyOf(policy) : undefined })); if (id) window.location.hash = awsHref("endpoints", String(id)); }}>
      <h2>Create endpoint</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="s3-endpoint" /></label>
        <label>Service<select value={service} onChange={(e) => setService(e.target.value as aws.EndpointService)}>{aws.AWS_SERVICES.map((s) => <option key={s.key} value={s.key}>{s.serviceName} (Gateway)</option>)}</select></label>
        <label>VPC<select value={vpcId} onChange={(e) => { setVpc(e.target.value); setTables([]); }}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      <TableChoice vpcId={vpcId} picked={tables} onChange={setTables} />
      <p className="hint">AWS adds a route to the service in each table you tick. Only instances in subnets that use one of those tables go through the endpoint, so tick the tables of the subnets that need it.</p>
      {service === "s3" ? <PolicyFields draft={policy} onChange={setPolicy} /> : <p className="hint">The policy is full access. Custom policies are simulated for Amazon S3 only.</p>}
      <div className="actions"><button className="cmd primary" type="submit">Create endpoint</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "routetables", label: "Route tables" }, { key: "policy", label: "Policy" }];

export function EndpointPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const e = t.vpcEndpoints.find((x) => x.id === id);
  if (!e) return <AwsNotFound what="endpoint" page="endpoints" list="Endpoints" />;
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

function ManageTables({ endpoint: e }: { endpoint: aws.VpcEndpoint }) {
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
