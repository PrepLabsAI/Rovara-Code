// Read-only: what the release would change in an environment's Slack, sign-in and install settings, as was/now lines, without deploying anything (plan section 12, M5b).
//
//   npx tsx scripts/release-data/was-now.ts --env beta|production [--profile <aws profile>] [--region us-east-1]      exit 0 always, unless the stack cannot be read (1) or usage is wrong (2)
//
// It calls `aws cloudformation describe-stacks` and nothing else, on AgentXControlPlane and AgentXSlackOrchestrator, and prints the same text the release prints before it deploys. The environment is
// named by the caller and must be the account the profile points at: the release itself decides by account (releaseEnvironmentFor), this command only reads.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { RELEASE_ENVIRONMENTS, releaseSettingsPlan, type ReleaseEnvironment } from "./control-plane.js";
import type { liveParameters } from "./settings.js";

export const CONTROL_PLANE = "AgentXControlPlane";
export const ORCHESTRATOR = "AgentXSlackOrchestrator";
type Described = Parameters<typeof liveParameters>[0];
export type DescribeStack = (stack: string) => Described;

/** The release's one report for both stacks, from what the stacks hold now and the release's environment (an id typed there shows as a change). A sign-in difference shows in its last line; nothing is refused here. */
export function wasNowReport(env: ReleaseEnvironment, describe: DescribeStack, nowMs: number, environment: Readonly<Record<string, string | undefined>> = process.env): string {
  return releaseSettingsPlan({ env, controlPlaneStack: CONTROL_PLANE, orchestratorStack: ORCHESTRATOR, controlPlane: describe(CONTROL_PLANE), orchestrator: describe(ORCHESTRATOR), environment, nowMs }).report;
}

/** `aws cloudformation describe-stacks` for one stack: undefined when it does not exist, an error for anything else. */
export function describeWithAws(profile: string | undefined, region: string): DescribeStack {
  return (stack) => {
    const args = ["cloudformation", "describe-stacks", "--region", region, "--stack-name", stack, "--query", "Stacks[0]", "--output", "json", ...(profile === undefined ? [] : ["--profile", profile])];
    const result = spawnSync("aws", args, { encoding: "utf8" });
    if (result.status === 0) return JSON.parse(result.stdout) as Described;
    if (result.stderr.includes("does not exist")) return undefined;
    throw new Error(`could not read ${stack}: ${result.stderr.trim()}`);
  };
}

export function runWasNow(argv: readonly string[], write: (text: string) => void = (text) => process.stdout.write(text), describe?: DescribeStack): number {
  const value = (flag: string): string | undefined => { const index = argv.indexOf(flag); return index < 0 ? undefined : argv[index + 1]; };
  const env = value("--env");
  const known = new Set(["--env", "--profile", "--region"]);
  const stray = argv.some((arg, index) => arg.startsWith("--") ? !known.has(arg) : !known.has(argv[index - 1] ?? ""));
  if (stray || env === undefined || !(RELEASE_ENVIRONMENTS as readonly string[]).includes(env)) {
    write("usage: npx tsx scripts/release-data/was-now.ts --env beta|production [--profile <aws profile>] [--region us-east-1]\n");
    return 2;
  }
  try {
    write(`release settings, was/now for ${env} (read only):\n${wasNowReport(env as ReleaseEnvironment, describe ?? describeWithAws(value("--profile"), value("--region") ?? "us-east-1"), Date.now())}`);
    return 0;
  } catch (error) {
    write(`was/now: FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = runWasNow(process.argv.slice(2));
