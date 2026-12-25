import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Status } from "../../shared/ui";
import { useAwsStore } from "../store";
import { GroupPicker } from "./pickers";
import { InstanceTerminal } from "./terminal";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

const stateText = (i: aws.Instance) => (i.state === "running" ? "Running" : "Stopped");

export function InstancesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Instances" }]} title="Instances" type="Simulated EC2 instances: an address, security groups and the ports they answer on" icon="i-instance"
      commands={<Cmd onClick={() => setCreating(true)}>Launch instance</Cmd>}>
      <Equivalent cloud="aws" page="instances" />
      {creating && <LaunchInstance onClose={() => setCreating(false)} />}
      <InstanceTable instances={t.instances} empty="No instances yet. Launch one into a subnet." />
    </BladeLayout>
  );
}

export function InstanceTable({ instances, empty }: { instances: aws.Instance[]; empty: string }) {
  const { topology: t } = useAwsStore();
  if (!instances.length) return <Empty>{empty}</Empty>;
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Name</th><th>Instance ID</th><th>Instance state</th><th>Private IPv4 address</th><th>Public IPv4 address</th><th>Subnet</th><th>Availability Zone</th></tr></thead>
        <tbody>
          {instances.map((i) => {
            const subnet = aws.subnetOf(t, i);
            return (
              <tr key={i.id}>
                <td><Name of={i} /></td>
                <td className="mono"><a href={awsHref("instances", i.id)}>{i.id}</a></td>
                <td><Status value={stateText(i)} /></td>
                <td className="mono">{i.networkInterface.privateIp}</td>
                <td className="mono">{aws.publicIpOf(t, i) ?? "–"}</td>
                <td><ResourceLink page="subnets" of={subnet} /></td>
                <td>{subnet?.az}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const PORTS_HINT = "TCP port numbers separated by commas. Add /udp for UDP, such as 53/udp.";
const badPorts: aws.AwsError = { code: "InvalidParameterValue", message: `Those aren't ports PacketWalk understands. ${PORTS_HINT}` };

function LaunchInstance({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [os, setOs] = useState<aws.OperatingSystem>("Amazon Linux");
  const [subnetId, setSubnet] = useState(t.subnets[0]?.id ?? "");
  const [publicIp, setPublicIp] = useState("");
  const [privateIp, setPrivateIp] = useState("");
  const [listening, setListening] = useState("80");
  const [portError, setPortError] = useState(false);
  const subnet = t.subnets.find((s) => s.id === subnetId);
  const vpcId = subnet?.vpcId ?? "";
  const defaults = t.securityGroups.filter((g) => g.vpcId === vpcId && aws.isDefaultGroup(g)).map((g) => g.id);
  /** Ticks belong to one VPC: another VPC starts from its default group again. */
  const [ticked, setTicked] = useState<{ vpcId: string; ids: string[] }>();
  const groups = ticked?.vpcId === vpcId ? ticked.ids : defaults;
  if (!subnet) return <div className="panel"><p>An instance needs a subnet. <a href={awsHref("subnets")}>Create a subnet first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  const submit = () => {
    const ports = aws.parseListening(listening);
    setPortError(!ports);
    if (!ports) return;
    const id = run((d) => aws.runInstance(d, { name, os, subnetId, securityGroupIds: groups, privateIp, associatePublicIp: publicIp ? publicIp === "yes" : undefined, listening: ports }));
    if (id) window.location.hash = awsHref("instances", String(id));
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Launch an instance</h2>
      <Refusal error={portError ? badPorts : error} />
      <div className="form-grid">
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="web-1" /></label>
        <label>Operating system<select value={os} onChange={(e) => setOs(e.target.value as aws.OperatingSystem)}>{aws.OPERATING_SYSTEMS.map((o) => <option key={o}>{o}</option>)}</select></label>
        <label>Subnet<select value={subnetId} onChange={(e) => setSubnet(e.target.value)}>{t.subnets.map((s) => <option key={s.id} value={s.id}>{aws.labelOf(s)}, {s.cidr}, {aws.isPublicSubnet(t, s) ? "public" : "private"}</option>)}</select></label>
        <label>Auto-assign public IP<select value={publicIp} onChange={(e) => setPublicIp(e.target.value)}><option value="">Subnet setting ({subnet.mapPublicIpOnLaunch ? "enable" : "disable"})</option><option value="yes">Enable</option><option value="no">Disable</option></select></label>
        <label>Primary IP (optional)<input className="mono" value={privateIp} onChange={(e) => setPrivateIp(e.target.value)} placeholder="Leave blank to let AWS choose" /></label>
        <label>Listening ports (simulated)<input className="mono" value={listening} onChange={(e) => setListening(e.target.value)} placeholder="80, 443" /></label>
      </div>
      <GroupPicker vpcId={vpcId} value={groups} onChange={(ids) => setTicked({ vpcId, ids })} />
      <p className="hint">With no group ticked, AWS uses the VPC's default one. {PORTS_HINT} Images, instance types, key pairs and storage aren't simulated: they don't change how the network behaves.</p>
      <div className="actions"><button className="cmd primary" type="submit">Launch instance</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "security", label: "Security" }, { key: "networking", label: "Networking" }, { key: "terminal", label: "Terminal" }];

export function InstancePage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const i = t.instances.find((x) => x.id === id);
  if (!i) return <AwsNotFound what="instance" page="instances" list="Instances" />;
  const subnet = aws.subnetOf(t, i);
  const vpc = subnet && aws.vpcOf(t, subnet);
  const eip = t.elasticIps.find((e) => e.instanceId === id);
  const publicIp = aws.publicIpOf(t, i);
  const gone = i.networkInterface.autoPublicIp ? ` Its public address ${i.networkInterface.autoPublicIp} is given up for good.` : "";
  return (
    <AwsBlade page="instances" list="Instances" resource={i} type="Instance" icon="i-instance" tabs={TABS} tab={tab}
      actions={<>
        {i.state === "running"
          ? <Cmd onClick={() => { if (confirm(`Stop ${aws.labelOf(i)}?${gone}`)) run((d) => aws.stopInstance(d, id)); }}>Stop instance</Cmd>
          : <Cmd onClick={() => run((d) => aws.startInstance(d, id))}>Start instance</Cmd>}
        <DeleteButton label="Terminate (delete) instance" back={awsHref("instances")} run={run} action={(d) => aws.terminateInstance(d, id)} confirmText={`Terminate ${aws.labelOf(i)}? This can't be undone.${eip ? ` The Elastic IP address ${eip.publicIp} stays in your account.` : ""}`} />
      </>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Instance ID", <span className="mono">{i.id}</span>],
            ["Instance state", <Status value={stateText(i)} />],
            ["Private IPv4 address", <span className="mono">{i.networkInterface.privateIp}</span>],
            ["Public IPv4 address", publicIp ? <><span className="mono">{publicIp}</span>{eip ? <> (<a href={awsHref("elasticips", eip.id)}>Elastic IP</a>)</> : " (auto-assigned)"}</> : "None"],
            ["Private IP DNS name (IPv4 only)", <span className="mono">{aws.privateDnsName(i)}</span>],
            ["Public DNS", aws.publicDnsName(t, i) ? <span className="mono">{aws.publicDnsName(t, i)}</span> : "–"],
            ["VPC", <ResourceLink page="vpcs" of={subnet && aws.vpcOf(t, subnet)} />],
            ["Subnet", <ResourceLink page="subnets" of={subnet} />],
            ["Operating system", i.os],
          ]} />
          <Listening key={aws.listeningText(i.listening)} instance={i} />
          <WebServer key={JSON.stringify(i.webPaths)} instance={i} />
          <DnsServer key={JSON.stringify(i.dnsServer)} instance={i} />
          {vpc && !aws.dnsNamesOn(vpc) && <p className="hint">The private DNS name doesn't resolve{publicIp && ", and there's no public one,"} because the VPC doesn't have both DNS resolution and DNS hostnames enabled. <a href={awsHref("vpcs", vpc.id, "dns")}>Edit VPC settings</a></p>}
          <p className="hint">An auto-assigned public address is lost when the instance stops, and starting brings a different one. The private address and an Elastic IP address stay. PacketWalk skips the states in between, such as stopping, and a terminated instance disappears at once.</p>
        </>
      )}
      {tab === "security" && <Security key={i.networkInterface.securityGroupIds.join()} instance={i} vpcId={subnet?.vpcId ?? ""} />}
      {tab === "terminal" && <InstanceTerminal instance={i} />}
      {tab === "networking" && (
        <>
          <Essentials rows={[
            ["Network interface ID", <span className="mono">{i.networkInterface.id}</span>],
            ["Private IPv4 address", <span className="mono">{i.networkInterface.privateIp}</span>],
            ["Public IPv4 address", <span className="mono">{publicIp ?? "–"}</span>],
            ["Auto-assign public IP", i.networkInterface.autoAssignPublicIp ? "Yes" : "No"],
            ["Availability Zone", subnet?.az ?? "–"],
            ["Subnet type", subnet && aws.isPublicSubnet(t, subnet) ? "Public" : "Private"],
          ]} />
          {publicIp && subnet && !aws.leadsToInternetGateway(t, subnet) && <div className="banner aws-after">This instance has a public address, but its subnet has no route to an attached internet gateway. The internet can't be reached until it has one.</div>}
          <p className="hint aws-after">This is the instance's primary network interface. It lives as long as the instance. Secondary interfaces and addresses aren't simulated.</p>
        </>
      )}
    </AwsBlade>
  );
}

function Listening({ instance: i }: { instance: aws.Instance }) {
  const { run } = useAction();
  const [text, setText] = useState(aws.listeningText(i.listening));
  const [bad, setBad] = useState(false);
  return (
    <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); const ports = aws.parseListening(text); setBad(!ports); if (ports) run((d) => aws.setListening(d, i.id, ports)); }}>
      <h2>Listening ports</h2>
      <Refusal error={bad ? badPorts : undefined} />
      <label>Ports the instance answers on<input className="mono" value={text} onChange={(e) => setText(e.target.value)} placeholder="None" /></label>
      <p className="hint">{PORTS_HINT} This stands for software you'd run on the instance: AWS has no such setting.</p>
      <div className="actions"><button className="cmd primary" type="submit">Save ports</button></div>
    </form>
  );
}

/** What the web server answers, for paths that don't give 200: a health check may ask for one of them. */
function WebServer({ instance: i }: { instance: aws.Instance }) {
  const { error, run, clear } = useAction();
  const [text, setText] = useState(i.webPaths?.map((p) => `${p.path} ${p.status}`).join("\n") ?? "");
  const save = () => run((d) => aws.setWebPaths(d, i.id, text.split("\n").filter((l) => l.trim()).map((l) => { const [path, status = "", ...more] = l.trim().split(/\s+/); return { path, status: more.length ? NaN : Number(status) }; })));
  return (
    <details className="panel" open={!!i.webPaths || !!error}>
      <summary>Web server (simulated){i.webPaths ? `: ${i.webPaths.length} path(s) with a status of their own` : ""}</summary>
      <form onSubmit={(e) => { e.preventDefault(); save(); }}>
        <Refusal error={error} onDismiss={clear} />
        <label className="aws-pick">Paths and HTTP status codes<textarea className="mono" rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="/ 404" /></label>
        <p className="hint">This stands for the application on the instance. Every path gives 200 OK unless it's here: one path and its status on each line, such as <code>/health 503</code>. A * at the end of a path stands for anything. curl shows the status, and so do a load balancer's health checks.</p>
        <div className="actions"><button className="cmd primary" type="submit">Save web server</button></div>
      </form>
    </details>
  );
}

/** What an on-premises DNS server would be: a domain, and an address for each name in it. */
function DnsServer({ instance: i }: { instance: aws.Instance }) {
  const { error, run, clear } = useAction();
  const [domain, setDomain] = useState(i.dnsServer?.domain ?? "");
  const [records, setRecords] = useState(i.dnsServer?.records.map((r) => `${r.name} ${r.address}`).join("\n") ?? "");
  const save = () => run((d) => aws.setDnsServer(d, i.id, domain.trim() ? { domain, records: records.split("\n").filter((l) => l.trim()).map((l) => { const [name, address = "", ...more] = l.trim().split(/\s+/); return { name, address: [address, ...more].join(" ") }; }) } : undefined));
  return (
    <details className="panel" open={!!i.dnsServer || !!error}>
      <summary>DNS server (simulated){i.dnsServer ? `: answers for ${i.dnsServer.domain}` : ""}</summary>
      <form onSubmit={(e) => { e.preventDefault(); save(); }}>
        <Refusal error={error} onDismiss={clear} />
        <div className="form-grid">
          <label>Domain it answers for<input className="mono" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="corp.example" /></label>
          <label>Names and addresses<textarea className="mono" rows={3} value={records} onChange={(e) => setRecords(e.target.value)} placeholder="files.corp.example 10.9.1.20" /></label>
        </div>
        <p className="hint">This stands for DNS software you'd run on the instance, such as the DNS server on your own network that a Resolver rule forwards to. One name and its address on each line. Saving adds port 53 to the listening ports. Leave the domain empty to remove it.</p>
        <div className="actions"><button className="cmd primary" type="submit">Save DNS server</button></div>
      </form>
    </details>
  );
}

function Security({ instance: i, vpcId }: { instance: aws.Instance; vpcId: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [ids, setIds] = useState(i.networkInterface.securityGroupIds);
  return (
    <>
      <p>Uses {i.networkInterface.securityGroupIds.map((id, n) => <span key={id}>{n > 0 && ", "}<ResourceLink page="securitygroups" of={t.securityGroups.find((g) => g.id === id)} /></span>)}. Their rules are added together.</p>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setInstanceSecurityGroups(d, i.id, ids)); }}>
        <h2>Change security groups</h2>
        <Refusal error={error} onDismiss={clear} />
        <GroupPicker vpcId={vpcId} value={ids} onChange={setIds} />
        <p className="hint">At least one, and {aws.QUOTAS.securityGroupsPerInterface} at most.</p>
        <div className="actions"><button className="cmd primary" type="submit">Save</button></div>
      </form>
    </>
  );
}
