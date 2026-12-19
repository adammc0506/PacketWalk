import { describe, expect, it } from "vitest";
import { assignIps, checkAccess, commitFiles, RG_SCOPE, repoFile, roleByName, runCommand, runPipeline, withDevOpsProject, type Topology } from "../src/index";

const RULE = `      {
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

/** Mirrors the web app's pipelineAccessLab() template. */
function lab(): Topology {
  const base = withDevOpsProject(assignIps({
    vnets: [{ id: "vnet-orders", name: "vnet-orders", addressSpaces: ["10.60.0.0/16"], subnets: [
      { id: "snet-web", name: "snet-web", prefix: "10.60.1.0/24" },
      { id: "snet-app", name: "snet-app", prefix: "10.60.2.0/24", nsgId: "nsg-snet-app" },
    ] }],
    peerings: [],
    nsgs: [{ id: "nsg-snet-app", name: "nsg-snet-app", rules: [
      { name: "Allow-SSH-From-Web", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.60.1.0/24", destination: "*", destinationPorts: "22" },
      { name: "Deny-VNet-Inbound", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "VirtualNetwork", destination: "*", destinationPorts: "*" },
    ] }],
    routeTables: [],
    vms: [
      { id: "vm-web01", name: "web01", os: "Linux", subnetId: "snet-web" },
      { id: "vm-app01", name: "app01", os: "Linux", subnetId: "snet-app", listeners: [{ protocol: "Tcp", port: 22 }, { protocol: "Tcp", port: 8080 }] },
    ],
  }));
  const sp = base.devops!.serviceConnections[0].principalId!;
  const d = base.directory!;
  const directory = { ...d, roleAssignments: d.roleAssignments.map((a) => (a.principalId === sp ? { ...a, roleDefinitionId: roleByName("Virtual Machine Contributor").id } : a)) };
  const bicep = repoFile(base.devops!, "main.bicep")!.content;
  const at = bicep.indexOf("      {\n        name: 'Deny-VNet-Inbound'");
  return { ...base, directory, devops: commitFiles(base.devops!, { "main.bicep": bicep.slice(0, at) + RULE + bicep.slice(at) }, "Open 8080 to the orders API", "Nora Network") };
}
const spOf = (t: Topology) => t.devops!.serviceConnections[0].principalId!;
const grant = (t: Topology, role: string): Topology => ({ ...t, directory: { ...t.directory!, roleAssignments: [...t.directory!.roleAssignments, { id: `ra-${role}`, principalId: spOf(t), roleDefinitionId: roleByName(role).id, scope: RG_SCOPE }] } });
const logOf = (r: ReturnType<typeof runPipeline>) => r.run.stages.flatMap((s) => s.jobs.flatMap((j) => j.steps.flatMap((x) => x.log))).join("\n");

describe("pipeline access lab: the pipeline can't deploy", () => {
  it("what-if passes but the deployment is refused for the network resources", () => {
    const r = runPipeline(lab(), "1", "Lab Admin", "user-admin");
    expect(r.run.result).toBe("failed");
    expect(r.run.stages.map((s) => [s.name, s.result])).toEqual([["Validate", "succeeded"], ["Deploy", "failed"]]);
    expect(r.run.denied).toEqual(expect.arrayContaining(["Microsoft.Network/networkSecurityGroups/write", "Microsoft.Network/virtualNetworks/write"]));
    expect(r.run.denied!.some((a) => a.startsWith("Microsoft.Compute/"))).toBe(false);
    expect(logOf(r)).toMatch(/Authorization failed for template resource 'nsg-snet-app' of type 'Microsoft.Network\/networkSecurityGroups'/);
    expect(r.run.changed).toEqual({ create: 0, modify: 0, delete: 0 });
  });

  it("Network Contributor alongside Virtual Machine Contributor is enough", () => {
    const t = grant(lab(), "Network Contributor");
    expect(checkAccess(t, spOf(t), "Microsoft.Network/networkSecurityGroups/write", RG_SCOPE).allowed).toBe(true);
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    expect(r.run.result).toBe("succeeded");
    expect(r.run.changed.modify).toBeGreaterThan(0);
    expect(runCommand(r.topology, "vm-web01", "nc -zv 10.60.2.4 8080").trace!.ok).toBe(true);
  });

  it("Network Contributor alone isn't: the template writes the VMs too", () => {
    let t = grant(lab(), "Network Contributor");
    t = { ...t, directory: { ...t.directory!, roleAssignments: t.directory!.roleAssignments.filter((a) => !(a.principalId === spOf(t) && a.roleDefinitionId === roleByName("Virtual Machine Contributor").id)) } };
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    expect(r.run.result).toBe("failed");
    expect(r.run.denied).toContain("Microsoft.Compute/virtualMachines/write");
  });

  it("Contributor works too", () => {
    expect(runPipeline(grant(lab(), "Contributor"), "1", "Lab Admin", "user-admin").run.result).toBe("succeeded");
  });
});
