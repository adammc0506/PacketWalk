import { runCommand } from "@packetwalk/engine";
import { EMPTY_TERMINAL, Shell } from "../../shared/terminal";
import { useStore } from "../store";

/** A shell on a test machine. Commands are simulated by the engine; tests also feed the map and labs. */
export function Terminal({ vmId }: { vmId: string }) {
  const { topology: t, recordTest, markVisited, terminals, setTerminal } = useStore();
  const vm = t.vms.find((v) => v.id === vmId);
  const win = vm?.os === "Windows";
  const prompt = win ? "PS C:\\Users\\labadmin>" : `labadmin@${vm?.name}:~$`;
  if (!vm) return null;

  const run = (line: string) => {
    const r = runCommand(t, vmId, line);
    if (r.lookup) markVisited(`dns:${vmId}:${r.lookup.name}:${r.lookup.addresses.join(",") || "nx"}`);
    if (r.trace && r.destinationIp) recordTest(vmId, r.destinationIp, `${vm.name}: ${line.trim()}`, r.trace);
    return r;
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
    <Shell id={vmId} name={vm.name} prompt={prompt} examples={examples} run={run} session={terminals[vmId] ?? EMPTY_TERMINAL} setSession={(fn) => setTerminal(vmId, fn)}
      intro={<>A simulated {win ? "PowerShell" : "bash"} session on {vm.name}. Results come from the same engine as Connection troubleshoot, and each test is drawn on the map. Type <code>help</code> for commands. Output stays here while you switch pages or VMs.</>} />
  );
}
