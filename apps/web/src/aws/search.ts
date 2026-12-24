// What the AWS search box finds: pages by name now, and resources from step 1.1. Pure, so the engine's tests can check it.
import type { SearchHit } from "../shared/search";
import { sharedHref } from "../shared/nav";
import { AWS_MENU } from "./menu";

export function awsSearch(q: string): SearchHit[] {
  const pages = AWS_MENU.flatMap((g) => g.links).map((l) => ({ to: l.to, name: l.label, type: "Page" }))
    .concat([{ to: sharedHref("labs"), name: "Labs", type: "Page" }, { to: sharedHref("compare"), name: "Compare Azure and AWS", type: "Page" }]);
  return pages.filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase()));
}
