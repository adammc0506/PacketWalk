// What the AWS side saves in the browser, apart from Azure's saves. No browser or React here, so the engine's tests can check it.
import { aws } from "@packetwalk/engine";
import { awsGalleryById } from "./gallery";

export const AWS_KEYS = {
  /** The lab's network. Written once a lab has been started. */
  topology: "packetwalk.aws.topology.v1",
  guide: "packetwalk.aws.guide.v1",
  sandbox: "packetwalk.aws.sandbox.v1",
} as const;

export type AwsMode = "lab" | "sandbox";
export interface AwsGuide { mode: AwsMode; guided: boolean; visited: string[]; labId?: string; labsDone: string[] }
/** The `startId` of a sandbox that was built from templates, which are then in `templates`. */
export const FROM_TEMPLATE = "template";
/** CloudFormation: main.yaml, and the one for us-east-1 or an empty text. With `format` it's a Terraform configuration, all in `main`. */
export interface StartTemplates { main: string; edge: string; format?: "terraform" }
export const readTemplates = (x: StartTemplates): aws.ImportResult => (x.format === "terraform" ? aws.parseTerraform(x.main) : aws.parseCloudFormation(x.main, x.edge));
export interface AwsSandbox { topology: aws.AwsTopology; startId: string; visited: string[]; templates?: StartTemplates }

export const newGuide = (): AwsGuide => ({ mode: "sandbox", guided: false, visited: [], labsDone: [] });
export const newSandbox = (startId = "empty"): AwsSandbox => ({ topology: awsGalleryById(startId).build(), startId, visited: [] });
export const sandboxFrom = (templates: StartTemplates): AwsSandbox => ({ topology: readTemplates(templates).topology, startId: FROM_TEMPLATE, visited: [], templates });

/** The object in a save, or null if there is none or it's damaged. */
function parse(raw: string | null): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(raw ?? "null");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function parseTopology(raw: string | null): aws.AwsTopology | null {
  const t = parse(raw);
  return t && aws.normaliseTopology(t);
}

export const parseGuide = (raw: string | null): AwsGuide => ({ ...newGuide(), ...parse(raw) });

export function parseSandbox(raw: string | null): AwsSandbox {
  const s = { ...newSandbox(), ...parse(raw) };
  return { ...s, topology: aws.normaliseTopology(s.topology) };
}
