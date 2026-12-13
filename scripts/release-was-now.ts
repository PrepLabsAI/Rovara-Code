// Prints, for every install parameter a release sets on the control plane, what the live stack holds ("was"), what the release sets ("now") or "same" (scripts/release-data/control-plane.ts parameterWasNowLines),
// and the runtime stack's: the OpenRouter secret (set or not set, never its value) and the worker and executor images the release builds or reuses (runtimeApprovalLines).
// The production pipeline's preflight runs it BEFORE the approval gate and puts the one-line form in the approval summary, so the approver sees the change before approving. It changes nothing in AWS (one DescribeStacks
// on each of the two stacks, read-only) and never fails the preflight on a read problem: it says so in the line instead.
//
//   npx tsx scripts/release-was-now.ts --environment beta|production --region <region> [--summary]
//     default: the lines, one per parameter, on stdout.
//     --summary: the lines on stderr (for the build log) and ONE line on stdout (for the approval summary).
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { CONTROL_PLANE_RELEASE_PARAMETERS, parameterWasNowLines, runtimeApprovalLines, type ReleaseEnvironment } from "./release-data/control-plane.js";

const STACK = "AgentXControlPlane";
const RUNTIME_STACK = "AgentXProductionRuntime";
const readFailed = (stack: string): string => `could not be compared: the live ${stack} could not be read`;

/** The live stack's parameters, or undefined when it could not be read (a missing stack reads as none held). */
function liveParameters(region: string, stack: string): Record<string, string> | undefined | "missing" {
  const run = spawnSync("aws", ["cloudformation", "describe-stacks", "--stack-name", stack, "--region", region, "--query", "Stacks[0].Parameters", "--output", "json"], { encoding: "utf8" });
  if (run.status !== 0) return /does not exist/u.test(run.stderr) ? "missing" : undefined;
  const rows = JSON.parse(run.stdout) as Array<{ ParameterKey: string; ParameterValue: string }> | null;
  return Object.fromEntries((rows ?? []).map((row) => [row.ParameterKey, row.ParameterValue]));
}

type Live = Record<string, string> | undefined | "missing";

/** The words for one environment: the lines of every parameter of the control plane and of the runtime stack, or the read-failure words of the stack that could not be read. */
export function wasNowReport(environment: ReleaseEnvironment, live: Live, runtime: Live): string[] {
  const read = (stack: Live) => (name: string): string | undefined => (stack === "missing" || stack === undefined ? undefined : stack[name]);
  return [
    ...(live === undefined ? [`  install parameters ${readFailed("control plane")} (${Object.keys(CONTROL_PLANE_RELEASE_PARAMETERS[environment]).join(", ")} are set by this release)`] : parameterWasNowLines(environment, read(live))),
    ...(runtime === undefined ? [`  runtime install parameters ${readFailed("runtime stack")} (OpenRouterSecretArn, WorkerImageUri and ExecutorImageUri are set by this release)`] : runtimeApprovalLines(environment, read(runtime))),
  ];
}

/** The lines as one line for the approval summary. */
export const oneLine = (lines: readonly string[]): string => lines.map((line) => line.trim()).join("; ");

function main(argv: readonly string[]): number {
  const value = (flag: string): string | undefined => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const environment = value("--environment");
  const region = value("--region");
  if ((environment !== "beta" && environment !== "production") || region === undefined || !/^[a-z]{2}(-[a-z]+)+-[0-9]$/u.test(region)) {
    process.stderr.write("usage: npx tsx scripts/release-was-now.ts --environment beta|production --region <region> [--summary]\n");
    return 2;
  }
  const lines = wasNowReport(environment, liveParameters(region, STACK), liveParameters(region, RUNTIME_STACK));
  if (argv.includes("--summary")) {
    process.stderr.write(`Install parameters this release sets on ${STACK} and ${RUNTIME_STACK} (${environment}):\n${lines.join("\n")}\n`);
    process.stdout.write(`${oneLine(lines)}\n`);
  } else {
    process.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
