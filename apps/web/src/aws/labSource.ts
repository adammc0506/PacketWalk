import { AWS_LAB_GROUPS } from "../shared/labCatalogue";
import type { LabSource } from "../shared/labSource";
import { useAwsLab, useStartAwsLab } from "./guide";
import { awsLabById } from "./labs";
import { useAwsStore } from "./store";

export function useAwsLabs(): LabSource {
  const { labsDone, startLab, setMode } = useAwsStore();
  const { lab, p } = useAwsLab();
  const start = useStartAwsLab();
  return {
    cloud: "aws", groups: AWS_LAB_GROUPS, finished: labsDone, start, begin: startLab,
    lab: (id) => { const l = awsLabById(id); return { title: l.title, goal: l.goal, steps: l.steps.length }; },
    now: { id: lab.id, count: p.count, current: p.current, complete: p.complete },
    openSandbox: () => setMode("sandbox"),
  };
}
