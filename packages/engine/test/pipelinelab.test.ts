import { describe, expect, it } from "vitest";
import { assignIps, commitFiles, repoFile, runCommand, runPipeline, securityVerdict, withDevOpsProject, type Topology } from "../src/index";

/** Mirrors the web app's pipelineLab() template. */
function lab(): Topology {
  return withDevOpsProject(assignIps({
    vnets: [{
      id: "vnet-orders", name: "vnet-orders", addressSpaces: ["10.60.0.0/16"], subnets: [
        { id: "snet-web", name: "snet-web", prefix: "10.60.1.0/24" },
        { id: "snet-app", name: "snet-app", prefix: "10.60.2.0/24", nsgId: "nsg-snet-app" },
      ],
    }],
    peerings: [],
    nsgs: [{ id: "nsg-snet-app", name: "nsg-snet-app", rules: [
      { name: "Allow-SSH-From-Web", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.60.1.0/24", destination: "*", destinationPorts: "22" },
      { name: "Deny-VNet-Inbound", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "VirtualNetwork", destination: "*", destinationPorts: "*" },
    ] }],
    routeTables: [],
    vms: [
      { id: "vm-web01", name: "web01", os: "Linux", subnetId: "snet-web" },
      { id: "vm-app01", name: "app01", os: "Linux", subnetId: "snet-app", listeners: [{ protocol: "Tcp", port: 22 }, { protocol: "Tcp", port: 8080, body: "orders-api: ok" }] },
    ],
  }));
}

const NEW_RULE = `      {
        name: 'Allow-Web-8080'
        properties: {
          priority: 110
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourcePortRange: '*'
          destinationPortRange: '8080'
          sourceAddressPrefix: '10.60.1.0/24'
          destinationAddressPrefix: '*'
        }
      }
`;
const addRule = (t: Topology): Topology => {
  const bicep = repoFile(t.devops!, "main.bicep")!.content;
  const at = bicep.indexOf("      {\n        name: 'Deny-VNet-Inbound'");
  return { ...t, devops: commitFiles(t.devops!, { "main.bicep": bicep.slice(0, at) + NEW_RULE + bicep.slice(at) }, "Allow the web tier to reach the orders API on 8080", "Lab Admin") };
};
const logOf = (r: ReturnType<typeof runPipeline>) => r.run.stages.flatMap((s) => s.jobs.flatMap((j) => j.steps.flatMap((x) => x.log))).join("\n");
const allows8080 = (t: Topology) => securityVerdict(t, t.vms.find((v) => v.name === "app01")!, { srcIp: "10.60.1.4", dstIp: "10.60.2.4", protocol: "Tcp", port: 8080 }, "Inbound").allowed;

describe("pipeline lab: deploy a change through the pipeline", () => {
  it("8080 is closed to start with, SSH isn't", () => {
    const t = lab();
    expect(runCommand(t, "vm-web01", "nc -zv 10.60.2.4 8080").trace!.ok).toBe(false);
    expect(runCommand(t, "vm-web01", "nc -zv 10.60.2.4 22").trace!.ok).toBe(true);
    expect(allows8080(t)).toBe(false);
  });

  it("running the pipeline before any change deploys nothing", () => {
    const r = runPipeline(lab(), "1", "Lab Admin", "user-admin");
    expect(r.run.result).toBe("succeeded");
    expect(r.run.changed).toEqual({ create: 0, modify: 0, delete: 0 });
  });

  it("a committed rule shows as Modify in what-if, deploys, and opens the port", () => {
    const t = addRule(lab());
    expect(t.devops!.repo.commits[0].changed).toEqual(["main.bicep"]);
    expect(allows8080(t)).toBe(false);
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    expect(r.run.result).toBe("succeeded");
    expect(r.run.changed.modify).toBeGreaterThan(0);
    expect(r.run.changed.create).toBe(0);
    expect(logOf(r)).toMatch(/~ Microsoft.Network\/networkSecurityGroups\/nsg-snet-app/);
    expect(allows8080(r.topology)).toBe(true);
    expect(r.topology.nsgs[0].rules.map((x) => x.name)).toEqual(["Allow-SSH-From-Web", "Allow-Web-8080", "Deny-VNet-Inbound"]);
    const nc = runCommand(r.topology, r.topology.vms.find((v) => v.name === "web01")!.id, "nc -zv 10.60.2.4 8080").trace!;
    expect(nc.ok).toBe(true);
  });
});
