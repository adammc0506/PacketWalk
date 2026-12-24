import type { Trace } from "@packetwalk/engine";

/** The last connection test. In its own file so that labs.ts, and the tests that read it, need no React. */
export interface LastTest {
  sourceVmId: string;
  destinationIp: string;
  label: string;
  trace: Trace;
}
