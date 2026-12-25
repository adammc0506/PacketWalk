import type { aws } from "@packetwalk/engine";

/** What nslookup leaves behind for lab steps: `dns:src:name:<addresses>`, or `nx` instead of addresses when there's no answer. */
export const lookupMark = (instanceId: string, lookup: NonNullable<aws.AwsCommandResult["lookup"]>): string => `dns:${instanceId}:${lookup.name}:${lookup.addresses.join(",") || "nx"}`;

/** The answer a load balancer gave or passed on: `http:src:<load balancer id>:<status>`. */
export const httpMark = (source: string, { loadBalancerId, status }: NonNullable<aws.AwsCommandResult["http"]>): string => `http:${source}:${loadBalancerId}:${status}`;

/** An edit that the policies refused: `refused:<account>:<action>`, and `scp-refused:` as well when a service control policy did it. None for other refusals. The words are those of `denied` in iam.ts. */
export function refusalMarks(account: string, error: aws.AwsError): string[] {
  const action = /is not authorized to perform: (\S+)/.exec(error.message)?.[1];
  return !action ? [] : [`refused:${account}:${action}`, ...(error.message.includes("a service control policy") || error.message.includes("no service control policy") ? [`scp-refused:${account}:${action}`] : [])];
}

/** The last connection test, for the map. Without React, so that labs and the engine's tests can use this file. */
export interface AwsLastTest {
  label: string;
  request: aws.AwsWalkRequest;
  trace: aws.AwsTrace;
  /** Instead of `testMarks`: a reachability analysis sends nothing, so it leaves marks of its own (`aws.analysisMarks`). */
  marks?: string[];
}

/**
 * What a test leaves behind for lab steps, which stay ticked after later edits. `src` is an instance's id, `dst` the address it tried, `what` "icmp" or such as "tcp-80":
 * - `test:src:dst`, whatever came of it
 * - `pass:src:dst:what`, `pass-via:<gateway id>:src:dst`, and `egress:src:<public address>` when it left the account
 * - `fail-at:<kind of step>:src:dst:what`, with `reply-` before the kind when the request arrived but its reply didn't
 * - `other-zone:src:dst:what` too, when a transit gateway brought the reply to an appliance in another zone than the request
 */
export function testMarks({ request: q, trace }: Pick<AwsLastTest, "request" | "trace">): string[] {
  const pair = `${q.source}:${q.destinationIp}`;
  const what = q.protocol === "icmp" ? "icmp" : `${q.protocol}-${q.port}`;
  if (trace.ok) return [`test:${pair}`, `pass:${pair}:${what}`, ...trace.hops.map((h) => `pass-via:${h}:${pair}`), ...(trace.egressIp ? [`egress:${q.source}:${trace.egressIp}`] : [])];
  const failed = [...trace.steps].reverse().find((s) => s.verdict === "fail");
  return [`test:${pair}`, ...(failed ? [`fail-at:${failed.reply ? "reply-" : ""}${failed.kind}:${pair}:${what}`] : []), ...(failed?.reply && failed.code === "TGW_ATTACH_VPC_AZ_RESTRICTION" ? [`other-zone:${pair}:${what}`] : [])];
}
