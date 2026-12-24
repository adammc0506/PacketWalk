// The side menu: which group each page sits in, and which groups are open.
// Data and pure functions only, so the engine's tests can check them.
import { href, sharedHref } from "./nav";

export interface MenuLink { to: string; label: string; icon: string; /** First part of the address: "" is Home. */ key: string }
export interface MenuGroup { id: string; label: string; links: MenuLink[] }

const link = (key: string, label: string, icon: string, to = key ? href(key) : href()): MenuLink => ({ to, label, icon, key });

export const AZURE_MENU: MenuGroup[] = [
  { id: "start", label: "Start", links: [
    link("", "Home", "i-home"),
    link("labs", "Labs", "i-lab", sharedHref("labs")),
    link("landingzones", "Landing zones explained", "i-lz"),
    link("topology", "Topology", "i-map"),
    link("all", "All resources", "i-all"),
  ] },
  { id: "networking", label: "Networking", links: [
    link("vnets", "Virtual networks", "i-vnet"),
    link("vms", "Virtual machines", "i-vm"),
    link("routetables", "Route tables", "i-rt"),
    link("natgateways", "NAT gateways", "i-nat"),
    link("routeservers", "Route Servers", "i-rs"),
    link("privateendpoints", "Private endpoints", "i-pe"),
    link("storage", "Storage accounts", "i-st"),
    link("troubleshoot", "Connection troubleshoot", "i-watch"),
  ] },
  { id: "security", label: "Security", links: [
    link("nsgs", "Network security groups", "i-nsg"),
    link("firewalls", "Firewalls", "i-fw"),
    link("fwpolicies", "Firewall policies", "i-fwp"),
    link("wafpolicies", "WAF policies", "i-waf"),
  ] },
  { id: "dns", label: "DNS", links: [
    link("dnszones", "Private DNS zones", "i-dns"),
    link("dnsresolvers", "DNS private resolvers", "i-dnspr"),
    link("dnsrulesets", "DNS forwarding rulesets", "i-dnsfrs"),
  ] },
  { id: "hybrid", label: "Hybrid", links: [
    link("vpngateways", "Virtual network gateways", "i-vgw"),
    link("localgateways", "Local network gateways", "i-lgw"),
    link("connections", "Connections", "i-cn"),
    link("ercircuits", "ExpressRoute circuits", "i-erc"),
  ] },
  { id: "delivery", label: "Delivery", links: [
    link("loadbalancers", "Load balancers", "i-lb"),
    link("appgateways", "Application gateways", "i-agw"),
    link("frontdoors", "Front Door profiles", "i-afd"),
  ] },
  { id: "governance", label: "Governance", links: [
    link("managementgroups", "Management groups", "i-mg"),
    link("policy", "Policy", "i-policy"),
    link("subscription", "Subscriptions", "i-sub"),
    link("resourcegroup", "Resource groups", "i-rg"),
  ] },
  { id: "identity", label: "Identity", links: [
    link("directory", "Directory (users, devices)", "i-dir"),
  ] },
  { id: "code", label: "Code", links: [
    link("export", "Export template", "i-code"),
    link("devops", "DevOps (repo, pipelines)", "i-devops"),
  ] },
];

/** The group holding the page whose address starts with `key` ("" is Home). */
export const groupOf = (menu: MenuGroup[], key: string): string | undefined =>
  menu.find((g) => g.links.some((l) => l.key === key))?.id;

/** The remembered groups from storage: anything unreadable or unknown is ignored. */
export function parseOpenGroups(menu: MenuGroup[], raw: string | null): string[] {
  try {
    const saved: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(saved) ? menu.map((g) => g.id).filter((id) => saved.includes(id)) : [];
  } catch {
    return [];
  }
}

/** The list with `id` in it, or not. */
export const withGroup = (open: string[], id: string, isOpen: boolean): string[] =>
  isOpen ? [...open.filter((x) => x !== id), id] : open.filter((x) => x !== id);
