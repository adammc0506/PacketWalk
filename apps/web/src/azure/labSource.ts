import { LAB_GROUPS } from "../shared/labCatalogue";
import type { LabSource } from "../shared/labSource";
import { useProgress, useStartLab } from "./guide";
import { labById } from "./labs";
import { useStore } from "./store";

export function useAzureLabs(): LabSource {
  const { labId, labsDone, startLab, setMode } = useStore();
  const p = useProgress();
  const start = useStartLab();
  return {
    cloud: "azure", groups: LAB_GROUPS, finished: labsDone, start, begin: startLab,
    lab: (id) => { const l = labById(id); return { title: l.title, goal: l.goal, steps: l.steps.length }; },
    now: { id: labId, count: p.count, current: p.current, complete: p.complete },
    openSandbox: () => setMode("sandbox"),
  };
}
