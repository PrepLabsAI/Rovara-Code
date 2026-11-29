import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MACHINE_HOURLY_USD } from "../../packages/contracts/src/machine-size-price.js";
import {
  AwsCallError,
  BASELINE_READ_VERBS,
  WATCHED_LAMBDA_VARIABLES,
  WATCHED_STACK_NAMES,
  LAMBDA_QUERY,
  SCRUBBED_ENVIRONMENT,
  bootTimings,
  cliRunner,
  insideGitWorkTree,
  writeReport,
  buildBaseline,
  main,
  imageSummary,
  parseArgs,
  parseOperationItem,
  parsePriceList,
  percentile,
  priceComparison,
  readOnlyAws,
  renderMarkdown,
  settingsFromLambda,
  settingsFromStacks,
  summarize,
  timingsByKind,
  type AwsRunner,
  type Baseline,
  type OperationFact,
} from "../../scripts/measure/beta-baseline.js";

const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const row = (over: Partial<OperationFact> = {}): OperationFact => ({ id: "op", kind: "prepare", status: "SUCCEEDED", createdAt: at(0), deliveredAt: at(20), updatedAt: at(80), ...over });

describe("percentile and summarize", () => {
  it("uses the nearest rank on unsorted input", () => {
    const values = [50, 10, 40, 20, 30];
    expect(percentile(values, 50)).toBe(30);
    expect(percentile(values, 90)).toBe(50);
    expect(percentile(values, 0)).toBe(10);
    expect(percentile(values, 100)).toBe(50);
  });
  it("has no percentile of nothing", () => {
    expect(percentile([], 50)).toBeUndefined();
    expect(summarize([])).toEqual({ count: 0, min: null, p50: null, p90: null, p95: null, max: null, mean: null });
  });
  it("summarizes a list", () => {
    expect(summarize([1, 2, 3, 4])).toEqual({ count: 4, min: 1, p50: 2, p90: 4, p95: 4, max: 4, mean: 2.5 });
  });
});

describe("timingsByKind: created -> delivered -> ended", () => {
  it("computes the percentile of created -> delivered per kind", () => {
    const rows = [10, 20, 30, 40, 100].map((wait, index) => row({ id: `p${index}`, deliveredAt: at(wait), updatedAt: at(wait + 60) }));
    const { groups, rejected } = timingsByKind(rows);
    expect(rejected).toEqual({});
    const prepare = groups.find((g) => g.key === "prepare");
    expect(prepare?.rows).toBe(5);
    expect(prepare?.createdToDelivered.p50).toBe(30);
    expect(prepare?.createdToDelivered.p90).toBe(100);
    expect(prepare?.deliveredToEnded.p50).toBe(60);
    expect(prepare?.createdToEnded.max).toBe(160);
  });
  it("rejects a row with no creation time, and names why", () => {
    const { groups, rejected } = timingsByKind([row({ createdAt: undefined }), row({ id: "ok" })]);
    expect(rejected).toEqual({ "created-at-missing": 1 });
    expect(groups[0]?.rows).toBe(1);
  });
  it("rejects a row with an unreadable or out-of-order time instead of guessing", () => {
    const { rejected } = timingsByKind([row({ deliveredAt: "yesterday" }), row({ deliveredAt: at(-5) }), row({ status: "SUCCEEDED", updatedAt: undefined })]);
    expect(rejected).toEqual({ "timestamp-invalid": 1, "out-of-order": 1, "ended-at-missing": 1 });
  });
  it("counts a row that was never delivered or is not finished without inventing a time", () => {
    const { groups, rejected } = timingsByKind([row({ deliveredAt: undefined, status: "FAILED", updatedAt: at(30) }), row({ id: "run", status: "RUNNING", updatedAt: at(5) })]);
    expect(rejected).toEqual({});
    const group = groups[0];
    expect(group?.neverDelivered).toBe(1);
    expect(group?.notEnded).toBe(1);
    expect(group?.createdToDelivered.count).toBe(1);
    expect(group?.createdToEnded.count).toBe(1);
    expect(group?.deliveredToEnded.count).toBe(0);
    expect(group?.statusCounts).toEqual({ FAILED: 1, RUNNING: 1 });
  });
  it("keeps a task's workflow mode in its group", () => {
    const { groups } = timingsByKind([row({ kind: "task", workflowMode: "IMPLEMENT" }), row({ kind: "task" })]);
    expect(groups.map((g) => g.key).sort()).toEqual(["task", "task/IMPLEMENT"]);
  });
});

describe("parseOperationItem", () => {
  const item = {
    entityType: { S: "OPERATION" }, id: { S: "operation-one" }, kind: { S: "prepare" }, status: { S: "SUCCEEDED" },
    createdAt: { S: at(0) }, deliveredAt: { S: at(9) }, updatedAt: { S: at(70) }, machineId: { S: "i-abc" }, workflowMode: { S: "IMPLEMENT" },
  };
  it("reads the facts of an operation row", () => {
    expect(parseOperationItem(item)).toEqual({ id: item.id.S, kind: "prepare", status: "SUCCEEDED", createdAt: at(0), deliveredAt: at(9), updatedAt: at(70), machineId: "i-abc", workflowMode: "IMPLEMENT" });
  });
  it("ignores any row that is not an operation or lacks an id and kind", () => {
    expect(parseOperationItem({ ...item, entityType: { S: "WORKSPACE" } })).toBeUndefined();
    expect(parseOperationItem({ ...item, id: { N: "1" } })).toBeUndefined();
    expect(parseOperationItem({ ...item, kind: undefined })).toBeUndefined();
  });
  it("does not carry the request, result or error text of the row", () => {
    const parsed = parseOperationItem({ ...item, result: { S: "x" }, error: { S: "the secret is hunter2" }, payloadHash: { S: "abc" } });
    expect(Object.keys(parsed ?? {}).sort()).toEqual(["createdAt", "deliveredAt", "id", "kind", "machineId", "status", "updatedAt", "workflowMode"]);
  });
});

describe("imageSummary", () => {
  it("reports the newest image and the sizes in MiB", () => {
    const summary = imageSummary("repo-worker", {
      imageDetails: [
        { imageDigest: "sha256:" + "a".repeat(64), imageSizeInBytes: 1024 * 1024 * 700, imagePushedAt: "2026-11-01T00:00:00+00:00", imageTags: ["old"] },
        { imageDigest: "sha256:" + "b".repeat(64), imageSizeInBytes: 1024 * 1024 * 800, imagePushedAt: 1_795_000_000, imageTags: ["new"] },
      ],
    });
    expect(summary.images).toBe(2);
    expect(summary.latest).toEqual({ digest: "sha256:" + "b".repeat(12), sizeMiB: 800, pushedAt: new Date(1_795_000_000 * 1000).toISOString(), tags: ["new"] });
    expect(summary.largestMiB).toBe(800);
  });
  it("says so when there are no images", () => {
    expect(imageSummary("r", { imageDetails: [] })).toEqual({ repository: "r", images: 0, latest: null, largestMiB: null });
  });
});

const priceItem = (usd: string, unit = "Hrs") => JSON.stringify({ terms: { OnDemand: { A: { priceDimensions: { B: { unit, pricePerUnit: { USD: usd } } } } } } });

describe("prices", () => {
  it("reads the hourly on-demand price from a price list entry", () => {
    expect(parsePriceList([priceItem("0.1920000000")])).toEqual({ usdPerHour: 0.192 });
  });
  it("refuses an empty, conflicting or non-hourly list instead of choosing", () => {
    expect(parsePriceList([])).toEqual({ error: "no-price" });
    expect(parsePriceList([priceItem("0.1"), priceItem("0.2")])).toEqual({ error: "conflicting-prices" });
    expect(parsePriceList([priceItem("5", "Quantity")])).toEqual({ error: "no-price" });
    expect(parsePriceList(["not json"])).toEqual({ error: "no-price" });
  });
  it("compares each size with the standard m6g.large and flags a pinned price that drifted", () => {
    const rows = priceComparison({ "m6g.large": 0.077, "m6i.xlarge": 0.192, "m6i.2xlarge": 0.5, "m6g.xlarge": undefined });
    const byType = Object.fromEntries(rows.map((r) => [r.instanceType, r]));
    expect(byType["m6g.large"]).toMatchObject({ liveUsdPerHour: 0.077, timesStandard: 1, pinnedUsdPerHour: MACHINE_HOURLY_USD["m6g.large"], drifted: false });
    expect(byType["m6i.xlarge"]?.timesStandard).toBeCloseTo(2.49, 2);
    expect(byType["m6i.2xlarge"]?.drifted).toBe(true);
    expect(byType["m6g.xlarge"]).toMatchObject({ liveUsdPerHour: null, timesStandard: null, drifted: null });
  });
});

describe("settings: only the named values are read", () => {
  it("copies only watched parameters and outputs, never any other value", () => {
    const stacks = [
      { StackName: "agentx-beta-control-plane", Parameters: [{ ParameterKey: "SavedEnvironments", ParameterValue: "0" }, { ParameterKey: "WorkerSandboxEgress", ParameterValue: "bridge" }, { ParameterKey: "SlackSigningSecret", ParameterValue: "hunter2" }], Outputs: [{ OutputKey: "StateTableName", OutputValue: "t" }, { OutputKey: "DnsFirewallMode", OutputValue: "watch" }] },
      { StackName: "agentx-beta-foundation", Outputs: [{ OutputKey: "ProjectAllowListId", OutputValue: "rslvr-fdl-1" }] },
    ];
    const settings = settingsFromStacks(stacks);
    expect(settings).toEqual([
      { stack: "agentx-beta-control-plane", kind: "parameter", name: "SavedEnvironments", value: "0" },
      { stack: "agentx-beta-control-plane", kind: "parameter", name: "WorkerSandboxEgress", value: "bridge" },
      { stack: "agentx-beta-control-plane", kind: "output", name: "DnsFirewallMode", value: "watch" },
      { stack: "agentx-beta-foundation", kind: "output", name: "ProjectAllowListId", value: "rslvr-fdl-1" },
    ]);
    expect(JSON.stringify(settings)).not.toContain("hunter2");
    expect(WATCHED_STACK_NAMES).toContain("SavedEnvironments");
  });
  it("reads only the machine-size and egress variables of a Lambda, and says when none is set", () => {
    const found = settingsFromLambda("beta-steps", { Environment: { Variables: { ROVARA_MACHINE_SIZE_RUN: "1", ROVARA_WORKER_SANDBOX_EGRESS: "gateway", STATE_TABLE_NAME: "t", API_KEY: "hunter2" } } });
    expect(found).toEqual([{ function: "beta-steps", name: "ROVARA_MACHINE_SIZE_RUN", value: "1" }, { function: "beta-steps", name: "ROVARA_WORKER_SANDBOX_EGRESS", value: "gateway" }]);
    expect(JSON.stringify(found)).not.toContain("hunter2");
    expect(settingsFromLambda("none", {})).toEqual([]);
    expect(WATCHED_LAMBDA_VARIABLES).toEqual(expect.arrayContaining(["ROVARA_MACHINE_SIZE", "ROVARA_MACHINE_SIZE_RUN", "ROVARA_MACHINE_SIZE_X86", "ROVARA_MACHINE_SIZE_MAX_VCPU", "ROVARA_WORKER_SANDBOX_EGRESS"]));
  });
});

describe("bootTimings", () => {
  const ev = (stream: string, seconds: number, message: string) => ({ stream, timestampMs: T0 + seconds * 1000, message });
  it("pairs the booting and started lines of one stream", () => {
    const result = bootTimings([
      ev("s1", 0, "agentx-boot: booting workspace w1 generation 1"), ev("s1", 95, "agentx-boot: worker started"),
      ev("s2", 10, "agentx-boot: booting workspace w2 generation 1"), ev("s2", 70, "agentx-boot: worker started"),
      ev("s3", 20, "agentx-boot: booting workspace w3 generation 1"),
      ev("s4", 30, "agentx-boot: booting workspace w4 generation 1"), ev("s4", 31, "agentx-boot: FAILED: could not find the workspace volume"),
    ]);
    expect(result.paired.count).toBe(2);
    expect(result.paired.min).toBe(60);
    expect(result.paired.max).toBe(95);
    expect(result).toMatchObject({ bootingLines: 4, startedLines: 2, failedLines: 1, unpaired: 2 });
  });
  it("does not report a duration when the group has no boot lines", () => {
    expect(bootTimings([ev("s", 1, "worker listening")])).toMatchObject({ paired: { count: 0 }, bootingLines: 0, startedLines: 0, unpaired: 0 });
  });
  it("ignores a started line that comes before its booting line", () => {
    expect(bootTimings([ev("s", 5, "agentx-boot: booting workspace w generation 1"), ev("s", 1, "agentx-boot: worker started")]).paired.count).toBe(0);
  });
});

describe("the reader is read-only and cannot read a secret", () => {
  const calls: string[][] = [];
  const inner: AwsRunner = { aws: (args) => { calls.push([...args]); return Promise.resolve({}); } };
  it("allows only the listed reads", async () => {
    const reader = readOnlyAws(inner);
    for (const verb of BASELINE_READ_VERBS) await reader.aws([...verb.split(" "), "--region", "us-east-1"]);
    expect(calls).toHaveLength(BASELINE_READ_VERBS.size);
  });
  it.each([
    ["secretsmanager get-secret-value"], ["secretsmanager batch-get-secret-value"], ["ssm get-parameter"], ["kms decrypt"], ["lambda invoke"], ["lambda get-function"],
    ["dynamodb put-item"], ["dynamodb get-item"], ["dynamodb batch-get-item"], ["s3api get-object"], ["ecr batch-get-image"], ["ecr get-login-password"], ["cloudformation delete-stack"], ["logs put-log-events"], ["sts get-session-token"],
  ])("refuses %s before it reaches the CLI", async (verb) => {
    const before = calls.length;
    await expect(readOnlyAws(inner).aws(verb.split(" "))).rejects.toThrow(/read-only/);
    expect(calls).toHaveLength(before);
  });
  it("lists no verb that can return a secret or write", () => {
    for (const verb of BASELINE_READ_VERBS) expect(verb).not.toMatch(/secret|decrypt|put|delete|update|create|invoke|login|batch-get/);
  });
});

const ACCT = "1".repeat(12);
const OTHER = "3".repeat(12);
const baseArgs = (extra: string[] = [], out = "/tmp/x"): string[] => ["--env", "beta", "--region", "us-east-1", "--profile", "p", "--account", ACCT, "--out", out, ...extra];

describe("parseArgs", () => {
  it("needs an environment, a region, a profile, an account and an output path", () => {
    expect(parseArgs(baseArgs([], "/tmp/baseline-x"), "/repo")).toMatchObject({ env: "beta", region: "us-east-1", profile: "p", account: ACCT, out: "/tmp/baseline-x", sinceDays: 14, force: false });
    expect(() => parseArgs(baseArgs().filter((a) => a !== "--env" && a !== "beta"), "/repo")).toThrow(/--env/);
    expect(() => parseArgs(["--env", "beta", "--profile", "p", "--account", ACCT, "--out", "/tmp/x"], "/repo")).toThrow(/--region/);
    expect(() => parseArgs(["--env", "beta", "--region", "us-east-1", "--account", ACCT, "--out", "/tmp/x"], "/repo")).toThrow(/--profile/);
    expect(() => parseArgs(["--env", "beta", "--region", "us-east-1", "--profile", "p", "--out", "/tmp/x"], "/repo")).toThrow(/--account/);
    expect(() => parseArgs(["--env", "beta", "--region", "us-east-1", "--profile", "p", "--account", ACCT], "/repo")).toThrow(/--out/);
  });
  it("takes an account only as 12 digits and never echoes it", () => {
    expect(() => parseArgs(baseArgs().map((a) => (a === ACCT ? "123" : a)), "/repo")).toThrow(/12-digit/);
    expect(() => parseArgs(baseArgs(["--beta-account", "x"]), "/repo")).toThrow(/12-digit/);
    for (const bad of [baseArgs(["--refuse-account", ACCT]), baseArgs(["--beta-account", OTHER, "--refuse-account", OTHER])]) {
      expect(() => parseArgs(bad, "/repo")).toThrow(/refuse-account/);
      try { parseArgs(bad, "/repo"); } catch (error) { expect((error as Error).message).not.toMatch(/\d{12}/); }
    }
  });
  it("refuses a flag whose value is missing or is another flag", () => {
    expect(() => parseArgs(["--env", "beta", "--region", "us-east-1", "--profile", "--since-days", "3", "--account", ACCT, "--out", "/tmp/x"], "/repo")).toThrow(/--profile needs a value/);
    expect(() => parseArgs([...baseArgs(), "--only"], "/repo")).toThrow(/--only needs a value/);
  });
  it("reads rows and logs only when the beta account is the account of this run", () => {
    // not asked for by name and no beta account: left out, and said so
    expect(parseArgs(baseArgs(), "/repo")).toMatchObject({ only: ["images", "prices", "settings"], dropped: ["operations", "boot"] });
    expect(parseArgs(baseArgs(["--beta-account", ACCT]), "/repo")).toMatchObject({ only: ["operations", "images", "prices", "settings", "boot"], dropped: [] });
    expect(parseArgs(baseArgs(), "/repo", { ROVARA_BETA_ACCOUNT: ACCT })).toMatchObject({ dropped: [] });
    // asked for by name: an error unless the beta account is this account
    expect(() => parseArgs(baseArgs(["--only", "operations"]), "/repo")).toThrow(/operations/);
    expect(() => parseArgs(baseArgs(["--only", "settings,boot"]), "/repo")).toThrow(/boot/);
    expect(() => parseArgs(baseArgs(["--only", "operations", "--beta-account", OTHER]), "/repo")).toThrow(/operations/);
    expect(() => parseArgs(baseArgs(["--only", "operations"]), "/repo", { ROVARA_BETA_ACCOUNT: OTHER })).toThrow(/operations/);
    expect(parseArgs(baseArgs(["--only", "operations,boot", "--beta-account", ACCT]), "/repo")).toMatchObject({ only: ["operations", "boot"] });
  });
  it("works the same with the one-installation names", () => {
    const legacy = ["--legacy", "--region", "us-east-1", "--profile", "p", "--account", ACCT, "--out", "/tmp/x"];
    expect(parseArgs(legacy, "/repo")).toMatchObject({ legacy: true, only: ["images", "prices", "settings"], dropped: ["operations", "boot"] });
    expect(() => parseArgs([...legacy, "--only", "operations"], "/repo")).toThrow(/operations/);
    expect(parseArgs([...legacy, "--beta-account", ACCT, "--only", "operations"], "/repo")).toMatchObject({ legacy: true, only: ["operations"] });
  });
  it("refuses an unknown section, a bad window or a bad environment name", () => {
    expect(() => parseArgs(baseArgs(["--only", "everything"]), "/repo")).toThrow(/section/);
    expect(() => parseArgs(baseArgs(["--since-days", "0"]), "/repo")).toThrow(/since-days/);
    expect(() => parseArgs(baseArgs().map((a) => (a === "beta" ? "Bad Name!" : a)), "/repo")).toThrow(/environment/);
  });
  it("refuses an output path in the repository, through a symlink, in another checkout, or in any git work tree", () => {
    expect(() => parseArgs(baseArgs([], "/repo/docs/baseline"), "/repo")).toThrow(/outside the repository/);
    expect(() => parseArgs(baseArgs([], "/Repo/docs/baseline"), "/repo")).toThrow(/outside the repository/);
    const scratch = mkdtempSync(join(tmpdir(), "measure-read-out-"));
    const checkout = join(scratch, "other-checkout");
    mkdirSync(checkout);
    execFileSync("git", ["init", "-q", checkout]);
    expect(insideGitWorkTree(checkout)).toBe(true);
    expect(insideGitWorkTree(scratch)).toBe(false);
    expect(() => parseArgs(baseArgs([], join(checkout, "briefs", "baseline")), "/repo")).toThrow(/git work tree/);
    symlinkSync(checkout, join(scratch, "link"));
    expect(() => parseArgs(baseArgs([], join(scratch, "link", "baseline")), "/repo")).toThrow(/git work tree/);
    const real = join(scratch, "real-repo");
    mkdirSync(real);
    symlinkSync(real, join(scratch, "into-repo"));
    expect(() => parseArgs(baseArgs([], join(scratch, "into-repo", "x")), real)).toThrow(/outside the repository/);
    expect(parseArgs(baseArgs([], join(scratch, "fresh", "baseline")), "/repo").out).toBe(join(scratch, "fresh", "baseline"));
  });
});

describe("the CLI runner", () => {
  type Callback = (error: Error | null, stdout: string, stderr: string) => void;
  it("uses only the named profile: inherited credential variables are removed", async () => {
    const saved = Object.fromEntries(SCRUBBED_ENVIRONMENT.map((name) => [name, process.env[name]]));
    for (const name of SCRUBBED_ENVIRONMENT) process.env[name] = "inherited";
    try {
      let seen: { args: string[]; env: NodeJS.ProcessEnv } | undefined;
      const runner = cliRunner("the-profile", (_file, args, options, callback: Callback) => { seen = { args, env: options.env }; callback(null, "{\"Account\":\"x\"}", ""); });
      expect(await runner.aws(["sts", "get-caller-identity"])).toEqual({ Account: "x" });
      expect(seen?.args).toEqual(expect.arrayContaining(["--profile", "the-profile", "--output", "json"]));
      for (const name of SCRUBBED_ENVIRONMENT) expect(seen?.env[name]).toBeUndefined();
      expect(seen?.env["AWS_PAGER"]).toBe("");
    } finally {
      for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  });
  it("never keeps the CLI's own error text", async () => {
    const stderr = "An error occurred (AccessDenied): User: arn:aws:sts::ACCOUNTID:assumed-role/x is not authorized";
    const runner = cliRunner("p", (_f, _a, _o, callback: Callback) => callback(Object.assign(new Error(stderr), { code: 254 }), "", stderr));
    const error = await runner.aws(["ecr", "describe-images"]).then(() => undefined, (e: unknown) => e as AwsCallError);
    expect(error).toBeInstanceOf(AwsCallError);
    expect(error).toMatchObject({ verb: "ecr describe-images", exitCode: 254 });
    expect(`${error?.message ?? ""}${JSON.stringify(error)}`).not.toMatch(/arn:|\d{12}|AccessDenied/);
  });
});

describe("writeReport", () => {
  it("writes mode 0600 and replaces a file only with force", () => {
    const dir = mkdtempSync(join(tmpdir(), "measure-read-write-"));
    const path = join(dir, "nested", "out.md");
    writeReport(path, "one", false);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(() => writeReport(path, "two", false)).toThrow();
    expect(readFileSync(path, "utf8")).toBe("one");
    writeReport(path, "three", true);
    expect(readFileSync(path, "utf8")).toBe("three");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("report text", () => {
  it("shows the extra allowed domains as a count only", () => {
    const shown = settingsFromStacks([{ StackName: "s", Outputs: [{ OutputKey: "EgressAllowDomains", OutputValue: "a.example,b.example, ,c.example" }] }]);
    expect(shown).toEqual([{ stack: "s", kind: "output", name: "EgressAllowDomains", value: "3 domains (not listed)" }]);
  });
  it("escapes a pipe and a newline in a table cell", () => {
    const baseline = buildBaseline({ env: "beta", region: "r", now: new Date(T0), sections: { settings: { stacks: [], stackValues: [{ stack: "s", kind: "parameter", name: "WorkerSandboxEgress", value: "a|b\nc" }], lambdasChecked: 0, lambdasUnreadable: 0, lambdaValues: [], variablesSetNowhere: [] } }, failures: {} });
    expect(renderMarkdown(baseline)).toContain("| s | parameter | WorkerSandboxEgress | a\\|b c |");
  });
  it("says what wait and run include, and shows the account only by its last four digits", () => {
    const baseline = buildBaseline({ env: "beta", region: "r", accountEnding: "account ending 1111", now: new Date(T0), sections: { operations: { windowDays: 14, scannedItems: 1, truncated: false, groups: [], rejected: {} } }, failures: {} });
    const markdown = renderMarkdown(baseline);
    expect(markdown).toContain("account ending 1111");
    expect(markdown).toMatch(/wait includes redeliveries/);
    expect(markdown).toMatch(/run.*includes machine boot and prepare/);
  });
});

describe("the script's own AWS calls", () => {
  const source = readFileSync(new URL("../../scripts/measure/beta-baseline.ts", import.meta.url), "utf8");
  it("every literal call names a verb in the allow-list", () => {
    const verbs = [...source.matchAll(/\.aws\(\[\s*"([a-z0-9-]+)",\s*"([a-z0-9-]+)"/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(new Set(verbs)).toEqual(BASELINE_READ_VERBS);
  });
  it("the unwrapped CLI runner is built in exactly one place, main", () => {
    expect(source.match(/cliRunner\(/g)?.length).toBe(2);
    expect(source).toMatch(/readOnlyAws\(overrides\.reader \?\? cliRunner\(args\.profile\)\)/);
  });
});
describe("buildBaseline and renderMarkdown", () => {
  const sections = {
    operations: { windowDays: 14, scannedItems: 40, truncated: false, groups: timingsByKind([row(), row({ kind: "task", workflowMode: "IMPLEMENT" })]).groups, rejected: { "created-at-missing": 2 } },
    prices: priceComparison({ "m6g.large": 0.077, "m6i.xlarge": 0.192 }),
  };
  it("keeps a failed section as a fixed code and renders every section it has", () => {
    const baseline = buildBaseline({ env: "beta", region: "us-east-1", now: new Date(T0), sections, failures: { images: { code: "aws-failed", verb: "ecr describe-images" } } });
    expect(baseline.generatedAt).toBe(new Date(T0).toISOString());
    const markdown = renderMarkdown(baseline);
    expect(markdown).toContain("# Beta baseline");
    expect(markdown).toContain("| prepare |");
    expect(markdown).toContain("| task/IMPLEMENT |");
    expect(markdown).toContain("| m6i.xlarge |");
    expect(markdown).toMatch(/images.*not read.*ecr describe-images/s);
    expect(markdown).toContain("created-at-missing");
  });
});

describe("main, with a fake reader", () => {
  const stack = (name: string, extra: object = {}) => ({ StackName: name, Parameters: [], Outputs: [], ...extra });
  interface FakeOptions { failEcr?: boolean; caller?: string; stsFails?: boolean; scanPages?: number; bootRows?: number }
  function fakeReader(options: FakeOptions = {}): { reader: AwsRunner; calls: string[][] } {
    const calls: string[][] = [];
    let scans = 0;
    const reader: AwsRunner = {
      aws(args) {
        calls.push([...args]);
        const verb = `${args[0]} ${args[1]}`;
        const name = args[args.indexOf("--stack-name") + 1] ?? "";
        switch (verb) {
          case "sts get-caller-identity":
            return options.stsFails === true ? Promise.reject(new AwsCallError(verb, 254)) : Promise.resolve({ Account: options.caller ?? ACCT, Arn: "arn:aws:sts::x:assumed-role/y", UserId: "u" });
          case "cloudformation describe-stacks":
            if (name === "agentx-beta-control-plane") return Promise.resolve(stack(name, { Parameters: [{ ParameterKey: "SavedEnvironments", ParameterValue: "0" }], Outputs: [{ OutputKey: "StateTableName", OutputValue: "state-table" }] }));
            if (name === "agentx-beta-runtime") return Promise.resolve(stack(name, { Parameters: [{ ParameterKey: "WorkerImageUri", ParameterValue: "ACCOUNT-HOST.dkr.ecr.us-east-1.amazonaws.com/agentx-beta-worker@sha256:" + "c".repeat(64) }, { ParameterKey: "ExecutorImageUri", ParameterValue: "none" }] }));
            return Promise.reject(new Error("no such stack"));
          case "cloudformation list-stack-resources":
            return Promise.resolve({ StackResourceSummaries: [{ ResourceType: "AWS::Lambda::Function", PhysicalResourceId: "beta-steps" }, { ResourceType: "AWS::SQS::Queue", PhysicalResourceId: "q" }] });
          case "lambda get-function-configuration":
            return Promise.resolve({ Environment: { Variables: { ROVARA_MACHINE_SIZE_X86: "1", SECRET_THING: "hunter2" } } });
          case "dynamodb scan": {
            scans += 1;
            const more = scans < (options.scanPages ?? 1);
            return Promise.resolve({ Items: [{ id: { S: "a" }, kind: { S: "prepare" }, status: { S: "SUCCEEDED" }, createdAt: { S: at(0) }, deliveredAt: { S: at(12) }, updatedAt: { S: at(90) } }], ScannedCount: 500, ...(more ? { LastEvaluatedKey: { pk: { S: "k" } } } : {}) });
          }
          case "ecr describe-images":
            return options.failEcr ? Promise.reject(new AwsCallError("ecr describe-images", 254)) : Promise.resolve({ imageDetails: [{ imageDigest: "sha256:" + "d".repeat(64), imageSizeInBytes: 5 * 1024 * 1024, imagePushedAt: "2026-11-20T00:00:00Z" }] });
          case "pricing get-products":
            return Promise.resolve({ PriceList: [priceItem(args.includes("Type=TERM_MATCH,Field=instanceType,Value=m6g.large") ? "0.077" : "0.2")] });
          case "logs start-query":
            return Promise.resolve({ queryId: "q1" });
          case "logs get-query-results":
            return Promise.resolve({ status: "Complete", results: Array.from({ length: options.bootRows ?? 0 }, (_, i) => [{ field: "@timestamp", value: "2026-11-28 10:00:00.000" }, { field: "@logStream", value: `s${String(i)}` }, { field: "@message", value: "agentx-boot: booting workspace w generation 1" }]) });
          default:
            return Promise.reject(new Error(`unexpected ${verb}`));
        }
      },
    };
    return { reader, calls };
  }
  const OUT = "/tmp/measure-read-test/out";
  const run = async (reader: AwsRunner, extra: string[], over: { exists?: boolean; environment?: Record<string, string>; sleep?: (ms: number) => Promise<void> } = {}) => {
    const written: Record<string, string> = {};
    const code = await main(baseArgs(extra, OUT), { reader, now: () => new Date(T0), repoRoot: "/repo", write: (path, content) => { written[path] = content; }, print: () => undefined, exists: () => over.exists === true, environment: over.environment ?? {}, sleep: over.sleep ?? (() => Promise.resolve()) });
    return { code, written };
  };
  const verbsOf = (calls: string[][]) => calls.map((c) => `${c[0]} ${c[1]}`);

  it("checks the account first, reads the sections it was asked for and writes a JSON and a markdown file", async () => {
    const { reader, calls } = fakeReader();
    const { code, written } = await run(reader, ["--beta-account", ACCT, "--only", "operations,images,prices,settings"]);
    expect(code).toBe(0);
    expect(verbsOf(calls)[0]).toBe("sts get-caller-identity");
    expect(Object.keys(written).sort()).toEqual([`${OUT}.json`, `${OUT}.md`]);
    const baseline = JSON.parse(written[`${OUT}.json`]!) as Baseline;
    expect(baseline.accountEnding).toBe("account ending 1111");
    expect(baseline.sections.operations?.groups[0]).toMatchObject({ key: "prepare", rows: 1 });
    expect(baseline.sections.operations?.groups[0]?.createdToDelivered.p50).toBe(12);
    expect(baseline.sections.images?.[0]).toMatchObject({ repository: "agentx-beta-worker", images: 1 });
    expect(baseline.sections.settings?.lambdaValues).toEqual([{ function: "beta-steps", name: "ROVARA_MACHINE_SIZE_X86", value: "1" }]);
    expect(baseline.sections.prices?.find((p) => p.instanceType === "m6i.xlarge")?.timesStandard).toBeCloseTo(2.6, 1);
    for (const text of Object.values(written)) expect(text).not.toMatch(/hunter2|ACCOUNT-HOST|(?<!\d)\d{12}(?!\d)/);
    const scan = calls.find((c) => c[1] === "scan")!;
    expect(scan).toContain("state-table");
    expect(scan[scan.indexOf("--filter-expression") + 1]).toBe("#e = :e AND #c >= :since");
    expect((JSON.parse(scan[scan.indexOf("--expression-attribute-values") + 1]!) as Record<string, { S: string }>)[":since"]?.S).toBe(new Date(T0 - 14 * 86_400_000).toISOString());
    const lambda = calls.find((c) => c[1] === "get-function-configuration")!;
    expect(lambda[lambda.indexOf("--query") + 1]).toBe(LAMBDA_QUERY);
  });
  it("stops before any other call when the account does not match", async () => {
    const { reader, calls } = fakeReader({ caller: "3".repeat(12) });
    const { code, written } = await run(reader, ["--beta-account", ACCT]);
    expect(code).toBe(2);
    expect(verbsOf(calls)).toEqual(["sts get-caller-identity"]);
    expect(written).toEqual({});
  });
  it("stops when the account cannot be confirmed", async () => {
    const { reader, calls } = fakeReader({ stsFails: true });
    expect((await run(reader, [])).code).toBe(2);
    expect(verbsOf(calls)).toEqual(["sts get-caller-identity"]);
  });
  it("never reads rows or logs without a beta account, even when asked", async () => {
    const asked = fakeReader();
    expect((await run(asked.reader, ["--only", "operations"])).code).toBe(2);
    expect(asked.calls).toHaveLength(0);
    const other = fakeReader();
    expect((await run(other.reader, ["--only", "boot", "--beta-account", "3".repeat(12)])).code).toBe(2);
    expect(other.calls).toHaveLength(0);
  });
  it("a production-style run (its own account, no beta account) skips rows and logs and says so", async () => {
    const { reader, calls } = fakeReader();
    const { code, written } = await run(reader, []);
    expect(code).toBe(0);
    expect(verbsOf(calls)).not.toContain("dynamodb scan");
    expect(verbsOf(calls)).not.toContain("logs start-query");
    const baseline = JSON.parse(written[`${OUT}.json`]!) as Baseline;
    expect(Object.keys(baseline.sections).sort()).toEqual(["images", "prices", "settings"]);
    expect(baseline.notes?.join(" ")).toMatch(/operations, boot/);
    expect(written[`${OUT}.md`]).toMatch(/operations, boot/);
  });
  it("the beta account can come from the environment", async () => {
    const { reader, calls } = fakeReader();
    expect((await run(reader, ["--only", "operations"], { environment: { ROVARA_BETA_ACCOUNT: ACCT } })).code).toBe(0);
    expect(verbsOf(calls)).toContain("dynamodb scan");
  });
  it("keeps the other sections and exits 1 when one cannot be read, naming only the verb and exit code", async () => {
    const { reader } = fakeReader({ failEcr: true });
    const { code, written } = await run(reader, ["--only", "images,settings"]);
    expect(code).toBe(1);
    const baseline = JSON.parse(written[`${OUT}.json`]!) as Baseline;
    expect(baseline.failures.images).toEqual({ code: "aws-failed", verb: "ecr describe-images", exitCode: 254 });
    expect(baseline.sections.settings).toBeDefined();
    expect(written[`${OUT}.md`]).toContain("ecr describe-images failed, exit 254");
  });
  it("exits 2 on bad arguments without calling AWS", async () => {
    const { reader, calls } = fakeReader();
    expect(await main(["--env", "beta"], { reader, repoRoot: "/repo" })).toBe(2);
    expect(calls).toHaveLength(0);
  });
  it("refuses to overwrite an existing report without --force, before any call", async () => {
    const blocked = fakeReader();
    expect((await run(blocked.reader, [], { exists: true })).code).toBe(2);
    expect(blocked.calls).toHaveLength(0);
    const forced = fakeReader();
    expect((await run(forced.reader, ["--force"], { exists: true })).code).toBe(0);
  });
  it("pauses 200 ms between scan pages", async () => {
    const { reader } = fakeReader({ scanPages: 3 });
    const pauses: number[] = [];
    await run(reader, ["--beta-account", ACCT, "--only", "operations"], { sleep: (ms) => { pauses.push(ms); return Promise.resolve(); } });
    expect(pauses).toEqual([200, 200]);
  });
  it("reports when the boot query hit its line limit", async () => {
    const { reader } = fakeReader({ bootRows: 10_000 });
    const { written } = await run(reader, ["--beta-account", ACCT, "--only", "boot"]);
    const baseline = JSON.parse(written[`${OUT}.json`]!) as Baseline;
    expect(baseline.sections.boot).toMatchObject({ eventsReturned: 10_000, cut: true });
    expect(written[`${OUT}.md`]).toMatch(/10000-line limit/);
  });
});
