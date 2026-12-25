// For the tests of exports: does a network come back from its own CloudFormation templates?
import { expect } from "vitest";
import { aws } from "../../src";

/** Ids, and the names AWS makes up, are new each time. So are comments with those in them. */
const settled = (text: string): string => text.replace(/^\s*#.*\n/gm, "").replace(/\b[a-z-]+-[0-9a-f]{17}\b/g, "ID").replace(/packetwalk-E[0-9A-Z]+-/g, "packetwalk-E-").replace(/[A-Za-z0-9-]+\.(elb\.[a-z0-9-]+|[a-z0-9-]+\.elb)\.amazonaws\.com/g, "ELB");

/** Exports, imports and exports again: both templates have to be the same. Returns what came back. */
export function survives(t: aws.AwsTopology): aws.ImportResult {
  const text = aws.toCloudFormation(t), edge = aws.toCloudFormationEdge(t), back = aws.parseCloudFormation(text, edge);
  expect(back.errors).toEqual([]);
  // With an organization: the management account's own part.
  const view = aws.accountView(back.topology);
  expect(settled(aws.toCloudFormation(view))).toBe(settled(text));
  expect(settled(aws.toCloudFormationEdge(view))).toBe(settled(edge));
  expect(aws.validate(back.topology)).toEqual([]);
  // Nothing in it was too much, or in the wrong order for AWS.
  expect(back.notes.filter((n) => /^Left out|^Not made|not simulated|DependsOn/.test(n))).toEqual([]);
  return back;
}
