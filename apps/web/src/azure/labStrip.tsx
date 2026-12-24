import { catalogueEntry, groupOfLab } from "../shared/labCatalogue";
import { LevelTag } from "../shared/levelTag";
import { LABS } from "./labs";
import { sharedHref, useStore } from "./store";

/** On Home: which lab this is and the way to the rest (replaces a wall of 27 buttons). */
export function LabStrip() {
  const { labId, labsDone } = useStore();
  const g = groupOfLab(labId);
  const e = catalogueEntry(labId);
  return (
    <div className="lab-strip">
      {g && <span className="lab-strip-where"><span className={`res-icon small ${g.icon}`} aria-hidden />{g.title}, lab {g.labs.findIndex((l) => l.id === labId) + 1} of {g.labs.length}</span>}
      {e && <LevelTag level={e.level} />}
      <a className="cmd lab-strip-all" href={sharedHref("labs")}>All {LABS.length} labs{labsDone.length ? ` (${labsDone.length} finished)` : ""}</a>
    </div>
  );
}
