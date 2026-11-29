// The setup scorecard's runner (scripts/setup-eval/run.ts), driven by a scripted fake of the hosted API and a fake clock: what it calls, in what order, how long it waits,
// and what it writes down. The live runner itself is operator-run on beta; this file never touches the network.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cardWriter, checkOutDir, evaluateRepo, forkProblems, latestScorecard, patchProblems, planLines, runPass, type ApiAnswer, type EvalClock, type SetupEvalApi } from "../../scripts/setup-eval/run.js";
import { SCORECARD_MEANING, type SetupEvalScorecard } from "../../scripts/setup-eval/scorecard.js";
import type { SetupEvalRepo } from "../../scripts/setup-eval/repos.js";

const repo = (name: string, overrides: Partial<SetupEvalRepo> = {}): SetupEvalRepo => ({
  name, project: `setup-eval-${name}`, language: "node", manager: "npm", expectedClass: "install_green", quick: false, licence: "MIT",
  repositories: [{ upstream: `owner/${name}`, commit: "a".repeat(40), fork: name }], ...overrides,
});

const view = (status: string, extra: Record<string, unknown> = {}): ApiAnswer => ({ status: 200, body: { status, basedOnRevision: 1, limits: { commands: 40, sameStepTries: 3, wallClockMin: 45, budgetCents: 400, hostAsks: 5 }, canManage: true, ...extra } });
const ended = (stop: string, spendCents: number, partial = stop !== "proposed", extra: Record<string, unknown> = { verified: true, verification: { a: "holds", b: "holds" } }): ApiAnswer =>
  view("ready", { stop, ...extra, summary: { stop, commandsRun: 9, spendCents, elapsedMs: 120_000, hostAsks: 0, partial } });
/** What GET /setup-agent/limits answers: the limits a run started now would use. */
const limits = (budgetCents: number, wallClockMin = 45): ApiAnswer => ({ status: 200, body: { revision: 1, effective: { commands: 40, sameStepTries: 3, wallClockMin, budgetCents, hostAsks: 5 } } });
const checkView = (status: string, extra: Record<string, unknown> = {}): ApiAnswer => ({ status: 200, body: { status, canManage: true, ...extra } });

/** Answers are consumed in order per "METHOD path"; the last one repeats. Every call is recorded. */
function fakeApi(script: Record<string, ApiAnswer[]>): { api: SetupEvalApi; calls: string[]; bodies: Record<string, unknown[]> } {
  const calls: string[] = [];
  const bodies: Record<string, unknown[]> = {};
  const used: Record<string, number> = {};
  const answer = (key: string): ApiAnswer => {
    calls.push(key);
    const list = script[key];
    // Unless a test scripts it, a project's limits answer is the default ($4, 45 minutes).
    if ((list === undefined || list.length === 0) && key.endsWith("/setup-agent/limits") && !(key in script)) return limits(400);
    if (list === undefined || list.length === 0) return { status: 599, body: undefined };
    const index = Math.min(used[key] ?? 0, list.length - 1);
    used[key] = (used[key] ?? 0) + 1;
    return list[index]!;
  };
  return {
    calls, bodies,
    api: {
      get: (path) => Promise.resolve(answer(`GET ${path}`)),
      post: (path, body) => { (bodies[`POST ${path}`] ??= []).push(body); return Promise.resolve(answer(`POST ${path}`)); },
    },
  };
}

function fakeClock(): EvalClock & { elapsedMs: () => number } {
  let now = 1_000_000;
  return { now: () => now, sleep: (ms) => { now += ms; return Promise.resolve(); }, elapsedMs: () => now - 1_000_000 };
}

const options = { pollMs: 10_000, newRequestId: (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`; })() };
const RUN = "/v1/app/projects/setup-eval-a/setup-agent";
const LIMITS = `${RUN}/limits`;
const CHECK = "/v1/app/projects/setup-eval-a/setup-check";

describe("evaluateRepo", () => {
  it("starts the run, waits for it to end, checks the setup, and writes Ready with the run's cost and the time it took", async () => {
    const { api, calls, bodies } = fakeApi({
      [`GET ${RUN}`]: [view("none"), view("running"), view("running"), ended("proposed", 183)],
      [`POST ${RUN}`]: [{ status: 202, body: { status: "running" } }],
      [`POST ${CHECK}`]: [{ status: 202, body: { workspaceId: "w" } }],
      [`GET ${CHECK}`]: [checkView("checking"), checkView("ready", { checkedRevision: 1 })],
    });
    const clock = fakeClock();
    const outcome = await evaluateRepo(api, repo("a"), clock, options);
    expect(outcome.entry).toEqual({ repo: "a", result: "ready", reason: "proposed_and_current_setup_checked", stage: "done", seconds: clock.elapsedMs() / 1000, usd: 1.83 });
    expect(outcome.entry.seconds).toBeGreaterThan(0);
    // Order: read the project, start the run, poll it, then start the check and poll that.
    expect(calls[0]).toBe(`GET ${RUN}`);
    expect(calls[1]).toBe(`GET ${LIMITS}`);
    expect(calls.indexOf(`POST ${RUN}`)).toBeLessThan(calls.indexOf(`POST ${CHECK}`));
    expect(calls.filter((call) => call === `POST ${RUN}`)).toHaveLength(1);
    // Each start carries its own request id and nothing else (the routes' strict body).
    expect(Object.keys(bodies[`POST ${RUN}`]![0] as object)).toEqual(["requestId"]);
    expect(Object.keys(bodies[`POST ${CHECK}`]![0] as object)).toEqual(["requestId"]);
    expect((bodies[`POST ${RUN}`]![0] as { requestId: string }).requestId).not.toBe((bodies[`POST ${CHECK}`]![0] as { requestId: string }).requestId);
  });

  it("writes only codes and numbers: nothing a run or a check said in words reaches the entry", async () => {
    const { api } = fakeApi({
      [`GET ${RUN}`]: [view("none"), ended("proposed", 100)],
      [`POST ${RUN}`]: [{ status: 202, body: {} }],
      [`POST ${CHECK}`]: [{ status: 202, body: {} }],
      [`GET ${CHECK}`]: [checkView("failed", { failedStage: "test_command", failedStep: "test: npm test - EACCES /home/someone/secret", repair: { text: "x" } })],
    });
    const outcome = await evaluateRepo(api, repo("a"), fakeClock(), options);
    expect(outcome.entry.result).toBe("works_with_limits");
    expect(Object.keys(outcome.entry).sort()).toEqual(["reason", "repo", "result", "seconds", "stage", "usd"]);
    expect(JSON.stringify(outcome.entry)).not.toContain("EACCES");
  });

  it("answers failed at the project stage when the project is not there, and starts nothing", async () => {
    const { api, calls } = fakeApi({ [`GET ${RUN}`]: [{ status: 404, body: { error: { code: "NOT_FOUND" } } }] });
    const outcome = await evaluateRepo(api, repo("a"), fakeClock(), options);
    expect(outcome.entry).toMatchObject({ result: "failed", reason: "project_missing", stage: "project", usd: 0 });
    expect(calls).toEqual([`GET ${RUN}`]);
  });

  it("answers failed when the first read is refused or unreadable, and starts nothing", async () => {
    for (const first of [{ status: 401, body: {} }, { status: 500, body: {} }, { status: 0, body: undefined }, { status: 200, body: "not an object" }]) {
      const { api, calls } = fakeApi({ [`GET ${RUN}`]: [first] });
      const outcome = await evaluateRepo(api, repo("a"), fakeClock(), options);
      expect(outcome.entry).toMatchObject({ result: "failed", reason: "unreadable_state" });
      expect(calls).toEqual([`GET ${RUN}`]);
    }
  });

  it("answers failed when the server refuses the start, whatever its words", async () => {
    const { api, calls } = fakeApi({ [`GET ${RUN}`]: [view("none")], [`POST ${RUN}`]: [{ status: 503, body: { error: { message: "anything at all" } } }] });
    const outcome = await evaluateRepo(api, repo("a"), fakeClock(), options);
    expect(outcome.entry).toMatchObject({ result: "failed", reason: "start_refused", stage: "setup_run" });
    expect(calls.some((call) => call.includes("setup-check"))).toBe(false);
    // A 5xx may come after the server wrote the run: the worst case counts.
    expect(outcome.spentUsd).toBe(4);
  });

  it("counts nothing only for a clear refusal (4xx); a timeout (status 0), a 5xx or any other answer counts the run's worst case", async () => {
    for (const [status, counted] of [[400, 0], [403, 0], [409, 0], [0, 4], [500, 4], [502, 4], [503, 4], [304, 4]] as const) {
      const { api } = fakeApi({ [`GET ${RUN}`]: [view("none")], [`POST ${RUN}`]: [{ status, body: undefined }] });
      const outcome = await evaluateRepo(api, repo("a"), fakeClock(), options);
      expect(outcome.entry.reason, String(status)).toBe("start_refused");
      expect(outcome.spentUsd, String(status)).toBe(counted);
      expect(outcome.entry.usd).toBe(0);
    }
  });

  it("reads the worst case from the limits a run started now would use, whatever stale limits the last run's view shows", async () => {
    const seen: number[] = [];
    const { api } = fakeApi({ [`GET ${RUN}`]: [ended("proposed", 100)], [`GET ${LIMITS}`]: [limits(900)] });
    await evaluateRepo(api, repo("a"), fakeClock(), { ...options, mayStart: (worstCase) => { seen.push(worstCase); return false; } });
    expect(seen).toEqual([9]);
  });

  it("uses the contract maximum ($20) when the limits cannot be read, and rejects a budget of 0 or less", async () => {
    for (const answer of [{ status: 500, body: undefined }, { status: 0, body: undefined }, { status: 200, body: {} }, limits(0), limits(-100), { status: 200, body: { effective: { budgetCents: "400" } } }]) {
      const seen: number[] = [];
      const { api } = fakeApi({ [`GET ${RUN}`]: [view("none")], [`GET ${LIMITS}`]: [answer] });
      await evaluateRepo(api, repo("a"), fakeClock(), { ...options, mayStart: (worstCase) => { seen.push(worstCase); return false; } });
      expect(seen, JSON.stringify(answer)).toEqual([20]);
    }
  });

  it("waits no longer than the wall clock the limits name, plus the margin", async () => {
    const { api } = fakeApi({ [`GET ${RUN}`]: [view("none"), view("running")], [`POST ${RUN}`]: [{ status: 202, body: {} }], [`GET ${LIMITS}`]: [limits(400, 10)] });
    const clock = fakeClock();
    await evaluateRepo(api, repo("a"), clock, options);
    expect(clock.elapsedMs()).toBeGreaterThanOrEqual(10 * 60_000);
    expect(clock.elapsedMs()).toBeLessThanOrEqual(40 * 60_000);
  });

  it("gives up on a run that outlasts its own wall clock and writes failed, without starting a check", async () => {
    const { api, calls } = fakeApi({ [`GET ${RUN}`]: [view("none"), view("running")], [`POST ${RUN}`]: [{ status: 202, body: {} }] });
    const clock = fakeClock();
    const outcome = await evaluateRepo(api, repo("a"), clock, options);
    expect(outcome.entry).toMatchObject({ result: "failed", reason: "run_timeout", stage: "setup_run" });
    // The run's limit is 45 minutes; the runner waits that and a fixed margin, not forever.
    expect(clock.elapsedMs()).toBeGreaterThanOrEqual(45 * 60_000);
    expect(clock.elapsedMs()).toBeLessThanOrEqual(70 * 60_000);
    expect(calls.some((call) => call.includes("setup-check"))).toBe(false);
    expect(outcome.spentUsd).toBe(4);
  });

  it("counts the worst case for a run still going when the runner gave up, even when its view shows a partial summary", async () => {
    const going = view("running", { summary: { stop: "proposed", commandsRun: 1, spendCents: 50, elapsedMs: 1, hostAsks: 0, partial: true } });
    const { api } = fakeApi({ [`GET ${RUN}`]: [view("none"), going], [`POST ${RUN}`]: [{ status: 202, body: {} }] });
    const outcome = await evaluateRepo(api, repo("a"), fakeClock(), options);
    expect(outcome.entry.reason).toBe("run_timeout");
    expect(outcome.spentUsd).toBe(4);
  });

  it("skips the check when the run itself already ended in a way that settles the result", async () => {
    for (const stop of ["stopped_by_person", "needs_code_change", "changed_repository_files", "infrastructure"]) {
      const { api, calls } = fakeApi({ [`GET ${RUN}`]: [view("none"), ended(stop, 50)], [`POST ${RUN}`]: [{ status: 202, body: {} }] });
      const outcome = await evaluateRepo(api, repo("a"), fakeClock(), options);
      expect(outcome.entry.result, stop).toBe("failed");
      expect(outcome.entry.usd).toBe(0.5);
      expect(calls.some((call) => call.includes("setup-check")), stop).toBe(false);
    }
  });

  it("still checks a run that ended on a limit, and writes Works with limits naming the limit", async () => {
    const { api } = fakeApi({
      [`GET ${RUN}`]: [view("none"), ended("budget_used", 400)], [`POST ${RUN}`]: [{ status: 202, body: {} }],
      [`POST ${CHECK}`]: [{ status: 202, body: {} }], [`GET ${CHECK}`]: [checkView("ready")],
    });
    const outcome = await evaluateRepo(api, repo("a"), fakeClock(), options);
    expect(outcome.entry).toMatchObject({ result: "works_with_limits", reason: "partial_budget_used", usd: 4 });
  });

  it("writes failed when the check is refused (a check already going, say) or never ends", async () => {
    const refused = fakeApi({ [`GET ${RUN}`]: [view("none"), ended("proposed", 10)], [`POST ${RUN}`]: [{ status: 202, body: {} }], [`POST ${CHECK}`]: [{ status: 409, body: {} }] });
    expect((await evaluateRepo(refused.api, repo("a"), fakeClock(), options)).entry).toMatchObject({ result: "failed", reason: "check_refused", stage: "setup_check" });
    const stuck = fakeApi({ [`GET ${RUN}`]: [view("none"), ended("proposed", 10)], [`POST ${RUN}`]: [{ status: 202, body: {} }], [`POST ${CHECK}`]: [{ status: 202, body: {} }], [`GET ${CHECK}`]: [checkView("checking")] });
    const clock = fakeClock();
    expect((await evaluateRepo(stuck.api, repo("a"), clock, options)).entry).toMatchObject({ result: "failed", reason: "check_timeout" });
    expect(clock.elapsedMs()).toBeLessThanOrEqual(2 * 70 * 60_000);
  });

  it("waits for a run already going instead of starting a second one", async () => {
    const { api, calls } = fakeApi({
      [`GET ${RUN}`]: [view("running"), ended("proposed", 20)],
      [`POST ${CHECK}`]: [{ status: 202, body: {} }], [`GET ${CHECK}`]: [checkView("ready")],
    });
    const outcome = await evaluateRepo(api, repo("a"), fakeClock(), options);
    expect(outcome.entry.result).toBe("ready");
    expect(calls).not.toContain(`POST ${RUN}`);
  });

  it("does not start when the guard says the worst case no longer fits, and says so without calling anything else", async () => {
    const { api, calls } = fakeApi({ [`GET ${RUN}`]: [view("none")] });
    const seen: number[] = [];
    const outcome = await evaluateRepo(api, repo("a"), fakeClock(), { ...options, mayStart: (worstCaseUsd) => { seen.push(worstCaseUsd); return false; } });
    expect(seen).toEqual([4]);
    expect(outcome.entry).toMatchObject({ result: "failed", reason: "not_run_ceiling", stage: "project", usd: 0, seconds: 0 });
    expect(calls).toEqual([`GET ${RUN}`, `GET ${LIMITS}`]);
  });

  it("applies the same guard to a run that is already going: it is not joined when its worst case does not fit", async () => {
    const { api, calls } = fakeApi({ [`GET ${RUN}`]: [view("running"), ended("proposed", 20)] });
    const outcome = await evaluateRepo(api, repo("a"), fakeClock(), { ...options, mayStart: () => false });
    expect(outcome.entry).toMatchObject({ result: "failed", reason: "not_run_ceiling" });
    expect(calls).toEqual([`GET ${RUN}`, `GET ${LIMITS}`]);
  });

  it("scores a whole proposal whose own verification did not hold as a partial one", async () => {
    const { api } = fakeApi({
      [`GET ${RUN}`]: [view("none"), ended("proposed", 10, false, { verified: true, verification: { a: "holds", b: "fails" } })], [`POST ${RUN}`]: [{ status: 202, body: {} }],
      [`POST ${CHECK}`]: [{ status: 202, body: {} }], [`GET ${CHECK}`]: [checkView("ready")],
    });
    expect((await evaluateRepo(api, repo("a"), fakeClock(), options)).entry).toMatchObject({ result: "works_with_limits", reason: "proposal_unverified" });
  });
});

describe("runPass", () => {
  const happy = (name: string, spendCents: number): Record<string, ApiAnswer[]> => ({
    [`GET /v1/app/projects/setup-eval-${name}/setup-agent`]: [view("none"), ended("proposed", spendCents)],
    [`POST /v1/app/projects/setup-eval-${name}/setup-agent`]: [{ status: 202, body: {} }],
    [`POST /v1/app/projects/setup-eval-${name}/setup-check`]: [{ status: 202, body: {} }],
    [`GET /v1/app/projects/setup-eval-${name}/setup-check`]: [checkView("ready")],
  });

  it("runs the repositories one at a time, in the file's order, and totals the spend", async () => {
    const { api, calls } = fakeApi({ ...happy("a", 150), ...happy("b", 250) });
    const result = await runPass(api, [repo("a"), repo("b")], fakeClock(), { ...options, ceilingUsd: 45 });
    expect(result.entries.map((entry) => entry.repo)).toEqual(["a", "b"]);
    expect(result.spentUsd).toBeCloseTo(4, 5);
    expect(calls.findIndex((call) => call.includes("setup-eval-b"))).toBeGreaterThan(calls.findLastIndex((call) => call.includes("setup-eval-a")));
  });

  it("stops starting repositories once the next worst case would pass the ceiling, and still lists them as not run", async () => {
    // Each run may cost $4 at most; with a $9 ceiling and $3.50 spent per repo, the third does not start.
    const { api, calls } = fakeApi({ ...happy("a", 350), ...happy("b", 350), ...happy("c", 350) });
    const result = await runPass(api, [repo("a"), repo("b"), repo("c")], fakeClock(), { ...options, ceilingUsd: 9 });
    expect(result.entries.map((entry) => [entry.repo, entry.reason])).toEqual([["a", "proposed_and_current_setup_checked"], ["b", "proposed_and_current_setup_checked"], ["c", "not_run_ceiling"]]);
    expect(calls.filter((call) => call.startsWith("POST") && call.includes("setup-eval-c"))).toEqual([]);
    expect(result.spentUsd).toBeCloseTo(7, 5);
  });

  it("counts a start that may have happened, so the next repository is refused when it no longer fits", async () => {
    const { api, calls } = fakeApi({
      "GET /v1/app/projects/setup-eval-a/setup-agent": [view("none")], "POST /v1/app/projects/setup-eval-a/setup-agent": [{ status: 0, body: undefined }], ...happy("b", 100),
    });
    const result = await runPass(api, [repo("a"), repo("b")], fakeClock(), { ...options, ceilingUsd: 7 });
    expect(result.entries.map((entry) => entry.reason)).toEqual(["start_refused", "not_run_ceiling"]);
    expect(result.spentUsd).toBe(4);
    expect(calls.filter((call) => call.startsWith("POST") && call.includes("setup-eval-b"))).toEqual([]);
  });

  it("hands each finished repository to the caller at once, so a crash later keeps what is done", async () => {
    const { api } = fakeApi({ ...happy("a", 100), ...happy("b", 100) });
    const seen: string[][] = [];
    await runPass(api, [repo("a"), repo("b")], fakeClock(), { ...options, ceilingUsd: 45, onEntry: (entries) => seen.push(entries.map((entry) => entry.repo)) });
    expect(seen).toEqual([["a"], ["a", "b"]]);
  });

  it("keeps going to the next repository after one fails", async () => {
    const { api } = fakeApi({
      "GET /v1/app/projects/setup-eval-a/setup-agent": [{ status: 404, body: {} }],
      ...happy("b", 100),
    });
    const result = await runPass(api, [repo("a"), repo("b")], fakeClock(), { ...options, ceilingUsd: 45 });
    expect(result.entries.map((entry) => entry.result)).toEqual(["failed", "ready"]);
  });
});

describe("the operator's plan and the fork check", () => {
  const patched = repo("p", { expectedClass: "private_package", patch: { files: [{ path: ".npmrc", content: "@x:registry=https://r.invalid/\n" }], patchedCommit: null } });

  it("lists, per project, the forks it needs at their pinned commits, and the patch to make", () => {
    const lines = planLines([repo("a"), patched], "someone");
    expect(lines.join("\n")).toContain('register project "setup-eval-a"');
    expect(lines.join("\n")).toContain(`someone/a  (fork of owner/a) default branch at ${"a".repeat(40)}`);
    expect(lines.join("\n")).toContain("patch: add .npmrc");
    expect(lines.join("\n")).toContain("not made yet");
  });

  it("finds a fork that has moved off its pin, one it cannot read, and a patch commit that is not recorded", () => {
    const heads: Record<string, string> = { "https://github.com/someone/a.git": "b".repeat(40) };
    const problems = forkProblems([repo("a"), repo("c"), patched], "someone", (url) => heads[url]);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("is at " + "b".repeat(40));
    expect(problems[1]).toContain("nothing readable");
    expect(problems[2]).toContain("patch commit is not recorded");
  });

  it("finds nothing when every fork is at its pin", () => {
    expect(forkProblems([repo("a")], "someone", () => "a".repeat(40))).toEqual([]);
  });
});

describe("patch commits", () => {
  it("names every entry whose patch commit is not recorded, whether or not forks are checked", () => {
    const patched = repo("p", { expectedClass: "private_package", patch: { files: [{ path: ".npmrc", content: "@x:registry=https://r.invalid/\n" }], patchedCommit: null } });
    expect(patchProblems([repo("a"), patched])).toHaveLength(1);
    expect(patchProblems([repo("a")])).toEqual([]);
  });
});

const sh = (cwd: string, ...args: string[]): void => { execFileSync("git", args, { cwd, stdio: "ignore" }); };

describe("where the scorecards go", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "setup-eval-out-")));
  const repoRoot = join(base, "repo");
  mkdirSync(repoRoot);
  sh(repoRoot, "init", "-q");

  it("accepts a new directory outside any repository, and answers its real path", () => {
    const answer = checkOutDir(join(base, "cards", "new"), repoRoot);
    expect(answer).toEqual({ ok: true, dir: join(base, "cards", "new") });
  });

  it("refuses a directory inside the repository, and one reached through a symlink into it", () => {
    mkdirSync(join(repoRoot, "out"));
    symlinkSync(join(repoRoot, "out"), join(base, "link"));
    expect(checkOutDir(join(repoRoot, "out"), repoRoot).ok).toBe(false);
    expect(checkOutDir(join(base, "link"), repoRoot).ok).toBe(false);
    expect(checkOutDir(join(base, "link", "deeper"), repoRoot).ok).toBe(false);
  });

  it("refuses any directory inside some other git work tree, and a relative path", () => {
    const other = join(base, "other");
    mkdirSync(other);
    sh(other, "init", "-q");
    expect(checkOutDir(join(other, "cards"), repoRoot).ok).toBe(false);
    expect(checkOutDir("cards", repoRoot).ok).toBe(false);
  });
});

describe("the scorecard writer and reader", () => {
  const card = (entries: SetupEvalScorecard["entries"]): SetupEvalScorecard => ({ version: 1, date: "2026-11-29T00:00:00.000Z", meaning: SCORECARD_MEANING, pass: "quick", ceilingUsd: 15, entries });
  const entry = (name: string): SetupEvalScorecard["entries"][number] => ({ repo: name, result: "failed", reason: "run_failed", stage: "setup_run", seconds: 1, usd: 0 });

  it("writes the file after each repository, owner-only, with no temporary file left, and never over an existing scorecard", () => {
    const dir = mkdtempSync(join(tmpdir(), "setup-eval-w-"));
    const write = cardWriter(dir, card([]));
    const first = write([entry("a")]);
    expect((JSON.parse(readFileSync(first, "utf8")) as SetupEvalScorecard).entries).toHaveLength(1);
    write([entry("a"), entry("b")]);
    expect((JSON.parse(readFileSync(first, "utf8")) as SetupEvalScorecard).entries).toHaveLength(2);
    expect(statSync(first).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual([first.split("/").at(-1)]);
    expect(() => cardWriter(dir, card([]))).toThrow();
  });

  it("skips a corrupt or invalid scorecard with a warning and reads the next one", () => {
    const dir = mkdtempSync(join(tmpdir(), "setup-eval-r-"));
    writeFileSync(join(dir, "2026-11-28-full.json"), JSON.stringify(card([entry("old")])));
    writeFileSync(join(dir, "2026-11-29-full.json"), "{ not json");
    writeFileSync(join(dir, "2026-11-30-full.json"), JSON.stringify({ version: 2 }));
    const warnings: string[] = [];
    const found = latestScorecard(dir, undefined, (message) => warnings.push(message));
    expect(found?.entries[0]?.repo).toBe("old");
    expect(warnings).toHaveLength(2);
  });

  it("reads nothing, without failing, from an empty directory", () => {
    expect(latestScorecard(mkdtempSync(join(tmpdir(), "setup-eval-e-")), undefined, () => undefined)).toBeUndefined();
    expect(existsSync("/nonexistent-setup-eval-dir")).toBe(false);
  });
});
