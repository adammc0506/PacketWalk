// Front Door endpoint host names (kept apart from frontDoor.ts so privatelink.ts's public DNS can use them).
// Learn (frontdoor/endpoint): "<endpoint name>-<pseudorandom hash>.z01.azurefd.net"; with the default
// TenantReuse scope, endpoints with the same name in the tenant get the same label.

export const FD_BASE_DOMAIN = "z01.azurefd.net";
/** The simulated anycast address every Front Door endpoint resolves to (TEST-NET-1, outside the storage range). */
export const FRONT_DOOR_IP = "192.0.2.251";
/** The simulated AzureFrontDoor.Backend service tag: Front Door's connections to origins come from here. */
export const FRONT_DOOR_BACKEND_PREFIX = "192.0.2.0/29";
export const FRONT_DOOR_BACKEND_IP = "192.0.2.4";

/** A 16-character label like Front Door's (e.g. myendpoint-mdjf2jfgjf82mnzx), stable for an endpoint name. */
function label(name: string): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  let h = 0x811c9dc5;
  let out = "";
  const seed = name.toLowerCase();
  for (let i = 0; out.length < 16; i++) {
    h = Math.imul(h ^ (seed.charCodeAt(i % Math.max(1, seed.length)) + i), 0x01000193) >>> 0;
    out += abc[h % abc.length];
  }
  return out;
}

export const fdEndpointHost = (endpointName: string) => `${endpointName.toLowerCase()}-${label(endpointName)}.${FD_BASE_DOMAIN}`;

