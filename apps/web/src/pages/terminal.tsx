import { runCommand } from "@packetwalk/engine";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useStore } from "../store";

interface Entry { prompt: string; cmd: string; lines: string[] }

/** A shell on a test machine. Commands are simulated by the engine; tests also feed the map and labs. */
export function Terminal({ vmId }: { vmId: string }) {
  const { topology: t, recordTest, markVisited } = useStore();
  const vm = t.vms.find((v) => v.id === vmId);
  const win = vm?.os === "Windows";
  const prompt = win ? "PS C:\\Users\\labadmin>" : `labadmin@${vm?.name}:~$`;
  const [entries, setEntries] = useState<Entry[]>([]);
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [pos, setPos] = useState(-1);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "nearest" }); }, [entries]);
  if (!vm) return null;

  const run = (line: string) => {
    const r = runCommand(t, vmId, line);
    if (r.clear) setEntries([]);
    else setEntries((e) => [...e, { prompt, cmd: line, lines: r.lines }]);
    if (line.trim()) setHistory((h) => [line, ...h.filter((x) => x !== line)].slice(0, 50));
    setPos(-1);
    if (r.lookup) markVisited(`dns:${vmId}:${r.lookup.name}:${r.lookup.addresses.join(",") || "nx"}`);
    if (r.trace && r.destinationIp) recordTest(vmId, r.destinationIp, `${vm.name}: ${line.trim()}`, r.trace);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); run(input); setInput(""); }
    if (e.key === "ArrowUp" && history.length) { e.preventDefault(); const p = Math.min(pos + 1, history.length - 1); setPos(p); setInput(history[p]); }
    if (e.key === "ArrowDown") { e.preventDefault(); const p = pos - 1; setPos(p); setInput(p >= 0 ? history[p] : ""); }
  };
  const examples = win
    ? ["ipconfig", "ping 10.2.1.4", "Test-NetConnection 10.2.1.4 -Port 443", "tracert 10.2.1.4", "nslookup app02"]
    : ["ip addr", "ping 10.2.1.4", "nc -zv 10.2.1.4 443", "curl -v https://10.2.1.4/", "traceroute 10.2.1.4"];
  return (
    <div className="stack">
      <p className="hint">A simulated {win ? "PowerShell" : "bash"} session on {vm.name}. Results come from the same engine as Connection troubleshoot, and each test is drawn on the map. Type <code>help</code> for commands.</p>
      <div className="term" onClick={() => document.getElementById(`term-in-${vmId}`)?.focus()}>
        {entries.map((e, i) => (
          <div key={i}>
            <div><span className="term-prompt">{e.prompt}</span> {e.cmd}</div>
            {e.lines.map((l, j) => <div key={j} className={l.startsWith("# PacketWalk") ? "term-note" : undefined}>{l || "\u00a0"}</div>)}
          </div>
        ))}
        <div className="term-line">
          <label htmlFor={`term-in-${vmId}`} className="term-prompt">{prompt}</label>
          <input id={`term-in-${vmId}`} className="term-input" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={onKey}
            autoComplete="off" autoCapitalize="off" spellCheck={false} aria-label={`Command for ${vm.name}`} />
        </div>
        <div ref={end} />
      </div>
      <div className="term-examples">
        <span className="hint">Try:</span>
        {examples.map((x) => <button key={x} type="button" className="chip" onClick={() => run(x)}>{x}</button>)}
      </div>
    </div>
  );
}
