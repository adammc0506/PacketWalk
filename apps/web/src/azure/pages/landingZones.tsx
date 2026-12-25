// "Landing zones explained": an interactive overview of how an organisation lays out Azure. It's a guide, not a
// blade over the lab's own network; the facts and their Learn sources are in landingZoneMap.ts, and the parts in shared/landingZones.tsx.

import { lzMap } from "../../shared/landingZoneMap";
import { LzBuild, LzHierarchy, LzJourneys, LzLevels, type LzSpot, type LzWords } from "../../shared/landingZones";
import { useStartLab } from "../guide";
import { LZ_ASSIGNMENTS, LZ_BUILD, LZ_JOURNEYS, LZ_LEVELS, LZ_NODES, LZ_SCENARIOS, type LzPlace } from "../landingZoneMap";
import { href, useStore } from "../store";
import { Blade } from "../ui";

const MAP = lzMap(LZ_NODES, LZ_ASSIGNMENTS, LZ_SCENARIOS);
const WORDS: LzWords = {
  title: "The landing zone hierarchy",
  kinds: { root: "Management group", group: "Management group", subscription: "Subscription" },
  inheritHint: "Pick a rule and watch where it reaches. It applies where it's assigned, and to everything below.",
  placeHint: "Read the request, then pick the management group you'd put it in.",
  think: "Think about who uses it, and whether it needs the corporate network.",
  deeper: "You're in the right area. That group only holds other groups, so go one level further down.",
};
const PLACES: Record<LzPlace, LzSpot> = {
  onprem: { x: 8, y: 92, w: 104, name: "Office", sub: "on-premises" },
  hub: { x: 152, y: 92, w: 116, name: "Hub", sub: "firewall, gateway" },
  identity: { x: 308, y: 18, w: 104, name: "Identity", sub: "sign-in servers" },
  corp: { x: 308, y: 166, w: 104, name: "Corp app", sub: "spoke network" },
  internet: { x: 8, y: 300, w: 104, name: "Internet", sub: "customers" },
  online: { x: 152, y: 300, w: 116, name: "Online app", sub: "web shop" },
  sandbox: { x: 308, y: 300, w: 104, name: "Sandbox", sub: "experiments" },
};
const ROADS: [LzPlace, LzPlace][] = [["onprem", "hub"], ["hub", "identity"], ["hub", "corp"], ["internet", "online"]];

export function LandingZonesPage() {
  const start = useStartLab();
  return (
    <Blade crumbs={[{ label: "Landing zones explained" }]} title="Landing zones explained" type="An interactive guide to how an organisation lays out Azure" icon="i-lz">
      <p className="lz-lede">
        One person can put everything in a single subscription. A company with dozens of teams can't. An <strong>Azure landing zone</strong> is
        the usual answer: a shared foundation run by one platform team, plus separate, ready-made spaces where each workload team builds.
      </p>
      <LzLevels levels={LZ_LEVELS} title="Everything in Azure sits at one of five levels">Policies and access flow downwards. Set something at one level and every level below it gets it too.</LzLevels>
      <LzHierarchy map={MAP} trunk={["tenant", "org"]} first="corp" words={WORDS}>Management groups split what the <strong>platform team</strong> runs for everyone from what <strong>workload teams</strong> build.</LzHierarchy>
      <LzJourneys journeys={LZ_JOURNEYS} places={PLACES} roads={ROADS} stop={[360, 262]} start={start} title="How the networks join up">Internal traffic goes through one hub. Public sites don't touch it, and sandboxes aren't connected at all.</LzJourneys>
      <LzBuild steps={LZ_BUILD}>Steps 1 to 3 happen once. Step 4 repeats for every workload.</LzBuild>
      <TryIt />
      <p className="hint">Based on Microsoft's Azure landing zone reference architecture (Cloud Adoption Framework, checked December 2026). Contoso and its subscriptions are made up.</p>
    </Blade>
  );
}

function TryIt() {
  const { startSandbox } = useStore();
  const start = useStartLab();
  const open = () => {
    if (!confirm("Open the landing zone starter in the sandbox? This replaces your current sandbox network. Labs aren't affected.")) return;
    startSandbox("landing-zone");
    location.hash = href("managementgroups");
  };
  return (
    <section className="panel" aria-labelledby="lz-try">
      <h2 id="lz-try">Try it for real</h2>
      <p>The starter is a working version of this tree with a subscription in each main area, a hub firewall and the policies above. It's slightly smaller: no Security or Local groups.</p>
      <div className="actions">
        <button type="button" className="cmd primary" onClick={() => start("landing-zone-corp")}>Lab: build a spoke in Corp</button>
        <button type="button" className="cmd" onClick={open}>Open the starter in the sandbox</button>
      </div>
    </section>
  );
}
