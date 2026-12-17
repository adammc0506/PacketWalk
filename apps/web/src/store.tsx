import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { assignIps, validate, type Topology, type Trace } from "@packetwalk/engine";
import { labById } from "./labs";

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
  /** The lab in progress; starting another replaces the topology with its template. */
  labId: string;
  startLab: (id: string) => void;
  /** Firewall log lines from tests in this session, newest first. */
  fwLog: { at: string; firewall: string; line: string; allowed: boolean }[];
  addFwLog: (entries: { firewall: string; line: string; allowed: boolean }[]) => void;
  /** Record a connection test from troubleshoot or the terminal: map path, lab progress, firewall log. */
  recordTest: (sourceVmId: string, destinationIp: string, label: string, trace: Trace) => void;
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

interface GuideState { guided: boolean; visited: string[]; labId?: string }

function loadGuide(): GuideState {
  try {
    const raw = localStorage.getItem(GUIDE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    /* ignore */
  }
  return { guided: false, visited: [] };
}

/** Fill in collections added after a topology was saved, so older saves keep working. */
function normalise(t: Topology): Topology {
  return { ...t, firewalls: t.firewalls ?? [], firewallPolicies: t.firewallPolicies ?? [], privateDnsZones: t.privateDnsZones ?? [], storageAccounts: t.storageAccounts ?? [], privateEndpoints: t.privateEndpoints ?? [] };
}

function load(): Topology {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return normalise(JSON.parse(raw) as Topology);
  } catch {
    /* storage unavailable: start fresh */
  }
  return labById(loadGuide().labId).template();
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [topology, setTopology] = useState<Topology>(load);
  const [lastTest, setLastTest] = useState<LastTest | null>(null);
  const [guide, setGuide] = useState<GuideState>(loadGuide);
  const [fwLog, setFwLog] = useState<Store["fwLog"]>([]);
  const addFwLog = (entries: { firewall: string; line: string; allowed: boolean }[]) => {
    const at = new Date().toLocaleTimeString();
    setFwLog((l) => [...entries.map((e) => ({ ...e, at })).reverse(), ...l].slice(0, 200));
  };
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
  const recordTest = (src: string, d: string, label: string, result: Trace) => {
    const marks = [`test:${src}:${d}`];
    // Outcomes are recorded too, so lab steps stay ticked after later edits clear the last test.
    if (result.ok) {
      marks.push(`pass:${src}:${d}`, ...result.hops.map((h) => `pass-via:${h}:${src}:${d}`));
    } else {
      const failed = [...result.steps].reverse().find((x) => x.verdict === "fail");
      if (failed) marks.push(`fail-at:${failed.kind}:${src}:${d}`);
    }
    setGuide((g) => ({ ...g, visited: [...g.visited, ...marks.filter((m) => !g.visited.includes(m))] }));
    const fws = new Set((topology.firewalls ?? []).map((f) => f.name));
    addFwLog(result.steps.filter((x) => x.kind === "firewall" && fws.has(x.resource) && x.detail.startsWith("AZFW")).map((x) => ({ firewall: x.resource, line: x.detail, allowed: x.verdict === "pass" })));
    setLastTest({ sourceVmId: src, destinationIp: d, label, trace: result });
  };
  const labId = labById(guide.labId).id;
  const reset = () => { setLastTest(null); setFwLog([]); setGuide((g) => ({ ...g, visited: [] })); setTopology(labById(labId).template()); };
  const startLab = (id: string) => { setLastTest(null); setFwLog([]); setGuide((g) => ({ ...g, labId: id, visited: [] })); setTopology(labById(id).template()); };
  return (
    <Ctx.Provider value={{ topology, update, tryUpdate, reset, lastTest, setLastTest, guided: guide.guided, setGuided, visited: guide.visited, markVisited, labId, startLab, fwLog, addFwLog, recordTest }}>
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

export { href } from "./nav";
