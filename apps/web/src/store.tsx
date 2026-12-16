import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { assignIps, type Topology, type Trace } from "@packetwalk/engine";
import { hubAndSpoke } from "./templates";

interface Store {
  topology: Topology;
  /** Apply an edit to a copy of the topology; IPs are re-assigned for any new VMs. */
  update: (edit: (draft: Topology) => void) => void;
  reset: () => void;
  /** The last connection test, drawn on the topology map. */
  lastTest: LastTest | null;
  setLastTest: (t: LastTest | null) => void;
}

export interface LastTest {
  sourceVmId: string;
  destinationIp: string;
  label: string;
  trace: Trace;
}

const Ctx = createContext<Store | null>(null);
const KEY = "packetwalk.topology.v1";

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
  const reset = () => { setLastTest(null); setTopology(hubAndSpoke()); };
  return <Ctx.Provider value={{ topology, update, reset, lastTest, setLastTest }}>{children}</Ctx.Provider>;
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
