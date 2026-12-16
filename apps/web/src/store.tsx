import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { assignIps, validate, type Topology, type Trace } from "@packetwalk/engine";
import { hubAndSpoke } from "./templates";

interface Store {
  topology: Topology;
  /** Apply an edit to a copy of the topology; IPs are re-assigned for any new VMs. */
  update: (edit: (draft: Topology) => void) => void;
  /**
   * Like update, but checked the way Azure checks a deployment: if the edit introduces new
   * configuration errors, nothing changes and the errors are returned.
   */
  tryUpdate: (edit: (draft: Topology) => void) => string[];
  reset: () => void;
  /** The last connection test, drawn on the topology map. */
  lastTest: LastTest | null;
  setLastTest: (t: LastTest | null) => void;
  /** Guided walkthrough on or off, and the pages the learner has opened (for "read this" steps). */
  guided: boolean;
  setGuided: (on: boolean) => void;
  visited: string[];
  markVisited: (route: string) => void;
}

export interface LastTest {
  sourceVmId: string;
  destinationIp: string;
  label: string;
  trace: Trace;
}

const Ctx = createContext<Store | null>(null);
const KEY = "packetwalk.topology.v1";
const GUIDE_KEY = "packetwalk.guide.v1";

function loadGuide(): { guided: boolean; visited: string[] } {
  try {
    const raw = localStorage.getItem(GUIDE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    /* ignore */
  }
  return { guided: false, visited: [] };
}

function load(): Topology {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return JSON.parse(raw) as Topology;
  } catch {
    /* storage unavailable: start fresh */
  }
  return hubAndSpoke();
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [topology, setTopology] = useState<Topology>(load);
  const [lastTest, setLastTest] = useState<LastTest | null>(null);
  const [guide, setGuide] = useState(loadGuide);
  useEffect(() => {
    try {
      localStorage.setItem(GUIDE_KEY, JSON.stringify(guide));
    } catch {
      /* ignore */
    }
  }, [guide]);
  const setGuided = (on: boolean) => setGuide((g) => ({ ...g, guided: on }));
  const markVisited = (route: string) => setGuide((g) => (g.visited.includes(route) ? g : { ...g, visited: [...g.visited, route] }));
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(topology));
    } catch {
      /* ignore */
    }
  }, [topology]);
  const update = (edit: (draft: Topology) => void) => {
    setLastTest(null); // the network changed, so the old result no longer applies
    setTopology((t) => {
      const draft = structuredClone(t);
      edit(draft);
      return assignIps(draft);
    });
  };
  const tryUpdate = (edit: (draft: Topology) => void): string[] => {
    const before = new Set(validate(topology).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`));
    const draft = structuredClone(topology);
    edit(draft);
    const after = assignIps(draft);
    const added = validate(after).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`).filter((m) => !before.has(m));
    if (added.length) return added;
    setLastTest(null);
    setTopology(after);
    return [];
  };
  const reset = () => { setLastTest(null); setGuide((g) => ({ ...g, visited: [] })); setTopology(hubAndSpoke()); };
  return (
    <Ctx.Provider value={{ topology, update, tryUpdate, reset, lastTest, setLastTest, guided: guide.guided, setGuided, visited: guide.visited, markVisited }}>
      {children}
    </Ctx.Provider>
  );
}

export function useStore(): Store {
  const s = useContext(Ctx);
  if (!s) throw new Error("StoreProvider missing");
  return s;
}

/** Tiny hash router: #/vnets/vnet-hub/subnets → ["vnets", "vnet-hub", "subnets"]. */
export function useRoute(): string[] {
  const read = () => window.location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const [parts, setParts] = useState(read);
  useEffect(() => {
    const on = () => setParts(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return parts;
}

export const href = (...parts: string[]) => `#/${parts.join("/")}`;
