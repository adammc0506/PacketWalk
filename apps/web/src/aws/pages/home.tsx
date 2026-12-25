import { aws } from "@packetwalk/engine";
import { awsHref, sharedHref } from "../../shared/nav";
import { useAwsStore } from "../store";
import { BladeLayout, Essentials } from "../../shared/ui";

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

export function ConsoleHomePage() {
  const { topology: t, reset } = useAwsStore();
  return (
    <BladeLayout home={awsHref()} crumbs={[]} title="Console Home" type="Simulated AWS account: everything runs in this browser and is saved here" icon="i-home">
      <section className="panel challenge">
        <h2>{t.vpcs.length ? "Your network" : "Start with a VPC"}</h2>
        {t.vpcs.length
          ? <p>You have {count(t.vpcs.length, "VPC")}, {count(t.subnets.length, "subnet")}, {count(t.routeTables.length, "route table")} and {count(t.instances.length, "instance")}. <a href={awsHref("map")}>Open the map</a> or go to <a href={awsHref("vpcs")}>Your VPCs</a>.</p>
          : <p>A VPC is your own network in AWS, split into subnets that each sit in one Availability Zone. <a href={awsHref("vpcs")}>Create a VPC</a>, add subnets, then see which route table each one uses.</p>}
        <p>The AWS side is still being built. VPCs, subnets, route tables, internet and NAT gateways, EC2 instances, Elastic IPs, security groups and network ACLs work now, and <a href={awsHref("export")}>Export template</a> turns your network into CloudFormation or Terraform. An instance's Terminal tab tests connections with ping, curl and more, and the <a href={awsHref("map")}>network map</a> draws the last one. <a href={awsHref("reachability")}>Reachability Analyzer</a> names the component that blocks a path. Labs come next, and each page appears in the menu when it's ready.</p>
        <p>Know Azure already? <a href={sharedHref("compare")}>Compare Azure and AWS</a> shows what each thing is called here, and what works differently.</p>
        <p className="hint">Your Azure network is safe: the two sides are saved separately, and the switch at the top takes you back to the page you left.</p>
        {t.vpcs.length > 0 && <button type="button" className="cmd" onClick={() => { if (confirm("Delete everything in this AWS network and start again? Your Azure network isn't touched.")) reset(); }}>Reset AWS network</button>}
      </section>
      <Essentials rows={[
        ["Region", `${aws.REGION.name} ${aws.REGION.code}`],
        ["Availability Zones", aws.AVAILABILITY_ZONES.join(", ")],
      ]} />
      <p className="hint">PacketWalk simulates this one Region.</p>
    </BladeLayout>
  );
}

export function AwsNotFoundPage() {
  return (
    <BladeLayout home={awsHref()} crumbs={[]} title="Not found" type="No page at this address" icon="i-home">
      <p>This page doesn't exist, or isn't built yet. <a href={awsHref()}>Go to Console Home</a></p>
    </BladeLayout>
  );
}
