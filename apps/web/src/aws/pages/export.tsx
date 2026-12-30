import { aws } from "@packetwalk/engine";
import { useState } from "react";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty } from "../../shared/ui";
import { Equivalent } from "../../shared/equivalent";
import { useAwsStore } from "../store";

const FORMATS = {
  cloudformation: { label: "CloudFormation", file: "main.yaml", write: aws.toCloudFormation },
  edge: { label: "CloudFormation, us-east-1", file: aws.EDGE_FILE, write: aws.toCloudFormationEdge },
  terraform: { label: "Terraform", file: "main.tf", write: aws.toTerraform },
};

export function AwsExportPage() {
  const { topology: t } = useAwsStore();
  const [chosen, setFormat] = useState<keyof typeof FORMATS>("cloudformation");
  /** Only when something has to be in us-east-1. */
  const edge = !!aws.toCloudFormationEdge(t);
  const format = chosen === "edge" && !edge ? "cloudformation" : chosen;
  const [copied, setCopied] = useState(false);
  /** Only in the management account's export. */
  const organization = !!aws.exportedOrganization(t);
  const across = t.transitGatewayAttachments.some(aws.attachedAcross);
  const abroad = t.peeringConnections.some((p) => p.status !== "failed" && aws.betweenAccounts(p));
  const { file, write } = FORMATS[format];
  const code = write(t);
  const empty = !edge && !organization && ![t.vpcs, t.internetGateways, t.elasticIps, t.prefixLists, t.iamUsers, t.iamRoles, t.iamPolicies, t.repositories].some((list) => list.length);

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
    Object.assign(document.createElement("a"), { href: url, download: file }).click();
    URL.revokeObjectURL(url);
  };

  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Export template" }]} title="Export template" type="This network as infrastructure as code, updated as you change it" icon="i-code">
      <Equivalent cloud="aws" page="export" />
      <div className="commandbar">
        <div className="segmented" role="group" aria-label="Format">
          {(Object.keys(FORMATS) as (keyof typeof FORMATS)[]).filter((f) => f !== "edge" || edge).map((f) => (
            <button key={f} type="button" aria-pressed={format === f} onClick={() => { setFormat(f); setCopied(false); }}>{FORMATS[f].label}</button>
          ))}
        </div>
        {!empty && <Cmd onClick={copy}>{copied ? "Copied" : "Copy"}</Cmd>}
        {!empty && <Cmd onClick={download}>Download {file}</Cmd>}
      </div>
      {empty ? <Empty>There's nothing to export yet. <a href={awsHref("vpcs")}>Create a VPC</a> first.</Empty> : <>
        {edge && format !== "terraform" && <p className="hint">Web ACLs and IP sets for CloudFront have to be in us-east-1, and a stack is in one Region. So there are two templates: deploy {aws.EDGE_FILE} there first, and give the ARNs in its outputs to main.yaml as parameters.</p>}
        {format !== "edge" && <p className="hint">
          {format === "cloudformation"
            ? <>Every VPC comes with a main route table, a default security group and a default network ACL. A template can't take away what they start with, so ones you've changed are exported as new resources that do the same job. Templates over 51,200 bytes have to be uploaded to an S3 bucket first (<code>--s3-bucket</code>).</>
            : <>Every VPC comes with a main route table, a default security group and a default network ACL. Terraform can adopt those, so ones you've changed appear as <code>aws_default_…</code> resources.</>}
          {" "}AWS gives public addresses out itself, so they'll differ from the ones here. Routes in the blackhole state are left out, with a comment.
        </p>}
        {t.instances.length > 0 && format !== "edge" && <p className="hint">
          PacketWalk's instances have no image or instance type, so the export uses the newest x86 image of each operating system and <code>{aws.INSTANCE_TYPE}</code>, which you can change. Listening ports are simulated and aren't exported, and there's no key pair to sign in with.
          {format === "cloudformation" && t.instances.some((i) => i.state === "stopped") && " Stopped instances will be running after deployment."}
        </p>}
        {t.iamUsers.length + t.iamRoles.length + t.iamPolicies.length > 0 && format !== "edge" && <p className="hint">Users have no password or access key in the template, so nobody can sign in with them yet. {format === "cloudformation" ? <>Because the template names IAM users, roles or policies, you have to say that you know with <code>--capabilities CAPABILITY_NAMED_IAM</code>.</> : <>ARNs in your policies get the number of the account you deploy to.</>}</p>}
        {t.organization && <p className="hint">This is what's in the account {aws.accountLabel(t, aws.currentAccountId(t))}. Switch to another account to export that one. {organization ? "The organization is in it too: its organizational units, accounts and service control policies. Deploying it makes real AWS accounts." : "The organization itself is in the management account's export."}</p>}
        {abroad && format !== "edge" && <p className="hint">A peering connection with another account takes both exports. What the other one has, such as its VPC's ID, is a {format === "terraform" ? "variable" : "parameter"}. Deploy the accepter's first, then the requester's, and then the accepter's again with the connection's ID.</p>}
        {(across || t.resourceShares.length > 0) && format !== "edge" && <p className="hint">A transit gateway that's shared between accounts takes each account's export, more than once. First the owner's, with the resource share. Then the other account's, which attaches its VPC. Then the owner's again with the attachment's ID, {format === "terraform" ? "which accepts it" : "after you accept it in the console"}. And then the other account's again, for its routes. The comments in the file say which {format === "terraform" ? "variable" : "parameter"} is for which step.</p>}
        {t.stacks.some((s) => !aws.isDeleted(s)) && <p className="hint">What your <a href={awsHref("stacks")}>stacks</a> made is in here too, like everything else. A stack's own template is on its page.</p>}
        {t.repositories.length > 0 && format !== "edge" && <p className="hint">A template can't hold the files of a <a href={awsHref("repositories")}>repository</a>, so push them yourself once it's there.</p>}
        {aws.exportedPipelines(t).length > 0 && format !== "edge" && <p className="hint">On AWS your <a href={awsHref("pipelines")}>pipelines</a> need a bucket for their artifacts, and a service role that may use it. PacketWalk doesn't simulate those, so the export adds what's missing. It has the pipelines, not what they've run.</p>}
        <p className="hint">To load it back in, paste it into "Build from CloudFormation or Terraform" on <a href={awsHref()}>Console Home</a>, in the sandbox.{format === "terraform" ? " Choose Terraform there." : edge && ` There's a box for ${aws.EDGE_FILE} too.`}</p>
        <p className="hint">It hasn't been tested on a real AWS account. Deploying it costs money, above all NAT gateways, instances and public addresses, so delete the {format === "terraform" ? "resources" : "stack"} afterwards.</p>
        <pre className="code" tabIndex={0} aria-label={`${file} contents`}><code>{code}</code></pre>
      </>}
    </BladeLayout>
  );
}
