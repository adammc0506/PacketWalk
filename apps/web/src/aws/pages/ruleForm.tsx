// The parts of the rule editors that security groups and network ACLs share: what traffic a rule is about, and trying traffic out.
import { useState, type ReactNode } from "react";
import { aws, ipToInt } from "@packetwalk/engine";

const CUSTOM = ["Custom TCP", "Custom UDP", "Custom ICMP - IPv4", "Custom Protocol"];
const EVERY_TYPE = [...aws.RULE_TYPES.map((x) => x.name), ...CUSTOM];

export interface TrafficDraft { type: string; ports: string; icmpType: string; icmpCode: string; protocol: string }

export function draftOf(m?: aws.TrafficMatch): TrafficDraft {
  const blank: TrafficDraft = { type: "Custom TCP", ports: "", icmpType: "8", icmpCode: "-1", protocol: "50" };
  if (!m) return blank;
  const type = aws.ruleType(m);
  if (m.protocol === "icmp") return { ...blank, type, icmpType: String(m.from), icmpCode: String(m.to) };
  if (m.protocol === "tcp" || m.protocol === "udp") return { ...blank, type, ports: aws.portLabel(m) };
  return { ...blank, type, ...(m.protocol === "-1" ? {} : { protocol: m.protocol }) };
}

/** What was typed, as the engine takes it. Something that isn't a number becomes NaN, which the engine refuses with the reason. */
export function matchOf(d: TrafficDraft): aws.TrafficMatch {
  const named = aws.RULE_TYPES.find((x) => x.name === d.type);
  if (named) return named.match;
  const number = (s: string) => (s.trim() ? Number(s) : NaN);
  if (d.type === "Custom ICMP - IPv4") return { protocol: "icmp", from: number(d.icmpType), to: number(d.icmpCode) };
  if (d.type === "Custom Protocol") return { protocol: d.protocol };
  const [first, last = first, ...more] = d.ports.split("-");
  return { protocol: d.type === "Custom UDP" ? "udp" : "tcp", from: more.length ? NaN : number(first), to: number(last) };
}

/** Type, then whatever that type needs. As in the console, a named type fills in the protocol and the ports. */
export function TrafficFields({ draft: d, onChange }: { draft: TrafficDraft; onChange: (d: TrafficDraft) => void }) {
  const set = (change: Partial<TrafficDraft>) => onChange({ ...d, ...change });
  const fixed = aws.RULE_TYPES.find((x) => x.name === d.type);
  return (
    <>
      <label>Type<select value={d.type} onChange={(e) => set({ type: e.target.value })}>{EVERY_TYPE.map((n) => <option key={n}>{n}</option>)}</select></label>
      {fixed && <label>Protocol and port range<input value={`${aws.protocolLabel(fixed.match)}, ${aws.portLabel(fixed.match)}`} readOnly /></label>}
      {(d.type === "Custom TCP" || d.type === "Custom UDP") && <label>Port range<input className="mono" value={d.ports} onChange={(e) => set({ ports: e.target.value })} placeholder="443 or 1024-65535" required /></label>}
      {d.type === "Custom ICMP - IPv4" && (
        <>
          <label>ICMP type (-1 for all)<input className="mono" value={d.icmpType} onChange={(e) => set({ icmpType: e.target.value })} required /></label>
          <label>ICMP code (-1 for all)<input className="mono" value={d.icmpCode} onChange={(e) => set({ icmpCode: e.target.value })} required /></label>
        </>
      )}
      {d.type === "Custom Protocol" && <label>Protocol number<input className="mono" value={d.protocol} onChange={(e) => set({ protocol: e.target.value })} required /></label>}
    </>
  );
}

/** Try some traffic against the rules. `answer` gets a complete sample and says what happens to it. */
export function TryTraffic({ direction, extra, answer }: { direction: aws.Direction; /** More fields. */ extra?: ReactNode; answer: (s: aws.TrafficSample) => string }) {
  const [protocol, setProtocol] = useState("tcp");
  const [port, setPort] = useState("443");
  const [ip, setIp] = useState("");
  const address = ip.trim();
  let good = /^\d+(\.\d+){3}$/.test(address);
  if (good) try { ipToInt(address); } catch { good = false; }
  const n = Number(port);
  const portGood = protocol === "icmp" || (/^\d+$/.test(port.trim()) && n <= 65535);
  const who = direction === "inbound" ? "Source" : "Destination";
  return (
    <div className="panel aws-after">
      <h2>Try some {direction} traffic</h2>
      <div className="form-grid">
        <label>Protocol<select value={protocol} onChange={(e) => setProtocol(e.target.value)}><option value="tcp">TCP</option><option value="udp">UDP</option><option value="icmp">ICMP (ping request)</option></select></label>
        {protocol !== "icmp" && <label>Destination port<input className="mono" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} /></label>}
        <label>{who} address<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="203.0.113.10" /></label>
        {extra}
      </div>
      <p role="status">
        {!address ? `Type the ${who.toLowerCase()} address to see which rule decides.` : !good ? "Type a full IPv4 address." : !portGood ? "Type a port from 0 to 65535."
          // A ping request is ICMP type 8, code 0: https://docs.aws.amazon.com/vpc/latest/userguide/security-group-rules.html
          : answer(protocol === "icmp" ? { protocol, icmpType: 8, icmpCode: 0, remoteIp: address } : { protocol, port: n, remoteIp: address })}
      </p>
    </div>
  );
}
