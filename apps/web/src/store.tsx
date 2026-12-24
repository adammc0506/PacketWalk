import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { armIds, assignIps, ensureConnectionIdentities, withDevOpsProject, runPipeline, decideApproval, type PipelineRun, parseNetworkText, authorizationErrors, compliancePoliciesOf, defaultDirectory, devicesOf, directoryChangeErrors, directoryOf, directoryRoleAssignmentsOf, evaluateRequest, evaluateSignIn, portalSignIn, validate, visibleResources, wafTestMarks, type DirectoryUser, type ResourceKind, type Topology, type Trace } from "@packetwalk/engine";
import { galleryById } from "./gallery";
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
  /**
   * Run a DevOps pipeline: its deployments change the network as the pipeline's identity, not the
   * signed-in user (service connection permissions come later). Returns the run.
   */
  runDevOpsPipeline: (pipelineId: string) => PipelineRun;
  /** Approve or reject a waiting run's approval for an environment as the signed-in user. Returns an error, or null. */
  decideDevOpsApproval: (runId: number, environment: string, decision: "approve" | "reject", comment?: string) => string | null;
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
  /** Labs finished at least once in this browser; starting another lab or resetting keeps them. */
  labsDone: string[];
  markLabDone: (id: string) => void;
  /**
   * Labs or Sandbox. The sandbox has its own saved network, marks and account, so starting a lab
   * doesn't wipe it; it has no lab guide, and Reset returns to the gallery template it started from.
   */
  mode: Mode;
  setMode: (m: Mode) => void;
  sandboxStartId: string;
  startSandbox: (galleryId: string) => void;
  /** Start the sandbox from quick-build text, Bicep or Terraform (already checked). Reset rebuilds from the same text. */
  startSandboxFromText: (text: string) => void;
  /** The quick-build text the sandbox started from, when it did. */
  sandboxQuickText: string | undefined;
  /** Firewall log lines from tests in this session, newest first. */
  fwLog: { at: string; firewall: string; line: string; allowed: boolean }[];
  /**
   * Each VM's terminal (output and command history), kept while you move between pages and VMs,
   * so you can fail a ping, fix the network and come back to the same session. Cleared when a lab
   * or sandbox starts, resets or you switch between them (kept in memory only).
   */
  terminals: Record<string, TerminalSession>;
  setTerminal: (vmId: string, fn: (s: TerminalSession) => TerminalSession) => void;
  addFwLog: (entries: { firewall: string; line: string; allowed: boolean }[]) => void;
  /** Record a connection test from troubleshoot or the terminal: map path, lab progress, firewall log. */
  recordTest: (sourceVmId: string, destinationIp: string, label: string, trace: Trace) => void;
  /** The tenant user the portal acts as. Every edit is checked against their Azure RBAC roles. */
  user: DirectoryUser | undefined;
  /**
   * Switch accounts. Like signing in to the Azure portal, Conditional Access is evaluated for
   * Windows Azure Service Management API from the user's own device; a blocked sign-in keeps the
   * current account and sets `signInBlocked`.
   */
  signIn: (userId: string) => void;
  signInBlocked: SignInBlocked | null;
  clearSignInBlocked: () => void;
  /** AuthorizationFailed errors from the last refused edit made through `update`. */
  authErrors: string[];
  clearAuthErrors: () => void;
  /** Whether the signed-in user can read a resource (ARM lists and opens only those). */
  canSee: (kind: ResourceKind, id: string) => boolean;
}

export type Mode = "lab" | "sandbox";

export interface SignInBlocked { userName: string; error: string; summary: string }

export interface TerminalEntry { prompt: string; cmd: string; lines: string[] }
export interface TerminalSession { entries: TerminalEntry[]; history: string[] }
export const EMPTY_TERMINAL: TerminalSession = { entries: [], history: [] };

export interface LastTest {
  sourceVmId: string;
  destinationIp: string;
  label: string;
  trace: Trace;
}

const Ctx = createContext<Store | null>(null);
const KEY = "packetwalk.topology.v1";
const GUIDE_KEY = "packetwalk.guide.v1";
const SANDBOX_KEY = "packetwalk.sandbox.v1";

/** Marks and account of one workspace (the lab's live in GuideState for older saves). */
interface Session { visited: string[]; signedInAs?: string }
interface GuideState extends Session { guided: boolean; labId?: string; mode?: Mode; labsDone?: string[] }
interface SandboxState extends Session { topology: Topology; startId: string; quickText?: string }

/** startId of a sandbox built from quick-build text. */
export const QUICK_BUILD_START = "quick-build";

function newSandbox(startId: string, quickText?: string): SandboxState {
  if (startId === QUICK_BUILD_START && quickText !== undefined) return { topology: normalise(parseNetworkText(quickText).topology), startId, quickText, visited: [] };
  return { topology: normalise(galleryById(startId).build()), startId: galleryById(startId).id, visited: [] };
}

function loadSandbox(): SandboxState {
  try {
    const raw = localStorage.getItem(SANDBOX_KEY);
    if (raw) {
      const s = JSON.parse(raw) as SandboxState;
      return { ...s, topology: normalise(s.topology), visited: s.visited ?? [] };
    }
  } catch {
    /* ignore */
  }
  return newSandbox("empty");
}

function loadGuide(): GuideState {
  try {
    const raw = localStorage.getItem(GUIDE_KEY);
    // Saves from before the lab picker have no labId: they were on the hub-and-spoke lab, which
    // was lab 1 before the core networking labs were put first.
    if (raw) { const g = JSON.parse(raw) as GuideState; return g.labId ? g : { ...g, labId: "hub-spoke-nva" }; }
    if (localStorage.getItem(KEY)) return { guided: false, visited: [], labId: "hub-spoke-nva" };
  } catch {
    /* ignore */
  }
  return { guided: false, visited: [], labId: labById(undefined).id };
}

/** Fill in collections added after a topology was saved, so older saves keep working. */
function normalise(t: Topology): Topology {
  const directory = t.directory ? { ...t.directory, devices: devicesOf(t.directory), compliancePolicies: compliancePoliciesOf(t.directory), directoryRoleAssignments: directoryRoleAssignmentsOf(t.directory) } : defaultDirectory();
  const base = { ...t, directory, firewalls: t.firewalls ?? [], firewallPolicies: t.firewallPolicies ?? [], privateDnsZones: t.privateDnsZones ?? [], storageAccounts: t.storageAccounts ?? [], privateEndpoints: t.privateEndpoints ?? [] };
  // The DevOps repo starts as a snapshot of the network as it was loaded (later portal edits are drift).
  // A new project's service connection gets its automatic identity (a service principal with
  // Contributor on the resource group) before the repo snapshot is taken.
  if (!t.devops) return withDevOpsProject(base);
  const devops = t.devops;
  // Terraform projects saved before runs had no state: Terraform manages the network as it is.
  return ensureConnectionIdentities({ ...base, devops: devops.format === "terraform" && !devops.tfState ? { ...devops, tfState: armIds(base) } : devops });
}

function load(): Topology {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return normalise(JSON.parse(raw) as Topology);
  } catch {
    /* storage unavailable: start fresh */
  }
  return normalise(labById(loadGuide().labId).template());
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [labTopology, setLabTopology] = useState<Topology>(load);
  const [lastTest, setLastTest] = useState<LastTest | null>(null);
  const [guide, setGuide] = useState<GuideState>(loadGuide);
  const [sandbox, setSandbox] = useState<SandboxState>(loadSandbox);
  const mode: Mode = guide.mode === "sandbox" ? "sandbox" : "lab";
  const topology = mode === "sandbox" ? sandbox.topology : labTopology;
  const setTopology = (t: Topology) => (mode === "sandbox" ? setSandbox((s) => ({ ...s, topology: t })) : setLabTopology(t));
  const session: Session = mode === "sandbox" ? sandbox : guide;
  /** Change the active workspace's marks or account. */
  const patchSession = (fn: (s: Session) => Partial<Session>) => (mode === "sandbox" ? setSandbox((s) => ({ ...s, ...fn(s) })) : setGuide((g) => ({ ...g, ...fn(g) })));
  const [fwLog, setFwLog] = useState<Store["fwLog"]>([]);
  const [terminals, setTerminals] = useState<Record<string, TerminalSession>>({});
  const setTerminal = (vmId: string, fn: (s: TerminalSession) => TerminalSession) => setTerminals((all) => ({ ...all, [vmId]: fn(all[vmId] ?? EMPTY_TERMINAL) }));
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
  const markLabDone = (id: string) => setGuide((g) => (g.labsDone?.includes(id) ? g : { ...g, labsDone: [...(g.labsDone ?? []), id] }));
  const setGuided = (on: boolean) => setGuide((g) => ({ ...g, guided: on }));
  const markVisited = (route: string) => patchSession((g) => (g.visited.includes(route) ? {} : { visited: [...g.visited, route] }));
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(labTopology));
    } catch {
      /* ignore */
    }
  }, [labTopology]);
  useEffect(() => {
    try {
      localStorage.setItem(SANDBOX_KEY, JSON.stringify(sandbox));
    } catch {
      /* ignore */
    }
  }, [sandbox]);
  // Latest topology, so several edits in one event build on each other (as functional setState did).
  const current = useRef(topology);
  current.current = topology;
  const commit = (t: Topology) => { current.current = t; setTopology(t); };
  const [authErrors, setAuthErrors] = useState<string[]>([]);
  const users = topology.directory?.users ?? [];
  const user = users.find((u) => u.id === session.signedInAs) ?? users[0];
  const visible = useMemo(() => visibleResources(topology, user?.id), [topology, user?.id]);
  const canSee = (kind: ResourceKind, id: string) => visible.has(`${kind}:${id}`);
  const mark = (marks: string[]) => patchSession((g) => ({ visited: [...g.visited, ...marks.filter((m) => !g.visited.includes(m))] }));
  const [signInBlocked, setSignInBlocked] = useState<SignInBlocked | null>(null);
  const signIn = (userId: string) => {
    setAuthErrors([]);
    const d = directoryOf(current.current);
    const r = evaluateSignIn(d, portalSignIn(d, userId));
    if (r.outcome === "Blocked") {
      setSignInBlocked({ userName: d.users.find((u) => u.id === userId)?.displayName ?? userId, error: r.error ?? "", summary: r.summary });
      mark([`signin-blocked:${userId}`]);
      return;
    }
    setSignInBlocked(null);
    patchSession((g) => ({ signedInAs: userId, visited: g.visited.includes(`signin:${userId}`) ? g.visited : [...g.visited, `signin:${userId}`] }));
  };
  /**
   * Like ARM and Microsoft Graph: the caller's Azure RBAC roles (resources) and Microsoft Entra
   * roles (the directory) are checked before anything else. Refused actions are recorded for labs.
   */
  const authorize = (after: Topology) => {
    const before = current.current;
    const denied = user ? [...authorizationErrors(before, after, user.id), ...directoryChangeErrors(directoryOf(before), directoryOf(after), user.id)] : [];
    if (denied.length) mark(denied.map((e) => `denied:${/perform action '([^']+)'/.exec(e)?.[1] ?? /needs '([^']+)'/.exec(e)?.[1] ?? e.split(":")[0]}`));
    return denied;
  };
  /**
   * Azure Policy, after RBAC (like ARM): Modify adds tags to the request, then Deny refuses it with
   * RequestDisallowedByPolicy. Returns the (possibly modified) topology, or the errors.
   */
  const applyPolicy = (after: Topology): { topology: Topology; errors: string[] } => {
    const r = evaluateRequest(current.current, after);
    if (r.errors.length) mark(r.deniedBy.map((id) => `policy-denied:${id}`));
    return { topology: r.topology, errors: r.errors };
  };
  /** Lab marks for what the signed-in user created (e.g. who made a peering). */
  const commitBy = (after: Topology) => {
    const before = current.current;
    const added = after.peerings.filter((p) => !before.peerings.some((q) => q.id === p.id));
    if (user && added.length) mark(added.map((p) => `peered-by:${user.id}:${p.localVnetId}:${p.remoteVnetId}`));
    const locs = (after.directory?.namedLocations ?? []).filter((l) => !(before.directory?.namedLocations ?? []).some((x) => x.id === l.id));
    if (user && locs.length) mark(locs.map((l) => `created-by:${user.id}:namedLocations:${l.id}`));
    commit(after);
  };
  const update = (edit: (draft: Topology) => void) => {
    const draft = structuredClone(current.current);
    edit(draft);
    const requested = assignIps(draft);
    const denied = authorize(requested);
    if (denied.length) { setAuthErrors(denied); return; }
    const policy = applyPolicy(requested);
    if (policy.errors.length) { setAuthErrors(policy.errors); return; }
    const after = policy.topology;
    setAuthErrors([]);
    setLastTest(null); // the network changed, so the old result no longer applies
    commitBy(after);
  };
  const tryUpdate = (edit: (draft: Topology) => void): string[] => {
    const before = new Set(validate(current.current).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`));
    const draft = structuredClone(current.current);
    edit(draft);
    const requested = assignIps(draft);
    const denied = authorize(requested);
    if (denied.length) return denied;
    const policy = applyPolicy(requested);
    if (policy.errors.length) return policy.errors;
    const after = policy.topology;
    const added = validate(after).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`).filter((m) => !before.has(m));
    if (added.length) return added;
    setAuthErrors([]);
    setLastTest(null);
    commitBy(after);
    return [];
  };
  const runDevOpsPipeline = (pipelineId: string): PipelineRun => {
    const r = runPipeline(current.current, pipelineId, user?.displayName ?? "Lab Admin", user?.id);
    recordRun(r.topology, r.run, []);
    return r.run;
  };
  const recordRun = (after: Topology, run: PipelineRun, extra: string[]) => {
    const changed = run.changed.create + run.changed.modify + run.changed.delete > 0;
    if (changed) setLastTest(null);
    setAuthErrors([]);
    commit(after);
    mark([`pipeline-run:${run.result}`, ...extra, ...(changed && run.result !== "waiting" ? ["pipeline-deployed"] : []), ...(run.denied ?? []).map((a) => `pipeline-denied:${a}`)]);
  };
  const decideDevOpsApproval = (runId: number, environment: string, decision: "approve" | "reject", comment?: string): string | null => {
    const who = user ?? { id: "user-admin", displayName: "Lab Admin" };
    const r = decideApproval(current.current, runId, environment, decision, who, comment);
    if (r.error || !r.run) return r.error ?? "Nothing to decide";
    recordRun(r.topology, r.run, [`pipeline-${decision === "approve" ? "approved" : "rejected"}:${who.id}`]);
    return null;
  };
  const recordTest = (src: string, d: string, label: string, result: Trace) => {
    const marks = [`test:${src}:${d}`];
    // Outcomes are recorded too, so lab steps stay ticked after later edits clear the last test.
    // A storage account refusing the request (403, public access disabled) connected but failed.
    if (result.ok && result.service?.denied) {
      marks.push(`fail-at:service:${src}:${d}`);
    } else if (result.ok) {
      marks.push(`pass:${src}:${d}`, ...result.hops.map((h) => `pass-via:${h}:${src}:${d}`));
      // The public IP internet traffic left from (NAT gateway, firewall, ...), for outbound labs.
      if (result.egressIp) marks.push(`egress:${src}:${result.egressIp}`);
    } else {
      const failed = [...result.steps].reverse().find((x) => x.verdict === "fail");
      if (failed) marks.push(`fail-at:${failed.kind}:${src}:${d}`);
      // Which NSG dropped it ("nsg-x (subnet of vm)"), so labs can tell a subnet NSG from a NIC NSG.
      if (failed?.kind === "nsg") marks.push(`denied-by:${failed.resource.split(" ")[0]}:${src}:${d}`);
    }
    // An application gateway's HTTP answer (200, 404, 502): TCP connects either way.
    if (result.gateway) marks.push(`http:${result.gateway.status}:${src}:${d}`);
    // What an application gateway's WAF made of the request: blocked (403), detected (logged only) or passed.
    const waf = result.gateway?.waf;
    if (waf) marks.push(`waf:${waf.blocked ? "blocked" : waf.detected ? "detected" : "passed"}:${waf.policy}:${src}:${d}`);
    // Per path and per matched rule and field (waf-uri:..., waf-match:942100:ARGS:q:...), for the WAF lab.
    marks.push(...wafTestMarks(waf, result.gateway?.path, src, d));
    mark(marks);
    const fws = new Set((topology.firewalls ?? []).map((f) => f.name));
    addFwLog(result.steps.filter((x) => x.kind === "firewall" && fws.has(x.resource) && x.detail.startsWith("AZFW")).map((x) => ({ firewall: x.resource, line: x.detail, allowed: x.verdict === "pass" })));
    setLastTest({ sourceVmId: src, destinationIp: d, label, trace: result });
  };
  const labId = labById(guide.labId).id;
  const clearSession = () => { setLastTest(null); setFwLog([]); setTerminals({}); setSignInBlocked(null); setAuthErrors([]); };
  const reset = () => {
    clearSession();
    if (mode === "sandbox") { setSandbox((s) => newSandbox(s.startId, s.quickText)); return; }
    setGuide((g) => ({ ...g, visited: [], signedInAs: undefined }));
    setLabTopology(normalise(labById(labId).template()));
  };
  /** Starting a lab switches to Labs and replaces only the lab's network; the sandbox is kept. */
  const startLab = (id: string) => { clearSession(); setGuide((g) => ({ ...g, mode: "lab", labId: id, visited: [], signedInAs: undefined })); setLabTopology(normalise(labById(id).template())); };
  const setMode = (m: Mode) => { if (m !== mode) { clearSession(); setGuide((g) => ({ ...g, mode: m })); } };
  const startSandbox = (galleryId: string) => { clearSession(); setSandbox(newSandbox(galleryId)); setGuide((g) => ({ ...g, mode: "sandbox" })); };
  const startSandboxFromText = (text: string) => { clearSession(); setSandbox(newSandbox(QUICK_BUILD_START, text)); setGuide((g) => ({ ...g, mode: "sandbox" })); };
  return (
    <Ctx.Provider value={{ topology, update, tryUpdate, runDevOpsPipeline, decideDevOpsApproval, reset, lastTest, setLastTest, guided: mode === "lab" && guide.guided, setGuided, visited: session.visited, markVisited, labId, startLab, labsDone: guide.labsDone ?? [], markLabDone, mode, setMode, sandboxStartId: sandbox.startId, startSandbox, startSandboxFromText, sandboxQuickText: sandbox.quickText, fwLog, addFwLog, terminals, setTerminal, recordTest, user, signIn, signInBlocked, clearSignInBlocked: () => setSignInBlocked(null), authErrors, clearAuthErrors: () => setAuthErrors([]), canSee }}>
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
