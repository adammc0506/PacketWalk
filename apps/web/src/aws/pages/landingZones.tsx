// "Landing zones explained" for AWS: how a company lays out its accounts. A guide, not a page about the network you're building. The facts and their sources are in ../landingZoneMap.ts, the parts in shared/landingZones.tsx.
import { Equivalent } from "../../shared/equivalent";
import { LzBuild, LzHierarchy, LzJourneys, LzLevels, type LzSpot, type LzWords } from "../../shared/landingZones";
import { awsHref } from "../../shared/nav";
import { BladeLayout } from "../../shared/ui";
import { useStartAwsLab } from "../guide";
import { LZ, LZ_BUILD, LZ_JOURNEYS, LZ_LEVELS, type AwsLzPlace } from "../landingZoneMap";
import { useAwsStore } from "../store";

const WORDS: LzWords = {
  title: "The accounts and their organizational units",
  kinds: { root: "Root", group: "Organizational unit", subscription: "Account" },
  inheritHint: "Pick a rule and watch where it reaches. It counts where it's attached, and for everything below.",
  placeHint: "Read the request, then pick the organizational unit you'd put its account in.",
  think: "Think about who uses it, and which rules it should have.",
  deeper: "You're in the right area. That one only holds other organizational units, so go one level further down.",
};

const PLACES: Record<AwsLzPlace, LzSpot> = {
  internet: { x: 8, y: 18, w: 104, name: "Internet", sub: "updates, APIs" },
  egress: { x: 146, y: 18, w: 128, name: "Egress VPC", sub: "network account" },
  onprem: { x: 8, y: 166, w: 104, name: "Office", sub: "on premises" },
  hub: { x: 146, y: 166, w: 128, name: "Transit gateway", sub: "network account" },
  prod: { x: 308, y: 92, w: 104, name: "shop-prod", sub: "workload" },
  test: { x: 308, y: 226, w: 104, name: "shop-test", sub: "workload" },
  sandbox: { x: 146, y: 308, w: 128, name: "sandbox-01", sub: "experiments" },
};
const ROADS: [AwsLzPlace, AwsLzPlace][] = [["internet", "egress"], ["egress", "hub"], ["onprem", "hub"], ["hub", "prod"], ["hub", "test"]];

export function AwsLandingZonesPage() {
  const start = useStartAwsLab();
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Landing zones explained" }]} title="Landing zones explained" type="An interactive guide to how a company lays out its AWS accounts" icon="i-lz">
      <Equivalent cloud="aws" page="landingzones" />
      <p className="lz-lede">
        One person can put everything in a single AWS account. A company with dozens of teams can't. A <strong>landing zone</strong> is
        the usual answer: many accounts in one organization, with shared security and networking, and rules that every team's account gets from the start.
      </p>
      <LzLevels levels={LZ_LEVELS} title="Everything in AWS sits at one of five levels">Rules flow downwards: a service control policy counts for every account below the place it's attached to. It only limits. Permissions come from the policies inside each account.</LzLevels>
      <LzHierarchy map={LZ} trunk={["root"]} first="network" words={WORDS}>Security and Infrastructure hold what the <strong>platform and security teams</strong> run for everyone. Workloads is where <strong>workload teams</strong> build.</LzHierarchy>
      <LzJourneys journeys={LZ_JOURNEYS} places={PLACES} roads={ROADS} stop={[210, 266]} start={start} title="How the networks join up">Each workload has a VPC in its own account. One transit gateway in the network account joins them, and one VPC there leads out to the internet.</LzJourneys>
      <LzBuild steps={LZ_BUILD}>Steps 1 to 3 happen once. Step 4 repeats for every workload.</LzBuild>
      <TryIt />
      <p className="hint">Based on AWS's whitepaper Organizing Your AWS Environment Using Multiple Accounts and the AWS Security Reference Architecture (checked December 2026). The shop and its accounts are made up. AWS Control Tower can set up a landing zone for you; PacketWalk doesn't simulate it.</p>
    </BladeLayout>
  );
}

function TryIt() {
  const { startSandbox } = useAwsStore();
  const start = useStartAwsLab();
  const open = () => {
    if (!confirm("Open the landing zone in the sandbox? This replaces your current AWS sandbox network. Labs and Azure aren't affected.")) return;
    startSandbox("landing-zone");
    window.location.hash = awsHref("accounts");
  };
  return (
    <section className="panel" aria-labelledby="lz-try">
      <h2 id="lz-try">Try it for real</h2>
      <p>The starter is a working version of this tree, with the policies above, the shared transit gateway and one way out. It's slightly smaller: there's no shared services account, and Suspended is empty.</p>
      <div className="actions">
        <button type="button" className="cmd primary" onClick={() => start("aws-scp-blocks-vpc")}>Lab: an SCP blocks the new VPC</button>
        <button type="button" className="cmd" onClick={open}>Open the starter in the sandbox</button>
      </div>
    </section>
  );
}
