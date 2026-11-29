// MEASURE (launch part): the script that starts real machines on beta must be unable to start anything on another account, more than a few machines, or anything it will not stop, and must read what it measured.
import { describe, expect, it } from "vitest";
import { MACHINE_HOURLY_USD } from "../../packages/contracts/src/machine-size-price.js";
import {
  LAUNCH_VERBS, MAX_MACHINES, RefusedCall, bootScript, firstSubnet, imageShown, launchGuard, main, measurementOf, parseLaunchArgs, parseMarkers, renderLaunchMarkdown, runCostOf, runLaunch,
  type LaunchArgs, type LaunchReport,
} from "../../scripts/measure/beta-launch.js";
import type { AwsRunner } from "../../scripts/measure/beta-baseline.js";

const BETA = "111122223333";
const OTHER = "222222222222";
const IMAGE = `${BETA}.dkr.ecr.us-east-1.amazonaws.com/agentx-worker@sha256:${"a".repeat(64)}`;
const OUT = "/private/tmp/rovara-measure-launch-test-out/report";
const BASE = ["--legacy", "--region", "us-east-1", "--profile", "beta", "--account", BETA, "--beta-account", BETA, "--image", IMAGE, "--out", OUT];
const ROOT = "/Users/nobody/repo";

describe("the arguments: beta only", () => {
  it("needs the beta account named, and equal to the account of the run", () => {
    expect(parseLaunchArgs(BASE, ROOT).account).toBe(BETA);
    expect(() => parseLaunchArgs(BASE.filter((_, i) => i !== 7 && i !== 8), ROOT)).toThrow(/beta-account/);
    expect(() => parseLaunchArgs(BASE.map((a) => (a === BETA ? a : a)).map((a, i) => (i === 8 ? OTHER : a)), ROOT)).toThrow(/runs only on beta/);
    expect(parseLaunchArgs(BASE.filter((_, i) => i !== 7 && i !== 8), ROOT, { ROVARA_BETA_ACCOUNT: BETA }).account).toBe(BETA);
  });
  it("refuses an account on the refuse list and never echoes an account id", () => {
    let message = "";
    try { parseLaunchArgs([...BASE, "--refuse-account", BETA], ROOT); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/refuse-account/);
    expect(message).not.toContain(BETA);
  });
  it("takes only an image of the same account and region, only two sizes, at most three machines, and a probe that fits", () => {
    expect(() => parseLaunchArgs(BASE.map((a) => (a === IMAGE ? IMAGE.replace(BETA, OTHER) : a)), ROOT)).toThrow(/same account/);
    expect(() => parseLaunchArgs(BASE.map((a) => (a === IMAGE ? IMAGE.replace("us-east-1", "us-west-2") : a)), ROOT)).toThrow(/same account and region/);
    expect(() => parseLaunchArgs(BASE.map((a) => (a === IMAGE ? "docker.io/library/node:22" : a)), ROOT)).toThrow(/ECR image/);
    expect(() => parseLaunchArgs([...BASE, "--size", "x86_64-32-128"], ROOT)).toThrow(/--size/);
    expect(() => parseLaunchArgs([...BASE, "--size", "arm64-4-16"], ROOT)).toThrow(/--size/);
    expect(() => parseLaunchArgs([...BASE, "--count", String(MAX_MACHINES + 1)], ROOT)).toThrow(/--count/);
    expect(() => parseLaunchArgs([...BASE, "--probe-mib", "9000"], ROOT)).toThrow(/--probe-mib/);
  });
  it("refuses an output path inside a git work tree", () => {
    expect(() => parseLaunchArgs(BASE.map((a) => (a === OUT ? `${process.cwd()}/report` : a)), process.cwd())).toThrow(/outside/);
  });
});

/** A fake AWS whose answers the test scripts; every call is recorded. */
function fakeAws(options: { markers?: (id: string, polls: number) => string; failDescribe?: boolean; ids?: string[] } = {}) {
  const calls: string[][] = [];
  const ids = options.ids ?? ["i-0123456789abcdef0", "i-0123456789abcdef1"];
  const terminated = new Set<string>();
  let polls = 0;
  const runner: AwsRunner = {
    async aws(args) {
      calls.push([...args]);
      const verb = `${args[0]} ${args[1]}`;
      switch (verb) {
        case "sts get-caller-identity": return { Account: BETA };
        case "cloudformation describe-stacks": return { Outputs: [{ OutputKey: "Ec2WorkerLaunchTemplateId", OutputValue: "lt-0123456789abcdef0" }, { OutputKey: "Ec2WorkerSubnets", OutputValue: "us-east-1a=subnet-0123456789abcdef0,us-east-1b=subnet-0123456789abcdef1" }] };
        case "ssm get-parameter": return { Value: "ami-0123456789abcdef0" };
        case "ecr describe-images": return { imageDetails: [{ imageSizeInBytes: 600 * 1048576 }] };
        case "ec2 run-instances": return { Instances: ids.slice(0, Number(args[args.indexOf("--count") + 1])).map((InstanceId) => ({ InstanceId })) };
        case "ec2 describe-instances": {
          if (options.failDescribe === true && terminated.size === 0) throw new Error("throttled");
          polls += 1;
          return { Reservations: [{ Instances: args.filter((a) => a.startsWith("i-")).map((InstanceId) => ({ InstanceId, State: { Name: terminated.has(InstanceId) ? "shutting-down" : "running" } })) }] };
        }
        case "ec2 get-console-output": return { Output: (options.markers ?? FINISHED)(args[args.indexOf("--instance-id") + 1]!, polls) };
        case "ec2 terminate-instances": for (const id of args.filter((a) => a.startsWith("i-"))) terminated.add(id); return {};
        default: throw new Error(`unexpected ${verb}`);
      }
    },
  };
  return { runner, calls, terminated };
}
const FINISHED = (): string => [
  "[  OK  ] boot", "rovara-measure: run=m1 started=1000100.5 arch=x86_64 mem_total_mib=16000 vcpu=4",
  "rovara-measure: docker_install_rc=0 docker_installed=1000130.5", "rovara-measure: docker_ready=1000133.5",
  "rovara-measure: pull_rc=0 pull_start=1000140.0 pull_end=1000172.0 image_bytes=1572864000 docker_arch=amd64",
  "rovara-measure: probe_rc=0 probe_mib=2048 base_used_mib=700 peak_used_mib=2800 probe_start=1000180 probe_end=1000190",
  "rovara-measure: done=1000191",
].join("\n");

const baseArgs = (extra: string[] = []): LaunchArgs => parseLaunchArgs([...BASE, ...extra], ROOT);
const context = (aws: ReturnType<typeof fakeAws>, args: LaunchArgs, over: { aborted?: () => boolean } = {}) => {
  let now = 1_000_000_000 - 90_000; // the start call is at epoch second 999 910
  return { runner: launchGuard(aws.runner), args, now: () => now, sleep: async (ms: number) => { now += ms; }, aborted: over.aborted ?? (() => false), runId: "mtest-abc123" };
};

describe("a run on beta", () => {
  it("starts the machines, reads what each reported, and terminates every one it started", async () => {
    const aws = fakeAws();
    const { report, failed } = await runLaunch(context(aws, baseArgs()));
    expect(failed).toBe(false);
    expect(report.machines).toHaveLength(2);
    expect(report.machines.every((m) => m.cleanedUp)).toBe(true);
    expect(aws.terminated.size).toBe(2);
    const started = aws.calls.find((c) => c[1] === "run-instances")!;
    expect(started[started.indexOf("--instance-type") + 1]).toBe("m6i.large");
    expect(started[started.indexOf("--count") + 1]).toBe("2");
    expect(started).toContain("terminate");
    expect(started[started.indexOf("--tag-specifications") + 1]).toContain("Key=rovara-measure,Value=mtest-abc123");
    expect(report.machines[0]!.measurement).toMatchObject({ pullSec: 32, pullOk: true, imageDiskMiB: 1500, imageArchitecture: "amd64", probeMiB: 2048, baseUsedMiB: 700, peakUsedMiB: 2800, probeDeltaMiB: 2100, probeErrorPercent: 2.5, reported: true });
    expect(report.plan).toMatchObject({ instanceType: "m6i.large", imageStoredMiB: 600, subnet: "subnet-0123456789abcdef0" });
  });

  it("terminates the machines when a call fails mid-run, and says so", async () => {
    const aws = fakeAws({ failDescribe: true });
    const { report, failed } = await runLaunch(context(aws, baseArgs()));
    expect(failed).toBe(true);
    expect(aws.terminated.size).toBe(2);
    expect(report.problems.join(" ")).toMatch(/AWS call failed/);
    expect(report.machines.every((m) => m.cleanedUp)).toBe(true);
  });

  it("terminates at once when the run is stopped (Ctrl-C), and the report says it was stopped early", async () => {
    const aws = fakeAws({ markers: () => "rovara-measure: run=m1 started=1" });
    let polls = 0;
    const { report, failed } = await runLaunch(context(aws, baseArgs(), { aborted: () => (polls += 1) > 1 }));
    expect(failed).toBe(true);
    expect(aws.terminated.size).toBe(2);
    expect(report.problems.join(" ")).toContain("stopped early");
  });

  it("a machine that never finishes is terminated at the time limit and reported as not measured", async () => {
    const aws = fakeAws({ markers: () => "rovara-measure: run=m1 started=1000100.5 arch=x86_64" });
    const { report, failed } = await runLaunch(context(aws, baseArgs(["--timeout-min", "10"])));
    expect(failed).toBe(true);
    expect(aws.terminated.size).toBe(2);
    expect(report.machines.every((m) => !m.measurement.reported)).toBe(true);
    expect(report.problems.join(" ")).toMatch(/time limit/);
  });

  it("--plan starts nothing and says what it would start", async () => {
    const aws = fakeAws();
    const { report } = await runLaunch(context(aws, baseArgs(["--plan"])));
    expect(report.planOnly).toBe(true);
    expect(aws.calls.some((c) => c[1] === "run-instances")).toBe(false);
    expect(report.plan).toMatchObject({ count: 2, hourlyUsd: MACHINE_HOURLY_USD["m6i.large"] });
  });

  it("a machine not confirmed gone is named so it can be stopped by hand", async () => {
    const aws = fakeAws();
    const inner = aws.runner;
    const stuck: AwsRunner = { aws: async (args) => (args[1] === "describe-instances" && aws.terminated.size > 0 ? { Reservations: [{ Instances: args.filter((a) => a.startsWith("i-")).map((InstanceId) => ({ InstanceId, State: { Name: "running" } })) }] } : inner.aws(args)) };
    const { report, failed } = await runLaunch({ ...context(aws, baseArgs()), runner: launchGuard(stuck) });
    expect(failed).toBe(true);
    expect(report.problems.join(" ")).toContain("not confirmed gone");
    expect(report.machines.every((m) => !m.cleanedUp)).toBe(true);
  });
});

describe("the guard", () => {
  const runInstances = (count: number, type = "m6i.xlarge", tags = "ResourceType=instance,Tags=[{Key=rovara-measure,Value=x}]") => ["ec2", "run-instances", "--count", String(count), "--instance-type", type, "--tag-specifications", tags];
  const guarded = () => launchGuard({ aws: async (args) => (args[1] === "run-instances" ? { Instances: Array.from({ length: Number(args[args.indexOf("--count") + 1]) }, (_, i) => ({ InstanceId: `i-0123456789abcdef${String(i)}` })) } : {}) });

  it("allows only the listed calls: no secret read, no other write", async () => {
    const g = guarded();
    for (const verb of ["secretsmanager get-secret-value", "ec2 stop-instances", "ec2 create-security-group", "s3 cp", "iam create-role", "lambda invoke", "dynamodb scan", "ec2 modify-instance-attribute"]) {
      await expect(g.aws(verb.split(" "))).rejects.toBeInstanceOf(RefusedCall);
    }
    expect([...LAUNCH_VERBS].filter((v) => /secret|delete|^\w+ put-|invoke|scan|stop-|modify|create/u.test(v))).toEqual([]);
  });
  it("starts at most three machines for the whole run, of the three x86 sizes, tagged for this run", async () => {
    const g = guarded();
    await g.aws(runInstances(2));
    await expect(g.aws(runInstances(2))).rejects.toBeInstanceOf(RefusedCall);
    await g.aws(runInstances(1));
    await expect(g.aws(runInstances(1))).rejects.toBeInstanceOf(RefusedCall);
    for (const type of ["m6g.xlarge", "m6i.32xlarge", "p5.48xlarge", "m6i.4xlarge"]) await expect(guarded().aws(runInstances(1, type))).rejects.toBeInstanceOf(RefusedCall);
    await expect(guarded().aws(runInstances(1, "m6i.xlarge", "ResourceType=instance,Tags=[{Key=Name,Value=x}]"))).rejects.toBeInstanceOf(RefusedCall);
  });
  it("terminates, describes and reads the console of machines it started, and no others", async () => {
    const g = guarded();
    await g.aws(runInstances(1));
    await g.aws(["ec2", "terminate-instances", "--instance-ids", "i-0123456789abcdef0"]);
    await g.aws(["ec2", "get-console-output", "--instance-id", "i-0123456789abcdef0"]);
    await expect(g.aws(["ec2", "terminate-instances", "--instance-ids", "i-0123456789abcdef0", "i-ffffffffffffffff"])).rejects.toBeInstanceOf(RefusedCall);
    await expect(g.aws(["ec2", "describe-instances", "--instance-ids", "i-aaaaaaaaaaaaaaaaa"])).rejects.toBeInstanceOf(RefusedCall);
    await expect(g.aws(["ec2", "get-console-output", "--instance-id", "i-aaaaaaaaaaaaaaaaa"])).rejects.toBeInstanceOf(RefusedCall);
    await expect(g.aws(["ec2", "terminate-instances"])).rejects.toBeInstanceOf(RefusedCall);
  });
});

describe("the entry point", () => {
  const written: Record<string, string> = {};
  const overrides = (aws: AwsRunner, extra: object = {}) => ({ runner: aws, now: () => 1_000_000_000, sleep: async () => undefined, repoRoot: ROOT, write: (p: string, c: string) => { written[p] = c; }, print: () => undefined, runId: "mtest-abc123", aborted: () => false, ...extra });

  it("stops before any other call when the profile resolves to another account", async () => {
    const calls: string[][] = [];
    const wrong: AwsRunner = { aws: async (args) => { calls.push([...args]); return { Account: OTHER }; } };
    expect(await main(BASE, overrides(wrong))).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 2)).toEqual(["sts", "get-caller-identity"]);
  });
  it("stops when the account cannot be confirmed", async () => {
    const calls: string[][] = [];
    expect(await main(BASE, overrides({ aws: async (args) => { calls.push([...args]); throw new Error("expired"); } }))).toBe(2);
    expect(calls).toHaveLength(1);
  });
  it("refuses before starting anything when the report file already exists", async () => {
    const aws = fakeAws();
    expect(await main(BASE, overrides(aws.runner, { exists: () => true }))).toBe(2);
    expect(aws.calls).toHaveLength(0);
  });
  it("writes the json and markdown report, shows only the last four digits of the account, and exits 0 when every machine reported and was cleaned up", async () => {
    const aws = fakeAws();
    const code = await main(BASE, overrides(aws.runner));
    expect(code).toBe(0);
    const files = Object.entries(written).filter(([p]) => p.startsWith(OUT));
    expect(files.map(([p]) => p.slice(OUT.length)).sort()).toEqual([".json", ".md"]);
    for (const [, text] of files) expect(text).not.toContain(BETA);
    expect(written[`${OUT}.md`]).toContain("account ending 3333");
    expect(written[`${OUT}.md`]).toContain("Real machines were started and terminated.");
    expect((JSON.parse(written[`${OUT}.json`]!) as LaunchReport).machines).toHaveLength(2);
  });
});

describe("reading what a machine reported", () => {
  it("parses the console's marker lines, later lines winning, and ignores other console text", () => {
    expect(parseMarkers(FINISHED())).toMatchObject({ arch: "x86_64", vcpu: "4", pull_rc: "0", done: "1000191" });
    expect(parseMarkers("login: \nrovara-measure: a=1 b=2\nrovara-measure: a=3\n")).toEqual({ a: "3", b: "2" });
    expect(parseMarkers("")).toEqual({});
  });
  it("the memory probe error says how far the machine's own reading is from what the probe allocated", () => {
    const m = measurementOf("m6i.xlarge", parseMarkers(FINISHED()), 1_000_000_000 / 1000 - 90, 999_930);
    expect(m).toMatchObject({ startToRunningSec: 20, startToBootCodeSec: 190.5, dockerInstallSec: 30, pullSec: 32, probeErrorPercent: 2.5 });
    expect(measurementOf("m6i.xlarge", {}, 0, null)).toMatchObject({ reported: false, pullSec: null, probeErrorPercent: null });
  });
  it("the cost of a run is machine seconds at the pinned price, 60 seconds at least per machine, and unknown when a lifetime is", () => {
    expect(runCostOf("m6i.xlarge", [3600, 1800])).toBe(0.288);
    expect(runCostOf("m6i.xlarge", [10])).toBe(0.0032);
    expect(runCostOf("m6i.xlarge", [null, 100])).toBeNull();
    expect(runCostOf("t99.huge", [100])).toBeNull();
  });
  it("shows an image without its registry host", () => {
    expect(imageShown(IMAGE)).toBe(`agentx-worker@sha256:${"a".repeat(12)}`);
    expect(imageShown(`${BETA}.dkr.ecr.us-east-1.amazonaws.com/agentx-worker:v1`)).toBe("agentx-worker:v1");
  });
  it("takes the first subnet of the installation's list", () => {
    expect(firstSubnet("us-east-1a=subnet-0123456789abcdef0,us-east-1b=subnet-0123456789abcdef1")).toBe("subnet-0123456789abcdef0");
    expect(firstSubnet("garbage")).toBeUndefined();
    expect(firstSubnet(undefined)).toBeUndefined();
  });
});

describe("the boot code on the machine", () => {
  const script = bootScript({ runId: "mtest-abc123", image: IMAGE, region: "us-east-1", probeMiB: 2048, timeoutMin: 25 });
  it("shuts the machine down by itself and measures only what it says it measures", () => {
    expect(script).toContain("sleep 1500");
    expect(script).toContain("shutdown -h now");
    expect(script).toContain("--entrypoint node");
    expect(script).not.toMatch(/curl|wget|AWS_SECRET|get-secret/u);
  });
  it("refuses an input that is not in the shape the script writes, so nothing can be injected into it", () => {
    expect(() => bootScript({ runId: "x'; rm -rf /; '", image: IMAGE, region: "us-east-1", probeMiB: 1, timeoutMin: 1 })).toThrow();
    expect(() => bootScript({ runId: "mtest-abc123", image: `${IMAGE}'; reboot; '`, region: "us-east-1", probeMiB: 1, timeoutMin: 1 })).toThrow();
    expect(() => bootScript({ runId: "mtest-abc123", image: IMAGE, region: "us-east-1'; x", probeMiB: 1, timeoutMin: 1 })).toThrow();
  });
  it("the report text says what was measured without a full image address or account", () => {
    const text = renderLaunchMarkdown({ schemaVersion: 1, region: "us-east-1", environment: "beta", accountEnding: "account ending 3333", at: "2026-11-29T12:00:00.000Z", plan: { size: "x86_64-4-16", instanceType: "m6i.xlarge", count: 1, image: "agentx-worker@sha256:aaaaaaaaaaaa", imageStoredMiB: 600, launchTemplateId: "lt-1", subnet: "subnet-1", ami: "ami-1", hourlyUsd: 0.192, probeMiB: 2048, timeoutMin: 25 }, planOnly: true, machines: [], summary: { startToRunningSec: { count: 0, min: null, p50: null, p90: null, p95: null, max: null, mean: null }, startToDoneSec: { count: 0, min: null, p50: null, p90: null, p95: null, max: null, mean: null }, pullSec: { count: 0, min: null, p50: null, p90: null, p95: null, max: null, mean: null }, dockerInstallSec: { count: 0, min: null, p50: null, p90: null, p95: null, max: null, mean: null }, probeErrorPercent: { count: 0, min: null, p50: null, p90: null, p95: null, max: null, mean: null } }, runCostUsd: null, problems: [] });
    expect(text).not.toContain(BETA);
    expect(text).toContain("PLAN ONLY");
  });
});
