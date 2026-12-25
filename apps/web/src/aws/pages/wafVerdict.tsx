import type { aws } from "@packetwalk/engine";

/** What AWS WAF made of a request, under the result of a test. `where` tells two of them apart. */
export const Verdict = ({ waf, where = "" }: { waf?: aws.WafVerdict; where?: string }) => (waf ? (
  <p>AWS WAF{where}: <strong>{waf.action === "block" ? "blocked" : "allowed"}</strong> by {waf.by ? <>rule {waf.by.rule}{waf.by.inGroup && <> (<code>{waf.by.inGroup}</code>)</>}</> : "the default action"}{waf.counted.length > 0 && <>, counted by {waf.counted.map((m) => m.inGroup ?? m.rule).join(", ")}</>}.</p>
) : null);
