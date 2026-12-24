import { useEffect, useState } from "react";
import { routeOf } from "./nav";

/** Tiny hash router: #/azure/vnets/vnet-hub/subnets → ["vnets", "vnet-hub", "subnets"]. AWS pages keep their "aws" in front. */
export function useRoute(): string[] {
  const read = () => routeOf(window.location.hash);
  const [parts, setParts] = useState(read);
  useEffect(() => {
    const on = () => setParts(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return parts;
}
