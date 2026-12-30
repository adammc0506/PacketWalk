// The AWS side's page switch and its parts of the frame (menu, search and Region label).
import { useEffect } from "react";
import { aws } from "@packetwalk/engine";
import { SearchBox } from "../shared/searchBox";
import { useTitle } from "../shared/ui";
import { AwsNotFoundPage, ConsoleHomePage } from "./pages/home";
import { AwsGuideBar } from "./guide";
import { awsSearch } from "./search";
import { useAwsStore } from "./store";
import { BucketPage, BucketsPage } from "./pages/buckets";
import { DistributionPage, DistributionsPage } from "./pages/distributions";
import { EndpointPage, EndpointsPage } from "./pages/endpoints";
import { DhcpOptionsListPage, DhcpOptionsPage } from "./pages/dhcpOptions";
import { DxConnectionPage, DxConnectionsPage, DxGatewayPage, DxGatewaysPage, VirtualInterfacePage, VirtualInterfacesPage } from "./pages/directConnect";
import { ElasticIpPage, ElasticIpsPage } from "./pages/elasticIps";
import { AwsExportPage } from "./pages/export";
import { HostedZonePage, HostedZonesPage } from "./pages/hostedZones";
import { InstancePage, InstancesPage } from "./pages/instances";
import { IamRolePage, IamRolesPage } from "./pages/iamRoles";
import { IamPoliciesPage, IamPolicyPage, IamUserPage, IamUsersPage, UserSwitcher } from "./pages/iam";
import { InternetGatewayPage, InternetGatewaysPage } from "./pages/internetGateways";
import { AwsMapPage } from "./pages/map";
import { AwsLandingZonesPage } from "./pages/landingZones";
import { LoadBalancerPage, LoadBalancersPage } from "./pages/loadBalancers";
import { TargetGroupPage, TargetGroupsPage } from "./pages/targetGroups";
import { FirewallPage, FirewallPoliciesPage, FirewallPolicyPage, FirewallsPage, RuleGroupPage, RuleGroupsPage } from "./pages/networkFirewall";
import { NatGatewayPage, NatGatewaysPage } from "./pages/natGateways";
import { NetworkAclPage, NetworkAclsPage } from "./pages/networkAcls";
import { AccountsPage, OrganizationTargetPage, ScpPage, ScpsPage } from "./pages/organization";
import { PeeringPage, PeeringsPage } from "./pages/peerings";
import { PrefixListPage, PrefixListsPage } from "./pages/prefixLists";
import { ResourceSharePage, ResourceSharesPage } from "./pages/resourceShares";
import { ReachabilityPage } from "./pages/reachability";
import { ResolverEndpointPage, ResolverEndpointsPage, ResolverRulePage, ResolverRulesPage } from "./pages/resolver";
import { RouteTablePage, RouteTablesPage } from "./pages/routeTables";
import { SecurityGroupPage, SecurityGroupsPage } from "./pages/securityGroups";
import { StackPage, StacksPage } from "./pages/stacks";
import { PipelinePage, PipelinesPage } from "./pages/pipelines";
import { RepositoriesPage, RepositoryPage } from "./pages/repositories";
import { SubnetPage, SubnetsPage } from "./pages/subnets";
import { AttachmentPage, AttachmentsPage, TgwRouteTablePage, TgwRouteTablesPage, TransitGatewayPage, TransitGatewaysPage } from "./pages/transitGateways";
import { IpSetPage, IpSetsPage, WebAclPage, WebAclsPage } from "./pages/webAcls";
import { CustomerGatewayPage, CustomerGatewaysPage, VpnConnectionPage, VpnConnectionsPage, VpnGatewayPage, VpnGatewaysPage } from "./pages/vpn";
import { VpcPage, VpcsPage } from "./pages/vpcs";

export function AwsSearch() {
  const { topology } = useAwsStore();
  return <SearchBox find={(q) => awsSearch(q, topology)} label="Search AWS" noMatches="No matches" />;
}

/** The console shows the current Region's name in its navigation bar: https://docs.aws.amazon.com/awsconsolehelpdocs/latest/gsg/select-region-procedure.html */
export function RegionLabel() {
  const { topology: t } = useAwsStore();
  const account = t.organization?.accounts.find((a) => a.id === aws.currentAccountId(t));
  return <span className="region" title="The Region PacketWalk simulates">{account && <><span className="sr-only">Account: </span>{account.name} · </>}<span className="sr-only">Region: </span><span className="region-name">{aws.REGION.name} </span>{aws.REGION.code}</span>;
}

/** The right-hand end of the top bar. */
export const AwsTools = () => <><UserSwitcher /><RegionLabel /></>;

function AwsPage({ route: [kind, id, tab] }: { route: string[] }) {
  if (!kind) return <ConsoleHomePage />;
  if (kind === "map") return <AwsMapPage />;
  // The keys give each resource's page its own state (open forms, refusals).
  if (kind === "vpcs") return id ? <VpcPage key={id} id={id} tab={tab} /> : <VpcsPage />;
  if (kind === "subnets") return id ? <SubnetPage key={id} id={id} tab={tab} /> : <SubnetsPage />;
  if (kind === "routetables") return id ? <RouteTablePage key={id} id={id} tab={tab} /> : <RouteTablesPage />;
  if (kind === "internetgateways") return id ? <InternetGatewayPage key={id} id={id} tab={tab} /> : <InternetGatewaysPage />;
  if (kind === "natgateways") return id ? <NatGatewayPage key={id} id={id} tab={tab} /> : <NatGatewaysPage />;
  if (kind === "peerings") return id ? <PeeringPage key={id} id={id} tab={tab} /> : <PeeringsPage />;
  if (kind === "transitgateways") return id ? <TransitGatewayPage key={id} id={id} tab={tab} /> : <TransitGatewaysPage />;
  if (kind === "tgwattachments") return id ? <AttachmentPage key={id} id={id} tab={tab} /> : <AttachmentsPage />;
  if (kind === "tgwroutetables") return id ? <TgwRouteTablePage key={id} id={id} tab={tab} /> : <TgwRouteTablesPage />;
  if (kind === "vpngateways") return id ? <VpnGatewayPage key={id} id={id} tab={tab} /> : <VpnGatewaysPage />;
  if (kind === "customergateways") return id ? <CustomerGatewayPage key={id} id={id} tab={tab} /> : <CustomerGatewaysPage />;
  if (kind === "vpnconnections") return id ? <VpnConnectionPage key={id} id={id} tab={tab} /> : <VpnConnectionsPage />;
  if (kind === "directconnect") return id ? <DxConnectionPage key={id} id={id} tab={tab} /> : <DxConnectionsPage />;
  if (kind === "virtualinterfaces") return id ? <VirtualInterfacePage key={id} id={id} tab={tab} /> : <VirtualInterfacesPage />;
  if (kind === "dxgateways") return id ? <DxGatewayPage key={id} id={id} tab={tab} /> : <DxGatewaysPage />;
  if (kind === "elasticips") return id ? <ElasticIpPage key={id} id={id} tab={tab} /> : <ElasticIpsPage />;
  if (kind === "endpoints") return id ? <EndpointPage key={id} id={id} tab={tab} /> : <EndpointsPage />;
  if (kind === "buckets") return id ? <BucketPage key={id} id={id} tab={tab} /> : <BucketsPage />;
  if (kind === "instances") return id ? <InstancePage key={id} id={id} tab={tab} /> : <InstancesPage />;
  if (kind === "loadbalancers") return id ? <LoadBalancerPage key={id} id={id} tab={tab} /> : <LoadBalancersPage />;
  if (kind === "targetgroups") return id ? <TargetGroupPage key={id} id={id} tab={tab} /> : <TargetGroupsPage />;
  if (kind === "distributions") return id ? <DistributionPage key={id} id={id} tab={tab} /> : <DistributionsPage />;
  if (kind === "firewalls") return id ? <FirewallPage key={id} id={id} tab={tab} /> : <FirewallsPage />;
  if (kind === "firewallpolicies") return id ? <FirewallPolicyPage key={id} id={id} tab={tab} /> : <FirewallPoliciesPage />;
  if (kind === "rulegroups") return id ? <RuleGroupPage key={id} id={id} tab={tab} /> : <RuleGroupsPage />;
  if (kind === "webacls") return id ? <WebAclPage key={id} id={id} tab={tab} /> : <WebAclsPage />;
  if (kind === "ipsets") return id ? <IpSetPage key={id} id={id} tab={tab} /> : <IpSetsPage />;
  if (kind === "securitygroups") return id ? <SecurityGroupPage key={id} id={id} tab={tab} /> : <SecurityGroupsPage />;
  if (kind === "networkacls") return id ? <NetworkAclPage key={id} id={id} tab={tab} /> : <NetworkAclsPage />;
  if (kind === "prefixlists") return id ? <PrefixListPage key={id} id={id} tab={tab} /> : <PrefixListsPage />;
  if (kind === "dhcpoptions") return id ? <DhcpOptionsPage key={id} id={id} tab={tab} /> : <DhcpOptionsListPage />;
  if (kind === "hostedzones") return id ? <HostedZonePage key={id} id={id} tab={tab} /> : <HostedZonesPage />;
  if (kind === "resolverendpoints") return id ? <ResolverEndpointPage key={id} id={id} tab={tab} /> : <ResolverEndpointsPage />;
  if (kind === "resolverrules") return id ? <ResolverRulePage key={id} id={id} tab={tab} /> : <ResolverRulesPage />;
  if (kind === "iamusers") return id ? <IamUserPage key={id} id={id} tab={tab} /> : <IamUsersPage />;
  if (kind === "iamroles") return id ? <IamRolePage key={id} id={id} tab={tab} /> : <IamRolesPage />;
  if (kind === "iampolicies") return id ? <IamPolicyPage key={id} id={id} tab={tab} /> : <IamPoliciesPage />;
  if (kind === "accounts") return id ? <OrganizationTargetPage key={id} id={id} tab={tab} /> : <AccountsPage />;
  if (kind === "resourceshares") return id ? <ResourceSharePage key={id} id={id} tab={tab} /> : <ResourceSharesPage />;
  if (kind === "scps") return id ? <ScpPage key={id} id={id} tab={tab} /> : <ScpsPage />;
  if (kind === "landingzones") return <AwsLandingZonesPage />;
  if (kind === "reachability") return <ReachabilityPage />;
  if (kind === "stacks") return id ? <StackPage key={id} id={id} tab={tab} /> : <StacksPage />;
  if (kind === "repositories") return id ? <RepositoryPage key={id} id={id} tab={tab} /> : <RepositoriesPage />;
  if (kind === "pipelines") return id ? <PipelinePage key={id} id={id} tab={tab} /> : <PipelinesPage />;
  if (kind === "export") return <AwsExportPage />;
  return <AwsNotFoundPage />;
}

/** `route` is the address without `aws/`. */
export function AwsMain({ route }: { route: string[] }) {
  const { markVisited } = useAwsStore();
  const at = route.join("/");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (at) markVisited(at); }, [at]);
  useTitle("PacketWalk: learn AWS networking hands-on");
  return <><AwsGuideBar onHome={route.length === 0} /><AwsPage route={route} /></>;
}
