// DHCP option sets. Names and steps follow https://docs.aws.amazon.com/vpc/latest/userguide/DHCPOptionSet.html
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

/** The set a VPC uses, in words or as a link. */
export function DhcpSetName({ vpc }: { vpc: aws.Vpc }) {
  const { topology: t } = useAwsStore();
  if (!vpc.dhcpOptionsId) return <a href={awsHref("dhcpoptions")}>Default</a>;
  if (vpc.dhcpOptionsId === aws.NO_DHCP_OPTIONS) return <>None</>;
  return <ResourceLink page="dhcpoptions" of={t.dhcpOptions.find((d) => d.id === vpc.dhcpOptionsId)} />;
}

export function DhcpOptionsListPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  const names = (vpcs: aws.Vpc[]) => vpcs.map((v) => aws.nameOf(v) || v.id).join(", ") || "–";
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "DHCP option sets" }]} title="DHCP option sets" type="DNS servers and other settings that instances get from their VPC" icon="i-dns"
      commands={<Cmd onClick={() => setCreating(true)}>Create DHCP option set</Cmd>}>
      <Equivalent cloud="aws" page="dhcpoptions" />
      {creating && <CreateDhcpOptions onClose={() => setCreating(false)} />}
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Name</th><th>DHCP option set ID</th><th>Domain name</th><th>Domain name servers</th><th>VPCs</th></tr></thead>
          <tbody>
            <tr><td>–</td><td>Default</td><td className="mono">{aws.INTERNAL_DOMAIN}</td><td className="mono">{aws.AMAZON_PROVIDED_DNS}</td><td>{names(t.vpcs.filter((v) => !v.dhcpOptionsId))}</td></tr>
            {t.dhcpOptions.map((d) => (
              <tr key={d.id}>
                <td><Name of={d} /></td>
                <td className="mono"><a href={awsHref("dhcpoptions", d.id)}>{d.id}</a></td>
                <td className="mono">{d.domainName ?? "–"}</td>
                <td className="mono">{d.domainNameServers.join(", ") || "–"}</td>
                <td>{names(aws.vpcsWithDhcpOptions(t, d.id))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">Every Region has a default set, which a new VPC uses. It points instances at the Amazon DNS server. Create a set of your own to use other DNS servers, then choose it under Edit VPC settings of a VPC.</p>
    </BladeLayout>
  );
}

const split = (text: string) => text.split(/[\s,]+/).filter(Boolean);

function CreateDhcpOptions({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [domainName, setDomain] = useState("");
  const [servers, setServers] = useState<string>(aws.AMAZON_PROVIDED_DNS);
  const [ntp, setNtp] = useState("");
  const [netbios, setNetbios] = useState("");
  const [node, setNode] = useState("");
  const submit = () => {
    const id = run((t) => aws.createDhcpOptions(t, { name, domainName, domainNameServers: split(servers), ntpServers: split(ntp), netbiosNameServers: split(netbios), netbiosNodeType: node ? Number(node) : undefined }));
    if (id) window.location.hash = awsHref("dhcpoptions", String(id));
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create DHCP option set</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>DHCP option set name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="corp-dns" /></label>
        <label>Domain name<input className="mono" value={domainName} onChange={(e) => setDomain(e.target.value)} placeholder="example.com" /></label>
        <label>Domain name servers<input className="mono" value={servers} onChange={(e) => setServers(e.target.value)} placeholder="10.0.0.53, 10.0.1.53" /></label>
        <label>NTP servers<input className="mono" value={ntp} onChange={(e) => setNtp(e.target.value)} placeholder="169.254.169.123" /></label>
        <label>NetBIOS name servers<input className="mono" value={netbios} onChange={(e) => setNetbios(e.target.value)} /></label>
        <label>NetBIOS node type<select value={node} onChange={(e) => setNode(e.target.value)}><option value="">None</option>{aws.NETBIOS_NODE_TYPES.map((n) => <option key={n} value={n}>{n}{n === 2 && " (recommended)"}</option>)}</select></label>
      </div>
      <p className="hint">Up to four addresses in each list, separated by commas. {aws.AMAZON_PROVIDED_DNS} stands for the VPC's own DNS server. Without a DNS server here, instances can't resolve any name. The domain name completes names without dots: with {aws.AMAZON_PROVIDED_DNS} that's normally {aws.INTERNAL_DOMAIN}. A set can't be changed afterwards.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create DHCP option set</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "vpcs", label: "VPCs" }];

export function DhcpOptionsPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const d = t.dhcpOptions.find((x) => x.id === id);
  if (!d) return <AwsNotFound what="DHCP option set" page="dhcpoptions" list="DHCP option sets" />;
  const users = aws.vpcsWithDhcpOptions(t, id);
  const list = (servers: string[]) => (servers.length ? <span className="mono">{servers.join(", ")}</span> : "–");
  return (
    <AwsBlade page="dhcpoptions" list="DHCP option sets" resource={d} type="DHCP option set" icon="i-dns" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete DHCP option set" back={awsHref("dhcpoptions")} run={run} action={(x) => aws.deleteDhcpOptions(x, id)} confirmText={`Delete ${aws.labelOf(d)}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["DHCP option set ID", <span className="mono">{d.id}</span>],
            ["Domain name", d.domainName ? <span className="mono">{d.domainName}</span> : "–"],
            ["Domain name servers", list(d.domainNameServers)],
            ["NTP servers", list(d.ntpServers)],
            ["NetBIOS name servers", list(d.netbiosNameServers)],
            ["NetBIOS node type", d.netbiosNodeType ?? "–"],
            ["VPCs", <a href={awsHref("dhcpoptions", id, "vpcs")}>{users.length}</a>],
          ]} />
          {d.domainNameServers.length === 0 && <div className="banner aws-after">This set names no DNS servers, so instances that use it can't resolve any name.</div>}
          <p className="hint aws-after">A DHCP option set can't be changed. Create another one and choose that for the VPC instead. DNS servers and the domain name work here; NTP and NetBIOS settings are only kept and exported.</p>
        </>
      )}
      {tab === "vpcs" && (users.length === 0 ? <Empty>No VPC uses this set yet. Choose it under Edit VPC settings of a VPC.</Empty> : (
        <div className="grid-wrap">
          <table className="grid"><thead><tr><th>VPC</th><th>IPv4 CIDR</th></tr></thead>
            <tbody>{users.map((v) => <tr key={v.id}><td><ResourceLink page="vpcs" of={v} /></td><td className="mono">{v.cidrs.join(", ")}</td></tr>)}</tbody>
          </table>
        </div>
      ))}
    </AwsBlade>
  );
}
