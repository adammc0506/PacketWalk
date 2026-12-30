// Every starter, lab and exported network goes through Terraform too: see `survives` in roundTrip.ts. This is about configurations written by hand.
import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { AWS_GALLERY } from "../../../../apps/web/src/aws/gallery";

const read = (body: string) => aws.parseTerraform(body);
const good = (body: string) => { const r = read(body); expect(r.errors).toEqual([]); return r; };
const firstError = (body: string) => { const { errors } = read(body); expect(errors.length).toBeGreaterThan(0); return errors[0]; };
const VPC = 'resource "aws_vpc" "main" {\n  cidr_block = "10.0.0.0/16"\n}\n';
/** What an expression comes to, by way of a tag. */
const value = (expression: string, more = "") => { const r = good(`${more}\nresource "aws_vpc" "main" {\n  cidr_block = "10.0.0.0/16"\n  tags = { v = jsonencode(${expression}) }\n}\n`); return JSON.parse(r.topology.vpcs[0].tags[0].value) as unknown; };
const wrong = (expression: string) => firstError(`resource "aws_vpc" "main" {\n  cidr_block = "10.0.0.0/16"\n  tags = { v = jsonencode(${expression}) }\n}\n`);

describe("a configuration written by hand", () => {
  const HAND = `# A typical one
terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = "shop", Owner = "net" }
  }
}

variable "region" {
  type    = string
  default = "eu-west-2"
}
variable "tiers" {
  description = "Subnets by tier"
  type = map(object({
    offset = number
    public = optional(bool, false)
  }))
  default = {
    web = { offset = 0, public = true }
    db  = { offset = 10 }
  }
}
variable "ports" {
  type    = set(number)
  default = [443, 80]
}

data "aws_availability_zones" "here" {
  state = "available"
}
data "aws_caller_identity" "me" {}

locals {
  zones = slice(data.aws_availability_zones.here.names, 0, 2)
  subnets = merge([
    for tier, t in var.tiers : {
      for i, az in local.zones : "\${tier}-\${substr_free[i]}" => { az = az, n = t.offset + i, public = t.public }
    }
  ]...)
  substr_free = ["a", "b"]
}

resource "aws_vpc" "main" {
  cidr_block           = "10.20.0.0/16"
  enable_dns_hostnames = true
  tags = {
    Name  = "\${local.name} vpc"
    Owner = "someone"
  }
}

resource "aws_subnet" "all" {
  for_each                = local.subnets
  vpc_id                  = aws_vpc.main.id
  availability_zone       = each.value.az
  cidr_block              = cidrsubnet(aws_vpc.main.cidr_block, 8, each.value.n)
  map_public_ip_on_launch = each.value.public
  tags                    = { Name = each.key }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
}

resource "aws_route_table_association" "public" {
  for_each       = { for k, s in aws_subnet.all : k => s.id if local.subnets[k].public }
  subnet_id      = each.value
  route_table_id = aws_route_table.public.id
}

resource "aws_security_group" "web" {
  name_prefix = "web-"
  vpc_id      = aws_vpc.main.id

  dynamic "ingress" {
    for_each = var.ports
    iterator = port
    content {
      from_port   = port.value
      to_port     = port.value
      protocol    = "tcp"
      cidr_blocks = ["0.0.0.0/0", "10.0.0.0/8"]
    }
  }
}

resource "aws_security_group_rule" "ssh" {
  type                     = "ingress"
  security_group_id        = aws_security_group.web.id
  from_port                = 22
  to_port                  = 22
  protocol                 = "tcp"
  self                     = true
}

resource "aws_instance" "web" {
  count                  = length(local.zones)
  ami                    = data.aws_ami.ubuntu.id
  instance_type          = "t3.micro"
  key_name               = "mine"
  subnet_id              = [for k in sort(keys(aws_subnet.all)) : aws_subnet.all[k].id if startswith_free[k]][count.index]
  vpc_security_group_ids = aws_security_group.web[*].id
  user_data              = <<-EOT
    #!/bin/bash
    echo \${count.index} > /tmp/n
  EOT
  lifecycle {
    ignore_changes = [ami]
  }
}

data "aws_ami" "ubuntu" {
  most_recent = true
}

resource "aws_sns_topic" "t" {}

output "ids" {
  value = aws_instance.web[*].id
}
`
    .replace("${substr_free[i]}", "${local.substr_free[i]}").replace("${local.name}", "${var.region}").replace("if startswith_free[k]]", "if local.subnets[k].public]");

  it("works out variables, locals, count, for_each, dynamic blocks and data sources", () => {
    const { topology: t, notes } = good(HAND);
    // The resource's own tag wins from the provider's (default_tags).
    expect(t.vpcs[0].tags).toEqual([{ key: "Project", value: "shop" }, { key: "Name", value: "eu-west-2 vpc" }, { key: "Owner", value: "someone" }]);
    expect(t.subnets.map((s) => [aws.nameOf(s), s.az, s.cidr, !!s.mapPublicIpOnLaunch])).toEqual([["db-a", "eu-west-2a", "10.20.10.0/24", false], ["db-b", "eu-west-2b", "10.20.11.0/24", false], ["web-a", "eu-west-2a", "10.20.0.0/24", true], ["web-b", "eu-west-2b", "10.20.1.0/24", true]]);
    expect(t.subnets.map((s) => aws.isPublicSubnet(t, s))).toEqual([false, false, true, true]);
    const web = t.securityGroups.find((g) => g.name !== "default")!;
    expect(web.name).toMatch(/^web-[0-9a-f]{12}$/);
    expect(web.description).toBe("Managed by Terraform");
    expect(web.inbound.map((r) => ["cidr" in r.peer ? r.peer.cidr : "self", r.from])).toEqual([["0.0.0.0/0", 443], ["10.0.0.0/8", 443], ["0.0.0.0/0", 80], ["10.0.0.0/8", 80], ["self", 22]]);
    // "this provider will remove this default rule" (security_group page): nothing goes out unless the configuration says so.
    expect(web.outbound).toEqual([]);
    expect(t.instances.map((i) => aws.nameOf(t.subnets.find((s) => s.id === i.subnetId)!))).toEqual(["web-a", "web-b"]);
    const all = notes.join("\n");
    expect(all).toContain("Left out: aws_sns_topic.t (line");
    expect(all).toMatch(/aws_instance\.web\[0\] \(line \d+\): not simulated, so left out: key_name, user_data\./);
    expect(all).toMatch(/aws_instance\.web\[1\] \(line \d+\): PacketWalk doesn't know the image, so the instance runs Amazon Linux/);
    expect(all).not.toContain("depends_on");
  });

  it("is the same network as the one built from CloudFormation", () => {
    const tf = good(`${VPC}resource "aws_subnet" "a" {\n  vpc_id = aws_vpc.main.id\n  cidr_block = "10.0.1.0/24"\n  availability_zone = "eu-west-2a"\n}\n`).topology;
    const cfn = aws.parseCloudFormation("Resources:\n  Main: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.0.0.0/16 } }\n  A: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Main, CidrBlock: 10.0.1.0/24, AvailabilityZone: eu-west-2a } }\n").topology;
    const plain = (t: aws.AwsTopology) => JSON.stringify(t).replace(/-[0-9a-f]{17}/g, "");
    expect(plain(tf)).toBe(plain(cfn));
  });

  it("reads routes, rules and associations in blocks or apart", () => {
    const { topology: t } = good(`${VPC}
resource "aws_route_table" "new" { vpc_id = aws_vpc.main.id }
resource "aws_main_route_table_association" "m" {
  vpc_id         = aws_vpc.main.id
  route_table_id = aws_route_table.new.id
}
resource "aws_subnet" "a" {
  vpc_id     = aws_vpc.main.id
  cidr_block = "10.0.1.0/24"
}
resource "aws_network_acl" "own" {
  vpc_id     = aws_vpc.main.id
  subnet_ids = [aws_subnet.a.id]
  ingress {
    rule_no    = 100
    action     = "allow"
    protocol   = -1
    cidr_block = "0.0.0.0/0"
    from_port  = 0
    to_port    = 0
  }
}
resource "aws_network_acl_rule" "out" {
  network_acl_id = aws_network_acl.own.id
  egress         = true
  rule_number    = 100
  rule_action    = "deny"
  protocol       = "tcp"
  cidr_block     = "0.0.0.0/0"
  from_port      = 25
  to_port        = 25
}
resource "aws_internet_gateway" "g" {}
resource "aws_internet_gateway_attachment" "g" {
  vpc_id              = aws_vpc.main.id
  internet_gateway_id = aws_internet_gateway.g.id
}
resource "aws_eip" "e" { domain = "vpc" }
resource "aws_nat_gateway" "n" {
  allocation_id = aws_eip.e.id
  subnet_id     = aws_subnet.a.id
  depends_on    = [aws_internet_gateway_attachment.g]
}
`);
    expect(t.routeTables.map((r) => aws.isMain(t, r))).toEqual([false, true]);
    expect(t.networkAcls[1]).toMatchObject({ inbound: [{ number: 100, protocol: "-1", action: "allow" }], outbound: [{ number: 100, protocol: "tcp", from: 25, to: 25, action: "deny" }] });
    expect(t.subnets[0].networkAclId).toBe(t.networkAcls[1].id);
    expect(t.natGateways).toHaveLength(1);
  });

  it("takes ICMP type and code 0 in a network ACL's own block, where they have that default", () => {
    const { topology: t } = good(`${VPC}resource "aws_network_acl" "a" {\n  vpc_id = aws_vpc.main.id\n  ingress {\n    rule_no = 1\n    action = "allow"\n    protocol = "icmp"\n    cidr_block = "0.0.0.0/0"\n    from_port = 0\n    to_port = 0\n  }\n}\n`);
    expect(t.networkAcls[1].inbound).toMatchObject([{ protocol: "icmp", from: 0, to: 0 }]);
    // On its own a rule needs them: "Required if specifying ICMP for the protocol" (network_acl_rule page).
    expect(read(`${VPC}resource "aws_network_acl_rule" "r" {\n  network_acl_id = aws_vpc.main.default_network_acl_id\n  rule_number = 1\n  rule_action = "allow"\n  protocol = "icmp"\n  cidr_block = "0.0.0.0/0"\n}\n`).errors).toHaveLength(1);
  });

  it("accepts a peering connection by itself or by an accepter", () => {
    const net = (own: string, more = "") => good(`${VPC}resource "aws_vpc" "b" { cidr_block = "10.1.0.0/16" }\nresource "aws_vpc_peering_connection" "p" {\n  vpc_id = aws_vpc.main.id\n  peer_vpc_id = aws_vpc.b.id\n${own}}\n${more}`);
    const waiting = net("");
    expect(waiting.topology.peeringConnections[0].status).toBe("pending-acceptance");
    expect(waiting.notes.join()).toContain("waits to be accepted");
    expect(net("  auto_accept = true\n").topology.peeringConnections[0].status).toBe("active");
    const apart = net("", 'resource "aws_vpc_peering_connection_accepter" "a" {\n  vpc_peering_connection_id = aws_vpc_peering_connection.p.id\n  auto_accept = true\n}\n');
    expect(apart.topology.peeringConnections[0].status).toBe("active");
    expect(apart.notes).toEqual([]);
  });

  it("empties a default security group and network ACL when it takes them over", () => {
    // "it immediately removes all ingress and egress rules in the Security Group" and "all rules in the ACL" (their pages).
    const { topology: t } = good(`${VPC}resource "aws_default_security_group" "d" { vpc_id = aws_vpc.main.id }\nresource "aws_default_network_acl" "d" { default_network_acl_id = aws_vpc.main.default_network_acl_id }\n`);
    expect(t.securityGroups).toMatchObject([{ name: "default", inbound: [], outbound: [] }]);
    expect(t.networkAcls).toMatchObject([{ inbound: [], outbound: [] }]);
  });

  it("gives a health check the provider's own defaults, and AWS's without one", () => {
    const group = (block: string, protocol = "HTTP") => good(`${VPC}resource "aws_lb_target_group" "g" {\n  name = "g"\n  vpc_id = aws_vpc.main.id\n  port = 80\n  protocol = "${protocol}"\n${block}}\n`).topology.targetGroups[0].healthCheck;
    // healthy_threshold and unhealthy_threshold: "Defaults to 3". AWS's own are 5 and 2.
    expect(group("")).toMatchObject({ healthyThreshold: 5, unhealthyThreshold: 2 });
    expect(group('  health_check {\n    path = "/up"\n  }\n')).toMatchObject({ path: "/up", healthyThreshold: 3, unhealthyThreshold: 3, interval: 30, matcher: "200" });
    // protocol: "Default is HTTP", also for a Network Load Balancer's group, whose matcher is then 200-399.
    expect(group("  health_check {}\n", "TCP")).toMatchObject({ protocol: "HTTP", matcher: "200-399", timeout: 6 });
  });

  it("numbers a listener rule without a priority after the highest one", () => {
    const { topology: t } = good(`${VPC}
resource "aws_subnet" "s" {
  count             = 2
  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet("10.0.0.0/16", 8, count.index)
  availability_zone = element(["eu-west-2a", "eu-west-2b"], count.index)
}
resource "aws_lb" "l" {
  internal = true
  subnets  = aws_subnet.s[*].id
}
resource "aws_lb_listener" "h" {
  load_balancer_arn = aws_lb.l.arn
  port              = 80
  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      status_code  = 404
    }
  }
}
resource "aws_lb_target_group" "g" {
  vpc_id   = aws_vpc.main.id
  port     = 80
  protocol = "HTTP"
}
resource "aws_lb_listener_rule" "first" {
  listener_arn = aws_lb_listener.h.arn
  priority     = 40
  action {
    type = "forward"
    forward {
      target_group { arn = aws_lb_target_group.g.arn }
    }
  }
  condition {
    path_pattern { values = ["/a"] }
  }
}
resource "aws_lb_listener_rule" "second" {
  listener_arn = aws_lb_listener.h.arn
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.g.arn
  }
  condition {
    host_header { values = ["a.example.com"] }
  }
}
`);
    expect(t.loadBalancers[0].listeners[0]).toMatchObject({ protocol: "HTTP", rules: [{ priority: 40, paths: ["/a"] }, { priority: 41, hosts: ["a.example.com"] }] });
  });

  it("takes an attachment out of the default route tables when it says so", () => {
    const net = (more: string) => good(`${VPC}resource "aws_subnet" "a" {\n  vpc_id = aws_vpc.main.id\n  cidr_block = "10.0.1.0/24"\n}\nresource "aws_ec2_transit_gateway" "g" {}\nresource "aws_ec2_transit_gateway_vpc_attachment" "a" {\n  transit_gateway_id = aws_ec2_transit_gateway.g.id\n  vpc_id = aws_vpc.main.id\n  subnet_ids = [aws_subnet.a.id]\n${more}}\n`).topology;
    const has = (t: aws.AwsTopology) => [!!t.transitGatewayAttachments[0].routeTableId, t.transitGatewayRouteTables[0].propagatingIds.length];
    expect(has(net(""))).toEqual([true, 1]);
    expect(has(net("  transit_gateway_default_route_table_association = false\n"))).toEqual([false, 1]);
    expect(has(net("  transit_gateway_default_route_table_propagation = false\n"))).toEqual([true, 0]);
  });

  it("puts the zone's name behind a record's", () => {
    const { topology: t } = good(`${VPC}resource "aws_route53_zone" "z" {\n  name = "corp.example"\n  vpc { vpc_id = aws_vpc.main.id }\n}\nresource "aws_route53_record" "r" {\n  for_each = toset(["www", "db.corp.example", ""])\n  zone_id = aws_route53_zone.z.zone_id\n  name = each.key\n  type = "A"\n  ttl = 60\n  records = ["10.0.0.4"]\n}\n`);
    expect(t.hostedZones[0].records.map((r) => r.name).sort()).toEqual(["corp.example", "db.corp.example", "www.corp.example"]);
    expect(t.hostedZones[0].comment).toBe("Managed by Terraform");
  });

  it("brings in each account of the landing zone, and says what the other accounts have", () => {
    const zone = AWS_GALLERY.find((g) => g.id === "landing-zone")!.build();
    for (const a of zone.organization!.accounts.slice(1)) {
      const view = aws.accountView({ ...zone, assumedRole: zone.iamRoles.find((r) => r.ownerId === a.id)!.id }, a.id), r = aws.parseTerraform(aws.toTerraform(view));
      expect(r.errors, a.name).toEqual([]);
      expect(r.topology.vpcs.map(aws.nameOf), a.name).toEqual(view.vpcs.map(aws.nameOf));
      if (a.name === "shop-prod") expect(r.notes.join("\n")).toMatch(/Left out: aws_ec2_transit_gateway_vpc_attachment\.\w+ \(line \d+\)\. Not here: the variable shared_transit_gateway_id, whose value comes from another account\./);
    }
  });
});

describe("the functions, with the examples of their pages", () => {
  // https://developer.hashicorp.com/terraform/language/functions/<name>
  const LIST = '["a", "b", "c", "d"]';
  it.each<[string, unknown]>([
    ['cidrsubnet("172.16.0.0/12", 4, 2)', "172.18.0.0/16"], ['cidrsubnet("10.1.2.0/24", 4, 15)', "10.1.2.240/28"],
    ['cidrsubnets("10.1.0.0/16", 4, 4, 8, 4)', ["10.1.0.0/20", "10.1.16.0/20", "10.1.32.0/24", "10.1.48.0/20"]],
    ['cidrhost("10.0.0.0/8", 2)', "10.0.0.2"], ['cidrhost("10.12.112.0/20", 268)', "10.12.113.12"], ['cidrhost("10.0.0.0/8", -2)', "10.255.255.254"], ['cidrnetmask("172.16.0.0/12")', "255.240.0.0"],
    ['element(["a", "b", "c"], 3)', "a"], ['element(["a", "b", "c"], -1)', "c"], [`slice(${LIST}, 1, 3)`, ["b", "c"]],
    ["length({\"a\" = \"b\"})", 1], ['length("hello")', 5], ['length("👾🕹️")', 2], ['concat([], [1, "a"], [[3], "c"])', [1, "a", [3], "c"]],
    ['merge({a="b", c="d"}, {e="f", c="z"})', { a: "b", c: "z", e: "f" }], ['merge([{a="b", c="d"}, {}, {e="f", c="z"}]...)', { a: "b", c: "z", e: "f" }],
    ['lookup({a="ay", b="bee"}, "c", "what?")', "what?"], ["keys({a=1, c=2, d=3})", ["a", "c", "d"]], ["values({a=3, c=2, d=1})", [3, 2, 1]], ['zipmap(["a", "b"], [1, 2])', { a: 1, b: 2 }],
    ['toset(["a", "b", 3])', ["3", "a", "b"]], ['toset(["c", "b", "b"])', ["b", "c"]], ['tolist(["a", "b", 3])', ["a", "b", "3"]], ["tostring(true)", "true"], ['tonumber("1")', 1],
    ['format("Hello, %s!", "Ander")', "Hello, Ander!"], ['format("%s%02d", "foo", 1)', "foo01"], ['join(", ", ["foo", "bar"])', "foo, bar"], ['split(",", "")', [""]], ['replace("1 + 2 + 3", "+", "-")', "1 - 2 - 3"],
    ["one([])", null], ['one(["hello"])', "hello"], ['flatten([[["a", "b"], []], ["c"]])', ["a", "b", "c"]], ['compact(["a", "", "b", null, "c"])', ["a", "b", "c"]], ['distinct(["a", "b", "a", "c", "d", "b"])', ["a", "b", "c", "d"]],
    ['upper("алло!")', "АЛЛО!"], ['lower("ΓΕΙΑ ΣΟΥ")', "γεια σου"], ["min([12, 54, 3]...)", 3], ["max(12, 54, 3)", 54],
    ['setproduct(["staging", "production"], ["a", 2])', [["staging", "a"], ["staging", "2"], ["production", "a"], ["production", "2"]]], ['setproduct(["a"], [])', []],
    ['contains(["a", "b", "c"], "d")', false], ['coalesce("", "b")', "b"], ["range(3)", [0, 1, 2]], ["range(1, 8, 2)", [1, 3, 5, 7]], ["range(4, 1)", [4, 3, 2]], ["range(1, 4, 0.5)", [1, 1.5, 2, 2.5, 3, 3.5]], ['sort(["e", "d", "a", "x"])', ["a", "d", "e", "x"]],
    ['try({ bar = "baz" }.boop, "fallback")', "fallback"], ['can({ bar = "baz" }.bar)', true],
  ])("%s", (expression, expected) => expect(value(expression)).toEqual(expected));

  it("fail as they do there", () => {
    expect(wrong("element([], 0)").message).toContain("empty list");
    expect(wrong('one(["hello", "goodbye"])').message).toContain("one takes a list with one element or none");
    expect(wrong("tostring([])").message).toContain("has to be a text, and it's a list");
    expect(wrong('tonumber("no")').message).toContain("has to be a number");
    expect(wrong('slice(["a"], 0, 2)').message).toContain("slice can't go from 0 to 2");
    // "will not catch errors relating to expressions that can be proven to be invalid for any input".
    expect(wrong('try(local.nonexist, "fallback")').message).toContain("The local value nonexist isn't in this configuration");
    expect(wrong('cidrsubnet("10.0.0.0/30", 4, 0)').message).toContain("no room to extend");
  });
});

describe("expressions, as developer.hashicorp.com/terraform/language/expressions says", () => {
  it.each<[string, unknown]>([
    ["1 + 2 * 3", 7], ["(1 + 2) * 3", 9], ["-2 + 5 % 3", 0], ["1 < 2 && !(2 <= 1) || false", true], ['"15" == 15', false], ['1 + "15"', 16], ["true ? 1 : 2", 1],
    ['[for i, v in ["x", "y"] : "${i} is ${v}"]', ["0 is x", "1 is y"]], ['{for s in ["a", "b"] : s => { n = s } if s != "a"}', { b: { n: "b" } }],
    // Maps go by key, and ... groups.
    ['[for k, v in { b = 1, a = 2 } : k]', ["a", "b"]], ['{for n, u in { zoe = "dev", al = "dev", bo = "ops" } : u => n...}', { dev: ["al", "zoe"], ops: ["bo"] }],
    ['[{ i = [{ n = 1 }] }, { i = [{ n = 2 }] }][*].i[0].n', [1, 2]], ["null[*]", []], ['"x"[*]', ["x"]], ['[{ i = [1, 2] }, { i = [3] }].*.i[0]', [1, 2]],
    ['"$${a} %%{b} \\"q\\" \\u00e9"', '${a} %{b} "q" é'], ['"  ${~ "x" ~}  y"', "xy"], ['{ (upper_free) = 1, "a b" = 2 }'.replace("upper_free", 'join("", ["K", "1"])'), { K1: 1, "a b": 2 }],
  ])("%s", (expression, expected) => expect(value(expression)).toEqual(expected));

  it("heredocs, with and without the indent", () => {
    expect(value("local.t", 'locals {\n  t = <<EOT\n  a \\n\n    b ${1 + 1}\nEOT\n}')).toBe("  a \\n\n    b 2\n");
    expect(value("local.t", "locals {\n  t = <<-EOT\n    a\n      b\n    EOT\n}")).toBe("a\n  b\n");
  });
  it("a null argument is one that isn't there", () => {
    expect(good('resource "aws_vpc" "main" {\n  cidr_block = "10.0.0.0/16"\n  enable_dns_support = null\n  tags = null\n}\n').topology.vpcs).toHaveLength(1);
    expect(firstError('resource "aws_vpc" "main" {\n  cidr_block = null\n}\n')).toEqual({ line: 2, message: "aws_vpc.main: The argument cidr_block is missing." });
  });
});

describe("errors, with the line they're on", () => {
  it.each<[string, string, number, string]>([
    ["a brace that isn't closed", 'resource "aws_vpc" "a" {\n  cidr_block = "10.0.0.0/16"\n', 1, "isn't closed"],
    ["a text that isn't closed", 'resource "aws_vpc" "a" {\n  cidr_block = "10.0.0.0/16\n}\n', 2, 'a " is missing'],
    ["something after an argument", 'locals {\n  a = 1 2\n}\n', 2, "Expected a new line after a"],
    ["an unknown block", 'resources "aws_vpc" "a" {}\n', 1, "no blocks called resources"],
    ["an argument outside a block", 'region = "x"\n', 1, "has to be inside a block"],
    ["two of the same", `${VPC}${VPC}`, 4, "aws_vpc.main is there twice"],
    ["a reference to nothing", `${VPC}resource "aws_subnet" "s" {\n  vpc_id = aws_vpc.mian.id\n  cidr_block = "10.0.1.0/24"\n}\n`, 5, "aws_vpc.mian isn't in this configuration"],
    ["a word without quotes", 'resource "aws_vpc" "a" {\n  cidr_block = main\n}\n', 2, "A text needs quotes"],
    ["a whole resource", `${VPC}resource "aws_subnet" "s" {\n  vpc_id = aws_vpc.main\n  cidr_block = "10.0.1.0/24"\n}\n`, 5, "Add an attribute, such as .id"],
    ["a list without an index", 'resource "aws_vpc" "a" {\n  count = 2\n  cidr_block = "10.${count.index}.0.0/16"\n}\nresource "aws_internet_gateway" "g" {\n  vpc_id = aws_vpc.a.id\n}\n', 6, "Say which element"],
    ["a variable without a value", 'variable "block" {\n  type = string\n}\nresource "aws_vpc" "a" {\n  cidr_block = var.block\n}\n', 1, "give it a default"],
    ["count and for_each", 'resource "aws_vpc" "a" {\n  count = 1\n  for_each = {}\n  cidr_block = "10.0.0.0/16"\n}\n', 3, "can't both be"],
    ["for_each with a list", 'resource "aws_vpc" "a" {\n  for_each = ["a"]\n  cidr_block = "10.0.0.0/16"\n}\n', 2, "Put toset( ) around the list"],
    ["for_each with keys nobody knows yet", `${VPC}resource "aws_subnet" "s" {\n  for_each = toset([aws_vpc.main.id])\n  vpc_id = each.key\n  cidr_block = "10.0.1.0/24"\n}\n`, 5, "only known once it's made"],
    ["a local in a circle", 'locals {\n  a = local.b\n  b = local.a\n}\nresource "aws_vpc" "a" {\n  cidr_block = local.a\n}\n', 3, "depends on itself"],
    ["another Region", 'provider "aws" {\n  region = "us-east-1"\n}\n', 2, "PacketWalk simulates eu-west-2"],
    ["depends_on something that isn't there", 'resource "aws_vpc" "a" {\n  cidr_block = "10.0.0.0/16"\n  depends_on = [aws_vpc.b]\n}\n', 3, "aws_vpc.b, which isn't in this configuration"],
    ["AWS's refusal", 'resource "aws_vpc" "a" {\n  cidr_block = "10.0.0.0/8"\n}\n', 1, "aws_vpc.a: InvalidVpcRange"],
    ["CloudFormation in the wrong box", "Resources:\n  Vpc: {}\n", 1, "looks like a CloudFormation template"],
    ["nothing at all", "\n", 1, "no configuration here yet"],
  ])("%s", (_, body, line, message) => expect(firstError(body)).toMatchObject({ line, message: expect.stringContaining(message) }));

  it("resources that need each other", () => {
    const { errors } = read('resource "aws_vpc" "a" {\n  cidr_block = "10.0.0.0/16"\n  tags = { o = aws_vpc.b.id }\n}\nresource "aws_vpc" "b" {\n  cidr_block = "10.1.0.0/16"\n  tags = { o = aws_vpc.a.id }\n}\n');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("form a circle");
  });
  it("only the first cause, once", () => {
    const { errors } = read('resource "aws_vpc" "a" {\n  count = "many"\n  cidr_block = "10.0.0.0/16"\n}\nresource "aws_internet_gateway" "g" {\n  vpc_id = aws_vpc.a[0].id\n}\n');
    expect(errors).toEqual([{ line: 2, message: expect.stringContaining("count has to be a number") }]);
  });
});

describe("what isn't simulated is left out, not guessed", () => {
  const notes = (body: string) => good(body).notes.join("\n");
  it("and so is what needs it", () => {
    const all = notes(`module "net" {\n  source = "terraform-aws-modules/vpc/aws"\n}\nresource "aws_subnet" "s" {\n  vpc_id = module.net.vpc_id\n  cidr_block = "10.0.1.0/24"\n}\nresource "aws_network_interface" "e" { subnet_id = aws_subnet.s.id }\n`);
    expect(all).toContain("Left out: the module net (line 1)");
    expect(all).toContain("Left out: aws_subnet.s (line 4). Not here: the module net.");
    expect(all).toContain("Left out: aws_network_interface.e (line 8). Not here: the resource type aws_network_interface.");
  });
  it("a function that isn't here only matters where it's read", () => {
    expect(notes(`${VPC}resource "aws_vpc" "b" {\n  cidr_block = file("x")\n}\n`)).toContain("Left out: aws_vpc.b (line 4). Not here: the function file.");
    expect(good('resource "aws_vpc" "b" {\n  cidr_block = "10.0.0.0/16"\n  ipv6_ipam_pool_id = file("x")\n}\n').topology.vpcs).toHaveLength(1);
  });
  it("a web ACL for CloudFront goes to us-east-1, by region or by provider", () => {
    const acl = (more: string) => `provider "aws" {\n  alias = "edge"\n  region = "us-east-1"\n}\nresource "aws_wafv2_web_acl" "a" {\n  name = "edge"\n  scope = "CLOUDFRONT"\n  default_action {\n    allow {}\n  }\n  visibility_config {\n    cloudwatch_metrics_enabled = true\n    metric_name = "edge"\n    sampled_requests_enabled = true\n  }\n${more}}\n`;
    for (const more of ['  region = "us-east-1"\n', "  provider = aws.edge\n"]) expect(good(acl(more)).topology.webAcls).toMatchObject([{ name: "edge", scope: "cloudfront" }]);
    expect(firstError(acl("")).message).toContain('Give it region = "us-east-1"');
    expect(notes(`${VPC.replace("}", '  region = "us-east-1"\n}')}`)).toContain("Not here: the Region us-east-1: PacketWalk simulates eu-west-2");
  });
  it("what a rule for several addresses leaves behind when one is wrong", () => {
    const { errors, topology } = read(`${VPC}resource "aws_security_group" "g" {\n  vpc_id = aws_vpc.main.id\n  ingress {\n    from_port = 80\n    to_port = 80\n    protocol = "tcp"\n    cidr_blocks = ["10.0.0.0/8", "nonsense"]\n  }\n}\n`);
    expect(errors[0]).toMatchObject({ line: 4, message: expect.stringContaining("InvalidPermission.Malformed") });
    expect(topology.securityGroups).toHaveLength(1);
  });
});

it("knows every resource the export can write", () => {
  expect(aws.IMPORTED_RESOURCES).toContain("aws_vpc");
  expect(aws.IMPORTED_RESOURCES.length).toBeGreaterThan(75);
});

// Step 8.3g. The provider's schema requires these too. The rules are in cloudformationImport.ts.
it("arguments that a resource has to have", () => {
  expect(firstError('resource "aws_customer_gateway" "a" {\n  ip_address = "203.0.113.5"\n  bgp_asn = 65010\n}\n').message).toMatch(/argument type is missing/);
  expect(firstError('resource "aws_ec2_managed_prefix_list" "a" {\n  name = "a"\n  max_entries = 2\n}\n').message).toMatch(/argument address_family is missing/);
  expect(firstError('resource "aws_cloudfront_origin_access_control" "a" {\n  name = "a"\n  origin_access_control_origin_type = "s3"\n  signing_protocol = "sigv4"\n}\n').message).toMatch(/argument signing_behavior is missing/);
  expect(firstError('resource "aws_wafv2_web_acl" "a" {\n  name = "a"\n  scope = "REGIONAL"\n  default_action {\n    allow {}\n  }\n}\n').message).toMatch(/visibility_config is missing/);
  // These have no such argument, or can do without it.
  expect(good('resource "aws_vpn_gateway" "a" {\n}\n').topology.vpnGateways).toHaveLength(1);
  expect(good('resource "aws_wafv2_ip_set" "a" {\n  name = "a"\n  scope = "REGIONAL"\n  ip_address_version = "IPV4"\n}\n').topology.ipSets).toHaveLength(1);
});
