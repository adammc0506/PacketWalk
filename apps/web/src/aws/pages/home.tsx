import { aws } from "@packetwalk/engine";
import { awsHref, sharedHref } from "../../shared/nav";
import { BladeLayout, Essentials } from "../../shared/ui";

export function ConsoleHomePage() {
  return (
    <BladeLayout home={awsHref()} crumbs={[]} title="Console Home" type="Simulated AWS account: everything runs in this browser and is saved here" icon="i-home">
      <section className="panel challenge">
        <h2>The AWS side is being built</h2>
        <p>There's nothing to create here yet. VPCs, subnets and route tables come first, then security groups, network ACLs, EC2 instances and the packet walk. Each page appears in the menu when it's ready.</p>
        <p>Know Azure already? <a href={sharedHref("compare")}>Compare Azure and AWS</a> shows what each thing is called here, and what works differently.</p>
        <p className="hint">Your Azure network is safe: the two sides are saved separately, and the switch at the top takes you back to the page you left.</p>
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
