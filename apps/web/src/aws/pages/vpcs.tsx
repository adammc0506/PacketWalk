import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Toggle } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";
import { DhcpSetName } from "./dhcpOptions";
import { AwsMap } from "./map";
import { CreateSubnet, SubnetTable } from "./subnets";

// The default VPC AWS creates in each Region: https://docs.aws.amazon.com/vpc/latest/userguide/default-vpc-components.html
export function VpcsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Your VPCs" }]} title="Your VPCs" type="Virtual private clouds in this Region" icon="i-vnet"
      commands={<Cmd onClick={() => setCreating(true)}>Create VPC</Cmd>}>
      <Equivalent cloud="aws" page="vpcs" />
      {creating && <CreateVpc onClose={() => setCreating(false)} />}
      {t.vpcs.length === 0 ? <Empty>No VPCs yet. Create one to start a network. In a real account AWS also creates a default VPC in each Region; this sandbox starts without one.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>VPC ID</th><th>IPv4 CIDR</th><th>Main route table</th><th>Subnets</th></tr></thead>
            <tbody>
              {t.vpcs.map((v) => (
                <tr key={v.id}>
                  <td><Name of={v} /></td>
                  <td className="mono"><a href={awsHref("vpcs", v.id)}>{v.id}</a></td>
                  <td className="mono">{v.cidrs.join(", ")}</td>
                  <td><ResourceLink page="routetables" of={t.routeTables.find((r) => r.id === v.mainRouteTableId)} /></td>
                  <td>{t.subnets.filter((s) => s.vpcId === v.id).length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateVpc({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [cidr, setCidr] = useState("10.0.0.0/16");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((t) => aws.createVpc(t, { name, cidr })); if (id) window.location.hash = awsHref("vpcs", String(id)); }}>
      <h2>Create VPC</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name tag (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-vpc" /></label>
        <label>IPv4 CIDR block<input className="mono" value={cidr} onChange={(e) => setCidr(e.target.value)} required /></label>
      </div>
      <p className="hint">Between /16 and /28, best from 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16. This block can't be changed later, but you can add more. A main route table, a default security group and a default network ACL are created with the VPC. IPv6 and IPAM aren't simulated.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create VPC</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "subnets", label: "Subnets" }, { key: "cidrs", label: "CIDRs" }, { key: "dns", label: "Edit VPC settings" }, { key: "resourcemap", label: "Resource map" }];

export function VpcPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [adding, setAdding] = useState(false);
  const vpc = t.vpcs.find((v) => v.id === id);
  if (!vpc) return <AwsNotFound what="VPC" page="vpcs" list="Your VPCs" />;
  const subnets = t.subnets.filter((s) => s.vpcId === id);
  const tables = t.routeTables.filter((r) => r.vpcId === id);
  return (
    <AwsBlade page="vpcs" list="Your VPCs" resource={vpc} type="VPC" icon="i-vnet" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete VPC" back={awsHref("vpcs")} run={run} action={(d) => aws.deleteVpc(d, id)}
        confirmText={`Delete ${aws.labelOf(vpc)}? Its ${subnets.length} subnet(s) and ${tables.length} route table(s), and its security groups, network ACLs, gateway endpoints, internet gateway and peering connections, are deleted with it, as in the AWS console.`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <Essentials rows={[
          ["VPC ID", <span className="mono">{vpc.id}</span>],
          ["IPv4 CIDR (primary)", <span className="mono">{vpc.cidrs[0]}</span>],
          ["Secondary CIDRs", <a href={awsHref("vpcs", id, "cidrs")}>{vpc.cidrs.slice(1).join(", ") || "None"}</a>],
          ["Main route table", <ResourceLink page="routetables" of={tables.find((r) => r.id === vpc.mainRouteTableId)} />],
          ["Default security group", <ResourceLink page="securitygroups" of={t.securityGroups.find((g) => g.vpcId === id && aws.isDefaultGroup(g))} />],
          ["Default network ACL", <ResourceLink page="networkacls" of={t.networkAcls.find((a) => a.id === vpc.defaultNetworkAclId)} />],
          ["Internet gateway", aws.gatewayOf(t, id) ? <ResourceLink page="internetgateways" of={aws.gatewayOf(t, id)} /> : "None attached"],
          ["NAT gateways", aws.natGatewaysInVpc(t, id).length ? aws.natGatewaysInVpc(t, id).map((n, i) => <span key={n.id}>{i > 0 && ", "}<ResourceLink page="natgateways" of={n} /></span>) : "None"],
          ["Endpoints", aws.endpointsInVpc(t, id).length ? aws.endpointsInVpc(t, id).map((e, i) => <span key={e.id}>{i > 0 && ", "}<ResourceLink page="endpoints" of={e} /></span>) : "None"],
          ["Virtual private gateway", <ResourceLink page="vpngateways" of={aws.vpnGatewayOf(t, id)} />],
          ["Peering connections", aws.peeringsOf(t, id).length ? aws.peeringsOf(t, id).map((p, i) => <span key={p.id}>{i > 0 && ", "}<ResourceLink page="peerings" of={p} /></span>) : "None"],
          ["Transit gateway attachments", aws.attachmentsInVpc(t, id).length ? aws.attachmentsInVpc(t, id).map((a, i) => <span key={a.id}>{i > 0 && ", "}<ResourceLink page="tgwattachments" of={a} /></span>) : "None"],
          ["Load balancers", aws.loadBalancersInVpc(t, id).length ? aws.loadBalancersInVpc(t, id).map((l, i) => <span key={l.id}>{i > 0 && ", "}<ResourceLink page="loadbalancers" of={l} /></span>) : "None"],
          ["Firewalls", t.networkFirewalls.some((f) => f.vpcId === id) ? t.networkFirewalls.filter((f) => f.vpcId === id).map((f, i) => <span key={f.id}>{i > 0 && ", "}<ResourceLink page="firewalls" of={f} /></span>) : "None"],
          ["Subnets", <a href={awsHref("vpcs", id, "subnets")}>{subnets.length}</a>],
          ["Route tables", tables.length],
          ["DNS resolution", <a href={awsHref("vpcs", id, "dns")}>{vpc.enableDnsSupport === false ? "Disabled" : "Enabled"}</a>],
          ["DNS hostnames", <a href={awsHref("vpcs", id, "dns")}>{vpc.enableDnsHostnames ? "Enabled" : "Disabled"}</a>],
          ["Private hosted zones", aws.zonesOfVpc(t, id).length ? aws.zonesOfVpc(t, id).map((z, i) => <span key={z.id}>{i > 0 && ", "}<a href={awsHref("hostedzones", z.id)}>{z.name}</a></span>) : "None"],
          ["Resolver rules", aws.rulesOfVpc(t, id).length ? aws.rulesOfVpc(t, id).map((r, i) => <span key={r.id}>{i > 0 && ", "}<a href={awsHref("resolverrules", r.id)}>{r.domain}</a></span>) : "None"],
          ["DHCP option set", <DhcpSetName vpc={vpc} />],
          ["Amazon DNS server", <><span className="mono">{aws.dnsServerIp(vpc)}</span>{vpc.enableDnsSupport === false && " (not answering)"}</>],
        ]} />
      )}
      {tab === "subnets" && (
        <>
          <div className="commandbar"><Cmd onClick={() => setAdding(true)}>Create subnet</Cmd></div>
          {adding && <CreateSubnet vpcId={id} onClose={() => setAdding(false)} />}
          <SubnetTable subnets={subnets} />
        </>
      )}
      {tab === "cidrs" && <Cidrs vpc={vpc} />}
      {tab === "dns" && <Settings key={[vpc.enableDnsSupport, vpc.enableDnsHostnames, vpc.dhcpOptionsId].join()} vpc={vpc} />}
      {tab === "resourcemap" && <AwsMap vpcs={[vpc]} />}
    </AwsBlade>
  );
}

/** "Edit VPC settings": https://docs.aws.amazon.com/vpc/latest/userguide/vpc-dns-updating.html and DHCPOptionSet.html, in the same guide. */
function Settings({ vpc }: { vpc: aws.Vpc }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [dnsSupport, setSupport] = useState(vpc.enableDnsSupport !== false);
  const [dnsHostnames, setHostnames] = useState(!!vpc.enableDnsHostnames);
  const [set, setSet] = useState(vpc.dhcpOptionsId ?? "");
  const unchanged = dnsSupport === (vpc.enableDnsSupport !== false) && dnsHostnames === !!vpc.enableDnsHostnames && set === (vpc.dhcpOptionsId ?? "");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.editVpcSettings(d, vpc.id, { dnsSupport, dnsHostnames, dhcpOptionsId: set || undefined })); }}>
      <h2>Edit VPC settings</h2>
      <Refusal error={error} onDismiss={clear} />
      <label className="aws-pick">DHCP option set<select value={set} onChange={(e) => setSet(e.target.value)}>
        <option value="">Default (AmazonProvidedDNS)</option>
        {t.dhcpOptions.map((d) => <option key={d.id} value={d.id}>{aws.labelOf(d)}</option>)}
        <option value={aws.NO_DHCP_OPTIONS}>No DHCP option set</option>
      </select></label>
      <Toggle checked={dnsSupport} onChange={setSupport} label="DNS resolution" />
      <p className="hint">The attribute <code>enableDnsSupport</code>: the Amazon DNS server answers this VPC, at <span className="mono">{aws.dnsServerIp(vpc)}</span> and 169.254.169.253. On unless you turn it off.</p>
      <Toggle checked={dnsHostnames} onChange={setHostnames} label="DNS hostnames" />
      <p className="hint">The attribute <code>enableDnsHostnames</code>: with both on, instances with a public address get a public DNS name, the Amazon DNS server resolves their private names, and it uses the VPC's <a href={awsHref("hostedzones")}>private hosted zones</a>. Off in a VPC you create, and it needs DNS resolution.</p>
      <p className="hint">Instances pick up another DHCP option set within a few hours, when they renew their lease. Here they have it at once. <a href={awsHref("dhcpoptions")}>DHCP option sets</a></p>
      <div className="actions"><button className="cmd primary" type="submit" disabled={unchanged}>Save</button></div>
    </form>
  );
}

function Cidrs({ vpc }: { vpc: aws.Vpc }) {
  const { error, run } = useAction();
  const [cidr, setCidr] = useState("");
  return (
    <>
      <Refusal error={error} />
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>IPv4 CIDR</th><th>Type</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {vpc.cidrs.map((c, i) => (
              <tr key={c}>
                <td className="mono">{c}</td><td>{i === 0 ? "Primary" : "Secondary"}</td>
                <td><button type="button" className="link" aria-label={`Remove ${c}`} onClick={() => run((t) => aws.disassociateVpcCidr(t, vpc.id, c))}>Remove</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); if (run((t) => aws.associateVpcCidr(t, vpc.id, cidr))) setCidr(""); }}>
        <h2>Add new IPv4 CIDR</h2>
        <label>IPv4 CIDR block<input className="mono" value={cidr} onChange={(e) => setCidr(e.target.value)} placeholder="10.1.0.0/16" required /></label>
        <p className="hint">Every route table in the VPC gets a local route for it. Which ranges you can add depends on the ones you have: a VPC in 10.0.0.0/8 can't add 192.168.0.0/16, for example. In a peered VPC it can't overlap the peer's blocks.</p>
        <div className="actions"><button className="cmd primary" type="submit">Add CIDR</button></div>
      </form>
    </>
  );
}
