// The AWS side's state. It sits beside the Azure store, never inside it: switching clouds leaves both as they were.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { EMPTY_TERMINAL, type TerminalSession } from "../shared/terminal";
import { testMarks, type AwsLastTest } from "./lastTest";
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
  /** The last connection test, drawn on the map. In memory only, like the terminals. */
  lastTest: AwsLastTest | null;
  /** Keep a test for the map, and its result as marks for lab steps. */
  recordTest: (test: AwsLastTest) => void;
  /** The last reachability analysis, and the network it was about. In memory only. */
  analysis: { label: string; result: aws.Analysis; of: aws.AwsTopology } | null;
  /** Analyze a path as the network is now. */
  analyze: (request: aws.AnalysisRequest, label: string) => void;
  /** Each instance's terminal: output and history. */
  terminals: Record<string, TerminalSession>;
  setTerminal: (instanceId: string, fn: (s: TerminalSession) => TerminalSession) => void;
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
  const add = <T extends { visited: string[] }>(marks: string[]) => (s: T): T => { const more = marks.filter((m) => !s.visited.includes(m)); return more.length ? { ...s, visited: [...s.visited, ...more] } : s; };
  const mark = (marks: string[]) => (mode === "lab" ? setGuide(add(marks)) : setSandbox(add(marks)));
  const markVisited = (route: string) => mark([route]);

  const [lastTest, setLastTest] = useState<AwsLastTest | null>(null);
  const [terminals, setTerminals] = useState<Record<string, TerminalSession>>({});
  const setTerminal = (id: string, fn: (s: TerminalSession) => TerminalSession) => setTerminals((all) => ({ ...all, [id]: fn(all[id] ?? EMPTY_TERMINAL) }));
  const recordTest = (test: AwsLastTest) => { mark(test.marks ?? testMarks(test)); setLastTest(test); };
  const [analysis, setAnalysis] = useState<AwsStore["analysis"]>(null);
  const analyze = (request: aws.AnalysisRequest, label: string) => {
    const result = aws.analyzeReachability(current.current, request);
    setAnalysis({ label, result, of: current.current });
    if (result.status !== "not-simulated") recordTest({ label, ...result.walked, marks: aws.analysisMarks(result) });
  };
  const reset = () => { setLastTest(null); setAnalysis(null); setTerminals({}); setSandbox(newSandbox()); };

  return <Ctx.Provider value={{ topology, update, attempt, reset, mode, visited: mode === "lab" ? guide.visited : sandbox.visited, markVisited, lastTest, recordTest, analysis, analyze, terminals, setTerminal }}>{children}</Ctx.Provider>;
}

export function useAwsStore(): AwsStore {
  const s = useContext(Ctx);
  if (!s) throw new Error("AwsStoreProvider missing");
  return s;
}
