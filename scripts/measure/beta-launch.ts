// MEASURE (launch part): starts a SMALL number of real x86 machines on BETA, times what a task machine does before it can work, reads its memory use under a known load, and ALWAYS terminates them.
//
//   npx tsx scripts/measure/beta-launch.ts --env <name> | --legacy --region <region> --profile <aws profile> --account <12 digits> --beta-account <12 digits | ROVARA_BETA_ACCOUNT>
//     --image <ecr image uri with a linux/amd64 manifest> --out <path outside every git work tree>
//     [--count 2] [--size x86_64-2-8|x86_64-4-16|x86_64-8-32] (default: the standard size, 2 vCPU / 8 GB) [--probe-mib 2048] [--timeout-min 25] [--subnet subnet-...] [--refuse-account <12 digits>] [--plan] [--force]
//
// What it measures per machine (the controller runs it; nothing here runs on a person's machine but the AWS CLI calls):
//   start        the RunInstances call -> the machine reports `running` -> its first line of boot code -> Docker installed and answering (the same `dnf install docker` the worker's boot does)
//   image pull   ECR login and `docker pull` of --image on a fresh machine (seconds), and the image's size on disk
//   memory       a container that touches a known amount of memory (--probe-mib), while the machine's used memory (MemTotal minus MemAvailable, the formula the worker's meter uses) is sampled each second:
//                the report shows the base, the peak and the difference, so the meter can be trusted before sizes are picked from it
//   cost         machine seconds of the run, at the pinned hourly price
// How it reads the machine: the boot code writes `rovara-measure: key=value` lines to the console, and the script reads the console output (EC2 shows it with a delay of up to a few minutes).
//
// Safety, in this order:
//   1. `--account` and `--beta-account` are both required and must be equal; `--refuse-account` names accounts this run must never touch. The first AWS call is `sts get-caller-identity`; any other account stops the run
//      (exit 2) before anything else is called. Inherited AWS credential variables are removed: only `--profile` applies. Only the last four digits of an account are printed or written.
//   2. Only the calls in LAUNCH_VERBS run, through a guard: at most MAX_MACHINES machines for the whole run, only the three x86 sizes below, every machine tagged `rovara-measure`, and a terminate names only
//      machines this run started.
//   3. Whatever happens (a failed call, a timeout, Ctrl-C), the machines it started are terminated, and the report says whether each one was confirmed gone. The boot code also shuts the machine down by
//      itself after --timeout-min (the launch template makes a shutdown a termination).
//   4. `--plan` calls STS and the read calls only, prints what it would start, and starts nothing.
// Exit 0: every machine reported and was cleaned up; 1: something was not measured or a machine was not confirmed gone (the report says which); 2: bad arguments or the account check failed.
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { STACK_PARTS, environmentStackName } from "../../packages/contracts/src/environments.js";
import { MACHINE_LAUNCH_AMI_PARAMETER, MACHINE_LAUNCH_TYPES } from "../../packages/contracts/src/machine-size-launch.js";
import { MACHINE_HOURLY_USD } from "../../packages/contracts/src/machine-size-price.js";
import { MACHINE_SIZE_ROWS } from "../../packages/contracts/src/machine-size.js";
import { MACHINE_DEFAULT_ROW } from "../../packages/contracts/src/machine-pick.js";
import {
  LEGACY_STACKS, cliRunner, environmentArg, flagValue, flagValues, outsideRepo, requiredFlag, accountValue, summarize, writeReport,
  type AwsRunner, type Summary,
} from "./beta-baseline.js";

/** The only calls this script makes, as `<service> <operation>`. */
export const LAUNCH_VERBS: ReadonlySet<string> = new Set([
  "sts get-caller-identity", "cloudformation describe-stacks", "ssm get-parameter", "ecr describe-images",
  "ec2 run-instances", "ec2 describe-instances", "ec2 get-console-output", "ec2 terminate-instances",
]);
/** The most machines one run may start, and the only sizes it may start. */
export const MAX_MACHINES = 3;
export const LAUNCH_SIZES: readonly string[] = ["x86_64-2-8", "x86_64-4-16", "x86_64-8-32"];
export const MEASURE_TAG = "rovara-measure";

// ---------------------------------------------------------------------------------------------
// The guard: what a run may start and stop
// ---------------------------------------------------------------------------------------------

export class RefusedCall extends Error {}

const valueAfter = (args: readonly string[], flag: string): string | undefined => { const at = args.indexOf(flag); return at < 0 ? undefined : args[at + 1]; };

/**
 * Wraps a runner so that nothing but this script's own calls can happen: an allowed verb only; a start of at most MAX_MACHINES in all, of an allowed size, tagged for this run; a terminate or describe or
 * console read only of machines this run started. The machines it started are those the run-instances answer names.
 */
export function launchGuard(inner: AwsRunner): AwsRunner & { launched(): readonly string[] } {
  const launched: string[] = [];
  let count = 0;
  const allowedInstanceTypes = new Set(LAUNCH_SIZES.map((id) => MACHINE_LAUNCH_TYPES[id]!.instanceType));
  const ours = (ids: readonly string[]): boolean => ids.length > 0 && ids.every((id) => launched.includes(id));
  const checkStart = (args: readonly string[]): number => {
    const asked = Number(valueAfter(args, "--count"));
    if (!Number.isInteger(asked) || asked < 1 || count + asked > MAX_MACHINES) throw new RefusedCall(`a run starts at most ${String(MAX_MACHINES)} machines`);
    if (!allowedInstanceTypes.has(valueAfter(args, "--instance-type") ?? "")) throw new RefusedCall("that machine type is not one this script starts");
    if (!(valueAfter(args, "--tag-specifications") ?? "").includes(`Key=${MEASURE_TAG},`)) throw new RefusedCall("machines must be tagged for this run");
    return asked;
  };
  const checkOwnership = (verb: string, args: readonly string[]): void => {
    const ids = verb === "ec2 get-console-output" ? [valueAfter(args, "--instance-id") ?? ""] : args.slice(args.indexOf("--instance-ids") + 1).filter((a) => a.startsWith("i-"));
    if ((verb === "ec2 terminate-instances" || verb === "ec2 describe-instances" || verb === "ec2 get-console-output") && !ours(ids)) throw new RefusedCall("only machines this run started can be read or stopped");
  };
  return {
    launched: () => launched,
    async aws(args) {
      const verb = `${args[0] ?? ""} ${args[1] ?? ""}`;
      if (!LAUNCH_VERBS.has(verb)) throw new RefusedCall(`"aws ${verb.trim()}" is not a call this script makes`);
      if (verb !== "ec2 run-instances") { checkOwnership(verb, args); return inner.aws(args); }
      const asked = checkStart(args);
      count += asked;
      const answer = (await inner.aws(args)) as { Instances?: Array<{ InstanceId?: unknown }> };
      for (const instance of answer.Instances ?? []) if (typeof instance.InstanceId === "string") launched.push(instance.InstanceId);
      return answer;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

export interface LaunchArgs {
  env: string | undefined; legacy: boolean; region: string; profile: string; account: string; image: string; out: string;
  count: number; size: string; probeMiB: number; timeoutMin: number; subnet: string | undefined; plan: boolean; force: boolean; refuseAccounts: string[];
}

const IMAGE_PATTERN = /^(\d{12})\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com\/([a-z0-9][a-z0-9._/-]{1,200})(?::[A-Za-z0-9._-]{1,128}|@sha256:[0-9a-f]{64})$/u;
const SUBNET_PATTERN = /^subnet-[0-9a-f]{8,17}$/u;
const wholeNumber = (argv: readonly string[], name: string, fallback: number, low: number, high: number): number => {
  const text = flagValue(argv, name);
  const value = text === undefined ? fallback : Number(text);
  if (!Number.isInteger(value) || value < low || value > high) throw new Error(`${name} must be a whole number from ${String(low)} to ${String(high)}`);
  return value;
};

export function parseLaunchArgs(argv: readonly string[], repoRoot: string, environment: Readonly<Record<string, string | undefined>> = {}): LaunchArgs {
  const legacy = argv.includes("--legacy");
  const env = environmentArg(argv, legacy);
  const region = requiredFlag(argv, "--region", "<region>");
  if (!/^[a-z]{2}-[a-z]+-\d$/u.test(region)) throw new Error("--region is not a region name");
  const profile = requiredFlag(argv, "--profile", "<aws profile>");
  const account = accountValue(requiredFlag(argv, "--account", "<12-digit account id the profile must resolve to>"), "--account");
  const betaText = flagValue(argv, "--beta-account") ?? environment["ROVARA_BETA_ACCOUNT"];
  if (betaText === undefined || betaText === "") throw new Error("--beta-account (or ROVARA_BETA_ACCOUNT) is required: this script starts machines and runs only on the beta account");
  if (accountValue(betaText, "--beta-account") !== account) throw new Error("--account is not the beta account; this script runs only on beta");
  const refuseAccounts = flagValues(argv, "--refuse-account").map((a) => accountValue(a, "--refuse-account"));
  if (refuseAccounts.includes(account)) throw new Error("--account is on the --refuse-account list");
  const image = requiredFlag(argv, "--image", "<ecr image uri>");
  const imageParts = IMAGE_PATTERN.exec(image);
  if (imageParts === null) throw new Error("--image must be an ECR image uri with a tag or a sha256 digest");
  if (imageParts[1] !== account || imageParts[2] !== region) throw new Error("--image must be in the same account and region as the run");
  const size = flagValue(argv, "--size") ?? MACHINE_DEFAULT_ROW;
  if (!LAUNCH_SIZES.includes(size)) throw new Error(`--size must be one of ${LAUNCH_SIZES.join(", ")}`);
  const subnet = flagValue(argv, "--subnet");
  if (subnet !== undefined && !SUBNET_PATTERN.test(subnet)) throw new Error("--subnet is not a subnet id");
  const memoryMiB = MACHINE_SIZE_ROWS.find((row) => row.id === size)!.memoryGiB * 1024;
  const probeMiB = wholeNumber(argv, "--probe-mib", 2048, 256, 8192);
  if (probeMiB > memoryMiB * 0.5) throw new Error("--probe-mib may be at most half of the machine's memory");
  return {
    env, legacy, region, profile, account, image, size, subnet, probeMiB, refuseAccounts,
    out: outsideRepo(requiredFlag(argv, "--out", "<path without extension>"), repoRoot),
    count: wholeNumber(argv, "--count", 2, 1, MAX_MACHINES), timeoutMin: wholeNumber(argv, "--timeout-min", 25, 10, 45),
    plan: argv.includes("--plan"), force: argv.includes("--force"),
  };
}

// ---------------------------------------------------------------------------------------------
// The code the machine runs at boot
// ---------------------------------------------------------------------------------------------

/** The boot code of a measured machine. It uses only values this script validated (a run id, an ECR uri, a region, a number), each in single quotes. */
export function bootScript(input: { runId: string; image: string; region: string; probeMiB: number; timeoutMin: number }): string {
  const { runId, image, region, probeMiB, timeoutMin } = input;
  if (!/^[a-z0-9-]{8,40}$/u.test(runId) || !IMAGE_PATTERN.test(image) || !/^[a-z]{2}-[a-z]+-\d$/u.test(region)) throw new Error("boot script input is not in the shape this script writes");
  return `#!/bin/bash
# rovara-measure boot code: it measures and reports to the console; it never starts a worker.
set -u
RUN='${runId}'; IMAGE='${image}'; REGION='${region}'; PROBE=${String(probeMiB)}
m() { printf 'rovara-measure: %s\\n' "$*" | tee /dev/console >&2; }
now() { date +%s.%N; }
used() { awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{printf "%d", (t-a)/1024}' /proc/meminfo; }
( sleep ${String(timeoutMin * 60)}; m "backstop_shutdown=$(now)"; shutdown -h now ) &
m "run=$RUN started=$(now) arch=$(uname -m) mem_total_mib=$(awk '/^MemTotal:/{printf "%d", $2/1024}' /proc/meminfo) vcpu=$(nproc)"
timeout 300 dnf install -y docker >/dev/null 2>&1; m "docker_install_rc=$? docker_installed=$(now)"
systemctl start docker; for i in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 1; done
m "docker_ready=$(now)"
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "\${IMAGE%%/*}" >/dev/null 2>&1; m "login_rc=$? login_done=$(now)"
P0=$(now); timeout 900 docker pull "$IMAGE" >/dev/null 2>&1; PRC=$?; P1=$(now)
m "pull_rc=$PRC pull_start=$P0 pull_end=$P1 image_bytes=$(docker image inspect --format '{{.Size}}' "$IMAGE" 2>/dev/null || echo 0) docker_arch=$(docker image inspect --format '{{.Architecture}}' "$IMAGE" 2>/dev/null || echo none)"
BASE=$(used); echo "$BASE" > /tmp/measure-peak
( while :; do u=$(used); p=$(cat /tmp/measure-peak); [ "$u" -gt "$p" ] && echo "$u" > /tmp/measure-peak; sleep 1; done ) & SAMPLER=$!
Q0=$(now)
timeout 300 docker run --rm --entrypoint node "$IMAGE" -e "const b=Buffer.alloc($PROBE*1048576,1);setTimeout(()=>process.stdout.write(String(b.length)),3000)" >/dev/null 2>&1; QRC=$?
Q1=$(now); sleep 1; kill "$SAMPLER" 2>/dev/null
m "probe_rc=$QRC probe_mib=$PROBE base_used_mib=$BASE peak_used_mib=$(cat /tmp/measure-peak) probe_start=$Q0 probe_end=$Q1"
m "done=$(now)"
shutdown -h +2
`;
}

// ---------------------------------------------------------------------------------------------
// Reading what a machine reported
// ---------------------------------------------------------------------------------------------

/** The `key=value` pairs of every `rovara-measure:` line of a console output, later lines winning. */
export function parseMarkers(consoleOutput: string): Record<string, string> {
  const pairs: Record<string, string> = {};
  for (const line of consoleOutput.split(/\r?\n/u)) {
    const at = line.indexOf("rovara-measure: ");
    if (at < 0) continue;
    for (const token of line.slice(at + "rovara-measure: ".length).trim().split(/\s+/u)) {
      const eq = token.indexOf("=");
      if (eq > 0) pairs[token.slice(0, eq)] = token.slice(eq + 1);
    }
  }
  return pairs;
}

export interface MachineMeasurement {
  instanceType: string;
  /** Seconds from the start call to the machine's first line of boot code. */
  startToBootCodeSec: number | null;
  /** Seconds from the start call to EC2 saying `running`. */
  startToRunningSec: number | null;
  dockerInstallSec: number | null;
  dockerReadySec: number | null;
  pullSec: number | null;
  pullOk: boolean | null;
  imageDiskMiB: number | null;
  imageArchitecture: string | null;
  probeMiB: number | null;
  baseUsedMiB: number | null;
  peakUsedMiB: number | null;
  /** Peak minus base, and how far it is from the probe size (percent of the probe size). */
  probeDeltaMiB: number | null;
  probeErrorPercent: number | null;
  probeOk: boolean | null;
  /** Seconds from the start call to a finished measurement (ready for work). */
  startToDoneSec: number | null;
  reported: boolean;
}

const num = (value: string | undefined): number | null => { if (value === undefined) return null; const n = Number(value); return Number.isFinite(n) ? n : null; };
const diff = (later: number | null, earlier: number | null): number | null => (later === null || earlier === null ? null : Math.round((later - earlier) * 10) / 10);

/** The measurements of one machine from its console markers and the epoch second (as a number) of the start call. */
export function measurementOf(instanceType: string, markers: Readonly<Record<string, string>>, startedAtSec: number, runningAtSec: number | null): MachineMeasurement {
  const started = num(markers["started"]);
  const probeMiB = num(markers["probe_mib"]);
  const base = num(markers["base_used_mib"]);
  const peak = num(markers["peak_used_mib"]);
  const delta = peak === null || base === null ? null : peak - base;
  const done = num(markers["done"]);
  return {
    instanceType,
    startToBootCodeSec: diff(started, startedAtSec),
    startToRunningSec: diff(runningAtSec, startedAtSec),
    dockerInstallSec: diff(num(markers["docker_installed"]), started),
    dockerReadySec: diff(num(markers["docker_ready"]), started),
    pullSec: diff(num(markers["pull_end"]), num(markers["pull_start"])),
    pullOk: markers["pull_rc"] === undefined ? null : markers["pull_rc"] === "0",
    imageDiskMiB: num(markers["image_bytes"]) === null || num(markers["image_bytes"]) === 0 ? null : Math.round(num(markers["image_bytes"])! / 1048576),
    imageArchitecture: markers["docker_arch"] ?? null,
    probeMiB, baseUsedMiB: base, peakUsedMiB: peak,
    probeDeltaMiB: delta,
    probeErrorPercent: delta === null || probeMiB === null || probeMiB === 0 ? null : Math.round(((delta - probeMiB) / probeMiB) * 1000) / 10,
    probeOk: markers["probe_rc"] === undefined ? null : markers["probe_rc"] === "0",
    startToDoneSec: diff(done, startedAtSec),
    reported: done !== null,
  };
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

export interface LaunchPlan {
  size: string; instanceType: string; count: number; image: string; imageStoredMiB: number | null; launchTemplateId: string; subnet: string; ami: string; hourlyUsd: number | null; probeMiB: number; timeoutMin: number;
}
export interface MachineRecord {
  instanceId: string;
  measurement: MachineMeasurement;
  /** Whether EC2 confirmed the machine shutting down or terminated after the clean-up. */
  cleanedUp: boolean;
  /** How long the machine existed, from the start call to the clean-up call, in seconds. */
  lifetimeSec: number | null;
}
export interface LaunchReport {
  schemaVersion: 1;
  region: string;
  environment: string;
  accountEnding: string;
  at: string;
  plan: LaunchPlan | null;
  planOnly: boolean;
  machines: MachineRecord[];
  summary: { startToRunningSec: Summary; startToDoneSec: Summary; pullSec: Summary; dockerInstallSec: Summary; probeErrorPercent: Summary };
  /** Machine seconds of the run at the pinned hourly price (60 s at least per machine), or null when the type has no pinned price. */
  runCostUsd: number | null;
  problems: string[];
}

const nonNull = (values: readonly (number | null)[]): number[] => values.filter((v): v is number => v !== null);

export function summaryOf(machines: readonly MachineRecord[]): LaunchReport["summary"] {
  const of = (pick: (m: MachineMeasurement) => number | null): Summary => summarize(nonNull(machines.map((m) => pick(m.measurement))));
  return { startToRunningSec: of((m) => m.startToRunningSec), startToDoneSec: of((m) => m.startToDoneSec), pullSec: of((m) => m.pullSec), dockerInstallSec: of((m) => m.dockerInstallSec), probeErrorPercent: of((m) => m.probeErrorPercent) };
}

export function runCostOf(instanceType: string, lifetimes: readonly (number | null)[]): number | null {
  const hourly = MACHINE_HOURLY_USD[instanceType];
  if (hourly === undefined || lifetimes.some((l) => l === null)) return null;
  const seconds = lifetimes.reduce<number>((sum, l) => sum + Math.max(60, l!), 0);
  return Math.round((seconds / 3600) * hourly * 10_000) / 10_000;
}

const fmt = (value: number | null, unit = ""): string => (value === null ? "-" : `${String(value)}${unit}`);
const row = (summary: Summary, unit: string): string => `${fmt(summary.min, unit)} / ${fmt(summary.p50, unit)} / ${fmt(summary.max, unit)} (${String(summary.count)} machines)`;

export function renderLaunchMarkdown(report: LaunchReport): string {
  const out: string[] = [`# Beta launch measurement: ${report.environment}`, "", `Region ${report.region}, ${report.accountEnding}, at ${report.at}. ${report.planOnly ? "PLAN ONLY: nothing was started." : "Real machines were started and terminated."}`, ""];
  const p = report.plan;
  if (p !== null) out.push("## Plan", "", `- ${String(p.count)} x ${p.instanceType} (${p.size}), ${p.hourlyUsd === null ? "price unknown" : `$${String(p.hourlyUsd)} per hour`}`, `- image ${p.image}${p.imageStoredMiB === null ? "" : `, ${String(p.imageStoredMiB)} MiB stored compressed in ECR`}`, `- memory probe ${String(p.probeMiB)} MiB, machines shut themselves down after ${String(p.timeoutMin)} min`, "");
  if (!report.planOnly) {
    out.push("## Summary (min / median / max)", "", `| what | seconds |`, `| --- | --- |`,
      `| start call to running | ${row(report.summary.startToRunningSec, " s")} |`, `| Docker installed after boot code | ${row(report.summary.dockerInstallSec, " s")} |`,
      `| image pull | ${row(report.summary.pullSec, " s")} |`, `| start call to measurement finished | ${row(report.summary.startToDoneSec, " s")} |`,
      `| memory probe error | ${row(report.summary.probeErrorPercent, " %")} |`, "",
      `Cost of this run: ${report.runCostUsd === null ? "not known" : `$${String(report.runCostUsd)}`}.`, "",
      "## Machines", "", "| machine | running | boot code | docker | pull | disk MiB | arch | probe MiB | base | peak | error % | clean-up |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...report.machines.map((m) => `| ${m.instanceId.slice(0, 6)}...${m.instanceId.slice(-4)} | ${fmt(m.measurement.startToRunningSec)} | ${fmt(m.measurement.startToBootCodeSec)} | ${fmt(m.measurement.dockerInstallSec)} | ${fmt(m.measurement.pullSec)} | ${fmt(m.measurement.imageDiskMiB)} | ${m.measurement.imageArchitecture ?? "-"} | ${fmt(m.measurement.probeMiB)} | ${fmt(m.measurement.baseUsedMiB)} | ${fmt(m.measurement.peakUsedMiB)} | ${fmt(m.measurement.probeErrorPercent)} | ${m.cleanedUp ? "confirmed" : "NOT CONFIRMED"} |`), "");
  }
  if (report.problems.length > 0) out.push("## Problems", "", ...report.problems.map((q) => `- ${q}`), "");
  return out.join("\n");
}

export interface LaunchContext {
  runner: AwsRunner;
  args: LaunchArgs;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Set when the run should stop waiting (Ctrl-C): the machines are then cleaned up at once. */
  aborted: () => boolean;
  runId: string;
}

const POLL_MS = 15_000;
const CLEANUP_POLLS = 12;
const stateOf = (reservation: unknown): Array<{ id: string; state: string; launchTime: string | undefined }> =>
  (((reservation as { Reservations?: Array<{ Instances?: Array<{ InstanceId?: string; State?: { Name?: string }; LaunchTime?: string }> }> })?.Reservations) ?? [])
    .flatMap((r) => r.Instances ?? []).map((i) => ({ id: i.InstanceId ?? "", state: i.State?.Name ?? "unknown", launchTime: i.LaunchTime }));

/** The stack outputs of the installation, by name (a stack that cannot be read adds nothing). */
async function stackOutputs(ctx: LaunchContext): Promise<Record<string, string>> {
  const names = ctx.args.legacy ? LEGACY_STACKS : STACK_PARTS.map((part) => environmentStackName(ctx.args.env!, part));
  const found: Record<string, string> = {};
  for (const name of names) {
    try {
      const stack = (await ctx.runner.aws(["cloudformation", "describe-stacks", "--stack-name", name, "--region", ctx.args.region, "--query", "Stacks[0]"])) as { Outputs?: Array<{ OutputKey?: string; OutputValue?: string }> } | null;
      for (const output of stack?.Outputs ?? []) if (output.OutputKey !== undefined && output.OutputValue !== undefined) found[output.OutputKey] ??= output.OutputValue;
    } catch { /* an unreadable stack adds nothing */ }
  }
  return found;
}

/** The first subnet of the installation's `availabilityZone=subnetId,...` output. */
export function firstSubnet(output: string | undefined): string | undefined {
  const subnet = output?.split(",").map((pair) => pair.split("=")[1]).find((id) => id !== undefined && SUBNET_PATTERN.test(id));
  return subnet;
}

/** The image as a report shows it: the repository and the tag or the first 12 digest characters, without the registry host (it holds the account id). */
export function imageShown(uri: string): string {
  const parts = IMAGE_PATTERN.exec(uri);
  if (parts === null) return "image";
  const rest = uri.slice(`${parts[1]!}.dkr.ecr.${parts[2]!}.amazonaws.com/`.length + parts[3]!.length);
  return `${parts[3]!}${rest.startsWith("@sha256:") ? rest.slice(0, "@sha256:".length + 12) : rest}`;
}

async function imageStoredMiB(ctx: LaunchContext): Promise<number | null> {
  const parts = IMAGE_PATTERN.exec(ctx.args.image)!;
  const id = parts[0].includes("@sha256:") ? `imageDigest=${parts[0].slice(parts[0].indexOf("@") + 1)}` : `imageTag=${parts[0].slice(parts[0].lastIndexOf(":") + 1)}`;
  try {
    const answer = (await ctx.runner.aws(["ecr", "describe-images", "--repository-name", parts[3]!.replace(/[:@].*$/u, ""), "--image-ids", id, "--region", ctx.args.region])) as { imageDetails?: Array<{ imageSizeInBytes?: number }> };
    const bytes = answer.imageDetails?.[0]?.imageSizeInBytes;
    return typeof bytes === "number" ? Math.round(bytes / 1048576) : null;
  } catch { return null; }
}

/** What the run has seen of its machines so far. */
interface Watch {
  ids: string[];
  running: Map<string, number>;
  markers: Map<string, Record<string, string>>;
  gone: Set<string>;
  problems: string[];
}

const failedRun = (args: LaunchArgs, plan: LaunchPlan | null, problems: string[]): { report: RunReport; failed: boolean } =>
  ({ report: { schemaVersion: 1, plan, planOnly: args.plan, machines: [], summary: summaryOf([]), runCostUsd: null, problems }, failed: true });

type RunReport = Omit<LaunchReport, "region" | "environment" | "accountEnding" | "at">;

/** What would be started, read from the installation (its launch template, a subnet, the x86 image) without starting anything. */
async function resolvePlan(ctx: LaunchContext): Promise<LaunchPlan | string> {
  const { args, runner } = ctx;
  const outputs = await stackOutputs(ctx);
  const launchTemplateId = outputs["Ec2WorkerLaunchTemplateId"];
  const subnet = args.subnet ?? firstSubnet(outputs["Ec2WorkerSubnets"]);
  if (launchTemplateId === undefined || subnet === undefined) return "the installation's launch template or worker subnets could not be read from its stacks (pass --subnet to name a subnet)";
  const ami = ((await runner.aws(["ssm", "get-parameter", "--name", MACHINE_LAUNCH_AMI_PARAMETER, "--region", args.region, "--query", "Parameter"])) as { Value?: string } | null)?.Value;
  if (ami === undefined || !/^ami-[0-9a-f]{8,17}$/u.test(ami)) return "the x86 machine image could not be read";
  const instanceType = MACHINE_LAUNCH_TYPES[args.size]!.instanceType;
  return { size: args.size, instanceType, count: args.count, image: imageShown(args.image), imageStoredMiB: await imageStoredMiB(ctx), launchTemplateId, subnet, ami, hourlyUsd: MACHINE_HOURLY_USD[instanceType] ?? null, probeMiB: args.probeMiB, timeoutMin: args.timeoutMin };
}

async function startMachines(ctx: LaunchContext, plan: LaunchPlan, watch: Watch): Promise<void> {
  const { args } = ctx;
  const started = (await ctx.runner.aws([
    "ec2", "run-instances", "--region", args.region, "--launch-template", `LaunchTemplateId=${plan.launchTemplateId},Version=$Latest`, "--image-id", plan.ami, "--instance-type", plan.instanceType,
    "--subnet-id", plan.subnet, "--count", String(args.count), "--instance-initiated-shutdown-behavior", "terminate",
    "--tag-specifications", `ResourceType=instance,Tags=[{Key=${MEASURE_TAG},Value=${ctx.runId}},{Key=Name,Value=${MEASURE_TAG}}]`,
    "--user-data", bootScript({ runId: ctx.runId, image: args.image, region: args.region, probeMiB: args.probeMiB, timeoutMin: args.timeoutMin }),
  ])) as { Instances?: Array<{ InstanceId?: string }> };
  for (const instance of started.Instances ?? []) if (typeof instance.InstanceId === "string") watch.ids.push(instance.InstanceId);
  if (watch.ids.length === 0) watch.problems.push("no machine was started");
}

const markGone = (watch: Watch, seen: ReturnType<typeof stateOf>): void => { for (const machine of seen) if (machine.state === "terminated" || machine.state === "shutting-down") watch.gone.add(machine.id); };

/** One look at the machines: which are running or gone, and what each has written to its console. */
async function observe(ctx: LaunchContext, watch: Watch): Promise<void> {
  const seen = stateOf(await ctx.runner.aws(["ec2", "describe-instances", "--region", ctx.args.region, "--instance-ids", ...watch.ids]));
  for (const machine of seen) if (machine.state === "running" && !watch.running.has(machine.id)) watch.running.set(machine.id, ctx.now() / 1000);
  markGone(watch, seen);
  for (const id of watch.ids) {
    const output = (await ctx.runner.aws(["ec2", "get-console-output", "--region", ctx.args.region, "--instance-id", id, "--latest"]).catch(() => ({}))) as { Output?: string };
    watch.markers.set(id, parseMarkers(output.Output ?? ""));
  }
}

const finished = (watch: Watch): boolean => watch.ids.every((id) => watch.markers.get(id)?.["done"] !== undefined || watch.gone.has(id));

async function waitForMachines(ctx: LaunchContext, watch: Watch, startedAtMs: number): Promise<void> {
  const deadline = startedAtMs + ctx.args.timeoutMin * 60_000;
  while (watch.ids.length > 0 && !ctx.aborted() && ctx.now() < deadline) {
    await ctx.sleep(POLL_MS);
    await observe(ctx, watch);
    if (finished(watch)) break;
  }
  if (ctx.aborted()) watch.problems.push("the run was stopped early; the machines were cleaned up");
  else if (watch.ids.some((id) => watch.markers.get(id)?.["done"] === undefined)) watch.problems.push("not every machine finished its measurement before the time limit");
}

/** Terminates every machine the run started and waits until EC2 shows each one shutting down or gone. */
async function cleanUp(ctx: LaunchContext, watch: Watch): Promise<void> {
  const toStop = watch.ids.length > 0 ? watch.ids : [...(ctx.runner as { launched?: () => readonly string[] }).launched?.() ?? []];
  if (toStop.length === 0) return;
  try { await ctx.runner.aws(["ec2", "terminate-instances", "--region", ctx.args.region, "--instance-ids", ...toStop]); } catch { watch.problems.push("the terminate call failed; check the machines tagged for this run in the console"); }
  for (let poll = 0; poll < CLEANUP_POLLS && !toStop.every((id) => watch.gone.has(id)); poll += 1) {
    try { markGone(watch, stateOf(await ctx.runner.aws(["ec2", "describe-instances", "--region", ctx.args.region, "--instance-ids", ...toStop]))); } catch { /* try again */ }
    if (!toStop.every((id) => watch.gone.has(id))) await ctx.sleep(5_000);
  }
}

export async function runLaunch(ctx: LaunchContext): Promise<{ report: RunReport; failed: boolean }> {
  const { args } = ctx;
  const plan = await resolvePlan(ctx);
  if (typeof plan === "string") return failedRun(args, null, [plan]);
  if (args.plan) return { report: { schemaVersion: 1, plan, planOnly: true, machines: [], summary: summaryOf([]), runCostUsd: null, problems: [] }, failed: false };

  const watch: Watch = { ids: [], running: new Map(), markers: new Map(), gone: new Set(), problems: [] };
  const startedAtMs = ctx.now();
  let endedAtMs = startedAtMs;
  try {
    await startMachines(ctx, plan, watch);
    await waitForMachines(ctx, watch, startedAtMs);
  } catch (error) {
    watch.problems.push(`the run stopped: ${error instanceof RefusedCall ? error.message : "an AWS call failed"}`);
  } finally {
    endedAtMs = ctx.now();
    await cleanUp(ctx, watch);
  }
  const machines: MachineRecord[] = watch.ids.map((id) => ({
    instanceId: id,
    measurement: measurementOf(plan.instanceType, watch.markers.get(id) ?? {}, startedAtMs / 1000, watch.running.get(id) ?? null),
    cleanedUp: watch.gone.has(id),
    lifetimeSec: Math.round((endedAtMs - startedAtMs) / 1000),
  }));
  for (const machine of machines) if (!machine.cleanedUp) watch.problems.push(`machine ${machine.instanceId.slice(0, 6)}... was not confirmed gone; terminate it by hand`);
  const failed = watch.problems.length > 0 || machines.length === 0 || machines.some((m) => !m.measurement.reported);
  return { report: { schemaVersion: 1, plan, planOnly: false, machines, summary: summaryOf(machines), runCostUsd: runCostOf(plan.instanceType, machines.map((m) => m.lifetimeSec)), problems: watch.problems }, failed };
}

// ---------------------------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------------------------

export interface LaunchOverrides { runner?: AwsRunner; now?: () => number; sleep?: (ms: number) => Promise<void>; repoRoot?: string; write?: (path: string, content: string) => void; print?: (text: string) => void; environment?: Readonly<Record<string, string | undefined>>; runId?: string; aborted?: () => boolean; exists?: (path: string) => boolean }

const fail = (message: string): number => { process.stderr.write(`beta-launch: ${message}\n`); return 2; };

/** The account the profile resolves to, which must be the one this run expects (and not a refused one). Only the account id is read, and a failure says only which check failed. */
async function confirmedAccount(runner: AwsRunner, args: LaunchArgs): Promise<{ caller: string } | { error: string }> {
  let caller: unknown;
  try { caller = ((await runner.aws(["sts", "get-caller-identity", "--region", args.region])) as { Account?: unknown } | null)?.Account; } catch { caller = undefined; }
  if (typeof caller !== "string") return { error: "could not confirm which account the profile resolves to" };
  return caller !== args.account || args.refuseAccounts.includes(caller) ? { error: "the profile's account does not match --account" } : { caller };
}

function publishLaunch(args: LaunchArgs, report: LaunchReport, overrides: LaunchOverrides): void {
  const targets = [`${resolve(args.out)}.json`, `${resolve(args.out)}.md`];
  const markdown = renderLaunchMarkdown(report);
  const write = overrides.write ?? ((path: string, content: string) => writeReport(path, content, args.force));
  write(targets[0]!, `${JSON.stringify(report, null, 2)}\n`);
  write(targets[1]!, markdown);
  (overrides.print ?? ((t: string) => process.stdout.write(`${t}\n`)))(markdown);
}

const reportExists = (args: LaunchArgs, overrides: LaunchOverrides): boolean => !args.force && [`${resolve(args.out)}.json`, `${resolve(args.out)}.md`].some((t) => (overrides.exists ?? existsSync)(t));

export async function main(argv: readonly string[], overrides: LaunchOverrides = {}): Promise<number> {
  const repoRoot = overrides.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  let args: LaunchArgs;
  try { args = parseLaunchArgs(argv, repoRoot, overrides.environment ?? process.env); } catch (error) { return fail((error as Error).message); }
  // Before any machine is started: a report that could not be written afterwards would be a run wasted.
  if (reportExists(args, overrides)) return fail("an output file already exists (--force replaces it)");
  const guarded = launchGuard(overrides.runner ?? cliRunner(args.profile));
  // The first call, before any other.
  const account = await confirmedAccount(guarded, args);
  if ("error" in account) return fail(account.error);
  let stopped = false;
  const onSignal = (): void => { stopped = true; };
  if (overrides.aborted === undefined) { process.once("SIGINT", onSignal); process.once("SIGTERM", onSignal); }
  const now = overrides.now ?? (() => Date.now());
  try {
    const { report, failed } = await runLaunch({
      runner: guarded, args, now, sleep: overrides.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), aborted: overrides.aborted ?? (() => stopped),
      runId: overrides.runId ?? `m${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    });
    publishLaunch(args, { ...report, region: args.region, environment: args.legacy ? "legacy-installation" : args.env ?? "", accountEnding: `account ending ${account.caller.slice(-4)}`, at: new Date(now()).toISOString() }, overrides);
    return failed ? 1 : 0;
  } finally {
    if (overrides.aborted === undefined) { process.removeListener("SIGINT", onSignal); process.removeListener("SIGTERM", onSignal); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: unknown) => { process.stderr.write(`beta-launch: ${(error as Error).message}\n`); process.exitCode = 2; });
}
