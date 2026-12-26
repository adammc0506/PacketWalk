// "Build from CloudFormation or Terraform" on the sandbox card: paste a template or a configuration, check it, and start the sandbox from it.
import { aws } from "@packetwalk/engine";
import { useState } from "react";
import { readTemplates, type StartTemplates } from "./saves";
import { useAwsStore } from "./store";

const EXAMPLE = `Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: 10.0.0.0/16
      Tags:
        - { Key: Name, Value: app }
  InternetGateway:
    Type: AWS::EC2::InternetGateway
  Attachment:
    Type: AWS::EC2::VPCGatewayAttachment
    Properties:
      VpcId: !Ref Vpc
      InternetGatewayId: !Ref InternetGateway
  PublicSubnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      AvailabilityZone: !Select [0, !GetAZs ""]
      CidrBlock: 10.0.1.0/24
      Tags:
        - { Key: Name, Value: public-a }
  PublicRoutes:
    Type: AWS::EC2::RouteTable
    Properties:
      VpcId: !Ref Vpc
  ToInternet:
    Type: AWS::EC2::Route
    DependsOn: Attachment
    Properties:
      RouteTableId: !Ref PublicRoutes
      DestinationCidrBlock: 0.0.0.0/0
      GatewayId: !Ref InternetGateway
  PublicSubnetRoutes:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties:
      SubnetId: !Ref PublicSubnet
      RouteTableId: !Ref PublicRoutes
`;

const TERRAFORM_EXAMPLE = `resource "aws_vpc" "app" {
  cidr_block = "10.0.0.0/16"
  tags       = { Name = "app" }
}

resource "aws_internet_gateway" "app" {
  vpc_id = aws_vpc.app.id
}

data "aws_availability_zones" "here" {}

resource "aws_subnet" "public" {
  count             = 2
  vpc_id            = aws_vpc.app.id
  availability_zone = data.aws_availability_zones.here.names[count.index]
  cidr_block        = cidrsubnet(aws_vpc.app.cidr_block, 8, count.index + 1)
  tags              = { Name = "public-\${count.index + 1}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.app.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.app.id
  }
}

resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}
`;

/** "2 VPCs, 1 subnet, ...": what there is of it. */
function summaryOf(t: aws.AwsTopology): string {
  const all: [number, string][] = [
    [t.vpcs.length, "VPC"], [t.subnets.length, "subnet"], [t.instances.length, "instance"], [t.internetGateways.length, "internet gateway"], [t.natGateways.length, "NAT gateway"], [t.peeringConnections.length, "peering connection"],
    [t.transitGateways.length, "transit gateway"], [t.vpcEndpoints.length, "endpoint"], [t.loadBalancers.length, "load balancer"], [t.networkFirewalls.length, "firewall"], [t.distributions.length, "distribution"], [t.webAcls.length, "web ACL"],
    [t.buckets.length, "bucket"], [t.hostedZones.length, "hosted zone"], [t.vpnConnections.length, "VPN connection"], [t.dxConnections.length, "Direct Connect connection"], [(t.organization?.accounts.length ?? 1) - 1, "member account"], [t.iamUsers.length, "IAM user"],
  ];
  return all.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}${n === 1 ? "" : "s"}`).join(", ") || "nothing that PacketWalk shows";
}

type Format = "cloudformation" | "terraform";
const FORMATS: Record<Format, { label: string; box: string; what: string; copy: string }> = {
  cloudformation: { label: "CloudFormation", box: "CloudFormation template", what: "template", copy: "a template" },
  terraform: { label: "Terraform", box: "Terraform configuration", what: "configuration", copy: "Terraform" },
};

export function BuildFromTemplate() {
  const { topology, mode, sandboxTemplates: from, startSandboxFromTemplates } = useAwsStore();
  const [format, setFormat] = useState<Format>(from?.format ?? "cloudformation"), terraform = format === "terraform", f = FORMATS[format];
  const [texts, setTexts] = useState<Record<Format, string>>({ cloudformation: EXAMPLE, terraform: TERRAFORM_EXAMPLE, ...(from ? { [from.format ?? "cloudformation"]: from.main } : {}) }), [edge, setEdge] = useState(from?.edge ?? "");
  const [checked, setChecked] = useState<{ errors: aws.ImportIssue[]; notes: string[]; summary: string } | null>(null);
  const main = texts[format], given: StartTemplates = terraform ? { main, edge: "", format } : { main, edge };
  const check = () => {
    // YAML's own complaint about Terraform would help nobody.
    if (!terraform && /^\s*(resource|data|variable|provider|terraform|locals|module)\b[^:\n]*\{/m.test(main)) { const r = { errors: [{ line: 1, message: "This looks like Terraform. Choose Terraform above, and paste it there." }], notes: [], summary: "" }; setChecked(r); return r; }
    const { topology: t, errors, notes } = readTemplates(given), result = { errors, notes, summary: summaryOf(t) };
    setChecked(result);
    return result;
  };
  const build = () => {
    const r = check();
    if (!r.errors.length && confirm(`Start a new AWS sandbox from this ${f.what} (${r.summary})? This replaces your current AWS sandbox network. Labs and Azure aren't affected.`)) startSandboxFromTemplates(given);
  };
  const load = (text: string, second: string) => { setTexts((all) => ({ ...all, [format]: text })); setEdge(second); setChecked(null); };
  return (
    <section className="quick-build" aria-labelledby="cfn-title">
      <h4 id="cfn-title">Or build from CloudFormation or Terraform</h4>
      <p className="hint">Paste {terraform ? "a configuration for the AWS provider, all in one file" : "a template in YAML"}: one from Export template, or one of your own. PacketWalk makes its resources in the order {terraform ? "Terraform" : "AWS"} would, in an empty account, and refuses what AWS refuses, with the line it's on. Nothing goes to AWS.</p>
      <div className="segmented" role="group" aria-label="Format to build from">
        {(Object.keys(FORMATS) as Format[]).map((x) => <button key={x} type="button" aria-pressed={format === x} onClick={() => { setFormat(x); setChecked(null); }}>{FORMATS[x].label}</button>)}
      </div>
      <details>
        <summary>What can be imported</summary>
        {terraform ? <>
          <p className="hint">Variables that have a default, locals, <code>count</code>, <code>for_each</code>, dynamic blocks, conditions and <code>for</code> expressions. The Region is {aws.REGION.code}. Not modules, other files, or data sources that look something up in a real account. Resources and arguments that PacketWalk doesn't have are listed and left out. These are the functions it has:</p>
          <p className="hint">{aws.TERRAFORM_FUNCTIONS.join(", ")}.</p>
          <p className="hint">And these are the resources:</p>
          <p className="hint">{aws.IMPORTED_RESOURCES.join(", ")}.</p>
        </> : <>
          <p className="hint">The short forms (<code>!Ref</code>) and the full ones (<code>Fn::Sub</code>), parameters that have a default, mappings and conditions. The Region is {aws.REGION.code}. Not transforms, loops, nested stacks or values from other stacks. Resources and properties that PacketWalk doesn't have are listed and left out. These are the types it has:</p>
          <p className="hint">{aws.IMPORTED_TYPES.map((x) => x.replace("AWS::", "")).join(", ")}.</p>
        </>}
      </details>
      <label className="sr-only" htmlFor="cfn-text">{f.box}</label>
      <textarea id="cfn-text" className="qb-text" spellCheck={false} rows={14} value={main} onChange={(e) => load(e.target.value, edge)} />
      {!terraform && <details open={!!edge || undefined}>
        <summary>A second template, for us-east-1</summary>
        <p className="hint">Only for web ACLs and IP sets that protect CloudFront: those have to be in us-east-1, so the export puts them in {aws.EDGE_FILE}.</p>
        <label className="sr-only" htmlFor="cfn-edge">Template for us-east-1</label>
        <textarea id="cfn-edge" className="qb-text" spellCheck={false} rows={6} value={edge} onChange={(e) => load(main, e.target.value)} />
      </details>}
      <div className="actions">
        <button type="button" className="cmd primary" onClick={build}>Build sandbox from {f.what}</button>
        <button type="button" className="cmd" onClick={check}>Check {f.what}</button>
        {mode === "sandbox" && <button type="button" className="cmd" onClick={() => (terraform ? load(aws.toTerraform(topology), edge) : load(aws.toCloudFormation(topology), aws.toCloudFormationEdge(topology)))}>Copy current sandbox as {f.copy}</button>}
      </div>
      {checked && (
        <div role="status" className="qb-result">
          {checked.errors.length > 0
            ? <div className="banner bad"><strong>Can't build this {f.what}: {checked.errors.length} error{checked.errors.length === 1 ? "" : "s"}</strong><ul>{checked.errors.map((e, i) => <li key={i}>{e.file ? `${e.file}, line` : "Line"} {e.line}: {e.message}</li>)}</ul></div>
            : <p className="hint">Looks good: {checked.summary}.</p>}
          {checked.notes.length > 0 && <div className="banner info"><strong>Left out or filled in</strong><ul>{checked.notes.map((n, i) => <li key={i}>{n}</li>)}</ul></div>}
        </div>
      )}
    </section>
  );
}
