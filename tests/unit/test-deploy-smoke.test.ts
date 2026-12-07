// H-HARNESS item 7 (FABLE-FIX-DESIGN-1207 section 6, owner decision D8): the beta smoke. One real task from the web API, Slack and Linear after every beta deploy; red blocks the prod promote.
// No network here: a fake fetch plays the three services and a fake clock moves when the smoke sleeps. What these pin: it can only ever be pointed at beta and at test channels and teams, it reads a
// customer's side (a card, a pull request, an answer, a sentence) and not its own request, silence after "Got it" is red, and the promote check reads a result and calls nothing.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyLinear, classifySlackReplies, classifyWebTask, formatSmoke, guardProblems, parseSmokeArgs, parseSmokeConfig, resultIsGreen, runSmoke, runWeb, verifySmokeResult,
  type SmokeConfig, type SmokeDeps, type SmokeReport,
} from "../../scripts/test-deploy-smoke.js";

const TOKENS = { WEB_TOKEN: "fake-web-credential-one", SLACK_TOKEN: "fake-slack-credential-two", LINEAR_TOKEN: "fake-linear-credential-three" };
/** A beta config; an override of `undefined` removes that section. */
const config = (overrides: { [K in keyof SmokeConfig]?: SmokeConfig[K] | undefined } = {}): SmokeConfig => ({
  environment: "beta", betaHosts: ["beta-api.example.test"],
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
    expect(guardProblems(web("https://prod-api.example.test")).join("\n")).toContain("not in betaHosts");
    expect(guardProblems({ ...web("https://prod-api.example.test"), prodHosts: ["prod-api.example.test"] }).join("\n")).toContain("which is prod");
    expect(guardProblems({ ...web("https://prod-api.example.test"), betaHosts: ["prod-api.example.test"], prodHosts: ["PROD-api.example.test"] }).join("\n")).toContain("is a prod host and is in betaHosts");
    expect(guardProblems(config({ prodHosts: ["beta-api.example.test"] })).join("\n")).toContain("prod");
    expect(guardProblems(web("http://beta-api.example.test")).join("\n")).toContain("must be https");
  });

  it("allows the chat and tracker vendors' own API hosts, and nothing else outside betaHosts", () => {
    expect(guardProblems(config())).toEqual([]);
    expect(guardProblems(config({ slack: { channel: "C1", botUserId: "U1", userTokenEnv: "SLACK_TOKEN", apiUrl: "https://slack.com/api" } }))).toEqual([]);
    expect(guardProblems(config({ slack: { channel: "C1", botUserId: "U1", userTokenEnv: "SLACK_TOKEN", apiUrl: "https://hooks.example.test/api" } })).join("\n")).toContain("slack.apiUrl");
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
      if (call.url.includes("conversations.info")) return { body: { ok: true, channel: { name: channelName } } };
      if (call.url.includes("chat.postMessage")) return { body: { ok: true, ts: "100.000" } };
      if (call.url.includes("conversations.replies")) return { body: { ok: true, messages: [{ user: "UME", text: "root", ts: "100.000" }, ...replies(Math.round((clock.now - Date.parse("2026-12-07T12:00:00.000Z")) / 1000))] } };
      return { status: 404 };
    });
  const bot = (text: string, extra: Record<string, unknown> = {}) => ({ user: "U0BOT00001", text, ts: "101.000", ...extra });

  it("never posts to a channel whose name does not say test", async () => {
    const { deps, calls } = slackFlow("general", () => []);
    const result = await runSmoke(config({ web: undefined, linear: undefined }), deps, { only: ["slack"] });
    expect(result.results[0]).toMatchObject({ verdict: "fail", reason: containing('does not contain "test"') });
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
    expect(result.results[0]).toMatchObject({ verdict: "fail", reason: containing('does not contain "test"') });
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
    expect(parseSmokeArgs(["--smoke-verify", "smoke-result.json", "--deploy-sha", "abc", "--max-age-minutes", "60"])).toMatchObject({ verify: true, verifyPath: "smoke-result.json", deploySha: "abc", maxAgeMinutes: 60 });
    expect(() => parseSmokeArgs(["--smoke"])).toThrow("needs --smoke-config");
    expect(() => parseSmokeArgs(["--smoke-verify", "r.json"])).toThrow("needs --deploy-sha");
    expect(() => parseSmokeArgs(["--smoke", "--smoke-config", "a", "--env", "x"])).toThrow('does not take "--env"');
    expect(() => parseSmokeArgs(["--smoke", "--smoke-config", "a", "--smoke-only", "email"])).toThrow("takes some of");
  });

  it("test-deploy hands --smoke-verify to the smoke, with no --env, and exits non-zero for a result that does not allow the promote", async () => {
    const { main } = await import("../../scripts/test-deploy.js");
    const directory = mkdtempSync(join(tmpdir(), "smoke-"));
    const file = join(directory, "result.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, environment: "beta", deploySha: "abc", finishedAt: new Date().toISOString(), allowRefusal: [], ok: false, results: [] }));
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const before = process.exitCode;
    try {
      await main(["--smoke-verify", file, "--deploy-sha", "abc"]);
      expect(process.exitCode).toBe(1);
      expect(write.mock.calls.join("")).toContain("does NOT let the promote go on");
    } finally {
      process.exitCode = before;
    }
  });
});
