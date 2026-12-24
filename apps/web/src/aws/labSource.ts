import { AWS_LAB_GROUPS } from "../shared/labCatalogue";
import type { LabSource } from "../shared/labSource";

/** There are no AWS labs before step 2.4: the list is empty, so nothing here can be started. */
export const awsLabs: LabSource = {
  cloud: "aws", groups: AWS_LAB_GROUPS, finished: [], start: () => {}, begin: () => {}, openSandbox: () => {},
  lab: (id) => { throw new Error(`No AWS lab ${id}`); },
};
