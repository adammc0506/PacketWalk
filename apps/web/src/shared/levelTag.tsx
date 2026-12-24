import { LAB_LEVELS, type LabLevel } from "./labCatalogue";

export function LevelTag({ level }: { level: LabLevel }) {
  const n = LAB_LEVELS.indexOf(level) + 1;
  return <span className="lab-level"><span className="lab-dots" aria-hidden>{LAB_LEVELS.map((l, i) => <i key={l} className={i < n ? "on" : ""} />)}</span>{level}</span>;
}
