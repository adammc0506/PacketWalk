// "Equivalent in AWS: VPCs": on each list page, the same thing in the other cloud and a way to its row on the Compare page.
import { compareHref, pageHref, rowsFor, stateOf } from "./crosswalk";
import { CLOUD_NAMES, type Cloud } from "./nav";

export function Equivalent({ cloud, page }: { /** The cloud this page is in. */ cloud: Cloud; /** First part of the page's address. */ page: string }) {
  const rows = rowsFor(cloud, page);
  const other: Cloud = cloud === "azure" ? "aws" : "azure";
  if (!rows.length) return null;
  return (
    <p className="hint equivalent">
      Equivalent in {CLOUD_NAMES[other]}:{" "}
      {rows.map((r, i) => {
        const to = pageHref(r, other);
        return (
          <span key={r.id}>
            {i > 0 && "; "}
            {to ? <a href={to}>{r[other].name}</a> : r[other].name}{stateOf(r, other) === "coming" && " (coming)"}{" "}
            <a href={compareHref(r)} aria-label={`${r.azure.name} and ${r.aws.name}: what's different`}>what's different</a>
          </span>
        );
      })}
    </p>
  );
}
