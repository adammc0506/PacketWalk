/**
 * The one Region PacketWalk simulates. Code, name and three Availability Zones:
 * https://docs.aws.amazon.com/global-infrastructure/latest/regions/aws-regions.html
 */
export const REGION = { code: "eu-west-2", name: "Europe (London)" } as const;

/**
 * An Availability Zone's code is its Region code followed by a letter:
 * https://docs.aws.amazon.com/global-infrastructure/latest/regions/aws-availability-zones.html
 */
export const AVAILABILITY_ZONES: string[] = ["a", "b", "c"].map((letter) => REGION.code + letter);

/** Everything in the simulated AWS account. VPCs and the rest are added from step 1.1 of docs/aws-build.md. */
export interface AwsTopology {
  region: string;
}

export const emptyTopology = (): AwsTopology => ({ region: REGION.code });

/** Fill in what a save from an older version lacks. Everything already in it is kept. */
export const normaliseTopology = (t: Partial<AwsTopology>): AwsTopology => ({ ...emptyTopology(), ...t });
