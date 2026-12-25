import type { LabGroup } from "./labCatalogue";
import type { Cloud } from "./nav";

/** One cloud's labs, as the shared Labs and welcome pages see them. Each cloud makes its own from its store. */
export interface LabSource {
  cloud: Cloud;
  groups: LabGroup[];
  /** A lab's own text and length, by id. */
  lab: (id: string) => { title: string; goal: string; steps: number };
  /** The lab this cloud is on (the first one, before any was started), or none if it has no labs. */
  now?: { id: string; /** Steps done. */ count: number; /** Index of the step to do next. */ current: number; complete: boolean };
  /** Ids of finished labs. */
  finished: string[];
  /** Start or continue a lab from the Labs page: asks before replacing another lab's network. */
  start: (id: string) => void;
  /** Start a lab from the welcome page, without asking. */
  begin: (id: string) => void;
  openSandbox: () => void;
}
