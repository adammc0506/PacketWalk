// What a packet walk returns, whichever cloud it was in. Each cloud adds its own kinds of step and its own extras.

export type Verdict = "pass" | "fail" | "info";
/** What the sender notices: an answer, silence, or a refused connection. */
export type Symptom = "reply" | "timeout" | "refused";

export interface TraceStep<Kind extends string = string> {
  kind: Kind;
  resource: string;
  detail: string;
  verdict: Verdict;
}

export interface Trace<Step extends TraceStep = TraceStep> {
  ok: boolean;
  symptom: Symptom;
  /** One sentence, shown in the terminal and explain panel. */
  summary: string;
  steps: Step[];
  /** What forwarded the traffic on its way there, in order. */
  hops: string[];
  /** For traffic that left the cloud: the public IP the internet saw as the source. */
  egressIp?: string;
}
