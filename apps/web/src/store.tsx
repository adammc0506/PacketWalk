import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { assignIps, authorizationErrors, compliancePoliciesOf, defaultDirectory, devicesOf, directoryChangeErrors, directoryOf, directoryRoleAssignmentsOf, evaluateSignIn, portalSignIn, validate, visibleResources, type DirectoryUser, type ResourceKind, type Topology, type Trace } from "@packetwalk/engine";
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

export interface SignInBlocked { userName: string; error: string; summary: string }

export interface LastTest {
  sourceVmId: string;
  destinationIp: string;
  label: string;
  trace: Trace;
}

const Ctx = createContext<Store | null>(null);
const KEY = "packetwalk.topology.v1";
const GUIDE_KEY = "packetwalk.guide.v1";

interface GuideState { guided: boolean; visited: string[]; labId?: string; signedInAs?: string }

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
  const directory = t.directory ? { ...t.directory, devices: devicesOf(t.directory), compliancePolicies: compliancePoliciesOf(t.directory), directoryRoleAssignments: directoryRoleAssignmentsOf(t.directory) } : defaultDirectory();
  return { ...t, directory, firewalls: t.firewalls ?? [], firewallPolicies: t.firewallPolicies ?? [], privateDnsZones: t.privateDnsZones ?? [], storageAccounts: t.storageAccounts ?? [], privateEndpoints: t.privateEndpoints ?? [] };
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
  // Latest topology, so several edits in one event build on each other (as functional setState did).
  const current = useRef(topology);
  current.current = topology;
  const commit = (t: Topology) => { current.current = t; setTopology(t); };
  const [authErrors, setAuthErrors] = useState<string[]>([]);
  const users = topology.directory?.users ?? [];
  const user = users.find((u) => u.id === guide.signedInAs) ?? users[0];
  const visible = useMemo(() => visibleResources(topology, user?.id), [topology, user?.id]);
  const canSee = (kind: ResourceKind, id: string) => visible.has(`${kind}:${id}`);
  const mark = (marks: string[]) => setGuide((g) => ({ ...g, visited: [...g.visited, ...marks.filter((m) => !g.visited.includes(m))] }));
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
    setGuide((g) => ({ ...g, signedInAs: userId, visited: g.visited.includes(`signin:${userId}`) ? g.visited : [...g.visited, `signin:${userId}`] }));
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
    const after = assignIps(draft);
    const denied = authorize(after);
    if (denied.length) { setAuthErrors(denied); return; }
    setAuthErrors([]);
    setLastTest(null); // the network changed, so the old result no longer applies
    commitBy(after);
  };
  const tryUpdate = (edit: (draft: Topology) => void): string[] => {
    const before = new Set(validate(current.current).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`));
    const draft = structuredClone(current.current);
    edit(draft);
    const after = assignIps(draft);
    const denied = authorize(after);
    if (denied.length) return denied;
    const added = validate(after).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`).filter((m) => !before.has(m));
    if (added.length) return added;
    setAuthErrors([]);
    setLastTest(null);
    commitBy(after);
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
  const reset = () => { setLastTest(null); setFwLog([]); setSignInBlocked(null); setGuide((g) => ({ ...g, visited: [], signedInAs: undefined })); setTopology(normalise(labById(labId).template())); };
  const startLab = (id: string) => { setLastTest(null); setFwLog([]); setSignInBlocked(null); setGuide((g) => ({ ...g, labId: id, visited: [], signedInAs: undefined })); setTopology(normalise(labById(id).template())); };
  return (
    <Ctx.Provider value={{ topology, update, tryUpdate, reset, lastTest, setLastTest, guided: guide.guided, setGuided, visited: guide.visited, markVisited, labId, startLab, fwLog, addFwLog, recordTest, user, signIn, signInBlocked, clearSignInBlocked: () => setSignInBlocked(null), authErrors, clearAuthErrors: () => setAuthErrors([]), canSee }}>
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
