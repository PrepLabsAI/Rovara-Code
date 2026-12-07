// H-HARNESS item 7 (FABLE-FIX-DESIGN-1207 section 6, owner decision D8): the beta smoke. One real task from the web API, Slack and Linear after every beta deploy; red blocks the prod promote.
// No network here: a fake fetch plays the three services and a fake clock moves when the smoke sleeps. What these pin: it can only ever be pointed at beta and at test channels and teams, it reads a
// customer's side (a card, a pull request, an answer, a sentence) and not its own request, silence after "Got it" is red, and the promote check reads a result and calls nothing.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyLinear, allowedRefusalsOf, nameSaysTest, smokeMain, classifySlackReplies, classifyWebTask, formatSmoke, guardProblems, parseSmokeArgs, parseSmokeConfig, resultIsGreen, runSmoke, runWeb, verifySmokeResult,
  type SmokeConfig, type SmokeDeps, type SmokeReport,
} from "../../scripts/test-deploy-smoke.js";

const TOKENS = { WEB_TOKEN: "fake-web-credential-one", SLACK_TOKEN: "fake-slack-credential-two", LINEAR_TOKEN: "fake-linear-credential-three" };
/** A beta config; an override of `undefined` removes that section. */
const config = (overrides: { [K in keyof SmokeConfig]?: SmokeConfig[K] | undefined } = {}): SmokeConfig => ({
  environment: "beta", betaHosts: ["beta-api.example.test"], prodHosts: ["prod-api.example.test"],
  web: { apiUrl: "https://beta-api.example.test", tokenEnv: "WEB_TOKEN", project: "smoke-project", timeoutSeconds: 60 },
  slack: { channel: "C0TESTCHAN1", botUserId: "U0BOT00001", userTokenEnv: "SLACK_TOKEN", timeoutSeconds: 30, slowSeconds: 10 },
  linear: { teamKey: "TST", delegateId: "agent-user-1", tokenEnv: "LINEAR_TOKEN", taskLinkHost: "beta-app.example.test", timeoutSeconds: 30 },
  ...(overrides as Partial<SmokeConfig>),
});

type Call = { url: string; method: string; body?: unknown; headers: Record<string, string> };
/** A fake clock and fetch. `answer` returns the response for a call (a JSON body and an optional status); every call is kept. */
function world(answer: (call: Call, calls: Call[], clock: { now: number }) => { body?: unknown; status?: number }): { deps: SmokeDeps; calls: Call[]; clock: { now: number } } {
  const calls: Call[] = [];
  const clock = { now: Date.parse("2026-12-07T12:00:00.000Z") };
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = { url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, method: init?.method ?? "GET", headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {}) };
    calls.push(call);
    const { body, status = 200 } = answer(call, calls, clock);
    return new Response(JSON.stringify(body ?? {}), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { deps: { fetch: fakeFetch, env: TOKENS, now: () => clock.now, sleep: async (milliseconds) => { clock.now += milliseconds; }, runId: "run12345" }, calls, clock };
}

/** `expect.stringContaining` typed as the string it stands for. */
const containing = (text: string): string => expect.stringContaining(text) as string;

afterEach(() => vi.restoreAllMocks());

describe("the beta-only guard", () => {
  it("refuses an environment that is not beta", () => {
    expect(guardProblems({ ...config(), environment: "prod" as "beta" }).join("\n")).toContain('environment must be "beta"');
  });

  it("refuses a host not listed as beta, a prod host listed as beta, and a plain http address", () => {
    const web = (apiUrl: string) => config({ web: { apiUrl, tokenEnv: "WEB_TOKEN", project: "p" } });
    expect(guardProblems(web("https://elsewhere.example.test")).join("\n")).toContain("not in betaHosts");
    expect(guardProblems({ ...web("https://prod-api.example.test"), prodHosts: ["prod-api.example.test"] }).join("\n")).toContain("which is prod");
    expect(guardProblems({ ...web("https://prod-api.example.test"), betaHosts: ["prod-api.example.test"], prodHosts: ["PROD-api.example.test"] }).join("\n")).toContain("is a prod host and is in betaHosts");
    expect(guardProblems(config({ prodHosts: ["beta-api.example.test"] })).join("\n")).toContain("prod");
    expect(guardProblems(web("http://beta-api.example.test")).join("\n")).toContain("must be https");
  });

  it("allows the chat and tracker vendors' own API hosts, and nothing else outside betaHosts", () => {
    expect(guardProblems(config())).toEqual([]);
    expect(guardProblems(config({ slack: { channel: "C0TESTCHAN1", botUserId: "U1", userTokenEnv: "SLACK_TOKEN", apiUrl: "https://slack.com/api" } }))).toEqual([]);
    expect(guardProblems(config({ slack: { channel: "C0TESTCHAN1", botUserId: "U1", userTokenEnv: "SLACK_TOKEN", apiUrl: "https://hooks.example.test/api" } })).join("\n")).toContain("slack.apiUrl");
    expect(guardProblems({ environment: "beta", betaHosts: ["beta-api.example.test"] }).join("\n")).toContain("names no source");
  });

  it("ships an example config that is a valid beta config with placeholders only", () => {
    const text = readFileSync(new URL("../../scripts/test-deploy-smoke.example.json", import.meta.url), "utf8");
    expect(() => parseSmokeConfig(text)).not.toThrow();
  });

  it("refuses a refused config before any request is made", async () => {
    const { deps, calls } = world(() => ({}));
    await expect(runSmoke(config({ betaHosts: [] }), deps)).rejects.toThrow("the smoke config is refused");
    expect(calls).toEqual([]);
    expect(() => parseSmokeConfig(JSON.stringify({ ...config(), environment: "production" }))).toThrow("refused");
  });
});

describe("what a customer saw", () => {
  it("web: a card or a pull request is a pass, a failure or a limit pause with or without a reason is a fail, the rest is still going", () => {
    expect(classifyWebTask({ statusView: { state: "needs_you", reason: "the plan waits for you" } })).toMatchObject({ kind: "pass" });
    expect(classifyWebTask({ statusView: { state: "building" }, pullRequests: [{}] })).toMatchObject({ kind: "pass" });
    expect(classifyWebTask({ statusView: { state: "failed" } })).toEqual({ kind: "fail", words: "the task failed and the card gives no reason" });
    expect(classifyWebTask({ statusView: { state: "failed", reason: "a check failed" } })).toMatchObject({ kind: "fail", words: containing("a check failed") });
    expect(classifyWebTask({ statusView: { state: "paused_budget" } })).toMatchObject({ kind: "fail" });
    expect(classifyWebTask({ status: "RUNNING", statusView: { state: "planning" } })).toEqual({ kind: "waiting", state: "planning" });
  });

  it("slack: only 'Got it' is not an answer; a card or an answer passes; a refusal sentence is a refusal", () => {
    const root = "1.0";
    const bot = (text: string, extra: Record<string, unknown> = {}) => ({ user: "UBOT", text, ts: "2.0", ...extra });
    expect(classifySlackReplies([{ user: "UME", text: "hi", ts: root }, bot("Got it. I'm on it and will reply in this thread.")], "UBOT", root, 3)).toEqual({ kind: "waiting", acknowledged: true });
    expect(classifySlackReplies([bot("Got it."), bot("", { blocks: [{ type: "actions" }] })], "UBOT", root, 4)).toMatchObject({ kind: "pass", words: "a task card" });
    expect(classifySlackReplies([bot("The change is in this pull request: https://example.test/pr/1")], "UBOT", root, 4)).toMatchObject({ kind: "pass" });
    expect(classifySlackReplies([bot("This channel isn't linked to a project.")], "UBOT", root, 2)).toMatchObject({ kind: "refused" });
    expect(classifySlackReplies([{ user: "UOTHER", text: "someone else" }], "UBOT", root, 2)).toEqual({ kind: "waiting", acknowledged: false });
  });

  it("linear: 'is looking at this' alone is not an answer; a started task or a link passes; any other sentence from the app is a refusal", () => {
    expect(classifyLinear({ texts: ["Rovara is looking at this."], urls: [] }, "app.example.test")).toEqual({ kind: "waiting" });
    expect(classifyLinear({ texts: ["Rovara started a task for this issue."], urls: [] }, undefined)).toMatchObject({ kind: "pass" });
    expect(classifyLinear({ texts: [], urls: ["https://app.example.test/tasks/1"] }, "app.example.test")).toMatchObject({ kind: "pass" });
    expect(classifyLinear({ texts: ["Rovara isn't connected to this team yet."], urls: [] }, "app.example.test")).toMatchObject({ kind: "refused", words: "Rovara isn't connected to this team yet." });
  });
});

describe("the web smoke", () => {
  const webFlow = (states: Array<Record<string, unknown>>, startStatus = 201) => {
    let read = 0;
    return world((call) => {
      if (call.method === "POST" && call.url.endsWith("/v1/dev/tasks")) return startStatus === 201 ? { status: 201, body: { task: { taskId: "11111111-1111-4111-8111-111111111111" } } } : { status: startStatus, body: { error: { code: "FORBIDDEN", message: "this person is not in the project" } } };
      if (call.url.endsWith("/cancel")) return { body: {} };
      const state = states[Math.min(read, states.length - 1)]!;
      read += 1;
      return { body: { task: state } };
    });
  };

  it("starts one task on the test project, waits for the card, and cancels the task after", async () => {
    const { deps, calls } = webFlow([{ statusView: { state: "understanding" } }, { statusView: { state: "planning" } }, { statusView: { state: "needs_you", reason: "the plan waits for you" } }]);
    const result = await runWeb(config().web!, "run12345", deps);
    expect(result).toMatchObject({ source: "web", verdict: "pass" });
    const start = calls[0]!;
    expect(start.url).toBe("https://beta-api.example.test/v1/dev/tasks");
    expect((start.body as { project: string; instructions: string }).project).toBe("smoke-project");
    expect((start.body as { instructions: string }).instructions).toContain("[rovara-smoke run12345]");
    expect(calls.at(-1)!.url).toMatch(/\/cancel$/u);
    expect(result.evidence.join(" ")).toContain("cancel -> 200");
  });

  it("is red for a task that fails with no reason, and for one that never reaches a card", async () => {
    const failed = await runWeb(config().web!, "r", webFlow([{ statusView: { state: "failed" } }]).deps);
    expect(failed).toMatchObject({ verdict: "fail", reason: "the task failed and the card gives no reason" });
    const stuck = await runWeb({ ...config().web!, timeoutSeconds: 20 }, "r", webFlow([{ statusView: { state: "planning" } }]).deps);
    expect(stuck).toMatchObject({ verdict: "fail", reason: containing("last state: planning") });
  });

  it("reports a refused start as a refusal with the words it was given", async () => {
    const result = await runWeb(config().web!, "r", webFlow([], 403).deps);
    expect(result).toMatchObject({ verdict: "refused", reason: "this person is not in the project" });
  });

  it("leaves the task running when cancelAfter is off", async () => {
    const { deps, calls } = webFlow([{ statusView: { state: "needs_you" } }]);
    await runWeb({ ...config().web!, cancelAfter: false }, "r", deps);
    expect(calls.some((call) => call.url.endsWith("/cancel"))).toBe(false);
  });
});

describe("the Slack smoke", () => {
  const slackFlow = (channelName: string, replies: (elapsedSeconds: number) => Array<Record<string, unknown>>) =>
    world((call, _calls, clock) => {
      if (call.url.includes("conversations.info")) return { body: { ok: true, channel: { id: "C0TESTCHAN1", name: channelName } } };
      if (call.url.includes("chat.postMessage")) return { body: { ok: true, ts: "100.000" } };
      if (call.url.includes("conversations.replies")) return { body: { ok: true, messages: [{ user: "UME", text: "root", ts: "100.000" }, ...replies(Math.round((clock.now - Date.parse("2026-12-07T12:00:00.000Z")) / 1000))] } };
      return { status: 404 };
    });
  const bot = (text: string, extra: Record<string, unknown> = {}) => ({ user: "U0BOT00001", text, ts: "101.000", ...extra });

  it("never posts to a channel whose name does not say test", async () => {
    const { deps, calls } = slackFlow("general", () => []);
    const result = await runSmoke(config({ web: undefined, linear: undefined }), deps, { only: ["slack"] });
    expect(result.results[0]).toMatchObject({ verdict: "fail", reason: containing("does not say test") });
    expect(calls.some((call) => call.url.includes("chat.postMessage"))).toBe(false);
  });

  it("passes on a task card, and says SLOW past the first-answer time", async () => {
    const fast = await runSmoke(config({ web: undefined, linear: undefined }), slackFlow("rovara-beta-test", () => [bot("", { blocks: [{ type: "section" }] })]).deps, { only: ["slack"] });
    expect(fast.results[0]).toMatchObject({ verdict: "pass" });
    expect(fast.results[0]!.slow).toBeUndefined();
    const slow = await runSmoke(config({ web: undefined, linear: undefined }), slackFlow("rovara-beta-test", (elapsed) => (elapsed >= 20 ? [bot("Here is the answer.")] : [])).deps, { only: ["slack"] });
    expect(slow.results[0]).toMatchObject({ verdict: "pass", slow: true });
    expect(slow.ok).toBe(true);
  });

  it("is red when Rovara says it is on it and then nothing, and when it says nothing at all", async () => {
    const ack = await runSmoke(config({ web: undefined, linear: undefined }), slackFlow("rovara-beta-test", () => [bot("Got it. I'm on it and will reply in this thread.")]).deps, { only: ["slack"] });
    expect(ack.results[0]).toMatchObject({ verdict: "fail", reason: containing("said it was on it and then said nothing") });
    expect(ack.ok).toBe(false);
    const silent = await runSmoke(config({ web: undefined, linear: undefined }), slackFlow("rovara-beta-test", () => []).deps, { only: ["slack"] });
    expect(silent.results[0]).toMatchObject({ verdict: "fail", reason: containing("no reply") });
  });

  it("is red for a refusal sentence unless the run allows a refusal for slack", async () => {
    const flow = () => slackFlow("rovara-beta-test", () => [bot("This channel isn't linked to a project.")]).deps;
    const red = await runSmoke(config({ web: undefined, linear: undefined }), flow(), { only: ["slack"] });
    expect(red.results[0]).toMatchObject({ verdict: "refused" });
    expect(red.ok).toBe(false);
    const green = await runSmoke(config({ web: undefined, linear: undefined }), flow(), { only: ["slack"], allowRefusal: ["slack"] });
    expect(green.ok).toBe(true);
  });
});

describe("the Linear smoke", () => {
  const linearFlow = (teamName: string, comments: Array<Record<string, unknown>>, attachments: Array<Record<string, unknown>> = []) =>
    world((call) => {
      const query = String((call.body as { query?: string } | undefined)?.query ?? "");
      if (query.includes("teams(")) return { body: { data: { viewer: { id: "me" }, teams: { nodes: [{ id: "team-1", name: teamName }] } } } };
      if (query.includes("issueCreate")) return { body: { data: { issueCreate: { success: true, issue: { id: "issue-1", identifier: "TST-1" } } } } };
      return { body: { data: { issue: { comments: { nodes: comments }, attachments: { nodes: attachments } } } } };
    });

  it("never creates an issue in a team whose name does not say test", async () => {
    const { deps, calls } = linearFlow("Engineering", []);
    const result = await runSmoke(config({ web: undefined, slack: undefined }), deps, { only: ["linear"] });
    expect(result.results[0]).toMatchObject({ verdict: "fail", reason: containing("does not say test") });
    expect(calls.some((call) => String((call.body as { query?: string }).query).includes("issueCreate"))).toBe(false);
  });

  it("creates the issue delegated to the app and passes when the app says it started a task", async () => {
    const { deps, calls } = linearFlow("Rovara beta test team", [{ body: "Rovara started a task for this issue.", botActor: { id: "app" } }]);
    const result = await runSmoke(config({ web: undefined, slack: undefined }), deps, { only: ["linear"] });
    expect(result.results[0]).toMatchObject({ verdict: "pass" });
    const created = calls.find((call) => String((call.body as { query?: string }).query).includes("issueCreate"))!;
    expect((created.body as { variables: { input: { delegateId: string; title: string } } }).variables.input).toMatchObject({ delegateId: "agent-user-1", title: containing("[rovara-smoke run12345]") });
    expect(created.headers["authorization"]).toBe(TOKENS.LINEAR_TOKEN);
  });

  it("ignores the person's own comments and the app's 'is looking at this', and is red when nothing else comes", async () => {
    const { deps } = linearFlow("Rovara beta test team", [{ body: "Rovara is looking at this.", botActor: { id: "app" } }, { body: "Rovara started a task (my own comment)", user: { id: "me" } }]);
    const result = await runSmoke(config({ web: undefined, slack: undefined }), deps, { only: ["linear"] });
    expect(result.results[0]).toMatchObject({ verdict: "fail", reason: containing("nothing from Rovara on the issue") });
  });

  it("is red for the app's refusal sentence, and green only when the run allows a refusal for linear", async () => {
    const comments = [{ body: "Rovara isn't connected to this team yet.", botActor: { id: "app" } }];
    const red = await runSmoke(config({ web: undefined, slack: undefined }), linearFlow("test team", comments).deps, { only: ["linear"] });
    expect(red.results[0]).toMatchObject({ verdict: "refused", reason: "Rovara isn't connected to this team yet." });
    expect(red.ok).toBe(false);
    expect((await runSmoke(config({ web: undefined, slack: undefined }), linearFlow("test team", comments).deps, { only: ["linear"], allowRefusal: ["linear"] })).ok).toBe(true);
  });
});

describe("the whole run", () => {
  const green: SmokeReport = {
    schemaVersion: 1, environment: "beta", runId: "r", startedAt: "2026-12-07T12:00:00.000Z", finishedAt: "2026-12-07T12:10:00.000Z", deploySha: "abc123", allowRefusal: [],
    results: [{ source: "web", verdict: "pass", reason: "a task card", seconds: 80, evidence: [] }, { source: "slack", verdict: "pass", reason: "an answer", seconds: 5, evidence: [] }, { source: "linear", verdict: "pass", reason: "started", seconds: 9, evidence: [] }],
    ok: true,
  };

  it("is red when a token is missing or an unresolved reference, naming the variable and never a value", async () => {
    const { deps } = world(() => ({}));
    const missing = await runSmoke(config({ slack: undefined, linear: undefined }), { ...deps, env: {} }, { only: ["web"] });
    expect(missing.results[0]).toMatchObject({ verdict: "fail", reason: containing("WEB_TOKEN") });
    const reference = await runSmoke(config({ slack: undefined, linear: undefined }), { ...deps, env: { WEB_TOKEN: "{{resolve:secretsmanager:x:SecretString:k}}" } }, { only: ["web"] });
    expect(reference.results[0]).toMatchObject({ verdict: "fail", reason: containing("not set to a value") });
  });

  it("counts a source the config lacks as red in a full run, and never puts a token in the report", async () => {
    const { deps } = world((call) => (call.method === "POST" && call.url.endsWith("/v1/dev/tasks") ? { status: 201, body: { task: { taskId: "t1" } } } : { body: { task: { statusView: { state: "needs_you" } } } }));
    const report = await runSmoke(config({ slack: undefined, linear: undefined }), deps, { deploySha: "abc123" });
    expect(report.results.map((result) => [result.source, result.verdict])).toEqual([["web", "pass"], ["slack", "skipped"], ["linear", "skipped"]]);
    expect(report.ok).toBe(false);
    const text = JSON.stringify(report) + formatSmoke(report);
    for (const secret of Object.values(TOKENS)) expect(text).not.toContain(secret);
    expect(formatSmoke(report)).toContain("RED, do not promote");
  });

  it("the promote check passes a fresh, green result for this deploy and refuses every other", () => {
    const now = Date.parse("2026-12-07T12:30:00.000Z");
    const verify = (report: unknown, extra: Partial<Parameters<typeof verifySmokeResult>[1]> = {}) => verifySmokeResult(JSON.stringify(report), { deploySha: "abc123", now, ...extra });
    expect(verify(green)).toEqual([]);
    expect(verify({ ...green, deploySha: "other" }).join("\n")).toContain("not abc123");
    expect(verify(green, { now: now + 5 * 3_600_000 }).join("\n")).toContain("minutes old");
    expect(verify({ ...green, environment: "production" }).join("\n")).toContain("not beta");
    expect(verify({ ...green, results: green.results.slice(0, 2) }).join("\n")).toContain("no linear result");
    expect(verify({ ...green, ok: false, results: [green.results[0], { ...green.results[1], verdict: "fail", reason: "no reply" }, green.results[2]] }).join("\n")).toContain("slack is fail: no reply");
    expect(verify({ ...green, results: [green.results[0], { ...green.results[1], verdict: "refused" }, green.results[2]] }).join("\n")).toContain("slack is refused");
    expect(verify({ ...green, allowRefusal: ["slack"], results: [green.results[0], { ...green.results[1], verdict: "refused" }, green.results[2]] })).toEqual([]);
    expect(verifySmokeResult("not json", { deploySha: "abc123", now })).toEqual(["the smoke result is not readable"]);
    expect(resultIsGreen({ source: "web", verdict: "skipped", reason: "", seconds: 0, evidence: [] }, ["web"])).toBe(false);
  });
});

describe("the command line", () => {
  it("takes a config for a run and a result and a deploy for the promote check, and nothing else", () => {
    expect(parseSmokeArgs(["--smoke", "--smoke-config", "smoke.json", "--smoke-only", "web,slack", "--allow-refusal", "slack"])).toMatchObject({ verify: false, configPath: "smoke.json", only: ["web", "slack"], allowRefusal: ["slack"], out: "smoke-result.json" });
    expect(parseSmokeArgs(["--smoke-verify", "smoke-result.json", "--deploy-sha", "abc1234", "--max-age-minutes", "60"])).toMatchObject({ verify: true, verifyPath: "smoke-result.json", deploySha: "abc1234", maxAgeMinutes: 60 });
    expect(() => parseSmokeArgs(["--smoke"])).toThrow("needs --smoke-config");
    expect(() => parseSmokeArgs(["--smoke-verify", "r.json"])).toThrow("needs --deploy-sha");
    expect(() => parseSmokeArgs(["--smoke", "--smoke-config", "a", "--env", "x"])).toThrow('does not take "--env"');
    expect(() => parseSmokeArgs(["--smoke", "--smoke-config", "a", "--smoke-only", "email"])).toThrow("takes some of");
  });

  it("test-deploy hands --smoke-verify to the smoke, with no --env, and exits non-zero for a result that does not allow the promote", async () => {
    const { main } = await import("../../scripts/test-deploy.js");
    const directory = mkdtempSync(join(tmpdir(), "smoke-"));
    const file = join(directory, "result.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, environment: "beta", deploySha: "abc1234", finishedAt: new Date().toISOString(), allowRefusal: [], ok: false, results: [] }));
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const before = process.exitCode;
    try {
      await main(["--smoke-verify", file, "--deploy-sha", "abc1234"]);
      expect(process.exitCode).toBe(1);
      expect(write.mock.calls.join("")).toContain("does NOT let the promote go on");
    } finally {
      process.exitCode = before;
    }
  });
});

// ---------- Opus review of #1932: each fix has a test that fails on the code before it ----------

describe("the web task is cancelled whatever happens while waiting", () => {
  it("cancels when the wait breaks on a network error, and says so", async () => {
    let reads = 0;
    const { deps, calls } = world((call) => {
      if (call.method === "POST" && call.url.endsWith("/v1/dev/tasks")) return { status: 201, body: { task: { taskId: "t-1" } } };
      if (call.url.endsWith("/cancel")) return { body: {} };
      reads += 1;
      throw new Error("socket hang up");
    });
    const result = await runWeb(config().web!, "r", deps);
    expect(reads).toBe(1);
    expect(result).toMatchObject({ verdict: "fail", reason: containing("socket hang up") });
    expect(calls.at(-1)!.url).toMatch(/\/t-1\/cancel$/u);
    expect(result.evidence).toContain("cancel -> 200");
  });

  it("says in the output when the cancel did not go through, and that Slack and Linear tasks are not cancelled", () => {
    const report: SmokeReport = {
      schemaVersion: 1, environment: "beta", runId: "r", startedAt: "", finishedAt: "", allowRefusal: [], ok: false,
      results: [
        { source: "web", verdict: "pass", reason: "a card", seconds: 1, evidence: ["cancel -> 0"] },
        { source: "slack", verdict: "pass", reason: "an answer", seconds: 1, evidence: ["chat.postMessage ok"] },
        { source: "linear", verdict: "skipped", reason: "no section", seconds: 0, evidence: [] },
      ],
    };
    const text = formatSmoke(report);
    expect(text).toContain("WARNING the web task may still be running");
    expect(text).toContain("slack task this run started is not cancelled");
    expect(formatSmoke({ ...report, results: [{ ...report.results[0]!, evidence: ["cancel -> 200"] }] })).not.toContain("WARNING");
  });
});

describe("a source named twice, and the name lock", () => {
  it("refuses a source named twice on the command line and runs it once in a run", async () => {
    expect(() => parseSmokeArgs(["--smoke", "--smoke-config", "c.json", "--smoke-only", "web,web"])).toThrow("names a source twice");
    expect(() => parseSmokeArgs(["--smoke", "--smoke-config", "c.json", "--allow-refusal", "slack,slack"])).toThrow("names a source twice");
    const { deps, calls } = world((call) => (call.method === "POST" && call.url.endsWith("/v1/dev/tasks") ? { status: 201, body: { task: { taskId: "t" } } } : { body: { task: { statusView: { state: "needs_you" } } } }));
    const report = await runSmoke(config({ slack: undefined, linear: undefined }), deps, { only: ["web", "web"] });
    expect(report.results).toHaveLength(1);
    expect(calls.filter((call) => call.method === "POST" && call.url.endsWith("/v1/dev/tasks"))).toHaveLength(1);
  });

  it("takes test only as a whole word", () => {
    for (const name of ["rovara-beta-test", "Beta Test Team", "test", "smoke_tests", "qa.test.channel"]) expect(nameSaysTest(name), name).toBe(true);
    for (const name of ["latest", "contest", "attestations", "protest-room", "greatest", "", "testimonials"]) expect(nameSaysTest(name), name).toBe(false);
  });

  it("refuses a channel whose name only contains the letters, and a channel id that is not the configured one", async () => {
    const flow = (name: string, id = "C0TESTCHAN1") => world((call) => {
      if (call.url.includes("conversations.info")) return { body: { ok: true, channel: { id, name } } };
      return { body: { ok: true, ts: "1.0", messages: [] } };
    });
    for (const name of ["latest-news", "contest"]) {
      const { deps, calls } = flow(name);
      expect((await runSmoke(config({ web: undefined, linear: undefined }), deps, { only: ["slack"] })).results[0]).toMatchObject({ verdict: "fail", reason: containing("does not say test") });
      expect(calls.some((call) => call.url.includes("chat.postMessage"))).toBe(false);
    }
    const other = flow("rovara-beta-test", "C0OTHERCHAN");
    expect((await runSmoke(config({ web: undefined, linear: undefined }), other.deps, { only: ["slack"] })).results[0]).toMatchObject({ verdict: "fail", reason: containing("not the channel id in the config") });
    expect(other.calls.some((call) => call.url.includes("chat.postMessage"))).toBe(false);
  });

  it("pins the Linear team id, and refuses a team name that only contains the letters", async () => {
    const flow = (name: string) => world((call) => {
      const query = String((call.body as { query?: string } | undefined)?.query ?? "");
      if (query.includes("teams(")) return { body: { data: { viewer: { id: "me" }, teams: { nodes: [{ id: "team-1", name }] } } } };
      return { body: { data: {} } };
    });
    const linear = config().linear!;
    const pinned = flow("beta test team");
    expect((await runSmoke(config({ web: undefined, slack: undefined, linear: { ...linear, teamId: "team-2" } }), pinned.deps, { only: ["linear"] })).results[0]).toMatchObject({ reason: containing("not the team id in the config") });
    const latest = flow("The latest team");
    expect((await runSmoke(config({ web: undefined, slack: undefined }), latest.deps, { only: ["linear"] })).results[0]).toMatchObject({ reason: containing("does not say test") });
    expect(latest.calls.some((call) => String((call.body as { query?: string }).query).includes("issueCreate"))).toBe(false);
  });

  it("does not let the config change the word or add a setting the smoke does not know", () => {
    expect(guardProblems(config({ slack: { ...config().slack!, requireNameIncludes: "" } as never })).join("\n")).toContain("slack.requireNameIncludes is not a setting");
    expect(guardProblems({ ...config(), somethingNew: true }).join("\n")).toContain("somethingNew is not a setting");
    expect(guardProblems(config({ slack: { ...config().slack!, channel: "general" } })).join("\n")).toContain("slack.channel must be the channel's id");
  });
});

describe("the prod lock", () => {
  it("refuses a config of the wrong shape with sentences, never an exception", () => {
    for (const bad of [null, [], "x", 3, {}, { environment: "beta" }, { ...config(), betaHosts: "beta-api.example.test" }, { ...config(), betaHosts: [1] }, { ...config(), web: "x" }]) {
      expect(guardProblems(bad).length, JSON.stringify(bad)).toBeGreaterThan(0);
    }
    expect(guardProblems({ ...config(), prodHosts: undefined }).join("\n")).toContain("prodHosts must be a list with at least one host");
    expect(guardProblems({ ...config(), prodHosts: [] }).join("\n")).toContain("prodHosts must be a list with at least one host");
    expect(guardProblems({ ...config(), betaHosts: ["https://beta-api.example.test/x"] }).join("\n")).toContain("host names only");
    expect(() => parseSmokeConfig("{")).toThrow("not readable JSON");
  });

  it("compares hosts without case, trailing dots, a user name or a plain-http scheme, for the vendors too", () => {
    const web = (apiUrl: string, extra: Record<string, unknown> = {}) => ({ ...config({ web: { apiUrl, tokenEnv: "WEB_TOKEN", project: "p" } }), ...extra });
    expect(guardProblems(web("https://PROD-api.example.test./"))).toEqual(expect.arrayContaining([containing("which is prod")]));
    expect(guardProblems(web("https://beta-api.example.test.")).join("\n")).toBe("");
    expect(guardProblems(web("https://beta-api.example.test./", { betaHosts: ["beta-api.example.test."], prodHosts: ["BETA-API.example.test"] })).join("\n")).toContain("is a prod host and is in betaHosts");
    expect(guardProblems(web("https://user:pass@beta-api.example.test")).join("\n")).toContain("must not carry a user name");
    expect(guardProblems(config({ slack: { ...config().slack!, apiUrl: "http://slack.com/api" } })).join("\n")).toContain("slack.apiUrl must be https");
    expect(guardProblems(config({ linear: { ...config().linear!, apiUrl: "http://api.linear.app/graphql" } })).join("\n")).toContain("linear.apiUrl must be https");
    expect(guardProblems(web("http://localhost:3000")).join("\n")).toContain("must be https");
  });

  it("refuses redirects on every request it makes", async () => {
    const { deps, calls } = world((call) => {
      if (call.url.includes("conversations.info")) return { body: { ok: true, channel: { id: "C0TESTCHAN1", name: "beta-test" } } };
      if (call.url.includes("chat.postMessage")) return { body: { ok: true, ts: "100.000" } };
      if (call.url.includes("conversations.replies")) return { body: { ok: true, messages: [{ user: "U0BOT00001", text: "Here is the answer.", ts: "101.000" }] } };
      const query = String((call.body as { query?: string } | undefined)?.query ?? "");
      if (query.includes("teams(")) return { body: { data: { viewer: { id: "me" }, teams: { nodes: [{ id: "team-1", name: "beta test" }] } } } };
      if (query.includes("issueCreate")) return { body: { data: { issueCreate: { issue: { id: "i-1" } } } } };
      if (query.includes("issue(id")) return { body: { data: { issue: { comments: { nodes: [{ body: "Rovara started a task.", botActor: { id: "a" } }] }, attachments: { nodes: [] } } } } };
      if (call.method === "POST" && call.url.endsWith("/v1/dev/tasks")) return { status: 201, body: { task: { taskId: "t" } } };
      return { body: { task: { statusView: { state: "needs_you" } } } };
    });
    const report = await runSmoke(config(), deps);
    expect(report.ok).toBe(true);
    expect(calls.length).toBeGreaterThan(8);
    const redirects = new Set<string>();
    const recording = { ...deps, fetch: (async (input: string | URL | Request, init?: RequestInit) => { redirects.add(String(init?.redirect)); return deps.fetch(input, init); }) as typeof fetch };
    await runSmoke(config(), recording);
    expect([...redirects]).toEqual(["error"]);
  });
});

describe("token names", () => {
  it("accepts only plain environment variable names and never shows a bad one", () => {
    const secretLooking = ["xoxp", "1234", "secret value"].join("-");
    const problems = guardProblems(config({ web: { apiUrl: "https://beta-api.example.test", tokenEnv: secretLooking, project: "p" } })).join("\n");
    expect(problems).toContain("web.tokenEnv must be the NAME of an environment variable");
    expect(problems).not.toContain("xoxp");
    expect(guardProblems(config({ web: { apiUrl: "https://beta-api.example.test", tokenEnv: "lower_case", project: "p" } })).join("\n")).toContain("web.tokenEnv");
    expect(guardProblems(config({ linear: { ...config().linear!, tokenEnv: "{{resolve:secretsmanager:x:SecretString:k}}" } })).join("\n")).not.toContain("secretsmanager:x");
  });

  it("refuses a secret reference anywhere in the config, without repeating it", () => {
    const problems = guardProblems(config({ web: { apiUrl: "https://beta-api.example.test", tokenEnv: "WEB_TOKEN", project: "p", instructions: "use {{resolve:secretsmanager:abc:SecretString:k}}" } })).join("\n");
    expect(problems).toContain("holds a secret reference");
    expect(problems).not.toContain("abc:SecretString");
  });

  it("caps the waits", () => {
    expect(guardProblems(config({ web: { apiUrl: "https://beta-api.example.test", tokenEnv: "WEB_TOKEN", project: "p", timeoutSeconds: 100_000 } })).join("\n")).toContain("web.timeoutSeconds must be a whole number from 1 to 1800");
    expect(guardProblems(config({ slack: { ...config().slack!, timeoutSeconds: 301 } })).join("\n")).toContain("slack.timeoutSeconds");
    expect(guardProblems(config({ linear: { ...config().linear!, slowSeconds: 0 } })).join("\n")).toContain("linear.slowSeconds");
  });
});

describe("the promote check reads a bad result without an exception", () => {
  const now = Date.parse("2026-12-07T12:30:00.000Z");
  const check = (text: string) => verifySmokeResult(text, { deploySha: "abc1234", now });

  it("lists problems for null, a list, an empty object and a report with no results list", () => {
    for (const text of ["null", "[]", "{}", "3", '{"environment":"beta","results":"x"}', '{"results":[null],"finishedAt":"x"}', '{"results":[],"allowRefusal":"slack","finishedAt":"2026-12-07T12:00:00Z"}']) {
      const problems = check(text);
      expect(problems.length, text).toBeGreaterThan(0);
      expect(problems.join(" "), text).toMatch(/smoke result/u);
    }
  });

  it("takes only a whole positive number of minutes and a commit id", () => {
    expect(() => parseSmokeArgs(["--smoke-verify", "r.json", "--deploy-sha", "abc1234", "--max-age-minutes", "1.5"])).toThrow("whole number of minutes");
    for (const age of ["0", "-5", "abc", "Infinity", "NaN", ""]) expect(() => parseSmokeArgs(["--smoke-verify", "r.json", "--deploy-sha", "abc1234", "--max-age-minutes", age]), age).toThrow();
    for (const sha of ["abc", "ABCDEF1", "zzzzzzz", "abc1234; rm", "a".repeat(41)]) expect(() => parseSmokeArgs(["--smoke-verify", "r.json", "--deploy-sha", sha]), sha).toThrow("--deploy-sha");
    expect(parseSmokeArgs(["--smoke-verify", "r.json", "--deploy-sha", "a".repeat(40), "--max-age-minutes", "30"])).toMatchObject({ maxAgeMinutes: 30 });
    expect(() => parseSmokeArgs(["--smoke", "--smoke-config", "c.json", "--deploy-sha", "xyz"])).toThrow("--deploy-sha");
  });

  it("prints which refusals the result counted as green", async () => {
    expect(allowedRefusalsOf('{"allowRefusal":["slack","linear"]}')).toBe("slack, linear");
    expect(allowedRefusalsOf('{"allowRefusal":[]}')).toBe("none");
    expect(allowedRefusalsOf("nonsense")).toBe("unreadable");
    const directory = mkdtempSync(join(tmpdir(), "smoke-allow-"));
    const file = join(directory, "result.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, environment: "beta", deploySha: "abc1234", finishedAt: "2026-12-07T11:55:00.000Z", allowRefusal: ["slack"], ok: true, results: ["web", "slack", "linear"].map((source) => ({ source, verdict: source === "slack" ? "refused" : "pass", reason: "x", seconds: 1, evidence: [] })) }));
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const code = await smokeMain(["--smoke-verify", file, "--deploy-sha", "abc1234"], world(() => ({})).deps);
    expect(write.mock.calls.join("")).toContain("(allowRefusal): slack");
    expect(code).toBe(0);
  });
});
