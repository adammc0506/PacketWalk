// The AWS side's lab guide and sandbox card: the shared parts, fed from the AWS store.
import { AWS_LAB_GROUPS, AWS_LAB_ORDER, nextLab } from "../shared/labCatalogue";
import { GuideBar, LabCard, LabStrip } from "../shared/labGuide";
import { progress } from "../shared/labSteps";
import { awsHref } from "../shared/nav";
import { AWS_GALLERY, awsGalleryById } from "./gallery";
import { awsLabById } from "./labs";
import { BuildFromTemplate } from "./buildFromTemplate";
import { useAwsStore } from "./store";

/** The lab in hand, or the first one, not started, and how far it is. */
export function useAwsLab() {
  const { labTopology, labId, labVisited } = useAwsStore();
  const lab = awsLabById(labId);
  const p = labTopology ? progress(lab, { t: labTopology, visited: labVisited }) : { done: lab.steps.map(() => false), current: 0, complete: false, count: 0 };
  return { lab, p };
}

/** Start a lab, asking first when it replaces another one's network, and go to its guide. The current lab just opens. */
export function useStartAwsLab() {
  const { labTopology, labId, startLab, setMode } = useAwsStore();
  return (id: string) => {
    if (labTopology && id === labId) setMode("lab");
    else {
      if (labTopology && !confirm(`Start "${awsLabById(id).title}"? This replaces your current AWS lab network with this lab's starting point.`)) return;
      startLab(id);
    }
    window.location.hash = awsHref();
  };
}

export function AwsLabCard() {
  const { guided, setGuided, labsDone } = useAwsStore();
  const { lab, p } = useAwsLab();
  const start = useStartAwsLab();
  const next = p.complete ? nextLab(lab.id, labsDone, AWS_LAB_ORDER) : undefined;
  return (
    <>
      <LabStrip groups={AWS_LAB_GROUPS} labId={lab.id} finished={labsDone} />
      <LabCard lab={lab} progress={p} guided={guided} setGuided={setGuided} test={{ link: awsHref("instances"), label: "Open Instances" }}
        next={next ? { title: awsLabById(next).title, start: () => start(next) } : undefined} />
    </>
  );
}

/** On every AWS page but Console Home. It's also what remembers a finished lab. */
export function AwsGuideBar({ onHome }: { onHome: boolean }) {
  const { guided, setGuided, mode, markLabDone } = useAwsStore();
  const { lab, p } = useAwsLab();
  // The key drops the last lab's "step done" message when another one starts.
  return <GuideBar key={lab.id} lab={lab} progress={p} guided={guided} setGuided={setGuided} onHome={onHome} home={awsHref()} active={mode === "lab"} onFinished={markLabDone} />;
}

export function AwsSandboxCard() {
  const { topology: t, sandboxStartId, sandboxTemplates, startSandbox } = useAwsStore();
  const start = sandboxTemplates ? { id: "", title: sandboxTemplates.format === "terraform" ? "your Terraform configuration" : "your CloudFormation template" } : awsGalleryById(sandboxStartId);
  return (
    <section className="panel challenge">
      <div className="lab-head"><h2>Sandbox</h2></div>
      <p>Build whatever you like: there's no lab guide and nothing to tick off. It's saved in this browser, apart from the labs and from your Azure network.</p>
      {t.vpcs.length === 0 && <p>Start with a VPC: your own network in AWS, split into subnets that each sit in one Availability Zone. <a href={awsHref("vpcs")}>Create a VPC</a>, or start from a finished network below.</p>}
      <p className="hint">Started from <strong>{start.title}</strong>. "Reset sandbox" returns to that starting point.</p>
      <h3>Start a new sandbox from the gallery</h3>
      <div className="gallery" role="list">
        {AWS_GALLERY.map((g) => (
          <div key={g.id} role="listitem" className={g.id === start.id ? "gallery-item active" : "gallery-item"}>
            <strong>{g.title}</strong>
            <p className="hint">{g.description}</p>
            <button type="button" className="cmd" onClick={() => { if (confirm(`Start a new AWS sandbox from "${g.title}"? This replaces your current AWS sandbox network. Labs and Azure aren't affected.`)) startSandbox(g.id); }}>Start from this</button>
          </div>
        ))}
      </div>
      <BuildFromTemplate />
    </section>
  );
}
