import { describe, expect, it } from "vitest";
import { assignIps, commitFiles, completeModeDeletes, decideApproval, deployTemplate, parseBicep, peeringState, repoFile, runCommand, runPipeline, toBicep, withDevOpsProject, RG_SCOPE, type Topology } from "../src/index";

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
const admin = { id: "user-admin", displayName: "Lab Admin" };
const PIPE = "azure-pipelines.yml";

/** Mirrors the web app's completeModeLab() template. */
function lab(): Topology {
  let t = withDevOpsProject(assignIps({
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
  t = { ...t, devops: commitFiles(t.devops!, { [PIPE]: repoFile(t.devops!, PIPE)!.content.replace(/--mode Incremental/g, "--mode Complete") }, "complete mode", "Lab Admin") };
  const bicep = repoFile(t.devops!, "main.bicep")!.content;
  const at = bicep.indexOf("      {\n        name: 'Deny-VNet-Inbound'");
  t = { ...t, devops: commitFiles(t.devops!, { "main.bicep": bicep.slice(0, at) + RULE + bicep.slice(at) }, "Open 8080", "Nora Network") };
  t = { ...t, devops: { ...t.devops!, environments: [{ id: "env-prod", name: "packetwalk-prod", approval: { approvers: ["user-admin"], allowSelfApproval: true } }] } };
  return assignIps({
    ...t,
    vnets: [...t.vnets, { id: "vnet-shared", name: "vnet-shared", addressSpaces: ["10.61.0.0/16"], subnets: [{ id: "snet-tools", name: "snet-tools", prefix: "10.61.1.0/24" }] }],
    peerings: [
      { id: "peer-orders-shared", name: "peer-orders-to-shared", localVnetId: "vnet-orders", remoteVnetId: "vnet-shared" },
      { id: "peer-shared-orders", name: "peer-shared-to-orders", localVnetId: "vnet-shared", remoteVnetId: "vnet-orders" },
    ],
    vms: [...t.vms, { id: "vm-tools01", name: "tools01", os: "Linux", subnetId: "snet-tools", listeners: [{ protocol: "Tcp", port: 22 }] }],
  });
}
const logOf = (r: { run: { stages: { jobs: { steps: { log: string[] }[] }[] }[] } }) => r.run.stages.flatMap((s) => s.jobs.flatMap((j) => j.steps.flatMap((x) => x.log))).join("\n");
const edit = (t: Topology, path: string, fn: (s: string) => string): Topology => ({ ...t, devops: commitFiles(t.devops!, { [path]: fn(repoFile(t.devops!, path)!.content) }, "fix", "Lab Admin") });
const intact = (t: Topology) => t.vnets.some((v) => v.name === "vnet-shared") && t.vms.some((v) => v.name === "tools01") && peeringState(t, "vnet-orders", "vnet-shared") === "Connected";

describe("complete mode: which types it deletes (Learn deployment-complete-mode-deletion)", () => {
  it("top-level resources and DNS zone links yes; peerings, records and rule collection groups no", () => {
    const id = (p: string) => `${RG_SCOPE}/providers/${p}`;
    expect(completeModeDeletes(id("Microsoft.Network/virtualNetworks/vnet-a"))).toBe(true);
    expect(completeModeDeletes(id("Microsoft.Compute/virtualMachines/vm1"))).toBe(true);
    expect(completeModeDeletes(id("Microsoft.Network/privateDnsZones/z.lab/virtualNetworkLinks/l1"))).toBe(true);
    expect(completeModeDeletes(id("Microsoft.Network/privateDnsZones/z.lab/A/www"))).toBe(false);
    expect(completeModeDeletes(id("Microsoft.Network/virtualNetworks/vnet-a/virtualNetworkPeerings/p"))).toBe(false);
    expect(completeModeDeletes(id("Microsoft.Network/firewallPolicies/p/ruleCollectionGroups/g"))).toBe(false);
  });

  it("a zone in the template keeps a record the template lacks (Learn's DNS zone / CNAME example)", () => {
    const t = lab();
    const net: Topology = { ...t, privateDnsZones: [{ id: "z", name: "corp.lab", records: [{ type: "A", name: "www", values: ["10.60.1.4"] }], links: [] }] };
    const tpl = parseBicep(toBicep({ ...net, privateDnsZones: [{ id: "z", name: "corp.lab", records: [], links: [] }] })).topology;
    const r = deployTemplate(net, tpl, { mode: "Complete" });
    expect(r.errors).toEqual([]);
    expect(r.after.privateDnsZones![0].records.map((x) => x.name)).toEqual(["www"]);
  });
});

describe("complete-mode lab: what-if wants to delete your peering", () => {
  it("the run waits for approval and its what-if deletes vnet-shared, tools01 and the peerings", () => {
    const r = runPipeline(lab(), "1", "Lab Admin", "user-admin");
    expect(r.run.result).toBe("waiting");
    const log = logOf(r);
    expect(log).toMatch(/- Microsoft.Network\/virtualNetworks\/vnet-shared/);
    expect(log).toMatch(/- Microsoft.Compute\/virtualMachines\/tools01/);
    expect(log).toMatch(/- Microsoft.Network\/virtualNetworks\/vnet-orders\/virtualNetworkPeerings\/peer-orders-to-shared/);
    expect(log).toMatch(/~ Microsoft.Network\/networkSecurityGroups\/nsg-snet-app/);
    expect(intact(r.topology)).toBe(true);
  });

  it("approving it really deletes them; rejecting deploys nothing", () => {
    const r = runPipeline(lab(), "1", "Lab Admin", "user-admin");
    const ok = decideApproval(r.topology, r.run.id, "packetwalk-prod", "approve", admin);
    expect(ok.run!.result).toBe("succeeded");
    expect(intact(ok.topology)).toBe(false);
    expect(ok.topology.peerings).toEqual([]);
    const no = decideApproval(r.topology, r.run.id, "packetwalk-prod", "reject", admin);
    expect(no.run!.result).toBe("failed");
    expect(intact(no.topology)).toBe(true);
  });

  it("back to incremental: only the NSG changes, the peering stays and 8080 opens", () => {
    const t = edit(lab(), PIPE, (s) => s.replace(/--mode Complete/g, "--mode Incremental"));
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    expect(logOf(r)).toMatch(/\* Microsoft.Network\/virtualNetworks\/vnet-shared/);
    expect(logOf(r)).not.toMatch(/^\s*- Microsoft/m);
    const a = decideApproval(r.topology, r.run.id, "packetwalk-prod", "approve", admin);
    expect(a.run!.result).toBe("succeeded");
    expect(intact(a.topology)).toBe(true);
    expect(runCommand(a.topology, "vm-web01", "nc -zv 10.60.2.4 8080").trace!.ok).toBe(true);
    expect(runCommand(a.topology, "vm-web01", "ping 10.61.1.4").trace!.ok).toBe(true);
  });

  it("or keep complete mode and put the drift into main.bicep", () => {
    const t0 = lab();
    const full = toBicep(t0);
    // The template now holds everything, including the shared VNet, tools01 and both peerings.
    const t = { ...t0, devops: commitFiles(t0.devops!, { "main.bicep": full }, "Bring vnet-shared into code", "Lab Admin") };
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    expect(logOf(r)).not.toMatch(/^\s*- Microsoft/m);
    expect(decideApproval(r.topology, r.run.id, "packetwalk-prod", "approve", admin).run!.result).toBe("succeeded");
  });
});
