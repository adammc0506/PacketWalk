// The AWS side's state. It sits beside the Azure store, never inside it: switching clouds leaves both as they were.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { AWS_KEYS, newSandbox, parseGuide, parseSandbox, parseTopology, type AwsGuide, type AwsMode, type AwsSandbox } from "./saves";

interface AwsStore {
  topology: aws.AwsTopology;
  /** Apply an edit to a copy of the topology. */
  update: (edit: (draft: aws.AwsTopology) => void) => void;
  /** Run one of the engine's actions. Its new topology is kept, or nothing changes and the refusal comes back. */
  attempt: (action: (t: aws.AwsTopology) => aws.Result) => { id?: string; error?: aws.AwsError };
  /** Back to the sandbox's starting network. */
  reset: () => void;
  /** Labs or sandbox, each with its own network and marks. There are no AWS labs before step 2.4, so it's the sandbox until then. */
  mode: AwsMode;
  /** Pages opened and things done, for lab steps: routes without `aws/`. */
  visited: string[];
  markVisited: (route: string) => void;
}

const Ctx = createContext<AwsStore | null>(null);

function useSaved<T>(key: string, parse: (raw: string | null) => T) {
  const [value, setValue] = useState<T>(() => {
    try { return parse(localStorage.getItem(key)); } catch { return parse(null); }
  });
  // Nothing is written until something changes, so someone who only uses Azure has no AWS saves.
  const loaded = useRef(value);
  useEffect(() => {
    if (value === loaded.current) return;
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
  }, [key, value]);
  return [value, setValue] as const;
}

export function AwsStoreProvider({ children }: { children: ReactNode }) {
  const [lab, setLab] = useSaved(AWS_KEYS.topology, parseTopology);
  const [guide, setGuide] = useSaved<AwsGuide>(AWS_KEYS.guide, parseGuide);
  const [sandbox, setSandbox] = useSaved<AwsSandbox>(AWS_KEYS.sandbox, parseSandbox);
  const mode: AwsMode = guide.mode === "lab" && lab ? "lab" : "sandbox";
  const topology = mode === "lab" ? lab! : sandbox.topology;

  // Latest topology, so several edits in one event build on each other.
  const current = useRef(topology);
  current.current = topology;
  const save = (next: aws.AwsTopology) => {
    current.current = next;
    if (mode === "lab") setLab(next); else setSandbox((s) => ({ ...s, topology: next }));
  };
  const update = (edit: (draft: aws.AwsTopology) => void) => {
    const draft = structuredClone(current.current);
    edit(draft);
    save(draft);
  };
  const attempt = (action: (t: aws.AwsTopology) => aws.Result) => {
    const r = action(current.current);
    if (r.error) return { error: r.error };
    save(r.topology);
    return { id: r.id };
  };
  const add = <T extends { visited: string[] }>(route: string) => (s: T): T => (s.visited.includes(route) ? s : { ...s, visited: [...s.visited, route] });
  const markVisited = (route: string) => (mode === "lab" ? setGuide(add(route)) : setSandbox(add(route)));
  const reset = () => setSandbox(newSandbox());

  return <Ctx.Provider value={{ topology, update, attempt, reset, mode, visited: mode === "lab" ? guide.visited : sandbox.visited, markVisited }}>{children}</Ctx.Provider>;
}

export function useAwsStore(): AwsStore {
  const s = useContext(Ctx);
  if (!s) throw new Error("AwsStoreProvider missing");
  return s;
}
