// The AWS side's state. It sits beside the Azure store, never inside it: switching clouds leaves both as they were.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { EMPTY_TERMINAL, type TerminalSession } from "../shared/terminal";
import { awsLabById } from "./labs";
import { refusalMarks, testMarks, type AwsLastTest } from "./lastTest";
import { AWS_KEYS, newSandbox, parseGuide, parseSandbox, parseTopology, sandboxFrom, type AwsGuide, type AwsMode, type AwsSandbox, type StartTemplates } from "./saves";

/** The part of a network that whoever is signed in works on: the same object each time, as pages compare it. */
const views = new WeakMap<aws.AwsTopology, aws.AwsTopology>();
function viewOf(whole: aws.AwsTopology): aws.AwsTopology {
  let view = views.get(whole);
  if (!view) { view = aws.accountView(whole); views.set(whole, view); }
  return view;
}

interface AwsStore {
  /** The network as the signed-in user's account sees it. Without an organization that's all of it. */
  topology: aws.AwsTopology;
  /** The networks of every account of the organization, for what crosses the internet. */
  whole: aws.AwsTopology;
  /** Apply an edit to a copy of the topology. */
  update: (edit: (draft: aws.AwsTopology) => void) => void;
  /** Run one of the engine's actions as whoever is signed in. Its new topology is kept, or nothing changes and the refusal comes back: AWS's, or that the user's policies don't allow it. */
  attempt: (action: (t: aws.AwsTopology) => aws.Result) => { id?: string; error?: aws.AwsError };
  /** Back to the starting network: the lab's, or the gallery template the sandbox started from. */
  reset: () => void;
  /** Labs or sandbox, each with its own network and marks. */
  mode: AwsMode;
  /** Going to the labs for the first time starts the first one. */
  setMode: (mode: AwsMode) => void;
  /** The lab started last, if any. Its network and marks are kept while the sandbox is open. */
  labId: string | undefined;
  labTopology: aws.AwsTopology | null;
  labVisited: string[];
  /** Replaces the lab network. The sandbox is kept. */
  startLab: (id: string) => void;
  /** Labs finished at least once in this browser. */
  labsDone: string[];
  markLabDone: (id: string) => void;
  /** The step-by-step guide is on. Never in the sandbox. */
  guided: boolean;
  setGuided: (on: boolean) => void;
  sandboxStartId: string;
  startSandbox: (galleryId: string) => void;
  /** The templates the sandbox was built from, if it was. */
  sandboxTemplates: StartTemplates | undefined;
  /** Replaces the sandbox with what CloudFormation templates or a Terraform configuration describe. They have to be without errors. */
  startSandboxFromTemplates: (templates: StartTemplates) => void;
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
  const whole = mode === "lab" ? lab! : sandbox.topology;
  const topology = viewOf(whole);

  // Latest topology, so several edits in one event build on each other.
  const current = useRef(whole);
  current.current = whole;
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
    const before = viewOf(current.current);
    const r = action(before);
    // The actions an edit needs follow from its outcome, so something wrong with the edit itself comes first here.
    if (r.error) return { error: r.error };
    const denied = r.authorized ? null : aws.authorize(before, r.topology, r.apiAction);
    if (denied) { mark(refusalMarks(aws.currentAccountId(before), denied)); return { error: denied }; }
    const next = aws.mergeAccount(current.current, r.topology);
    // The map and the analysis are about one account's network.
    if (aws.currentAccountId(next) !== aws.currentAccountId(current.current)) { setLastTest(null); setAnalysis(null); }
    save(next);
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
    const of = viewOf(current.current), result = aws.analyzeReachability(of, request);
    setAnalysis({ label, result, of });
    if (result.status !== "not-simulated") recordTest({ label, ...result.walked, marks: aws.analysisMarks(result) });
  };
  /** Tests, analyses and terminals belong to one network, so they go when it's replaced or put aside. */
  const clearSession = () => { setLastTest(null); setAnalysis(null); setTerminals({}); };
  const startLab = (id: string) => { clearSession(); setGuide((g) => ({ ...g, mode: "lab", labId: id, visited: [] })); setLab(awsLabById(id).template()); };
  const setMode = (m: AwsMode) => {
    if (m === mode) return;
    if (m === "lab" && !lab) { startLab(awsLabById(guide.labId).id); return; }
    clearSession();
    setGuide((g) => ({ ...g, mode: m }));
  };
  const startSandbox = (galleryId: string) => { clearSession(); setSandbox(newSandbox(galleryId)); setGuide((g) => ({ ...g, mode: "sandbox" })); };
  const startSandboxFromTemplates = (templates: StartTemplates) => { clearSession(); setSandbox(sandboxFrom(templates)); setGuide((g) => ({ ...g, mode: "sandbox" })); };
  const reset = () => { if (mode === "lab") startLab(awsLabById(guide.labId).id); else { clearSession(); setSandbox(sandbox.templates ? sandboxFrom(sandbox.templates) : newSandbox(sandbox.startId)); } };
  const markLabDone = (id: string) => setGuide((g) => (g.labsDone.includes(id) ? g : { ...g, labsDone: [...g.labsDone, id] }));
  const setGuided = (on: boolean) => setGuide((g) => ({ ...g, guided: on }));

  return <Ctx.Provider value={{ topology, whole, update, attempt, reset, mode, setMode, labId: guide.labId, labTopology: lab, labVisited: guide.visited, startLab, labsDone: guide.labsDone, markLabDone, guided: mode === "lab" && guide.guided, setGuided, sandboxStartId: sandbox.startId, startSandbox, sandboxTemplates: sandbox.templates, startSandboxFromTemplates, visited: mode === "lab" ? guide.visited : sandbox.visited, markVisited, lastTest, recordTest, analysis, analyze, terminals, setTerminal }}>{children}</Ctx.Provider>;
}

export function useAwsStore(): AwsStore {
  const s = useContext(Ctx);
  if (!s) throw new Error("AwsStoreProvider missing");
  return s;
}
