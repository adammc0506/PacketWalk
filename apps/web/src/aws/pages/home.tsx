import type { ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { ModeSwitch } from "../../shared/labGuide";
import { awsHref, sharedHref } from "../../shared/nav";
import { AwsLabCard, AwsSandboxCard } from "../guide";
import { useAwsStore } from "../store";
import { BladeLayout, Cmd, Essentials } from "../../shared/ui";

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

export function ConsoleHomePage() {
  const { topology: t, reset, mode, setMode } = useAwsStore();
  return (
    <BladeLayout home={awsHref()} crumbs={[]} title="Console Home" type="Simulated AWS account: everything runs in this browser and is saved here" icon="i-home"
      commands={mode === "sandbox"
        ? <Cmd onClick={() => { if (confirm("Reset the AWS sandbox to its starting network? Your sandbox changes will be lost. Your Azure network isn't touched.")) reset(); }}>Reset sandbox</Cmd>
        : <Cmd onClick={() => { if (confirm("Reset the lab to its starting network? Your changes and ticked steps will be lost.")) reset(); }}>Reset lab</Cmd>}>
      <ModeSwitch mode={mode} onPick={setMode} />
      {mode === "sandbox" ? <AwsSandboxCard /> : <AwsLabCard />}
      <h2 className="section-title">{mode === "sandbox" ? "Your network" : "The lab's network"} <a className="small-link" href={awsHref("map")}>Open the map</a></h2>
      <Essentials rows={[
        ...(t.organization ? [["Account", <a href={awsHref("accounts", aws.currentAccountId(t))}>{aws.accountLabel(t, aws.currentAccountId(t))}</a>] as [string, ReactNode]] : []),
        ["Region", `${aws.REGION.name} ${aws.REGION.code}`],
        ["Availability Zones", aws.AVAILABILITY_ZONES.join(", ")],
        ["VPCs", <a href={awsHref("vpcs")}>{count(t.vpcs.length, "VPC")}</a>],
        ["Subnets", <a href={awsHref("subnets")}>{count(t.subnets.length, "subnet")}</a>],
        ["Route tables", <a href={awsHref("routetables")}>{count(t.routeTables.length, "route table")}</a>],
        ["Instances", <a href={awsHref("instances")}>{count(t.instances.length, "instance")}</a>],
      ]} />
      <p className="hint aws-after">PacketWalk simulates this one Region. The AWS side is still being built: what's in the menu works, and more pages and labs appear when they're ready. Know Azure already? <a href={sharedHref("compare")}>Compare Azure and AWS</a>.</p>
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
