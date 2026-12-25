// Which API actions each edit takes. Every engine action that changes something in AWS is here, with the exact calls it needs.
import { describe, expect, it } from "vitest";
import { aws } from "../../src";

type T = aws.AwsTopology;
const ALL = "0.0.0.0/0";
const E = "ec2:", L = "elasticloadbalancing:", R = "route53resolver:", D = "directconnect:", N = "network-firewall:";

/** A network that grows step by step. `go` does one edit and checks its actions; `run` does one without checking. */
function network(start: T = aws.emptyTopology()) {
  let t = start;
  const apply = (f: (t: T) => aws.Result) => { const r = f(t); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); const before = t; t = r.topology; return { id: r.id!, before, apiAction: r.apiAction }; };
  return {
    get t() { return t; },
    run: (f: (t: T) => aws.Result) => apply(f).id,
    go(actions: string, f: (t: T) => aws.Result) {
      const { id, before, apiAction } = apply(f);
      expect(aws.requiredActions(before, t, apiAction).map((a) => a.action).join(" "), f.toString()).toBe(actions);
      return id;
    },
    /** The ARNs of the first action. */
    arns(f: (t: T) => aws.Result) { const { before, apiAction } = apply(f); return aws.requiredActions(before, t, apiAction)[0].resources.map((r) => r.arn.replace("arn:aws:ec2:eu-west-2:123456789012:", "")); },
  };
}
const NOTHING = "";

describe("the API actions an edit takes", () => {
  it("VPCs, subnets and route tables", () => {
    const n = network();
    const vpc = n.go(`${E}CreateVpc ${E}CreateTags`, (t) => aws.createVpc(t, { name: "app", cidr: "10.0.0.0/16" }));
    n.go(`${E}CreateVpc`, (t) => aws.createVpc(t, { cidr: "10.9.0.0/16" }));
    n.go(`${E}AssociateVpcCidrBlock`, (t) => aws.associateVpcCidr(t, vpc, "10.1.0.0/16"));
    n.go(`${E}DisassociateVpcCidrBlock`, (t) => aws.disassociateVpcCidr(t, vpc, "10.1.0.0/16"));
    n.go(`${E}ModifyVpcAttribute`, (t) => aws.modifyVpcAttribute(t, vpc, "enableDnsHostnames", true));
    n.go(NOTHING, (t) => aws.editVpcSettings(t, vpc, { dnsSupport: true, dnsHostnames: true }));
    const set = n.go(`${E}CreateDhcpOptions`, (t) => aws.createDhcpOptions(t, { domainNameServers: ["10.0.0.9"] }));
    n.go(`${E}ModifyVpcAttribute ${E}AssociateDhcpOptions`, (t) => aws.editVpcSettings(t, vpc, { dnsSupport: true, dnsHostnames: false, dhcpOptionsId: set }));
    n.go(`${E}AssociateDhcpOptions`, (t) => aws.associateDhcpOptions(t, vpc, undefined));
    n.go(`${E}DeleteDhcpOptions`, (t) => aws.deleteDhcpOptions(t, set));

    const subnet = n.go(`${E}CreateSubnet`, (t) => aws.createSubnet(t, { vpcId: vpc, cidr: "10.0.1.0/24" }));
    n.go(`${E}ModifySubnetAttribute`, (t) => aws.setAutoAssignPublicIp(t, subnet, true));
    const table = n.go(`${E}CreateRouteTable`, (t) => aws.createRouteTable(t, { vpcId: vpc })), other = n.run((t) => aws.createRouteTable(t, { vpcId: vpc }));
    n.go(`${E}AssociateRouteTable`, (t) => aws.associateRouteTable(t, subnet, table));
    n.go(`${E}ReplaceRouteTableAssociation`, (t) => aws.associateRouteTable(t, subnet, other));
    n.go(`${E}DisassociateRouteTable`, (t) => aws.associateRouteTable(t, subnet, undefined));
    n.go(`${E}ReplaceRouteTableAssociation`, (t) => aws.setMainRouteTable(t, table));
    n.go(`${E}DeleteRouteTable`, (t) => aws.deleteRouteTable(t, other));

    const igw = n.go(`${E}CreateInternetGateway`, (t) => aws.createInternetGateway(t, {})), igw2 = n.run((t) => aws.createInternetGateway(t, {}));
    n.go(`${E}AttachInternetGateway`, (t) => aws.attachInternetGateway(t, igw, vpc));
    n.go(`${E}CreateRoute`, (t) => aws.createRoute(t, table, { destination: ALL, gatewayId: igw }));
    const ip = n.go(`${E}AllocateAddress`, (t) => aws.allocateAddress(t));
    const nat = n.go(`${E}CreateNatGateway`, (t) => aws.createNatGateway(t, { subnetId: subnet, allocationId: ip }));
    n.go(`${E}ReplaceRoute`, (t) => aws.replaceRoute(t, table, ALL, { natGatewayId: nat }));
    n.go(`${E}DeleteRoute`, (t) => aws.deleteRoute(t, table, ALL));
    n.go(`${E}DeleteNatGateway`, (t) => aws.deleteNatGateway(t, nat));
    n.go(`${E}ReleaseAddress`, (t) => aws.releaseAddress(t, ip));
    const edge = n.run((t) => aws.createRouteTable(t, { vpcId: vpc }));
    n.go(`${E}AssociateRouteTable`, (t) => aws.associateGatewayRouteTable(t, igw, edge));
    // The edge association goes with the attachment.
    n.go(`${E}DetachInternetGateway`, (t) => aws.detachInternetGateway(t, igw));
    n.go(`${E}DeleteInternetGateway`, (t) => aws.deleteInternetGateway(t, igw2));

    n.go(`${E}DeleteSubnet`, (t) => aws.deleteSubnet(t, subnet));
    n.go(`${E}CreateTags`, (t) => aws.setTags(t, vpc, [{ key: "Name", value: "shop" }]));
    n.go(`${E}CreateTags ${E}DeleteTags`, (t) => aws.setTags(t, vpc, [{ key: "team", value: "net" }]));
    n.go(`${E}DeleteTags`, (t) => aws.setTags(t, vpc, []));
  });

  it("deleting a VPC with what's in it: the console's calls for the rest, not for what came with the VPC", () => {
    const n = network();
    const bare = n.run((t) => aws.createVpc(t, { cidr: "10.0.0.0/16" }));
    n.go(`${E}DeleteVpc`, (t) => aws.deleteVpc(t, bare));
    const vpc = n.run((t) => aws.createVpc(t, { cidr: "10.0.0.0/16" }));
    n.run((t) => aws.createSubnet(t, { vpcId: vpc, cidr: "10.0.1.0/24" }));
    n.run((t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "web", description: "Web" }));
    const igw = n.run((t) => aws.createInternetGateway(t, {}));
    n.run((t) => aws.attachInternetGateway(t, igw, vpc));
    n.go(`${E}DeleteVpc ${E}DeleteSubnet ${E}DetachInternetGateway ${E}DeleteInternetGateway ${E}DeleteSecurityGroup`, (t) => aws.deleteVpc(t, vpc));
  });

  it("security", () => {
    const n = network();
    const vpc = n.run((t) => aws.createVpc(t, { cidr: "10.0.0.0/16" })), subnet = n.run((t) => aws.createSubnet(t, { vpcId: vpc, cidr: "10.0.1.0/24" }));
    const g = n.go(`${E}CreateSecurityGroup`, (t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "web", description: "Web" }));
    const group = () => n.t.securityGroups.find((x) => x.id === g)!;
    n.go(`${E}AuthorizeSecurityGroupIngress`, (t) => aws.addSecurityGroupRule(t, g, "inbound", { protocol: "tcp", from: 443, to: 443, peer: { cidr: ALL } }));
    n.go(`${E}ModifySecurityGroupRules`, (t) => aws.modifySecurityGroupRule(t, g, "inbound", group().inbound[0].id, { protocol: "tcp", from: 80, to: 80, peer: { cidr: ALL } }));
    n.go(`${E}RevokeSecurityGroupIngress`, (t) => aws.deleteSecurityGroupRule(t, g, "inbound", group().inbound[0].id));
    n.go(`${E}RevokeSecurityGroupEgress`, (t) => aws.deleteSecurityGroupRule(t, g, "outbound", group().outbound[0].id));
    n.go(`${E}AuthorizeSecurityGroupEgress`, (t) => aws.addSecurityGroupRule(t, g, "outbound", { protocol: "-1", peer: { cidr: ALL } }));
    n.go(`${E}DeleteSecurityGroup`, (t) => aws.deleteSecurityGroup(t, g));
    const acl = n.go(`${E}CreateNetworkAcl`, (t) => aws.createNetworkAcl(t, { vpcId: vpc }));
    const entry = (number: number, action: "allow" | "deny" = "allow") => ({ number, protocol: "-1", cidr: ALL, action });
    n.go(`${E}CreateNetworkAclEntry`, (t) => aws.addNetworkAclEntry(t, acl, "inbound", entry(100)));
    n.go(`${E}ReplaceNetworkAclEntry`, (t) => aws.editNetworkAclEntry(t, acl, "inbound", 100, entry(100, "deny")));
    n.go(`${E}DeleteNetworkAclEntry ${E}CreateNetworkAclEntry`, (t) => aws.editNetworkAclEntry(t, acl, "inbound", 100, entry(110)));
    n.go(`${E}DeleteNetworkAclEntry`, (t) => aws.deleteNetworkAclEntry(t, acl, "inbound", 110));
    n.go(`${E}ReplaceNetworkAclAssociation`, (t) => aws.associateNetworkAcl(t, subnet, acl));
    n.go(`${E}ReplaceNetworkAclAssociation`, (t) => aws.associateNetworkAcl(t, subnet, n.t.vpcs[0].defaultNetworkAclId));
    n.go(`${E}DeleteNetworkAcl`, (t) => aws.deleteNetworkAcl(t, acl));
    const list = n.go(`${E}CreateManagedPrefixList`, (t) => aws.createPrefixList(t, { name: "offices", maxEntries: 5 }));
    n.go(`${E}ModifyManagedPrefixList`, (t) => aws.setPrefixListEntries(t, list, [{ cidr: "198.51.100.0/24" }]));
    n.go(`${E}ModifyManagedPrefixList`, (t) => aws.resizePrefixList(t, list, 6));
    n.go(`${E}DeleteManagedPrefixList`, (t) => aws.deletePrefixList(t, list));
  });

  it("instances, addresses and load balancers", () => {
    const n = network();
    const vpc = n.run((t) => aws.createVpc(t, { cidr: "10.0.0.0/16" }));
    const igw = n.run((t) => aws.createInternetGateway(t, {}));
    n.run((t) => aws.attachInternetGateway(t, igw, vpc));
    const [a, b, c] = ["a", "b", "c"].map((z, i) => n.run((t) => aws.createSubnet(t, { vpcId: vpc, cidr: `10.0.${i}.0/24`, az: `eu-west-2${z}` })));
    const g = n.run((t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "web", description: "Web" })), dflt = n.t.securityGroups[0].id;
    const i = n.go(`${E}RunInstances ${E}CreateTags`, (t) => aws.runInstance(t, { name: "web-1", subnetId: a, os: "Ubuntu", securityGroupIds: [dflt], associatePublicIp: true }));
    n.go(`${E}ModifyNetworkInterfaceAttribute`, (t) => aws.setInstanceSecurityGroups(t, i, [g]));
    n.go(`${E}StopInstances`, (t) => aws.stopInstance(t, i));
    n.go(`${E}StartInstances`, (t) => aws.startInstance(t, i));
    n.go(NOTHING, (t) => aws.setListening(t, i, [{ protocol: "tcp", port: 80 }]));
    n.go(NOTHING, (t) => aws.setWebPaths(t, i, [{ path: "/", status: 200 }]));
    n.go(NOTHING, (t) => aws.setDnsServer(t, i, { domain: "corp.example", records: [] }));
    const ip = n.run((t) => aws.allocateAddress(t));
    n.go(`${E}AssociateAddress`, (t) => aws.associateAddress(t, ip, i));
    n.go(`${E}DisassociateAddress`, (t) => aws.disassociateAddress(t, ip));

    const tg = n.go(`${L}CreateTargetGroup`, (t) => aws.createTargetGroup(t, { name: "web", vpcId: vpc, port: 80 })), tg2 = n.run((t) => aws.createTargetGroup(t, { name: "admin", vpcId: vpc, port: 80 }));
    n.go(`${L}RegisterTargets`, (t) => aws.registerTargets(t, tg, [{ id: i }]));
    n.go(`${L}ModifyTargetGroup`, (t) => aws.setHealthCheck(t, tg, { ...n.t.targetGroups[0].healthCheck, path: "/health" }));
    n.go(`${L}ModifyTargetGroupAttributes`, (t) => aws.setTargetGroupAttributes(t, tg, { crossZone: false }));
    const lb = n.go(`${L}CreateLoadBalancer ${L}CreateListener`, (t) => aws.createLoadBalancer(t, { name: "shop", vpcId: vpc, subnetIds: [a, b], securityGroupIds: [g], listener: { port: 80, targetGroupId: tg } }));
    n.go(`${L}SetSubnets`, (t) => aws.setLoadBalancerSubnets(t, lb, [a, b, c]));
    n.go(`${L}SetSecurityGroups`, (t) => aws.setLoadBalancerSecurityGroups(t, lb, [dflt]));
    const listener = n.go(`${L}CreateListener`, (t) => aws.createListener(t, lb, { port: 8080, action: { type: "forward", targetGroupId: tg } }));
    n.go(`${L}ModifyListener`, (t) => aws.setDefaultAction(t, lb, listener, { type: "fixed-response", statusCode: "404", contentType: "text/plain", messageBody: "" }));
    const rule = { priority: 10, hosts: [], paths: ["/admin/*"], action: { type: "forward" as const, targetGroupId: tg2 } };
    n.go(`${L}CreateRule`, (t) => aws.saveListenerRule(t, lb, listener, rule));
    const ruleId = n.t.loadBalancers[0].listeners.find((x) => x.id === listener)!.rules[0].id;
    n.go(`${L}SetRulePriorities`, (t) => aws.saveListenerRule(t, lb, listener, { ...rule, priority: 20 }, ruleId));
    n.go(`${L}ModifyRule`, (t) => aws.saveListenerRule(t, lb, listener, { ...rule, priority: 20, paths: ["/a"] }, ruleId));
    n.go(`${L}DeleteRule`, (t) => aws.deleteListenerRule(t, lb, listener, ruleId));
    n.go(`${L}DeleteListener`, (t) => aws.deleteListener(t, lb, listener));
    n.go(`${L}AddTags`, (t) => aws.setTags(t, lb, [{ key: "team", value: "web" }]));
    n.go(`${L}RemoveTags`, (t) => aws.setTags(t, lb, []));

    const set = n.go("wafv2:CreateIPSet", (t) => aws.createIpSet(t, { name: "bad", addresses: ["192.0.2.0/24"] }));
    n.go("wafv2:UpdateIPSet", (t) => aws.setIpSetAddresses(t, set, ["192.0.2.0/25"]));
    const acl = n.go(`wafv2:CreateWebACL wafv2:AssociateWebACL ${L}SetWebACL`, (t) => aws.createWebAcl(t, { name: "shop", defaultAction: "allow", loadBalancerIds: [lb] }));
    n.go("wafv2:UpdateWebACL", (t) => aws.setWebAclDefaultAction(t, acl, "block"));
    n.go("wafv2:UpdateWebACL", (t) => aws.saveWebAclRule(t, acl, { type: "own", name: "bad", priority: 1, action: "block", statements: [{ type: "ip-set", ipSetId: set }] }));
    n.go(`${L}SetWebACL`, (t) => aws.disassociateWebAcl(t, lb));
    n.go("wafv2:DeleteWebACL", (t) => aws.deleteWebAcl(t, acl));
    n.go("wafv2:DeleteIPSet", (t) => aws.deleteIpSet(t, set));

    const origin = aws.loadBalancerOrigin(n.t.loadBalancers[0]);
    const site = n.go("cloudfront:CreateDistribution", (t) => aws.createDistribution(t, { origin }));
    n.go("cloudfront:UpdateDistribution", (t) => aws.setDistributionEnabled(t, site, false));
    const edge = n.run((t) => aws.createWebAcl(t, { name: "edge", defaultAction: "allow", scope: "cloudfront" }));
    n.go("cloudfront:UpdateDistribution", (t) => aws.setDistributionWebAcl(t, site, edge));
    n.go("cloudfront:TagResource", (t) => aws.setTags(t, site, [{ key: "team", value: "web" }]));
    n.go("cloudfront:DeleteDistribution", (t) => aws.deleteDistribution(t, site));
    n.go(`${L}DeleteLoadBalancer`, (t) => aws.deleteLoadBalancer(t, lb));
    n.go(`${L}DeregisterTargets`, (t) => aws.deregisterTarget(t, tg, { id: i, port: 80 }));
    n.go(`${L}DeleteTargetGroup`, (t) => aws.deleteTargetGroup(t, tg));
    n.run((t) => aws.associateAddress(t, ip, i));
    // Its address comes off by itself.
    n.go(`${E}TerminateInstances`, (t) => aws.terminateInstance(t, i));
  });

  it("peering and transit gateways", () => {
    const n = network();
    const [a, b] = ["10.0", "10.1"].map((p) => n.run((t) => aws.createVpc(t, { cidr: `${p}.0.0/16` })));
    const [sa, sb, sb2] = [[a, "10.0.1.0/24", "a"], [b, "10.1.1.0/24", "a"], [b, "10.1.2.0/24", "b"]].map(([vpcId, cidr, z]) => n.run((t) => aws.createSubnet(t, { vpcId, cidr, az: `eu-west-2${z}` })));
    const ask = () => n.go(`${E}CreateVpcPeeringConnection`, (t) => aws.createPeeringConnection(t, { vpcId: a, peerVpcId: b }));
    let p = ask();
    n.go(`${E}RejectVpcPeeringConnection`, (t) => aws.rejectPeeringConnection(t, p));
    p = ask();
    n.go(`${E}DeleteVpcPeeringConnection`, (t) => aws.deletePeeringConnection(t, p));
    p = ask();
    n.go(`${E}AcceptVpcPeeringConnection`, (t) => aws.acceptPeeringConnection(t, p));
    for (const v of [a, b]) n.run((t) => aws.modifyVpcAttribute(t, v, "enableDnsHostnames", true));
    n.go(`${E}ModifyVpcPeeringConnectionOptions`, (t) => aws.setPeeringDnsResolution(t, p, { requester: true, accepter: false }));

    const hub = n.go(`${E}CreateTransitGateway`, (t) => aws.createTransitGateway(t, {}));
    const main = n.t.transitGatewayRouteTables[0].id;
    const at = n.go(`${E}CreateTransitGatewayVpcAttachment`, (t) => aws.createVpcAttachment(t, { transitGatewayId: hub, vpcId: a, subnetIds: [sa] }));
    const at2 = n.run((t) => aws.createVpcAttachment(t, { transitGatewayId: hub, vpcId: b, subnetIds: [sb] }));
    n.go(`${E}ModifyTransitGatewayVpcAttachment`, (t) => aws.modifyVpcAttachment(t, at2, { subnetIds: [sb, sb2] }));
    n.go(`${E}ModifyTransitGatewayVpcAttachment`, (t) => aws.modifyVpcAttachment(t, at, { applianceMode: true }));
    const table = n.go(`${E}CreateTransitGatewayRouteTable`, (t) => aws.createTgwRouteTable(t, { transitGatewayId: hub }));
    n.go(`${E}EnableTransitGatewayRouteTablePropagation`, (t) => aws.setTgwPropagation(t, table, at, true));
    n.go(`${E}DisableTransitGatewayRouteTablePropagation`, (t) => aws.setTgwPropagation(t, table, at, false));
    n.go(`${E}CreateTransitGatewayRoute`, (t) => aws.createTgwRoute(t, main, { destination: ALL, attachmentId: at }));
    n.go(`${E}DisassociateTransitGatewayRouteTable`, (t) => aws.disassociateTgwRouteTable(t, main, at2));
    n.go(`${E}AssociateTransitGatewayRouteTable`, (t) => aws.associateTgwRouteTable(t, table, at2));
    // Its propagation and association go with it, and the route to it turns into a blackhole.
    n.go(`${E}DeleteTransitGatewayVpcAttachment`, (t) => aws.deleteVpcAttachment(t, at));
    n.go(`${E}DeleteTransitGatewayRoute`, (t) => aws.deleteTgwRoute(t, main, ALL));
    n.go(`${E}DeleteTransitGatewayVpcAttachment`, (t) => aws.deleteVpcAttachment(t, at2));
    n.go(`${E}DeleteTransitGatewayRouteTable`, (t) => aws.deleteTgwRouteTable(t, table));
    n.go(`${E}DeleteTransitGateway`, (t) => aws.deleteTransitGateway(t, hub));
  });

  it("VPN and Direct Connect", () => {
    const n = network();
    const vpc = n.run((t) => aws.createVpc(t, { cidr: "10.0.0.0/16" })), main = n.t.vpcs[0].mainRouteTableId;
    const cgw = n.go(`${E}CreateCustomerGateway`, (t) => aws.createCustomerGateway(t, { ipAddress: "203.0.113.10", siteCidrs: ["192.168.0.0/16"] }));
    n.go(NOTHING, (t) => aws.setSiteCidrs(t, cgw, ["192.168.0.0/16", "172.20.0.0/16"]));
    n.go(NOTHING, (t) => aws.addSiteHost(t, cgw, { name: "pc", ip: "192.168.1.10" }));
    const vgw = n.go(`${E}CreateVpnGateway`, (t) => aws.createVpnGateway(t, {}));
    n.go(`${E}AttachVpnGateway`, (t) => aws.attachVpnGateway(t, vgw, vpc));
    n.go(`${E}EnableVgwRoutePropagation`, (t) => aws.setVgwRoutePropagation(t, main, vgw, true));
    const vpn = n.go(`${E}CreateVpnConnection ${E}CreateVpnConnectionRoute`, (t) => aws.createVpnConnection(t, { customerGatewayId: cgw, vpnGatewayId: vgw, staticRoutesOnly: true, staticRoutes: ["192.168.0.0/16"] }));
    n.go(`${E}CreateVpnConnectionRoute ${E}DeleteVpnConnectionRoute`, (t) => aws.setVpnStaticRoutes(t, vpn, ["172.20.0.0/16"]));
    n.go(NOTHING, (t) => aws.setTunnels(t, vpn, [true, true]));
    n.go(NOTHING, (t) => aws.setDeviceRoutes(t, vpn, ["10.0.0.0/16"]));

    const line = n.go(`${D}CreateConnection`, (t) => aws.createDxConnection(t, { name: "line", bandwidth: "1Gbps" }));
    n.go(NOTHING, (t) => aws.setDxLink(t, line, true));
    const dxgw = n.go(`${D}CreateDirectConnectGateway`, (t) => aws.createDxGateway(t, { name: "dx" })), hubs = n.run((t) => aws.createDxGateway(t, { name: "dx-hub", amazonSideAsn: 64600 }));
    const vif = n.go(`${D}CreatePrivateVirtualInterface`, (t) => aws.createPrivateVif(t, { name: "vif", connectionId: line, vlan: 101, bgpAsn: 65000, customerGatewayId: cgw, dxGatewayId: dxgw }));
    n.go(NOTHING, (t) => aws.setVifBgp(t, vif, true));
    n.go(`${D}CreateTransitVirtualInterface`, (t) => aws.createTransitVif(t, { name: "tvif", connectionId: line, vlan: 102, bgpAsn: 65000, customerGatewayId: cgw, dxGatewayId: hubs }));
    n.go(`${D}CreateDirectConnectGatewayAssociation`, (t) => aws.associateDxGateway(t, dxgw, vgw, ["10.0.0.0/16"]));
    n.go(`${D}UpdateDirectConnectGatewayAssociation`, (t) => aws.setAllowedPrefixes(t, dxgw, vgw, ["10.0.0.0/8"]));
    n.go(`${D}DeleteDirectConnectGatewayAssociation`, (t) => aws.disassociateDxGateway(t, dxgw, vgw));
    n.run((t) => aws.associateDxGateway(t, dxgw, vgw, ["10.0.0.0/16"]));
    // Propagation and the Direct Connect association end by themselves.
    n.go(`${E}DetachVpnGateway`, (t) => aws.detachVpnGateway(t, vgw));
    n.go(`${E}DeleteVpnConnection`, (t) => aws.deleteVpnConnection(t, vpn));
    n.go(`${E}DeleteVpnGateway`, (t) => aws.deleteVpnGateway(t, vgw));

    const hub = n.run((t) => aws.createTransitGateway(t, {}));
    n.go(`${D}CreateDirectConnectGatewayAssociation`, (t) => aws.associateDxGateway(t, hubs, hub, ["10.0.0.0/16"]));
    n.go(`${D}UpdateDirectConnectGatewayAssociation`, (t) => aws.setAllowedPrefixes(t, hubs, hub, ["10.0.0.0/8"]));
    n.go(`${D}DeleteDirectConnectGatewayAssociation`, (t) => aws.disassociateDxGateway(t, hubs, hub));
    const over = n.go(`${E}CreateVpnConnection`, (t) => aws.createVpnConnection(t, { customerGatewayId: cgw, transitGatewayId: hub, staticRoutesOnly: true }));
    n.go(`${E}DisassociateTransitGatewayRouteTable`, (t) => aws.disassociateTgwRouteTable(t, n.t.transitGatewayRouteTables[0].id, n.t.transitGatewayVpnAttachments[0].id));
    n.go(`${E}DeleteVpnConnection`, (t) => aws.deleteVpnConnection(t, over));
    n.go(`${D}DeleteVirtualInterface`, (t) => aws.deleteVif(t, vif));
    n.go(`${D}DeleteVirtualInterface`, (t) => aws.deleteVif(t, n.t.virtualInterfaces[0].id));
    n.go(`${D}DeleteDirectConnectGateway`, (t) => aws.deleteDxGateway(t, dxgw));
    n.go(`${E}DeleteCustomerGateway`, (t) => aws.deleteCustomerGateway(t, cgw));
    n.run((t) => aws.setDxLink(t, line, false));
    n.go(`${D}DeleteConnection`, (t) => aws.deleteDxConnection(t, line));
  });

  it("endpoints, buckets, DNS and Network Firewall", () => {
    const n = network();
    const [vpc, vpc2] = ["10.0", "10.1"].map((p) => n.run((t) => aws.createVpc(t, { cidr: `${p}.0.0/16` })));
    for (const v of [vpc, vpc2]) n.run((t) => aws.modifyVpcAttribute(t, v, "enableDnsHostnames", true));
    const [a, b] = ["a", "b"].map((z, i) => n.run((t) => aws.createSubnet(t, { vpcId: vpc, cidr: `10.0.${i}.0/24`, az: `eu-west-2${z}` })));
    const main = n.t.vpcs[0].mainRouteTableId, dflt = n.t.securityGroups[0].id;
    const gw = n.go(`${E}CreateVpcEndpoint`, (t) => aws.createVpcEndpoint(t, { vpcId: vpc, service: "s3", routeTableIds: [main] }));
    n.go(`${E}ModifyVpcEndpoint`, (t) => aws.setEndpointRouteTables(t, gw, []));
    n.go(`${E}ModifyVpcEndpoint`, (t) => aws.setEndpointPolicy(t, gw, { effect: "Allow", buckets: ["shop-data"] }));
    const vpce = n.go(`${E}CreateVpcEndpoint`, (t) => aws.createInterfaceEndpoint(t, { vpcId: vpc, service: "sqs", subnetIds: [a] }));
    n.go(`${E}ModifyVpcEndpoint`, (t) => aws.setEndpointSubnets(t, vpce, [a, b]));
    n.go(`${E}DeleteVpcEndpoints`, (t) => aws.deleteVpcEndpoint(t, vpce));

    n.go("s3:CreateBucket", (t) => aws.createBucket(t, { name: "shop-data" }));
    n.go("s3:PutObject s3:PutObject", (t) => aws.setBucketObjects(t, "shop-data", ["a.txt", "b.txt"]));
    n.go("s3:DeleteObject s3:DeleteObject", (t) => aws.setBucketObjects(t, "shop-data", []));
    n.go("s3:PutBucketPolicy", (t) => aws.setBucketReader(t, "shop-data", "E1", true));
    n.go("s3:DeleteBucketPolicy", (t) => aws.setBucketReader(t, "shop-data", "E1", false));
    n.go("s3:PutBucketTagging", (t) => aws.setTags(t, "shop-data", [{ key: "team", value: "web" }]));
    n.go("s3:PutBucketTagging", (t) => aws.setTags(t, "shop-data", [{ key: "owner", value: "web" }]));
    n.go("s3:DeleteBucket", (t) => aws.deleteBucket(t, "shop-data"));

    const zone = n.go("route53:CreateHostedZone", (t) => aws.createHostedZone(t, { name: "corp.example", vpcId: vpc }));
    n.go("route53:AssociateVPCWithHostedZone", (t) => aws.associateVpcWithZone(t, zone, vpc2));
    n.go("route53:DisassociateVPCFromHostedZone", (t) => aws.disassociateVpcFromZone(t, zone, vpc2));
    n.go("route53:ChangeResourceRecordSets", (t) => aws.saveRecord(t, zone, { name: "db.corp.example", type: "A", ttl: 300, values: ["10.0.0.9"] }));
    n.go("route53:ChangeTagsForResource", (t) => aws.setTags(t, zone, [{ key: "team", value: "net" }]));
    n.go("route53:ChangeResourceRecordSets", (t) => aws.deleteRecord(t, zone, "db.corp.example", "A"));
    n.go("route53:DeleteHostedZone", (t) => aws.deleteHostedZone(t, zone));

    const out = n.go(`${R}CreateResolverEndpoint`, (t) => aws.createResolverEndpoint(t, { direction: "OUTBOUND", vpcId: vpc, securityGroupIds: [dflt], addresses: [{ subnetId: a }, { subnetId: b }] }));
    n.go(`${R}UpdateResolverEndpoint`, (t) => aws.updateResolverEndpoint(t, out, { name: "out" }));
    n.go(`${R}AssociateResolverEndpointIpAddress`, (t) => aws.updateResolverEndpoint(t, out, { add: [{ subnetId: a }] }));
    n.go(`${R}DisassociateResolverEndpointIpAddress`, (t) => aws.updateResolverEndpoint(t, out, { removeInterfaceIds: [n.t.resolverEndpoints[0].interfaces[2].id] }));
    const rule = n.go(`${R}CreateResolverRule`, (t) => aws.createResolverRule(t, { domain: "corp.example", type: "FORWARD", resolverEndpointId: out, targets: [{ ip: "10.0.0.53", port: 53 }] }));
    n.go(`${R}UpdateResolverRule`, (t) => aws.updateResolverRule(t, rule, { targets: [{ ip: "10.0.0.54", port: 53 }] }));
    n.go(`${R}AssociateResolverRule`, (t) => aws.associateResolverRule(t, rule, vpc));
    n.go(`${R}DisassociateResolverRule`, (t) => aws.disassociateResolverRule(t, rule, vpc));
    n.go(`${R}DeleteResolverRule`, (t) => aws.deleteResolverRule(t, rule));
    n.go(`${R}DeleteResolverEndpoint`, (t) => aws.deleteResolverEndpoint(t, out));

    const group = n.go(`${N}CreateRuleGroup`, (t) => aws.createFirewallRuleGroup(t, { name: "web", type: "STATELESS", capacity: 100 }));
    n.go(`${N}UpdateRuleGroup`, (t) => aws.saveStatelessRule(t, group, { priority: 1, protocols: [], sources: [], destinations: [], sourcePorts: [], destinationPorts: [], action: "pass" }));
    const policy = n.go(`${N}CreateFirewallPolicy`, (t) => aws.createFirewallPolicy(t, { name: "main", ruleOrder: "STRICT_ORDER", statelessDefaultAction: "forward" })), policy2 = n.run((t) => aws.createFirewallPolicy(t, { name: "other", ruleOrder: "STRICT_ORDER", statelessDefaultAction: "forward" }));
    n.go(`${N}UpdateFirewallPolicy`, (t) => aws.addRuleGroupToPolicy(t, policy, group, 1));
    const fw = n.go(`${N}CreateFirewall`, (t) => aws.createFirewall(t, { name: "edge", vpcId: vpc, subnetIds: [a], policyId: policy, deleteProtection: false, subnetChangeProtection: false, policyChangeProtection: false }));
    n.go(`${N}AssociateSubnets`, (t) => aws.setFirewallSubnets(t, fw, [a, b]));
    n.go(`${N}DisassociateSubnets`, (t) => aws.setFirewallSubnets(t, fw, [a]));
    n.go(`${N}AssociateFirewallPolicy`, (t) => aws.associateFirewallPolicy(t, fw, policy2));
    n.go(`${N}UpdateFirewallDeleteProtection`, (t) => aws.setFirewallProtection(t, fw, { deleteProtection: true }));
    n.go(`${N}UpdateSubnetChangeProtection`, (t) => aws.setFirewallProtection(t, fw, { subnetChangeProtection: true }));
    n.go(`${N}UpdateFirewallPolicyChangeProtection`, (t) => aws.setFirewallProtection(t, fw, { policyChangeProtection: true }));
    n.run((t) => aws.setFirewallProtection(t, fw, { deleteProtection: false }));
    n.go(`${N}DeleteFirewall`, (t) => aws.deleteFirewall(t, fw));
    n.go(`${N}DeleteFirewallPolicy`, (t) => aws.deleteFirewallPolicy(t, policy));
    n.go(`${N}DeleteRuleGroup`, (t) => aws.deleteFirewallRuleGroup(t, group));
  });

  it("IAM", () => {
    const n = network();
    const vpcs = "arn:aws:iam::aws:policy/AmazonVPCFullAccess", document = '{"Version":"2012-10-17","Statement":{"Effect":"Allow","Action":"*","Resource":"*"}}';
    const u = n.go("iam:CreateUser iam:AttachUserPolicy", (t) => aws.createUser(t, { name: "sam", policyArns: [vpcs] }));
    n.go("iam:TagUser", (t) => aws.setTags(t, u, [{ key: "team", value: "net" }]));
    n.go("iam:UntagUser", (t) => aws.setTags(t, u, []));
    const p = n.go("iam:CreatePolicy", (t) => aws.createPolicy(t, { name: "all", document }));
    n.go("iam:AttachUserPolicy", (t) => aws.attachUserPolicy(t, u, aws.policyArn("all")));
    n.go("iam:DetachUserPolicy", (t) => aws.detachUserPolicy(t, u, aws.policyArn("all")));
    for (let i = 2; i <= 5; i++) n.go("iam:CreatePolicyVersion", (t) => aws.editPolicy(t, p, document));
    n.go("iam:DeletePolicyVersion iam:CreatePolicyVersion", (t) => aws.editPolicy(t, p, document));
    n.go("iam:SetDefaultPolicyVersion", (t) => aws.setDefaultPolicyVersion(t, p, 3));
    n.go(NOTHING, (t) => aws.signIn(t, u));
    const account = aws.accountTrustPolicy();
    const r = n.go("iam:CreateRole iam:AttachRolePolicy", (t) => aws.createRole(t, { name: "admin", trustPolicy: account, policyArns: [vpcs] }));
    n.go("iam:TagRole", (t) => aws.setTags(t, r, [{ key: "team", value: "net" }]));
    n.go("iam:UntagRole", (t) => aws.setTags(t, r, []));
    n.go("iam:AttachRolePolicy", (t) => aws.attachRolePolicy(t, r, "arn:aws:iam::aws:policy/AdministratorAccess"));
    n.go("iam:DetachRolePolicy", (t) => aws.detachRolePolicy(t, r, "arn:aws:iam::aws:policy/AdministratorAccess"));
    n.go("iam:UpdateAssumeRolePolicy", (t) => aws.updateTrustPolicy(t, r, account.replace("123456789012:root", "123456789012:user/sam")));
    n.go(NOTHING, (t) => aws.assumeRole(t, r));
    n.go(NOTHING, aws.switchBack);
    n.go("iam:DetachRolePolicy iam:DeleteRole", (t) => aws.deleteRole(t, r));
    n.go("iam:DeletePolicyVersion iam:DeletePolicy", (t) => aws.deletePolicy(t, p));
    n.go("iam:DetachUserPolicy iam:DeleteUser", (t) => aws.deleteUser(t, u));
  });

  it("names the resources in the reference's own ARN formats", () => {
    const n = network();
    expect(n.arns((t) => aws.createVpc(t, { cidr: "10.0.0.0/16" }))).toEqual(["vpc/*"]);
    const vpc = n.t.vpcs[0].id;
    expect(n.arns((t) => aws.createSubnet(t, { vpcId: vpc, cidr: "10.0.1.0/24" }))).toEqual(["subnet/*", `vpc/${vpc}`]);
    const subnet = n.t.subnets[0].id, g = n.t.securityGroups[0].id;
    expect(n.arns((t) => aws.runInstance(t, { subnetId: subnet, os: "Ubuntu", securityGroupIds: [g] }))).toEqual(["instance/*", "arn:aws:ec2:eu-west-2::image/ami-0123456789abcdef0", "network-interface/*", "volume/*", `subnet/${subnet}`, `security-group/${g}`]);
    expect(n.arns((t) => aws.createDxConnection(t, { name: "line", bandwidth: "1Gbps" }))).toEqual([]);
    expect(n.arns((t) => aws.createBucket(t, { name: "shop-data" }))).toEqual(["arn:aws:s3:::shop-data"]);
    expect(n.arns((t) => aws.setBucketObjects(t, "shop-data", ["img/a.png"]))).toEqual(["arn:aws:s3:::shop-data/img/a.png"]);
    expect(n.arns((t) => aws.createDxGateway(t, { name: "dx" }))).toEqual([]);
    const dx = n.t.dxGateways[0].id;
    expect(n.arns((t) => aws.deleteDxGateway(t, dx))).toEqual([`arn:aws:directconnect::123456789012:dx-gateway/${dx}`]);
    expect(n.arns((t) => aws.createWebAcl(t, { name: "edge", defaultAction: "allow", scope: "cloudfront" }))).toEqual(["arn:aws:wafv2:us-east-1:123456789012:global/webacl/edge/*"]);
    expect(n.arns((t) => aws.createWebAcl(t, { name: "shop", defaultAction: "allow" }))).toEqual(["arn:aws:wafv2:eu-west-2:123456789012:regional/webacl/shop/*"]);
    expect(n.arns((t) => aws.createUser(t, { name: "sam" }))).toEqual(["arn:aws:iam::123456789012:user/sam"]);
    expect(n.arns((t) => aws.createRole(t, { name: "admin", trustPolicy: aws.accountTrustPolicy() }))).toEqual(["arn:aws:iam::123456789012:role/admin"]);
  });
});
