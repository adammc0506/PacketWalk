// What the AWS search box finds: pages by name, and resources by name, id or CIDR block. Pure, so the engine's tests can check it.
import { aws } from "@packetwalk/engine";
import type { SearchHit } from "../shared/search";
import { awsHref, sharedHref } from "../shared/nav";
import { AWS_MENU } from "./menu";

export function awsSearch(q: string, t: aws.AwsTopology = aws.emptyTopology()): SearchHit[] {
  const find = q.trim().toLowerCase();
  const pages = AWS_MENU.flatMap((g) => g.links).map((l) => ({ to: l.to, name: l.label, type: "Page" }))
    .concat([{ to: sharedHref("labs"), name: "Labs", type: "Page" }, { to: sharedHref("compare"), name: "Compare Azure and AWS", type: "Page" }]);
  const resources = (page: string, type: string, list: aws.Resource[], more: (r: never) => string[] = () => []) =>
    list.filter((r) => [aws.nameOf(r), r.id, ...more(r as never)].some((x) => x.toLowerCase().includes(find))).map((r) => ({ to: awsHref(page, r.id), name: aws.labelOf(r), type }));
  return [
    ...pages.filter((p) => p.name.toLowerCase().includes(find)),
    ...resources("vpcs", "VPC", t.vpcs, (v: aws.Vpc) => v.cidrs),
    ...resources("subnets", "Subnet", t.subnets, (s: aws.Subnet) => [s.cidr]),
    ...resources("routetables", "Route table", t.routeTables),
    ...resources("internetgateways", "Internet gateway", t.internetGateways),
    ...resources("natgateways", "NAT gateway", t.natGateways, (n: aws.NatGateway) => [aws.natElasticIp(t, n)?.publicIp ?? "", ...(n.availabilityMode === "zonal" ? [n.networkInterfaceId, n.privateIp] : Object.values(n.zoneIps))]),
    ...resources("peerings", "Peering connection", t.peeringConnections),
    ...resources("transitgateways", "Transit gateway", t.transitGateways, (g: aws.TransitGateway) => [g.description ?? ""]),
    ...resources("tgwattachments", "Transit gateway attachment", t.transitGatewayAttachments, (a: aws.TransitGatewayAttachment) => a.interfaces.flatMap((n) => [n.id, n.privateIp])),
    ...resources("tgwattachments", "Transit gateway attachment", t.transitGatewayVpnAttachments, (a: aws.TransitGatewayVpnAttachment) => [a.vpnConnectionId, ...t.vpnConnections.filter((c) => c.id === a.vpnConnectionId).map(aws.nameOf)]),
    ...resources("tgwattachments", "Transit gateway attachment", t.transitGatewayDxAttachments, (a: aws.TransitGatewayDxAttachment) => [a.dxGatewayId, ...t.dxGateways.filter((g) => g.id === a.dxGatewayId).map((g) => g.name), ...a.allowedPrefixes]),
    ...resources("transitgateways", "Transit gateway shared with you", aws.sharedTransitGateways(t), (g: aws.TransitGateway) => [g.description ?? ""]),
    ...resources("tgwroutetables", "Transit gateway route table", t.transitGatewayRouteTables),
    ...resources("resourceshares", "Resource share", t.resourceShares, (s: aws.ResourceShare) => [s.name]),
    ...resources("customergateways", "Customer gateway", t.customerGateways, (g: aws.CustomerGateway) => [g.ipAddress, g.deviceName ?? "", ...g.site.cidrs, ...g.site.hosts.flatMap((h) => [h.name, h.ip])]),
    ...resources("vpngateways", "Virtual private gateway", t.vpnGateways),
    ...resources("vpnconnections", "VPN connection", t.vpnConnections, (c: aws.VpnConnection) => [...c.staticRoutes, ...c.tunnels.map((n) => n.outsideIp)]),
    ...resources("directconnect", "Direct Connect connection", t.dxConnections, (c: aws.DxConnection) => [c.name, c.location]),
    ...resources("virtualinterfaces", "Virtual interface", t.virtualInterfaces, (v: aws.VirtualInterface) => [v.name, v.amazonAddress, v.customerAddress]),
    ...resources("dxgateways", "Direct Connect gateway", t.dxGateways, (g: aws.DxGateway) => [g.name]),
    ...resources("endpoints", "VPC endpoint", t.vpcEndpoints, (e: aws.VpcEndpoint) => [aws.serviceOf(e.service).serviceName, ...(e.type === "interface" ? e.interfaces.flatMap((n) => [n.id, n.privateIp]) : [])]),
    ...resources("buckets", "S3 bucket", t.buckets),
    ...resources("elasticips", "Elastic IP address", t.elasticIps, (e: aws.ElasticIp) => [e.publicIp]),
    ...resources("instances", "Instance", t.instances, (i: aws.Instance) => [i.networkInterface.id, i.networkInterface.privateIp, i.networkInterface.autoPublicIp ?? "", aws.privateDnsName(i), aws.publicDnsName(t, i) ?? ""]),
    ...resources("loadbalancers", "Load balancer", t.loadBalancers, (l: aws.LoadBalancer) => [l.name, aws.loadBalancerDnsName(l), ...l.interfaces.flatMap((n) => [n.id, n.privateIp, n.publicIp ?? ""])]),
    ...resources("targetgroups", "Target group", t.targetGroups, (g: aws.TargetGroup) => [g.name]),
    ...resources("distributions", "Distribution", t.distributions, (d: aws.Distribution) => [d.domainName, d.comment ?? "", ...d.origins.flatMap((o) => [o.id, o.domainName])]),
    ...resources("firewalls", "Firewall", t.networkFirewalls, (f: aws.NetworkFirewall) => [f.name, ...f.interfaces.flatMap((n) => [n.endpointId, n.id, n.privateIp])]),
    ...resources("firewallpolicies", "Firewall policy", t.firewallPolicies, (p: aws.FirewallPolicy) => [p.name]),
    ...resources("rulegroups", "Rule group", t.firewallRuleGroups, (g: aws.FirewallRuleGroup) => [g.name]),
    ...resources("webacls", "Web ACL", t.webAcls, (a: aws.WebAcl) => [a.name, ...a.rules.map((r) => r.name)]),
    ...resources("ipsets", "IP set", t.ipSets, (s: aws.IpSet) => [s.name, ...s.addresses]),
    ...resources("securitygroups", "Security group", t.securityGroups, (g: aws.SecurityGroup) => [g.name, g.description]),
    ...resources("networkacls", "Network ACL", t.networkAcls),
    ...resources("prefixlists", "Prefix list", t.prefixLists, (p: aws.PrefixList) => [p.name, ...p.entries.map((e) => e.cidr)]),
    ...resources("dhcpoptions", "DHCP option set", t.dhcpOptions, (d: aws.DhcpOptions) => [d.domainName ?? "", ...d.domainNameServers]),
    ...resources("resolverendpoints", "Resolver endpoint", t.resolverEndpoints, (e: aws.ResolverEndpoint) => [e.name ?? "", ...e.interfaces.flatMap((n) => [n.id, n.privateIp])]),
    ...resources("resolverrules", "Resolver rule", t.resolverRules, (r: aws.ResolverRule) => [r.name ?? "", r.domain, ...r.targets.map((x) => x.ip)]),
    ...resources("stacks", "Stack", t.stacks, (s: aws.CfnStack) => [s.name, s.description ?? ""]),
    ...resources("repositories", "Repository", t.repositories, (r: aws.Repository) => [r.name, r.description ?? "", ...r.files.map((f) => f.path)]),
    ...resources("pipelines", "Pipeline", t.pipelines, (p: aws.Pipeline) => [p.name]),
    ...resources("iamusers", "IAM user", t.iamUsers, (u: aws.IamUser) => [u.name]),
    ...resources("iamroles", "IAM role", t.iamRoles, (r: aws.IamRole) => [r.name, r.description ?? ""]),
    ...resources("iampolicies", "IAM policy", t.iamPolicies, (p: aws.IamPolicy) => [p.name, p.description ?? ""]),
    ...(t.organization?.accounts ?? []).filter((a) => [a.name, a.id, a.email].some((x) => x.toLowerCase().includes(find))).map((a) => ({ to: awsHref("accounts", a.id), name: aws.accountLabel(t, a.id), type: "AWS account" })),
    ...(t.organization?.units ?? []).filter((u) => [u.name, u.id].some((x) => x.toLowerCase().includes(find))).map((u) => ({ to: awsHref("accounts", u.id), name: `${u.name} (${u.id})`, type: "Organizational unit" })),
    ...(t.organization?.policies ?? []).filter((p) => [p.name, p.id, p.description ?? ""].some((x) => x.toLowerCase().includes(find))).map((p) => ({ to: awsHref("scps", p.id), name: `${p.name} (${p.id})`, type: "Service control policy" })),
    ...resources("hostedzones", "Hosted zone", t.hostedZones, (z: aws.HostedZone) => [z.name, z.comment ?? "", ...z.records.flatMap((r) => [r.name, ...r.values])]),
  ];
}
