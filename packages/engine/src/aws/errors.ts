import type { AwsTopology } from "./topology";

/**
 * Refusals, with the EC2 API's own codes. Each code used in this folder, and what it means, is on
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/errors-overview.html
 * That page has no code of its own for some refusals (an overlapping VPC CIDR block, for one). Those use InvalidParameterValue,
 * which it defines as "not valid, is unsupported, or cannot be used", with a message that explains the value.
 */
export interface AwsError { code: string; message: string }

/** An action's outcome: the new topology (the old one is never changed), or why AWS would refuse. `apiAction` is there when the change alone doesn't tell which API action it was (see `requiredActions`). */
export type Result = { topology: AwsTopology; id?: string; apiAction?: string; /** It has checked the permissions itself, one call at a time: see stacks.ts. */ authorized?: true; error?: undefined } | { error: AwsError };

export const refuse = (code: string, message: string): { error: AwsError } => ({ error: { code, message } });
