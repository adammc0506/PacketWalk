import { aws } from "@packetwalk/engine";
import { awsHref } from "../../shared/nav";
import { EMPTY_TERMINAL, Shell } from "../../shared/terminal";
import { httpMark, lookupMark } from "../lastTest";
import { useAwsStore } from "../store";

/** A shell on an instance. The engine answers; each connection test also goes to the map and the lab marks. */
export function InstanceTerminal({ instance: i }: { instance: aws.Instance }) {
  const { topology: t, whole, terminals, setTerminal, recordTest, markVisited } = useAwsStore();
  const name = aws.nameOf(i) || i.id;
  const run = (line: string) => {
    const r = aws.runAwsCommand(whole, i.id, line, terminals[i.id]?.entries.length ?? 0);
    if (r.lookup) markVisited(lookupMark(i.id, r.lookup));
    if (r.http) markVisited(httpMark(i.id, r.http));
    if (r.test) recordTest({ label: `${name}: ${line.trim()}`, ...r.test });
    return r;
  };
  return (
    <>
      {i.state === "stopped" && <div className="banner">This instance is stopped, so nothing runs on it. Start it to use its terminal.</div>}
      <Shell id={i.id} name={name} prompt={aws.shellPrompt(i)} examples={aws.exampleCommands(t, i)} run={run} session={terminals[i.id] ?? EMPTY_TERMINAL} setSession={(fn) => setTerminal(i.id, fn)}
        intro={<>A simulated {i.os === "Windows" ? "PowerShell" : "bash"} session on {name}. Your last connection test is drawn on the <a href={awsHref("map")}>network map</a>. Type <code>help</code> for commands. On AWS you'd first have to connect to the instance; this terminal opens even where the network would block that.</>} />
    </>
  );
}
