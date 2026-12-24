// The AWS side's page switch and its parts of the frame (menu, search and Region label).
import { useEffect } from "react";
import { aws } from "@packetwalk/engine";
import { SearchBox } from "../shared/searchBox";
import { AwsNotFoundPage, ConsoleHomePage } from "./pages/home";
import { awsSearch } from "./search";
import { useAwsStore } from "./store";

export const AwsSearch = () => <SearchBox find={awsSearch} label="Search AWS" noMatches="No matches" />;

/** The console shows the current Region's name in its navigation bar: https://docs.aws.amazon.com/awsconsolehelpdocs/latest/gsg/select-region-procedure.html */
export const RegionLabel = () => (
  <span className="region" title="The Region PacketWalk simulates"><span className="sr-only">Region: </span><span className="region-name">{aws.REGION.name} </span>{aws.REGION.code}</span>
);

/** `route` is the address without `aws/`. */
export function AwsMain({ route }: { route: string[] }) {
  const { markVisited } = useAwsStore();
  const at = route.join("/");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (at) markVisited(at); }, [at]);
  useEffect(() => {
    const before = document.title;
    document.title = "PacketWalk: learn AWS networking hands-on";
    return () => { document.title = before; };
  }, []);
  return route.length === 0 ? <ConsoleHomePage /> : <AwsNotFoundPage />;
}
