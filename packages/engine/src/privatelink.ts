// Storage accounts, private endpoints and the public DNS answers that go with them.
//
// Learn (storage-private-endpoints, "DNS changes for private endpoints"): once a private endpoint
// exists, public DNS answers <acct>.blob.core.windows.net with a CNAME to
// <acct>.privatelink.blob.core.windows.net. From a network whose DNS has the privatelink zone, that
// name resolves to the endpoint's private IP; from anywhere else it resolves to the public endpoint.
// Learn (storage-private-endpoints): creating a private endpoint doesn't block the public endpoint;
// disabling public network access does, while traffic through private endpoints is still allowed.
// Learn (private-link-faq): only TCP and UDP are supported for a private endpoint (no ping).

import { fdEndpointHost, FRONT_DOOR_IP } from "./fdNames";
import type { PrivateEndpoint, PrivateEndpointNetworkPolicies, StorageAccount, Subnet, Topology } from "./types";

export const BLOB_SUFFIX = "blob.core.windows.net";
export const BLOB_PRIVATELINK_ZONE = "privatelink.blob.core.windows.net";

export function storageAccounts(t: Topology): StorageAccount[] {
  return t.storageAccounts ?? [];
}

export function privateEndpoints(t: Topology): PrivateEndpoint[] {
  return t.privateEndpoints ?? [];
}

export const blobHost = (sa: StorageAccount) => `${sa.name.toLowerCase()}.${BLOB_SUFFIX}`;
export const blobPrivatelinkHost = (sa: StorageAccount) => `${sa.name.toLowerCase()}.${BLOB_PRIVATELINK_ZONE}`;

/**
 * The storage account's public endpoint address. Simulated from the documentation range
 * 192.0.2.0/24 so nobody mistakes it for a real Azure address.
 */
export function storagePublicIp(t: Topology, sa: StorageAccount): string {
  const i = storageAccounts(t).findIndex((s) => s.id === sa.id);
  return `192.0.2.${10 + Math.max(0, i) % 240}`;
}

export function storageByPublicIp(t: Topology, ip: string): StorageAccount | undefined {
  return storageAccounts(t).find((sa) => storagePublicIp(t, sa) === ip);
}

export function endpointByIp(t: Topology, ip: string): PrivateEndpoint | undefined {
  return privateEndpoints(t).find((pe) => pe.privateIp === ip);
}

export function endpointsFor(t: Topology, sa: StorageAccount): PrivateEndpoint[] {
  return privateEndpoints(t).filter((pe) => pe.storageAccountId === sa.id);
}

/** Learn (disable-private-endpoint-network-policy): which policies apply to private endpoints in a subnet. */
export function endpointPolicies(subnet: Subnet | undefined): { nsg: boolean; routeTable: boolean; value: PrivateEndpointNetworkPolicies } {
  const value = subnet?.privateEndpointNetworkPolicies ?? "Disabled";
  return { value, nsg: value === "Enabled" || value === "NetworkSecurityGroupEnabled", routeTable: value === "Enabled" || value === "RouteTableEnabled" };
}

/**
 * A simulated "what's my IP" site on the internet: curl it to see which public IP your traffic left
 * from (NAT gateway, firewall or default outbound access). Its address is in TEST-NET-1.
 */
export const WHATS_MY_IP = { name: "ifconfig.me", ip: "192.0.2.250" } as const;

export type PublicAnswer = { type: "A"; ip: string; account?: StorageAccount } | { type: "CNAME"; target: string; account: StorageAccount };

/**
 * What public DNS (as seen through Azure-provided DNS) answers for a name, if anything.
 * Only storage blob endpoints are simulated; other internet names aren't.
 */
export function publicDns(t: Topology, name: string): PublicAnswer | undefined {
  const n = name.trim().toLowerCase().replace(/\.$/, "");
  if (n === WHATS_MY_IP.name) return { type: "A", ip: WHATS_MY_IP.ip };
  // Front Door endpoints all answer on the simulated anycast address.
  for (const p of t.frontDoors ?? []) for (const ep of p.endpoints) if (n === fdEndpointHost(ep.name)) return { type: "A", ip: FRONT_DOOR_IP };
  for (const sa of storageAccounts(t)) {
    if (n === blobHost(sa)) {
      return endpointsFor(t, sa).length
        ? { type: "CNAME", target: blobPrivatelinkHost(sa), account: sa }
        : { type: "A", ip: storagePublicIp(t, sa), account: sa };
    }
    // Real public DNS CNAMEs this on to the storage cluster's public name; shown here as its address.
    if (n === blobPrivatelinkHost(sa) && endpointsFor(t, sa).length) return { type: "A", ip: storagePublicIp(t, sa), account: sa };
  }
  return undefined;
}
