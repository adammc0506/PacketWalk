// The AWS side menu: only pages that are built. Data only, so the engine's tests can check it.
import type { MenuGroup, MenuLink } from "../shared/menu";
import { awsHref } from "../shared/nav";

const link = (key: string, label: string, icon: string): MenuLink => ({ to: key ? awsHref(key) : awsHref(), label, icon, key });

export const AWS_MENU: MenuGroup[] = [
  { id: "start", label: "Start", links: [
    // AWS's own name for the console's home page: https://docs.aws.amazon.com/awsconsolehelpdocs/latest/gsg/getting-started.html
    link("", "Console Home", "i-home"),
    link("map", "Network map", "i-map"),
  ] },
  // The console's own names for these pages: https://docs.aws.amazon.com/vpc/latest/userguide/add-ipv4-cidr.html ("Your VPCs"),
  // create-subnets.html ("Subnets") and WorkWithRouteTables.html ("Route tables").
  { id: "vpc", label: "Virtual private cloud", links: [
    link("vpcs", "Your VPCs", "i-vnet"),
    link("subnets", "Subnets", "i-subnet"),
    link("routetables", "Route tables", "i-rt"),
    // working-with-igw.html, in the same guide, and working-with-eips.html in the EC2 user guide.
    link("internetgateways", "Internet gateways", "i-igw"),
    link("elasticips", "Elastic IPs", "i-eip"),
    // nat-gateway-working-with.html, in the VPC user guide.
    link("natgateways", "NAT gateways", "i-nat"),
    // https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html ("In the navigation pane, choose Endpoints").
    link("endpoints", "Endpoints", "i-vpce"),
    // https://docs.aws.amazon.com/vpc/latest/peering/create-vpc-peering-connection.html ("In the navigation pane, choose Peering connections").
    link("peerings", "Peering connections", "i-peer"),
    // https://docs.aws.amazon.com/vpc/latest/userguide/DHCPOptionSet.html ("In the navigation pane, choose DHCP option sets").
    link("dhcpoptions", "DHCP option sets", "i-dns"),
    // work-with-cust-managed-prefix-lists.html, in the VPC user guide.
    link("prefixlists", "Managed prefix lists", "i-pl"),
  ] },
  // "On the navigation pane, choose Transit Gateways", "Transit Gateway Attachments" and "Transit Gateway Route Tables": https://docs.aws.amazon.com/pdfs/vpc/latest/tgw/vpc-tgw.pdf
  { id: "transitgateways", label: "Transit gateways", links: [
    link("transitgateways", "Transit gateways", "i-tgw"),
    link("tgwattachments", "Transit gateway attachments", "i-tgw"),
    link("tgwroutetables", "Transit gateway route tables", "i-rt"),
  ] },
  // "In the navigation pane, choose Customer gateways", "Virtual private gateways" and "Site-to-Site VPN connections": https://docs.aws.amazon.com/vpn/latest/s2svpn/SetUpVPNConnections.html
  { id: "vpn", label: "Virtual private network (VPN)", links: [
    link("customergateways", "Customer gateways", "i-cgw"),
    link("vpngateways", "Virtual private gateways", "i-vgw"),
    link("vpnconnections", "Site-to-Site VPN connections", "i-vpn"),
  ] },
  // "In the navigation pane, choose Virtual Interfaces": https://docs.aws.amazon.com/directconnect/latest/UserGuide/create-private-vif.html. The console calls the first page "Connections".
  { id: "directconnect", label: "Direct Connect", links: [
    link("directconnect", "Direct Connect connections", "i-dx"),
    link("virtualinterfaces", "Virtual interfaces", "i-dx"),
    link("dxgateways", "Direct Connect gateways", "i-dxg"),
  ] },
  // https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/changing-security-group.html ("In the navigation pane, choose Instances").
  { id: "ec2", label: "EC2", links: [
    link("instances", "Instances", "i-instance"),
    // "On the navigation pane, choose Load Balancers" (load-balancer-subnets.html, Application Load Balancers guide) and, under Load Balancing, "Target Groups" (create-target-group.html).
    link("loadbalancers", "Load balancers", "i-lb"),
    link("targetgroups", "Target groups", "i-tg"),
  ] },
  // "In the left navigation pane, choose General purpose buckets": https://docs.aws.amazon.com/AmazonS3/latest/userguide/create-bucket-overview.html
  { id: "s3", label: "S3", links: [
    link("buckets", "General purpose buckets", "i-s3"),
  ] },
  // "If you're already using Route 53, choose Hosted zones in the navigation pane": https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/hosted-zone-private-creating.html
  { id: "route53", label: "Route 53", links: [
    link("hostedzones", "Hosted zones", "i-dns"),
    // The console has a page each for inbound and outbound endpoints and for rules (resolver-forwarding-inbound-queries-managing.html, resolver-forwarding-outbound-queries-managing.html and resolver-rules-managing.html, same guide). Here the endpoints share one.
    link("resolverendpoints", "Resolver endpoints", "i-dns"),
    link("resolverrules", "Resolver rules", "i-dns"),
  ] },
  // create-network-acl.html and creating-security-groups.html, in the same guide.
  { id: "security", label: "Security", links: [
    link("securitygroups", "Security groups", "i-sg"),
    link("networkacls", "Network ACLs", "i-acl"),
  ] },
  // "In the navigation pane, under Network Firewall, choose Firewalls": https://docs.aws.amazon.com/network-firewall/latest/developerguide/firewall-deleting.html
  { id: "networkfirewall", label: "Network Firewall", links: [
    link("firewalls", "Firewalls", "i-fw"),
    link("firewallpolicies", "Firewall policies", "i-fwp"),
    link("rulegroups", "Rule groups", "i-acl"),
  ] },
  // CloudFront's own word for them, with the tabs Origins and Behaviors: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/HowToUpdateDistribution.html
  { id: "cloudfront", label: "CloudFront", links: [
    link("distributions", "Distributions", "i-cdn"),
  ] },
  // "In the navigation pane, choose IP sets": https://docs.aws.amazon.com/waf/latest/developerguide/waf-ip-set-managing.html
  { id: "waf", label: "AWS WAF", links: [
    link("webacls", "Web ACLs", "i-waf"),
    link("ipsets", "IP sets", "i-pl"),
  ] },
  // "In the navigation pane, choose Users" and "choose Policies": https://docs.aws.amazon.com/IAM/latest/UserGuide/id_users_remove.html and access_policies_manage-edit-console.html, "choose Roles": id_roles_create_for-user.html
  { id: "iam", label: "IAM", links: [
    link("iamusers", "Users", "i-user"),
    link("iamroles", "Roles", "i-role"),
    link("iampolicies", "Policies", "i-policy"),
  ] },
  // "Navigate to the AWS accounts page", and "Navigate to the Policies page, and then choose Service control policies": https://docs.aws.amazon.com/organizations/latest/userguide/orgs_tutorials_basic.html
  { id: "organizations", label: "AWS Organizations", links: [
    link("accounts", "AWS accounts", "i-org"),
    link("scps", "Service control policies", "i-scp"),
    // PacketWalk's own page, as on the Azure side.
    link("landingzones", "Landing zones explained", "i-lz"),
  ] },
  // "Shared by me: Resource shares" and "Shared with me" in the console, which share one page here: https://docs.aws.amazon.com/ram/latest/userguide/getting-started-sharing.html and https://docs.aws.amazon.com/vpc/latest/tgw/share-accept-tgw.html
  { id: "ram", label: "Resource Access Manager", links: [
    link("resourceshares", "Resource shares", "i-org"),
  ] },
  // "Open the Network Manager console", then "In the navigation pane, choose Reachability Analyzer": https://docs.aws.amazon.com/vpc/latest/reachability/getting-started.html
  { id: "networkmanager", label: "Network Manager", links: [
    link("reachability", "Reachability Analyzer", "i-watch"),
  ] },
  // The second is PacketWalk's own page. "Template" is CloudFormation's word: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/template-formats.html
  { id: "code", label: "Code", links: [
    // "On the Stacks page, choose Create stack": https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-console-create-stack.html
    link("stacks", "Stacks", "i-code"),
    // CodeCommit's and CodePipeline's own words: https://docs.aws.amazon.com/codecommit/latest/userguide/how-to-create-file.html and https://docs.aws.amazon.com/codepipeline/latest/userguide/pipelines-create.html
    link("repositories", "Repositories", "i-code"),
    link("pipelines", "Pipelines", "i-devops"),
    link("export", "Export template", "i-code"),
  ] },
];
