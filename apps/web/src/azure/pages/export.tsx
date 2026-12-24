import { outsidePlacements, toBicep, toGovernanceBicep, toGovernanceTerraform, toTerraform } from "@packetwalk/engine";
import { useState } from "react";
import { href } from "../../shared/nav";
import { useStore } from "../store";
import { Blade, Cmd } from "../ui";

type Format = "bicep" | "terraform";
type Part = "network" | "governance";

export function ExportPage() {
  const { topology: t } = useStore();
  const [format, setFormat] = useState<Format>("bicep");
  const [part, setPart] = useState<Part>("network");
  const [copied, setCopied] = useState(false);
  const gov = part === "governance";
  const code = gov ? (format === "bicep" ? toGovernanceBicep(t) : toGovernanceTerraform(t)) : format === "bicep" ? toBicep(t) : toTerraform(t);
  const file = `${gov ? "governance" : "main"}.${format === "bicep" ? "bicep" : "tf"}`;
  const elsewhere = gov ? 0 : outsidePlacements(t).size;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked: the text is still selectable */
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/plain" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: file });
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Blade crumbs={[{ label: "Export template" }]} title="Export template" type="This lab as infrastructure as code, updated live as you click" icon="i-code">
      <div className="commandbar">
        <div className="segmented" role="group" aria-label="What to export">
          <button type="button" aria-pressed={!gov} onClick={() => setPart("network")}>Network</button>
          <button type="button" aria-pressed={gov} onClick={() => setPart("governance")}>Governance</button>
        </div>
        <div className="segmented" role="group" aria-label="Format">
          <button type="button" aria-pressed={format === "bicep"} onClick={() => setFormat("bicep")}>Bicep</button>
          <button type="button" aria-pressed={format === "terraform"} onClick={() => setFormat("terraform")}>Terraform</button>
        </div>
        <Cmd onClick={copy}>{copied ? "Copied" : "Copy"}</Cmd>
        <Cmd onClick={download}>Download {file}</Cmd>
      </div>
      {gov ? <p className="hint">
        <a href={href("managementgroups")}>Management groups</a>, which subscriptions sit in them, and <a href={href("policy", "assignments")}>Azure Policy assignments</a>.
        They live above resource groups, so they're a separate file: Bicep deploys it at tenant scope ({format === "bicep" ? <code>az deployment tenant create</code> : "Terraform needs the same access"}),
        which needs Owner at the root scope "/" (a Global Administrator can elevate their access for this). {format === "bicep" && "Assignments at a subscription or resource group are given as az policy assignment create commands, because a tenant-scope file needs modules to reach those scopes. "}
        Assignments of a Modify definition get a system-assigned managed identity, as Azure requires; grant it a role before running remediation.
      </p> : <p className="hint">
        Every change you make in the portal pages is reflected here straight away. Test machines become a network interface plus a small VM;
        you'll be asked for an admin password when you deploy. Role assignments from Access control (IAM) are included too: the lab's users and
        groups aren't in your tenant, so each one becomes a <code>principalId_…</code> parameter for a real Microsoft Entra object ID, and an empty
        ID skips its assignments. Subscription-level assignments are given as an <code>az role assignment create</code> command in Bicep,
        because a resource group deployment can't create them. Deploying to real Azure costs money, so delete the resource group afterwards. Tags and regions are written on each resource.
      </p>}
      {elsewhere > 0 && <p className="hint">
        Some resources are in other <a href={href("resourcegroup")}>resource groups</a>. {format === "bicep"
          ? <>main.bicep is a resource group deployment into rg-packetwalk, so it deploys only that group's resources and declares the others it refers to as <code>existing</code> with <code>scope: resourceGroup(…)</code>. A pipeline deploying it finds them in the lab; the sandbox's Build from text can't, so build a sandbox from the Terraform instead.</>
          : <>Terraform isn't tied to one group: those resources name their own <code>resource_group_name</code> (the group must already exist), and ones in other subscriptions use an aliased azurerm provider.</>}
      </p>}
      <p className="hint">To load {format === "bicep" ? "Bicep" : "Terraform"} back in, paste it into the Sandbox card's "Build from text" on <a href={href()}>Home</a> (switch to Sandbox).</p>
      <pre className="code" tabIndex={0} aria-label={`${file} contents`}><code>{code}</code></pre>
    </Blade>
  );
}
