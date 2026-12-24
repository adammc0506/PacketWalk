import { runCommand } from "@packetwalk/engine";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { EMPTY_TERMINAL, useStore } from "../store";

/** A shell on a test machine. Commands are simulated by the engine; tests also feed the map and labs. */
export function Terminal({ vmId }: { vmId: string }) {
  const { topology: t, recordTest, markVisited, terminals, setTerminal } = useStore();
  const vm = t.vms.find((v) => v.id === vmId);
  const win = vm?.os === "Windows";
  const prompt = win ? "PS C:\\Users\\labadmin>" : `labadmin@${vm?.name}:~$`;
  // Output and history live in the store, so they survive switching pages or VMs.
  const { entries, history } = terminals[vmId] ?? EMPTY_TERMINAL;
  const [input, setInput] = useState("");
  const [pos, setPos] = useState(-1);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "nearest" }); }, [entries.length, vmId]);
  useEffect(() => { setInput(""); setPos(-1); }, [vmId]);
  if (!vm) return null;

  const run = (line: string) => {
    const r = runCommand(t, vmId, line);
    setTerminal(vmId, (s) => ({
      entries: r.clear ? [] : [...s.entries, { prompt, cmd: line, lines: r.lines }].slice(-200),
      history: line.trim() ? [line, ...s.history.filter((x) => x !== line)].slice(0, 50) : s.history,
    }));
    setPos(-1);
    if (r.lookup) markVisited(`dns:${vmId}:${r.lookup.name}:${r.lookup.addresses.join(",") || "nx"}`);
    if (r.trace && r.destinationIp) recordTest(vmId, r.destinationIp, `${vm.name}: ${line.trim()}`, r.trace);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); run(input); setInput(""); }
    if (e.key === "ArrowUp" && history.length) { e.preventDefault(); const p = Math.min(pos + 1, history.length - 1); setPos(p); setInput(history[p]); }
    if (e.key === "ArrowDown") { e.preventDefault(); const p = pos - 1; setPos(p); setInput(p >= 0 ? history[p] : ""); }
  };
  // Examples aim at another VM in this network (one with a listener first), not a fixed address.
  const others = t.vms.filter((v) => v.id !== vmId && v.privateIp);
  const peer = others.find((v) => v.listeners?.length) ?? others[0];
  const ip = peer?.privateIp ?? "10.2.1.4";
  const tcp = (peer?.listeners ?? []).filter((l) => l.protocol === "Tcp").map((l) => l.port);
  const port = tcp.find((p) => p !== 22) ?? tcp[0] ?? 443;
  const name = peer?.name ?? "app02";
  const examples = win
    ? ["ipconfig", `ping ${ip}`, `Test-NetConnection ${ip} -Port ${port}`, `tracert ${ip}`, `nslookup ${name}`]
    : vm.bgp
      ? ['vtysh -c "show ip bgp summary"', 'vtysh -c "show ip bgp"', "ip addr", `ping ${ip}`, `traceroute ${ip}`]
      : ["ip addr", `ping ${ip}`, `nc -zv ${ip} ${port}`, port === 443 || port === 22 ? `curl -v https://${ip}/` : `curl -v http://${ip}:${port}/`, `traceroute ${ip}`];
  return (
    <div className="stack">
      <p className="hint">A simulated {win ? "PowerShell" : "bash"} session on {vm.name}. Results come from the same engine as Connection troubleshoot, and each test is drawn on the map. Type <code>help</code> for commands. Output stays here while you switch pages or VMs.{entries.length > 0 && <> <button type="button" className="link" onClick={() => setTerminal(vmId, (s) => ({ ...s, entries: [] }))}>Clear screen</button></>}</p>
      <div className="term" onClick={() => document.getElementById(`term-in-${vmId}`)?.focus()}>
        {/* role="log": screen readers read each command's output as it is added, without moving focus off the input. */}
        <div role="log" aria-label={`Output from ${vm.name}`}>
          {entries.map((e, i) => (
            <div key={i}>
              <div><span className="term-prompt">{e.prompt}</span> {e.cmd}</div>
              {e.lines.map((l, j) => <div key={j} className={l.startsWith("# PacketWalk") ? "term-note" : undefined}>{l || "\u00a0"}</div>)}
            </div>
          ))}
        </div>
        <div className="term-line">
          <label htmlFor={`term-in-${vmId}`} className="term-prompt">{prompt}</label>
          <input id={`term-in-${vmId}`} className="term-input" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={onKey}
            autoComplete="off" autoCapitalize="off" spellCheck={false} aria-label={`Command for ${vm.name}`} />
        </div>
        <div ref={end} />
      </div>
      <div className="term-examples" role="group" aria-labelledby={`term-try-${vmId}`}>
        <span className="hint" id={`term-try-${vmId}`}>Try:</span>
        {examples.map((x) => <button key={x} type="button" className="chip" onClick={() => run(x)}>{x}</button>)}
      </div>
    </div>
  );
}
