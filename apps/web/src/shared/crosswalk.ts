/**
 * Azure pages beside AWS pages, for the Compare page and the "Equivalent in ..." links on list pages.
 * Data and pure functions only, no imports from either cloud, so the engine's tests can check every address.
 *
 * Every `difference` comes from the pages in `sources`, which are also shown on screen. When an AWS page ships, set
 * `built: true` on its rows: a test fails until the menu and this file agree. `page` is the first part of the address
 * in its cloud; a side without one is a thing PacketWalk doesn't simulate as a page of its own.
 */
import { awsHref, href, sharedHref, type Cloud } from "./nav";

export interface CrossSide { name: string; page?: string }
export interface CrossRow {
  id: string;
  azure: CrossSide;
  aws: CrossSide & { built?: boolean };
  /** The one difference that trips people up. */
  difference: string;
  sources: string[];
}
export interface CrossTopic { id: string; title: string; rows: CrossRow[] }

const LEARN = "https://learn.microsoft.com/en-us/azure/";
const AWS = "https://docs.aws.amazon.com/";

export const CROSSWALK: CrossTopic[] = [
  { id: "network", title: "Networks and routes", rows: [
    {
      id: "vpc", azure: { name: "Virtual networks", page: "vnets" }, aws: { name: "VPCs", page: "vpcs", built: true },
      difference: "An Azure subnet spans every availability zone in its region. An AWS subnet sits in exactly one Availability Zone, so covering two zones takes two subnets.",
      sources: [`${LEARN}architecture/aws-professional/networking`, `${AWS}vpc/latest/userguide/configure-subnets.html`],
    },
    {
      id: "subnets", azure: { name: "Subnets, on the virtual network's page", page: "vnets" }, aws: { name: "Subnets", page: "subnets", built: true },
      difference: "Both keep five addresses in every subnet for themselves. An AWS subnet is between /28 (11 usable) and /16. Azure goes down to /29 (3 usable).",
      sources: [`${LEARN}networking/design-guide/ip-planning`, `${AWS}vpc/latest/userguide/subnet-sizing.html`],
    },
    {
      id: "route-tables", azure: { name: "Route tables", page: "routetables" }, aws: { name: "Route tables", page: "routetables", built: true },
      difference: "Azure gives every subnet system routes, including one to the internet, and your route table overrides them. In AWS every subnet always uses a route table: the VPC's main one until you associate another. A table can also be associated with the internet gateway, to send what comes in from the internet through a firewall first. In Azure a public IP address on the firewall does that, with DNAT rules.",
      sources: [`${LEARN}virtual-network/virtual-networks-udr-overview`, `${AWS}vpc/latest/userguide/configure-subnets.html`, `${AWS}vpc/latest/userguide/gateway-route-tables.html`, `${LEARN}firewall/tutorial-firewall-dnat`],
    },
    {
      id: "peering", azure: { name: "VNet peering", page: "vnets" }, aws: { name: "VPC peering connections", page: "peerings", built: true },
      difference: "Neither is transitive. Azure adds the routes for you once both links exist, and can share a VPN or ExpressRoute gateway across the peering. In AWS the other owner accepts a request, each side adds its own routes, and a peer can't use your internet gateway, NAT or VPN.",
      sources: [`${LEARN}virtual-network/virtual-network-peering-overview`, `${LEARN}virtual-network/virtual-networks-faq`, `${AWS}vpc/latest/peering/vpc-peering-basics.html`],
    },
    {
      id: "transit-gateway", azure: { name: "Virtual WAN, or a hub VNet you build" }, aws: { name: "Transit gateways", page: "transitgateways", built: true },
      difference: "A transit gateway has route tables of its own. Each attachment is associated with one of them, and each VPC subnet still needs a route pointing at the transit gateway.",
      sources: [`${LEARN}architecture/aws-professional/networking`, `${AWS}vpc/latest/tgw/how-transit-gateways-work.html`],
    },
    {
      id: "route-server", azure: { name: "Route Servers", page: "routeservers" }, aws: { name: "VPC Route Server (not simulated)" },
      difference: "Both learn routes from an appliance over BGP. Azure's gives them to every VM in the network. The AWS one writes them into the route tables you turn propagation on for.",
      sources: [`${LEARN}route-server/overview`, `${AWS}vpc/latest/userguide/route-server-tutorial-enable-prop.html`],
    },
  ] },
  { id: "internet", title: "Servers and the internet", rows: [
    {
      id: "instances", azure: { name: "Virtual machines", page: "vms" }, aws: { name: "EC2 instances", page: "instances", built: true },
      difference: "In an older Azure virtual network, a VM with no outbound method set up still gets a default outbound address; new ones use private subnets, where it doesn't. EC2 has no such fallback: without a public IPv4 address it can't use the internet gateway, so it needs a NAT gateway.",
      sources: [`${LEARN}virtual-network/ip-services/default-outbound-access`, `${AWS}vpc/latest/userguide/VPC_Internet_Gateway.html`],
    },
    {
      id: "internet-gateway", azure: { name: "Nothing to create: a system route to the internet" }, aws: { name: "Internet gateways", page: "internetgateways", built: true },
      difference: "In AWS you attach an internet gateway to the VPC and add a route to it. That route is the only thing that makes a subnet public.",
      sources: [`${LEARN}virtual-network/virtual-networks-udr-overview`, `${AWS}vpc/latest/userguide/configure-subnets.html`],
    },
    {
      id: "public-ip", azure: { name: "Public IP addresses (no page of their own here)" }, aws: { name: "Elastic IPs", page: "elasticips", built: true },
      difference: "Azure's Standard public IP addresses are static, so they stay the same when the VM stops. The address AWS assigns to an instance by itself is lost when it stops, and starting brings a different one. Only an Elastic IP address stays.",
      sources: [`${LEARN}virtual-network/ip-services/public-ip-addresses`, `${AWS}AWSEC2/latest/UserGuide/using-instance-addressing.html`],
    },
    {
      id: "nat-gateway", azure: { name: "NAT gateways", page: "natgateways" }, aws: { name: "NAT gateways", page: "natgateways", built: true },
      difference: "In Azure you attach it to the subnet and it works, with no route to add. In AWS the private subnet's route table needs a route to the NAT gateway, and a zonal one sits in a public subnet.",
      sources: [`${LEARN}nat-gateway/nat-overview`, `${AWS}vpc/latest/userguide/create-a-vpc-with-private-subnets-and-nat-gateways-using-aws-cli.html`, `${AWS}vpc/latest/userguide/nat-gateways-regional.html`],
    },
    {
      id: "reachability", azure: { name: "Connection troubleshoot", page: "troubleshoot" }, aws: { name: "Reachability Analyzer", page: "reachability", built: true },
      difference: "Connection troubleshoot checks a TCP or ICMP connection from a VM or another source you pick. Reachability Analyzer sends no packets: it works from the configuration, and ignores whether targets are healthy.",
      sources: [`${LEARN}network-watcher/connection-troubleshoot-overview`, `${AWS}vpc/latest/reachability/how-reachability-analyzer-works.html`],
    },
  ] },
  { id: "security", title: "Security", rows: [
    {
      id: "security-groups", azure: { name: "Network security groups", page: "nsgs" }, aws: { name: "Security groups", page: "securitygroups", built: true },
      difference: "Both are stateful. An Azure group allows or denies in priority order and stops at the first match. An AWS security group has allow rules only, and all of them are checked.",
      sources: [`${LEARN}virtual-network/network-security-groups-overview`, `${AWS}vpc/latest/userguide/infrastructure-security.html`],
    },
    {
      id: "network-acls", azure: { name: "Network security groups on a subnet", page: "nsgs" }, aws: { name: "Network ACLs", page: "networkacls", built: true },
      difference: "A network ACL also allows and denies in order, but it's stateless: replies need a rule of their own. Forgetting that is the classic mistake for someone used to Azure.",
      sources: [`${LEARN}virtual-network/network-security-groups-overview`, `${AWS}vpc/latest/userguide/infrastructure-security.html`],
    },
    {
      id: "prefix-lists", azure: { name: "IP Groups (not simulated)" }, aws: { name: "Managed prefix lists", page: "prefixlists", built: true },
      difference: "Both are named sets of address ranges. An Azure IP Group is for Azure Firewall rules. An AWS prefix list works in security group rules and route tables, and counts there as its maximum size, not as one rule.",
      sources: [`${LEARN}firewall/ip-groups`, `${AWS}vpc/latest/userguide/managed-prefix-lists.html`],
    },
    {
      id: "firewall", azure: { name: "Firewalls", page: "firewalls" }, aws: { name: "Network Firewall", page: "firewalls", built: true },
      difference: "Azure Firewall lives in one AzureFirewallSubnet and has one private IP address to route to. AWS Network Firewall puts an endpoint in a subnet you choose in each Availability Zone, and routes lead to the endpoint, not to an address. Replies have to come back through the same endpoint, which behind a transit gateway takes appliance mode. Azure Firewall translates addresses too; the AWS endpoints here leave them alone, so the way to the internet still needs a NAT gateway or public addresses.",
      sources: [`${LEARN}networking/design-guide/azure-firewall`, `${AWS}network-firewall/latest/developerguide/firewalls.html`, `${AWS}network-firewall/latest/developerguide/asymmetric-routing.html`],
    },
    {
      id: "firewall-policy", azure: { name: "Firewall policies", page: "fwpolicies" }, aws: { name: "Network Firewall policies", page: "firewallpolicies", built: true },
      difference: "Azure groups rules as DNAT, network and application rules, checked in that order. AWS groups them as stateless and stateful rule groups. Azure Firewall denies what no rule allows. AWS lets it through unless the policy's default actions drop it.",
      sources: [`${LEARN}networking/design-guide/azure-firewall`, `${LEARN}firewall/rule-processing`, `${AWS}network-firewall/latest/developerguide/firewall-components.html`, `${AWS}network-firewall/latest/developerguide/firewall-rules-engines.html`],
    },
    {
      id: "firewall-rule-groups", azure: { name: "Rule collections in a firewall policy", page: "fwpolicies" }, aws: { name: "Network Firewall rule groups", page: "rulegroups", built: true },
      difference: "Azure's rule collections belong to one policy. An AWS rule group is a resource of its own that many policies can use, with a capacity you fix when you create it. Azure's application rules act as a proxy for web traffic. An AWS domain list only reads the name in the request, and looks at traffic from the firewall's own VPC unless you set HOME_NET.",
      sources: [`${LEARN}firewall/policy-rule-sets`, `${LEARN}firewall/domain-filtering-overview`, `${AWS}network-firewall/latest/developerguide/stateful-rule-groups-domain-names.html`, `${AWS}network-firewall/latest/developerguide/rule-groups.html`],
    },
    {
      id: "waf", azure: { name: "WAF policies", page: "wafpolicies" }, aws: { name: "AWS WAF web ACLs", page: "webacls", built: true },
      difference: "A web ACL for CloudFront has to be created in US East (N. Virginia), wherever your load balancers are. Each AWS resource can have only one web ACL.",
      sources: [`${AWS}waf/latest/developerguide/how-aws-waf-works-resources.html`],
    },
    {
      id: "waf-ip-sets", azure: { name: "Addresses in a WAF policy's custom rule", page: "wafpolicies" }, aws: { name: "AWS WAF IP sets", page: "ipsets", built: true },
      difference: "An Azure custom rule holds its own list of addresses. In AWS the list is a resource of its own, the IP set, which many rules can name. Change the set and every one of those rules follows.",
      sources: [`${LEARN}web-application-firewall/ag/custom-waf-rules-overview`, `${AWS}waf/latest/developerguide/waf-rule-statement-type-ipset-match.html`],
    },
  ] },
  { id: "private", title: "Private access and DNS", rows: [
    {
      id: "endpoints", azure: { name: "Private endpoints", page: "privateendpoints" }, aws: { name: "VPC endpoints", page: "endpoints", built: true },
      difference: "An Azure private endpoint is a network interface with a private IP address. An AWS interface endpoint works the same way, with one in each subnet you pick. For S3 and DynamoDB, AWS also has gateway endpoints: a route in your route table, at no extra charge, that on-premises networks can't use.",
      sources: [`${LEARN}private-link/private-endpoint-overview`, `${AWS}vpc/latest/privatelink/vpc-endpoints-s3.html`, `${AWS}vpc/latest/privatelink/create-interface-endpoint.html`],
    },
    {
      id: "storage", azure: { name: "Storage accounts", page: "storage" }, aws: { name: "S3 buckets", page: "buckets", built: true },
      difference: "By default a storage account accepts connections from any network (requests must still be authorised), and network rules narrow that. A new S3 bucket blocks public access until someone changes it.",
      sources: [`${LEARN}storage/common/storage-network-security`, `${AWS}AmazonS3/latest/userguide/access-control-block-public-access.html`],
    },
    {
      id: "dns-servers", azure: { name: "DNS servers, on the virtual network's page", page: "vnets" }, aws: { name: "DHCP option sets", page: "dhcpoptions", built: true },
      difference: "In Azure you set DNS servers on the virtual network, or on one network interface. In AWS they're in a DHCP option set, which several VPCs can share and nobody can edit: to change something you create another set and associate that.",
      sources: [`${LEARN}virtual-network/virtual-networks-name-resolution-for-vms-and-role-instances`, `${AWS}vpc/latest/userguide/DHCPOptionSet.html`],
    },
    {
      id: "private-dns", azure: { name: "Private DNS zones", page: "dnszones" }, aws: { name: "Route 53 private hosted zones", page: "hostedzones", built: true },
      difference: "Azure links a zone to a virtual network and can register its VMs for you. A private hosted zone only answers in a VPC with both enableDnsHostnames and enableDnsSupport turned on.",
      sources: [`${LEARN}dns/private-dns-virtual-network-links`, `${AWS}Route53/latest/DeveloperGuide/hosted-zone-private-considerations.html`],
    },
    {
      id: "resolver", azure: { name: "DNS private resolvers", page: "dnsresolvers" }, aws: { name: "Route 53 Resolver endpoints", page: "resolverendpoints", built: true },
      difference: "Azure wants a subnet for each endpoint with nothing else in it. AWS wants two or more IP addresses for each endpoint, in subnets you have, and recommends at least two Availability Zones.",
      sources: [`${LEARN}dns/private-resolver-endpoints-rulesets`, `${AWS}Route53/latest/DeveloperGuide/resolver-forwarding-inbound-queries-values.html`],
    },
    {
      id: "resolver-rules", azure: { name: "DNS forwarding rulesets", page: "dnsrulesets" }, aws: { name: "Route 53 Resolver rules", page: "resolverrules", built: true },
      difference: "Azure links a whole ruleset to virtual networks. AWS associates individual rules with VPCs. In both, the most specific matching rule wins.",
      sources: [`${LEARN}dns/private-resolver-endpoints-rulesets`, `${AWS}Route53/latest/DeveloperGuide/resolver-overview-DSN-queries-to-vpc.html`],
    },
  ] },
  { id: "delivery", title: "Load balancing and web apps", rows: [
    {
      id: "nlb", azure: { name: "Load balancers", page: "loadbalancers" }, aws: { name: "Network Load Balancers", page: "loadbalancers", built: true },
      difference: "Azure Load Balancer never terminates the connection. With AWS it depends on the target group: with IP address targets over TCP, the server doesn't see the client's address unless you turn client IP preservation on.",
      sources: [`${LEARN}networking/design-guide/internet-ingress`, `${AWS}elasticloadbalancing/latest/network/edit-target-group-attributes.html`],
    },
    {
      id: "alb", azure: { name: "Application gateways", page: "appgateways" }, aws: { name: "Application Load Balancers", page: "loadbalancers", built: true },
      difference: "An application gateway needs a subnet of its own. An Application Load Balancer needs at least two Availability Zones.",
      sources: [`${LEARN}application-gateway/configuration-infrastructure`, `${AWS}elasticloadbalancing/latest/userguide/how-elastic-load-balancing-works.html`],
    },
    {
      id: "backend-pool", azure: { name: "Backend pools and health probes" }, aws: { name: "Target groups", page: "targetgroups", built: true },
      difference: "In Azure the pool and its probe are parts of one application gateway. An AWS target group is a resource of its own with its health check in it, and works with one load balancer at a time.",
      sources: [`${LEARN}application-gateway/application-gateway-components`, `${AWS}elasticloadbalancing/latest/application/load-balancer-target-groups.html`, `${AWS}elasticloadbalancing/latest/application/load-balancer-limits.html`],
    },
    {
      id: "cdn", azure: { name: "Front Door profiles", page: "frontdoors" }, aws: { name: "CloudFront distributions", page: "distributions", built: true },
      difference: "Both sit in front of your app at the edge, and in both you have to stop people going round them. For CloudFront that's a secret header the load balancer checks, plus a security group that allows only CloudFront's prefix list.",
      sources: [`${LEARN}networking/design-guide/internet-ingress`, `${AWS}AmazonCloudFront/latest/DeveloperGuide/restrict-access-to-load-balancer.html`],
    },
  ] },
  { id: "hybrid", title: "Hybrid", rows: [
    {
      id: "vpn-gateway", azure: { name: "Virtual network gateways", page: "vpngateways" }, aws: { name: "Virtual private gateways", page: "vpngateways", built: true },
      difference: "An Azure gateway is deployed into a subnet named GatewaySubnet. An AWS one is attached to the VPC itself.",
      sources: [`${LEARN}vpn-gateway/vpn-gateway-about-vpn-gateway-settings`, `${AWS}vpn/latest/s2svpn/how_it_works.html`],
    },
    {
      id: "customer-gateway", azure: { name: "Local network gateways", page: "localgateways" }, aws: { name: "Customer gateways", page: "customergateways", built: true },
      difference: "The same idea under two names: a record in the cloud that stands for your own site's VPN device.",
      sources: [`${LEARN}vpn-gateway/vpn-gateway-about-vpn-gateway-settings`, `${AWS}vpn/latest/s2svpn/how_it_works.html`],
    },
    {
      id: "vpn-connection", azure: { name: "Connections", page: "connections" }, aws: { name: "Site-to-Site VPN connections", page: "vpnconnections", built: true },
      difference: "Every AWS VPN connection comes with two tunnels. An Azure gateway is active-standby unless you choose active-active, where both instances build tunnels. An AWS connection can end at a transit gateway instead, for many VPCs at once.",
      sources: [`${LEARN}vpn-gateway/vpn-gateway-highlyavailable`, `${AWS}vpn/latest/s2svpn/how_it_works.html`, `${AWS}vpc/latest/tgw/tgw-vpn-attachments.html`],
    },
    {
      id: "dedicated", azure: { name: "ExpressRoute circuits", page: "ercircuits" }, aws: { name: "Direct Connect connections", page: "directconnect", built: true },
      difference: "One ExpressRoute circuit is already two connections, to two Microsoft edge routers. A Direct Connect connection carries virtual interfaces instead: private to VPCs, transit to transit gateways, public to AWS's public services.",
      sources: [`${LEARN}expressroute/expressroute-introduction`, `${AWS}wellarchitected/latest/hybrid-networking-lens/aws-direct-connect.html`],
    },
  ] },
  { id: "governance", title: "Governance, identity and code", rows: [
    {
      id: "accounts", azure: { name: "Subscriptions", page: "subscription" }, aws: { name: "AWS accounts", page: "accounts", built: true },
      difference: "Azure's equivalent of an AWS account is a subscription. AWS runs the organisation from a dedicated management account; Azure does that at the tenant, with no account needed just for management.",
      sources: [`${LEARN}architecture/aws-professional/accounts`],
    },
    {
      id: "organizations", azure: { name: "Management groups", page: "managementgroups" }, aws: { name: "Organizational units", page: "accounts", built: true },
      difference: "Both arrange subscriptions or accounts into a tree that policies are applied to. In AWS, service control policies don't affect the management account.",
      sources: [`${LEARN}architecture/aws-professional/accounts`, `${AWS}organizations/latest/userguide/orgs_manage_policies_scps.html`],
    },
    {
      id: "landing-zones", azure: { name: "Landing zones", page: "landingzones" }, aws: { name: "Landing zones", page: "landingzones", built: true },
      difference: "The same idea, with subscriptions or accounts: a platform team runs security and the shared network, and each workload gets its own. They group workloads differently. Azure has Corp and Online, by whether a workload needs the company's network, and advises against management groups for production and test. AWS's basic structure has exactly those two, Prod and Test.",
      sources: [`${LEARN}cloud-adoption-framework/ready/landing-zone/design-area/resource-org-management-groups`, `${AWS}whitepapers/latest/organizing-your-aws-environment/recommended-ous-and-accounts.html`, `${AWS}whitepapers/latest/organizing-your-aws-environment/application-ous.html`],
    },
    {
      id: "resource-shares", azure: { name: "No direct match" }, aws: { name: "Resource shares (AWS RAM)", page: "resourceshares", built: true },
      difference: "To connect a virtual network of somebody else to your Azure virtual hub, you're given a role in its subscription and connect it yourself. In AWS it's the other way round: you share your transit gateway with an account, an organizational unit or the organization, its owner attaches the VPC, and you accept.",
      sources: [`${LEARN}virtual-wan/cross-tenant-vnet`, `${AWS}vpc/latest/tgw/working-with-transit-gateways.html`],
    },
    {
      id: "policy", azure: { name: "Policy", page: "policy" }, aws: { name: "Service control policies", page: "scps", built: true },
      difference: "Azure Policy looks at a resource's properties, whoever made the change. A service control policy limits what users and roles may do, and never grants anything.",
      sources: [`${LEARN}governance/policy/overview`, `${AWS}organizations/latest/userguide/orgs_manage_policies_scps.html`],
    },
    {
      id: "resource-groups", azure: { name: "Resource groups", page: "resourcegroup" }, aws: { name: "No direct match" },
      difference: "Every Azure resource has to be in a resource group, and you can give access to the whole group. AWS has no container like that as a basic unit.",
      sources: [`${LEARN}architecture/aws-professional/accounts`],
    },
    {
      id: "identity", azure: { name: "Directory and role assignments", page: "directory" }, aws: { name: "IAM users, roles and policies", page: "iamusers", built: true },
      difference: "In Azure you assign a role at a scope: management group, subscription, resource group or resource. In AWS, policies on the user, role or resource decide, and one explicit deny beats every allow. An AWS role is also something else than an Azure one: you switch to it, and have its permissions instead of your own until you switch back.",
      sources: [`${LEARN}architecture/aws-professional/accounts`, `${AWS}IAM/latest/UserGuide/reference_policies_evaluation-logic.html`, `${AWS}IAM/latest/UserGuide/id_roles_use_switch-role-console.html`],
    },
    {
      id: "templates", azure: { name: "Export template (Bicep, Terraform)", page: "export" }, aws: { name: "Export template (CloudFormation, Terraform)", page: "export", built: true },
      difference: "By default an Azure deployment leaves alone anything the template doesn't mention. CloudFormation keeps what it created together as a stack: delete the stack and its resources go too.",
      sources: [`${LEARN}azure-resource-manager/templates/deployment-modes`, `${AWS}AWSCloudFormation/latest/UserGuide/stacks.html`],
    },
    {
      id: "stacks", azure: { name: "Deployment stacks" }, aws: { name: "CloudFormation stacks", page: "stacks", built: true },
      difference: "Both keep what a template made together. An Azure deployment stack is optional, and by default it lets go of resources that leave the template, without deleting them. In AWS every template is deployed as a stack, and deletes what it made along with it, unless a resource has a deletion policy that keeps it. CloudFormation can also detect drift: what somebody changed outside the stack.",
      sources: [`${LEARN}azure-resource-manager/bicep/deployment-stacks`, `${AWS}AWSCloudFormation/latest/UserGuide/cfn-console-delete-stack.html`, `${AWS}AWSCloudFormation/latest/TemplateReference/aws-attribute-deletionpolicy.html`, `${AWS}AWSCloudFormation/latest/UserGuide/using-cfn-stack-drift.html`],
    },
    {
      id: "pipelines", azure: { name: "DevOps (repo, pipelines)", page: "devops" }, aws: { name: "Pipelines and repositories", page: "pipelines", built: true },
      difference: "Azure's what-if and a CloudFormation change set answer the same question before you deploy: what will this change? What-if is a separate preview, and a change set is then executed as it is. An Azure pipeline signs in with a service connection's identity. An AWS pipeline has a service role for its own steps, and usually passes CloudFormation another one that makes the resources.",
      sources: [`${LEARN}azure-resource-manager/bicep/deploy-what-if`, `${LEARN}devops/pipelines/library/connect-to-azure`, `${AWS}AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html`, `${AWS}codepipeline/latest/userguide/action-reference-CloudFormation.html`],
    },
  ] },
];

export const CROSS_ROWS: CrossRow[] = CROSSWALK.flatMap((t) => t.rows);

/** Is there a page to link to? Azure is finished, so a page named there exists; AWS says so row by row. */
export const isBuilt = (row: CrossRow, cloud: Cloud): boolean => (cloud === "azure" ? !!row.azure.page : !!row.aws.page && !!row.aws.built);

/** What to say beside a name with no link yet: on its way, or not something PacketWalk plans to build. */
export const stateOf = (row: CrossRow, cloud: Cloud): "built" | "coming" | "none" => (isBuilt(row, cloud) ? "built" : row[cloud].page ? "coming" : "none");

export const pageHref = (row: CrossRow, cloud: Cloud): string | undefined =>
  isBuilt(row, cloud) ? (cloud === "azure" ? href : awsHref)(row[cloud].page!) : undefined;

/** The Compare page, at one row: "#/compare/nat-gateway". */
export const compareHref = (row: CrossRow): string => sharedHref("compare", row.id);

/** The rows about one page of one cloud, for the "Equivalent in ..." links on its list page. */
export const rowsFor = (cloud: Cloud, page: string): CrossRow[] => CROSS_ROWS.filter((r) => r[cloud].page === page);
