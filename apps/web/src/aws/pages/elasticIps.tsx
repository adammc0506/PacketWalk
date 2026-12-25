import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

export function ElasticIpsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Elastic IPs" }]} title="Elastic IPs" type="Public addresses that stay yours until you release them" icon="i-eip"
      commands={<Cmd onClick={() => setCreating(true)}>Allocate Elastic IP address</Cmd>}>
      <Equivalent cloud="aws" page="elasticips" />
      {creating && <Allocate onClose={() => setCreating(false)} />}
      {t.elasticIps.length === 0 ? <Empty>No Elastic IP addresses. Allocate one for a NAT gateway, or when an instance needs a public address that survives a stop.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Allocated IPv4 address</th><th>Allocation ID</th><th>Associated with</th></tr></thead>
            <tbody>
              {t.elasticIps.map((e) => (
                <tr key={e.id}>
                  <td><Name of={e} /></td>
                  <td className="mono"><a href={awsHref("elasticips", e.id)}>{e.publicIp}</a></td>
                  <td className="mono">{e.id}</td>
                  <td>{e.loadBalancerId ? <ResourceLink page="loadbalancers" of={t.loadBalancers.find((l) => l.id === e.loadBalancerId)} /> : e.natGatewayId ? <ResourceLink page="natgateways" of={t.natGateways.find((n) => n.id === e.natGatewayId)} /> : <ResourceLink page="instances" of={t.instances.find((i) => i.id === e.instanceId)} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">AWS charges for every public IPv4 address, in use or not. These are simulated, from ranges reserved for documentation.</p>
    </BladeLayout>
  );
}

function Allocate({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((t) => aws.allocateAddress(t, { name })); if (id) window.location.hash = awsHref("elasticips", String(id)); }}>
      <h2>Allocate Elastic IP address</h2>
      <Refusal error={error} />
      <div className="form-grid"><label>Name tag (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="website-address" /></label></div>
      <div className="actions"><button className="cmd primary" type="submit">Allocate</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function ElasticIpPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [picked, setPicked] = useState("");
  const e = t.elasticIps.find((x) => x.id === id);
  if (!e) return <AwsNotFound what="Elastic IP address" page="elasticips" list="Elastic IPs" />;
  const instance = t.instances.find((i) => i.id === e.instanceId);
  const nat = t.natGateways.find((n) => n.id === e.natGatewayId);
  const balancer = t.loadBalancers.find((l) => l.id === e.loadBalancerId);
  const others = t.instances.filter((i) => i.id !== e.instanceId);
  const chosen = others.find((i) => i.id === picked) ?? others[0];
  return (
    <AwsBlade page="elasticips" list="Elastic IPs" resource={e} type={`Elastic IP address ${e.publicIp},`} icon="i-eip" tabs={[{ key: "details", label: "Details" }]} tab={tab}
      actions={<>
        {instance && <Cmd onClick={() => run((d) => aws.disassociateAddress(d, id))}>Disassociate Elastic IP address</Cmd>}
        <DeleteButton label="Release Elastic IP address" back={awsHref("elasticips")} run={run} action={(d) => aws.releaseAddress(d, id)} confirmText={`Release ${e.publicIp}? Someone else can get it after that.`} />
      </>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Allocated IPv4 address", <span className="mono">{e.publicIp}</span>],
            ["Allocation ID", <span className="mono">{e.id}</span>],
            balancer ? ["Associated load balancer", <ResourceLink page="loadbalancers" of={balancer} />] : nat ? ["Associated NAT gateway", <ResourceLink page="natgateways" of={nat} />] : ["Associated instance", <ResourceLink page="instances" of={instance} />],
            ["Private IP address", <span className="mono">{(balancer ? balancer.interfaces.find((n) => n.publicIp === e.publicIp)?.privateIp : nat?.availabilityMode === "zonal" ? nat.privateIp : instance?.networkInterface.privateIp) ?? "–"}</span>],
          ]} />
          {balancer ? <p className="aws-after">The load balancer's node keeps this address until you delete the load balancer or disable that Availability Zone. After that the address is free to use again.</p> : nat ? <p className="aws-after">A NAT gateway keeps this address until it's deleted. After that the address is free to use again.</p> : chosen ? (
            <form className="panel aws-after" onSubmit={(x) => { x.preventDefault(); run((d) => aws.associateAddress(d, id, chosen.id)); }}>
              <h2>Associate Elastic IP address</h2>
              <label>Instance<select value={chosen.id} onChange={(x) => setPicked(x.target.value)}>{others.map((i) => <option key={i.id} value={i.id}>{aws.labelOf(i)}</option>)}</select></label>
              <p className="hint">{instance ? "It moves there from the instance that has it now. " : ""}An address AWS assigned to the instance by itself is given up for good. The instance's VPC needs an internet gateway.</p>
              <div className="actions"><button className="cmd primary" type="submit">Associate</button></div>
            </form>
          ) : <Empty>{instance ? "There's no other instance to move it to." : <>No instances to associate it with. <a href={awsHref("instances")}>Launch an instance</a></>}</Empty>}
        </>
      )}
    </AwsBlade>
  );
}
