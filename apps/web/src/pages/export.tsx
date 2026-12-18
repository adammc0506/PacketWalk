import { toBicep, toTerraform } from "@packetwalk/engine";
import { useState } from "react";
import { href } from "../nav";
import { useStore } from "../store";
import { Blade, Cmd } from "../ui";

type Format = "bicep" | "terraform";

export function ExportPage() {
  const { topology: t } = useStore();
  const [format, setFormat] = useState<Format>("bicep");
  const [copied, setCopied] = useState(false);
  const code = format === "bicep" ? toBicep(t) : toTerraform(t);
  const file = format === "bicep" ? "main.bicep" : "main.tf";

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
        <div className="segmented" role="group" aria-label="Format">
          <button type="button" aria-pressed={format === "bicep"} onClick={() => setFormat("bicep")}>Bicep</button>
          <button type="button" aria-pressed={format === "terraform"} onClick={() => setFormat("terraform")}>Terraform</button>
        </div>
        <Cmd onClick={copy}>{copied ? "Copied" : "Copy"}</Cmd>
        <Cmd onClick={download}>Download {file}</Cmd>
      </div>
      <p className="hint">
        Every change you make in the portal pages is reflected here straight away. Test machines become a network interface plus a small VM;
        you'll be asked for an admin password when you deploy. Role assignments from Access control (IAM) are included too: the lab's users and
        groups aren't in your tenant, so each one becomes a <code>principalId_…</code> parameter for a real Microsoft Entra object ID, and an empty
        ID skips its assignments. Subscription-level assignments are given as an <code>az role assignment create</code> command in Bicep,
        because a resource group deployment can't create them. Deploying to real Azure costs money, so delete the resource group afterwards.
      </p>
      <p className="hint">To load {format === "bicep" ? "Bicep" : "Terraform"} back in, paste it into the Sandbox card's "Build from text" on <a href={href()}>Home</a> (switch to Sandbox).</p>
      <pre className="code" tabIndex={0} aria-label={`${file} contents`}><code>{code}</code></pre>
    </Blade>
  );
}
