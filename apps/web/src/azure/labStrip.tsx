import { LAB_GROUPS } from "../shared/labCatalogue";
import { LabStrip as LabStripView } from "../shared/labGuide";
import { useStore } from "./store";

/** On Home: which lab this is and the way to the rest (replaces a wall of 27 buttons). */
export function LabStrip() {
  const { labId, labsDone } = useStore();
  return <LabStripView groups={LAB_GROUPS} labId={labId} finished={labsDone} />;
}
