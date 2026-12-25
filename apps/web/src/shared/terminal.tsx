import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export interface TerminalEntry { prompt: string; cmd: string; lines: string[] }
export interface TerminalSession { entries: TerminalEntry[]; history: string[] }
export const EMPTY_TERMINAL: TerminalSession = { entries: [], history: [] };

/**
 * A shell on a simulated machine, for either cloud. Output and history live in the cloud's store, so they survive switching pages or machines.
 * `run` answers a command; `examples` are the buttons below.
 */
export function Shell({ id, name, prompt, intro, examples, session: { entries, history }, setSession, run: answer }: {
  id: string; name: string; prompt: string; intro: ReactNode; examples: string[];
  session: TerminalSession; setSession: (fn: (s: TerminalSession) => TerminalSession) => void;
  run: (line: string) => { lines: string[]; clear?: boolean };
}) {
  const [input, setInput] = useState("");
  const [pos, setPos] = useState(-1);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "nearest" }); }, [entries.length, id]);
  useEffect(() => { setInput(""); setPos(-1); }, [id]);

  const run = (line: string) => {
    const r = answer(line);
    setSession((s) => ({
      entries: r.clear ? [] : [...s.entries, { prompt, cmd: line, lines: r.lines }].slice(-200),
      history: line.trim() ? [line, ...s.history.filter((x) => x !== line)].slice(0, 50) : s.history,
    }));
    setPos(-1);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); run(input); setInput(""); }
    if (e.key === "ArrowUp" && history.length) { e.preventDefault(); const p = Math.min(pos + 1, history.length - 1); setPos(p); setInput(history[p]); }
    if (e.key === "ArrowDown") { e.preventDefault(); const p = pos - 1; setPos(p); setInput(p >= 0 ? history[p] : ""); }
  };
  return (
    <div className="stack">
      <p className="hint">{intro}{entries.length > 0 && <> <button type="button" className="link" onClick={() => setSession((s) => ({ ...s, entries: [] }))}>Clear screen</button></>}</p>
      <div className="term" onClick={() => document.getElementById(`term-in-${id}`)?.focus()}>
        {/* role="log": screen readers read each command's output as it is added, without moving focus off the input. */}
        <div role="log" aria-label={`Output from ${name}`}>
          {entries.map((e, i) => (
            <div key={i}>
              <div><span className="term-prompt">{e.prompt}</span> {e.cmd}</div>
              {e.lines.map((l, j) => <div key={j} className={l.startsWith("# PacketWalk") ? "term-note" : undefined}>{l || "\u00a0"}</div>)}
            </div>
          ))}
        </div>
        <div className="term-line">
          <label htmlFor={`term-in-${id}`} className="term-prompt">{prompt}</label>
          <input id={`term-in-${id}`} className="term-input" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={onKey}
            autoComplete="off" autoCapitalize="off" spellCheck={false} aria-label={`Command for ${name}`} />
        </div>
        <div ref={end} />
      </div>
      <div className="term-examples" role="group" aria-labelledby={`term-try-${id}`}>
        <span className="hint" id={`term-try-${id}`}>Try:</span>
        {examples.map((x) => <button key={x} type="button" className="chip" onClick={() => run(x)}>{x}</button>)}
      </div>
    </div>
  );
}
