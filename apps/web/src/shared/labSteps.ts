// What a lab is, in either cloud. `C` is what its steps can look at: the cloud's own network and marks. No React or browser here.

export interface LabStepText {
  id: string;
  title: string;
  /** What to do, in a sentence or two. */
  todo: string;
  /** Why it matters. */
  why: string;
  link: string;
  linkLabel: string;
}

export interface LabText<S extends LabStepText = LabStepText> {
  id: string;
  title: string;
  goal: string;
  hint: string;
  /** Shown when every step is done. */
  doneText: string;
  steps: S[];
}

export interface LabProgress {
  done: boolean[];
  /** Index of the first step not done, or -1. */
  current: number;
  complete: boolean;
  /** Steps done. */
  count: number;
}

export function progress<C>(lab: { steps: { done: (c: C) => boolean }[] }, c: C): LabProgress {
  const done = lab.steps.map((s) => s.done(c));
  const current = done.findIndex((d) => !d);
  return { done, current, complete: current === -1, count: done.filter(Boolean).length };
}
