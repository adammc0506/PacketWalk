// Starting points for the AWS sandbox. "Reset sandbox" goes back to the one it started from.
import { aws } from "@packetwalk/engine";
import { aclTemplate, albTemplate, changeSetTemplate, dxTemplate, dxTransitTemplate, inspectTemplate, landingZoneTemplate, peeringTemplate, pipelineTemplate, publicPrivateTemplate, resolverTemplate, s3Template, tgwTemplate, vpnTemplate } from "./templates";

export interface AwsGalleryTemplate { id: string; title: string; description: string; build: () => aws.AwsTopology }

export const AWS_GALLERY: AwsGalleryTemplate[] = [
  { id: "empty", title: "Empty account", description: "No VPCs: build everything yourself.", build: aws.emptyTopology },
  {
    id: "public-private", title: "Public and private subnets", build: publicPrivateTemplate,
    description: "web-1 in a public subnet and app-1 in a private one, which reaches the internet through a NAT gateway. Run curl https://checkip.amazonaws.com on both and compare the addresses.",
  },
  {
    id: "peered-vpcs", title: "Three VPCs, two peering connections", build: peeringTemplate,
    description: "app and tools are both peered with data, each with its own routes and a security group rule that names a group in the other VPC. app-1 reaches db-1 on TCP 5432 but not mon-1: peering isn't transitive.",
  },
  {
    id: "s3-gateway-endpoint", title: "Private subnet with a gateway endpoint for S3", build: s3Template,
    description: "worker-1 reaches the bucket packetwalk-reports through a gateway endpoint, and everything else through a NAT gateway. Run aws s3 ls s3://packetwalk-reports, then curl https://checkip.amazonaws.com, and compare the paths on the map.",
  },
  {
    id: "resolver-outbound", title: "Names from another network's DNS server", build: resolverTemplate,
    description: "The VPC app forwards corp.example through an outbound Resolver endpoint to dns-1 in the VPC office. Run nslookup files.corp.example on app-1, then add an inbound endpoint for the other direction.",
  },
  {
    id: "application-load-balancer", title: "Web servers behind an Application Load Balancer", build: albTemplate,
    description: "The load balancer shop has a node in each of two public subnets, and web-1 and web-2 are in private ones. Send a request from its Test tab a few times, then stop web-1 and see every request go to web-2.",
  },
  {
    id: "transit-gateway", title: "Dev and prod apart, with shared services", build: tgwTemplate,
    description: "Three VPCs on one transit gateway with two route tables. dev-1 and prod-1 both reach repo-1 on TCP 443, and not each other, although every VPC sends all of 10.0.0.0/8 to the transit gateway.",
  },
  {
    id: "central-inspection", title: "Traffic between VPCs through a firewall", build: inspectTemplate,
    description: "app and data reach each other only through AWS Network Firewall in an inspection VPC, by way of a transit gateway. app-1 reaches db-1 on TCP 5432, and the firewall drops TCP 22. Turn off appliance mode on inspection's attachment and see what breaks.",
  },
  {
    id: "vpn-branch", title: "A branch over a Site-to-Site VPN", build: vpnTemplate,
    description: "A branch with two networks reaches orders-1 on TCP 443 through a virtual private gateway, with static routing and route propagation. Open the customer gateway's Test from on premises tab, then take one tunnel down, and then the other.",
  },
  {
    id: "direct-connect", title: "Direct Connect with a VPN as backup", build: dxTemplate,
    description: "A data centre reaches orders-1 on TCP 443 over a private virtual interface and a Direct Connect gateway, with a Site-to-Site VPN beside it. Test from the customer gateway's page, take the connection's link down, and test again: the VPN takes over.",
  },
  {
    id: "direct-connect-transit", title: "Direct Connect to many VPCs", build: dxTransitTemplate,
    description: "A data centre reaches orders-1 and stock-1 on TCP 443 over one transit virtual interface, by way of a Direct Connect gateway and a transit gateway. The two VPCs don't reach each other. Change the allowed prefix from 10.0.0.0/8 to 10.150.0.0/16 and see what breaks.",
  },
  {
    id: "landing-zone", title: "Landing zone with seven accounts", build: landingZoneTemplate,
    description: "An organization with accounts for security, the network and two workloads. shop-prod and shop-test share the network account's way out to the internet, and can't reach each other. You're sam, in the management account: switch to a role in another account at the top of the page.",
  },
  {
    id: "cloudformation-stack", title: "A network made by a CloudFormation stack", build: changeSetTemplate,
    description: "The stack orders made this VPC, and later gave it a second block with a subnet in it. Change something by hand, such as a rule of orders-app, and choose Detect drift on the stack's page. Or choose Update, change VpcCidr, and see what the change set would replace.",
  },
  {
    id: "pipeline", title: "A pipeline that deploys the network", build: pipelineTemplate,
    description: "The pipeline shop-network deploys a CloudFormation template from a repository. A second commit waits for an approval: open the pipeline, read what the change set would do, and approve or reject it. Then sign in as dana, who may only change the repository, and commit something.",
  },
  {
    id: "network-acl", title: "Private subnet behind a network ACL", build: aclTemplate,
    description: "api-1 (TCP 8080) sits behind a custom network ACL that lets the public subnet in, and lets the replies out on ports 1024-65535. Remove the outbound rule and see what breaks.",
  },
];

export const awsGalleryById = (id: string | undefined) => AWS_GALLERY.find((g) => g.id === id) ?? AWS_GALLERY[0];
