// Template gallery: starting points for the sandbox. A sandbox starts from one of these, has no
// lab guide, and "Reset sandbox" returns to the same starting point.

import { emptyTopology, type Topology } from "@packetwalk/engine";
import { agwHealthyTemplate, wafTunedTemplate, centralDnsTemplate, customDnsLab, dnatWebTemplate, dnsLab, firewallDnsLab, firewallLab, forcedTunnelLab, fqdnRuleLab, hubAndSpoke, lbHealthyTemplate, natGatewayTemplate, publicLbTemplate, resolverTemplate, routeServerTemplate, vpnTemplate, branchToBranchTemplate, erTemplate, frontDoorTemplate, nsgLab, peeringLab, pipelineLab, securedHubTemplate, landingZoneTemplate } from "./templates";

export interface GalleryTemplate {
  id: string;
  title: string;
  description: string;
  build: () => Topology;
}

export const GALLERY: GalleryTemplate[] = [
  {
    id: "empty",
    title: "Empty network",
    description: "No virtual networks or VMs: build everything yourself. The lab tenant (users, groups, roles) is included.",
    build: emptyTopology,
  },
  {
    id: "three-vnets",
    title: "Three VNets, one peering",
    description: "vnet-a, vnet-b and vnet-c with a Linux VM each. Only vnet-b and vnet-c are peered.",
    build: peeringLab,
  },
  {
    id: "two-tier-nsgs",
    title: "Two tiers behind two NSGs",
    description: "web01 and app01 (TCP 8080) in one VNet. app01's subnet NSG and NIC NSG both block the web tier: a deny that outranks an allow, and a custom deny-all.",
    build: nsgLab,
  },
  {
    id: "internal-lb",
    title: "Internal load balancer, two web servers",
    description: "lb-shop (10.40.2.10) sends TCP 80 to port 8080 on web01 and web02, probed on 8080. client01 sits in its own subnet. Try it from client01, and from a backend.",
    build: lbHealthyTemplate,
  },
  {
    id: "public-lb",
    title: "Public load balancer, two web servers",
    description: "lb-public (203.0.113.100) publishes HTTP on web01 and web02. The subnet NSG allows TCP 80 from the Internet tag. Test it from the Internet client in Connection troubleshoot.",
    build: publicLbTemplate,
  },
  {
    id: "nat-gateway",
    title: "Private subnet behind a NAT gateway",
    description: "app01 sits in a private subnet whose internet traffic leaves through ng-app (203.0.113.150). Run curl ifconfig.me on app01, then attach rt-app and see the firewall take over.",
    build: natGatewayTemplate,
  },
  {
    id: "app-gateway",
    title: "Application gateway, two web servers",
    description: "agw-shop (public 203.0.113.60, private 10.80.0.10) proxies HTTP 80 to web01 and web02, whose NSG allows the gateway subnet. curl it from client01, or from the Internet client in Connection troubleshoot.",
    build: agwHealthyTemplate,
  },
  {
    id: "app-gateway-waf",
    title: "Application gateway with a tuned WAF",
    description: "agw-shop on WAF_v2 with waf-shop in Prevention (DRS 2.2) and an exclusion for the search box's q argument. Try curl \"http://10.80.0.10/product?id=1' or '1'='1\" from client01, then a search.",
    build: wafTunedTemplate,
  },
  {
    id: "dns-private-resolver",
    title: "DNS Private Resolver in the hub",
    description: "dnspr-hub's inbound endpoint (10.0.0.4) is vnet-spoke1's DNS server; frs-hub, linked to the hub, forwards corp.contoso.com through out-01 to dc01. Run nslookup api.internal.contoso.com and nslookup srv.corp.contoso.com on app01.",
    build: resolverTemplate,
  },
  {
    id: "route-server",
    title: "Route Server with a BGP appliance",
    description: "rs-hub in the hub peers over BGP with nva01 (AS 65001), which advertises both spokes' ranges. The spokes use the hub's Route Server through their peerings, so spoke-to-spoke traffic goes through nva01 with no route tables.",
    build: routeServerTemplate,
  },
  {
    id: "vpn-branch",
    title: "Site-to-site VPN to a branch, with BGP",
    description: "vgw-hub (AS 65010) and the branch's VPN device vgw-branch (AS 65020) run BGP over an IPsec tunnel; vnet-spoke1 uses the hub's gateway, so the branch learns 10.1.0.0/16 without listing it. Ping 10.1.1.4 from branch01, or read vgw-hub's BGP peers.",
    build: vpnTemplate,
  },
  {
    id: "route-server-vpn",
    title: "Route Server and VPN gateway, branch-to-branch",
    description: "rs-hub exchanges routes with the active-active vgw-hub (branch-to-branch), so the branch learns nva01's SD-WAN prefix 10.200.0.0/16 over BGP and nva01 learns the branch's. Ping 10.200.1.4 from branch01, or read rs-hub's Advertised routes.",
    build: branchToBranchTemplate,
  },
  {
    id: "expressroute",
    title: "ExpressRoute to an office, with a spoke",
    description: "er-london is provisioned with Azure private peering to ce01 (AS 65020, the office's edge router); ergw-hub is connected to it and vnet-spoke1 uses the hub's gateway. Ping 10.1.1.4 from srv01, or read er-london's Route table.",
    build: erTemplate,
  },
  {
    id: "front-door",
    title: "Front Door in front of a public load balancer",
    description: "afd-shop's endpoint shop sends every path to lb-web (203.0.113.100, web01 and web02). The web subnet's NSG lets only the AzureFrontDoor.Backend service tag in on port 80, so Front Door is the only way to the shop. Try afd-shop's Test a request, then the load balancer's address from the Internet client.",
    build: frontDoorTemplate,
  },
  {
    id: "hub-spoke",
    title: "Hub and spoke, not routed yet",
    description: "A hub with an NVA and two peered spokes. Route tables exist but aren't attached, IP forwarding is off and the peerings refuse forwarded traffic.",
    build: hubAndSpoke,
  },
  {
    id: "hub-spoke-firewall",
    title: "Hub and spoke with Azure Firewall",
    description: "Spoke-to-spoke traffic already flows through the hub NVA, and Azure Firewall (Standard) sits beside it with an empty policy.",
    build: firewallLab,
  },
  {
    id: "firewall-no-routes",
    title: "Azure Firewall hub, no routes yet",
    description: "A hub with Azure Firewall (empty policy) and two peered spokes with a Linux VM each. No route tables: build the forced routing and rules yourself.",
    build: forcedTunnelLab,
  },
  {
    id: "secured-hub",
    title: "Secured hub, finished",
    description: "Working reference: both spokes default-routed through Azure Firewall, which allows spoke-to-spoke ICMP and SSH and proxies DNS, so the spokes resolve the hub's blob private endpoint privately.",
    build: securedHubTemplate,
  },
  {
    id: "dnat-web",
    title: "Web server published through Azure Firewall",
    description: "web01 in a spoke behind afw-hub (203.0.113.30). DNAT rules publish HTTP and HTTPS to anyone and SSH on port 2222 to 198.51.100.0/24 only. Test it from the Internet client in Connection troubleshoot.",
    build: dnatWebTemplate,
  },
  {
    id: "private-endpoint",
    title: "Storage with a blob private endpoint",
    description: "Hub and spoke plus a storage account with public access disabled, a blob private endpoint in the hub, and its privatelink zone linked to the hub.",
    build: dnsLab,
  },
  {
    id: "custom-dns",
    title: "Custom DNS server in the hub",
    description: "The private endpoint setup with dns01, a DNS server VM in the hub that spoke 1 uses. It has no forwarders yet.",
    build: customDnsLab,
  },
  {
    id: "central-dns",
    title: "Central DNS server, working",
    description: "dns01 in the hub forwards to Azure DNS and both spokes use it. The privatelink zone is linked to the hub only, and packetwalk.internal autoregisters every VM, so names resolve across spokes. web01 is Windows (blocks ping).",
    build: centralDnsTemplate,
  },
  {
    id: "firewall-dns",
    title: "Azure Firewall hub with a private endpoint",
    description: "Azure Firewall in the hub (DNS proxy off), a blob private endpoint beside it with its privatelink zone linked to the hub only, and two spokes on Azure-provided DNS.",
    build: firewallDnsLab,
  },
  {
    id: "firewall-fqdn",
    title: "Azure Firewall hub with two DNS views",
    description: "Both spokes routed through Azure Firewall (DNS proxy off, no rules). Spoke 2 holds two SFTP servers, and the hub and spoke 1 are linked to different private zones that disagree about sftp.files.packetwalk.lab.",
    build: fqdnRuleLab,
  },
  {
    id: "pipeline-network",
    title: "One VNet deployed by a pipeline",
    description: "web01 and app01 (SSH and TCP 8080) in one VNet, with the DevOps repo's main.bicep matching it. The subnet NSG only lets SSH in from the web tier: change it through the pipeline.",
    build: pipelineLab,
  },
  {
    id: "landing-zone",
    title: "Azure landing zone starter",
    description: "The Azure landing zones management group tree (Platform, Landing zones with Corp and Online, Sandbox, Decommissioned), one subscription per area, and the landing zone policies: subnets need an NSG, no public IPs in Identity, no VPN or ExpressRoute gateways in Corp. Corp's app01 reaches Identity's dc01 through the hub's firewall. Open Management groups and Azure Policy, then try building in sub-corp-app1.",
    build: landingZoneTemplate,
  },
];

export const galleryById = (id: string | undefined) => GALLERY.find((g) => g.id === id) ?? GALLERY[0];
