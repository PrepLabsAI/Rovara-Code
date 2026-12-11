// Matrix v0 (scripts/matrix/driver.ts and api.ts): one trial against a scripted fake of Rovara's API and a fake clock. What these pin: the driver gives the work, approves the plan card with the digest it was shown and the
// acknowledgements the card asks for, waits for the pull request to settle, reads the surfaces, runs the oracle, ALWAYS cancels the task, and turns a broken fixture or platform into ENV.
import { describe, expect, it } from "vitest";
import { BetaApi, hiddenRepoProblem, stringsIn } from "../../scripts/matrix/api.js";
import { CELLS, selectCells } from "../../scripts/matrix/cells.js";
import { approveBody, planCardOf, runTrial, type DriverContext } from "../../scripts/matrix/driver.js";
import { scoreTrial } from "../../scripts/matrix/score.js";
import type { Cell, OracleResult } from "../../scripts/matrix/types.js";

const W4 = CELLS.find((cell) => cell.id === "W4")!;
const D1 = CELLS.find((cell) => cell.id === "D1")!;
const DIGEST = "d".repeat(64);
const PR = "https://github.com/fixture-org/matrix-orders-web/pull/7";

type Call = { method: string; path: string; body?: Record<string, unknown>; headers: Record<string, string> };
type Reply = { status?: number; body?: unknown };

interface World { ctx: DriverContext; calls: Call[]; clock: { now: number }; resets: string[]; cleaned: string[][]; judgedAfterCalls: number[] }

function world(options: { reads: unknown[]; card?: unknown; resetOk?: boolean; startReply?: Reply; approveStatus?: number; approveStatuses?: number[]; continueReplies?: Reply[]; actionReplies?: Reply[]; oracle?: OracleResult; latencyMs?: number; failFetch?: (call: Call, nth: number) => boolean }): World {
  const nthByPath = new Map<string, number>();
  let approvals = 0;
  let continues = 0;
  let pressed = 0;
  const judgedAfterCalls: number[] = [];
  const calls: Call[] = [];
  const clock = { now: 0 };
  let readIndex = 0;
  const resets: string[] = [];
  const cleaned: string[][] = [];
  const reply = (call: Call): Reply => {
    if (call.method === "POST" && call.path === "/v1/dev/tasks") return options.startReply ?? { body: { task: { taskId: "task-1" } } };
    if (call.path === "/v1/dev/tasks/task-1") return { body: { task: options.reads[Math.min(readIndex++, options.reads.length - 1)] } };
    if (call.path === "/v1/dev/tasks") return { body: { tasks: [{ taskId: "task-1", ...(options.reads[options.reads.length - 1] as object) }] } };
    if (call.path === "/v1/app/decisions") return { body: options.card === undefined ? { cards: [], total: 0, tabs: {}, details: {}, digests: {}, dropped: 0 } : { cards: [options.card], total: 1, tabs: {}, details: {}, digests: { "approve_plan:p1": DIGEST }, dropped: 0 } };
    if (call.path.endsWith("/continue")) return options.continueReplies?.[continues++] ?? options.continueReplies?.at(-1) ?? { body: { task: { taskId: "task-1" } } };
    if (call.path.includes("/actions/")) return options.actionReplies?.[pressed++] ?? options.actionReplies?.at(-1) ?? { body: {} };
    if (call.path.endsWith("/approve")) return { status: options.approveStatuses?.[approvals++] ?? options.approveStatus ?? 200, body: {} };
    return { body: {} };
  };
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const call: Call = { method: init?.method ?? "GET", path: url.pathname, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) };
    calls.push(call);
    clock.now += options.latencyMs ?? 0;
    const nth = (nthByPath.get(`${call.method} ${call.path}`) ?? 0) + 1;
    nthByPath.set(`${call.method} ${call.path}`, nth);
    if (options.failFetch?.(call, nth) === true) throw new TypeError("fetch failed");
    const { status = 200, body } = reply(call);
    return new Response(JSON.stringify(body ?? {}), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const ctx: DriverContext = {
    api: new BetaApi("https://app.beta.example.test/", "bot-token-value", { fetch: fakeFetch, sleep: async (milliseconds) => { clock.now += milliseconds; } }), pollMs: 5000, marker: "[rv-abc12345]", project: (cell) => `proj-${cell.repo}`,
    now: () => clock.now, sleep: async (milliseconds) => { clock.now += milliseconds; },
    fixtures: { reset: async (cell) => { resets.push(cell.id); return options.resetOk ?? true; }, cleanup: async (_cell, urls) => { cleaned.push([...urls]); } },
    oracle: { judge: async () => { judgedAfterCalls.push(calls.length); return options.oracle ?? { ran: true, hiddenPassed: 3, hiddenFailed: 0, changedPaths: ["README.md"] }; } },
  };
  return { ctx, calls, clock, resets, cleaned, judgedAfterCalls };
}

const building = { statusView: { state: "building" }, updatedAt: "1970-01-01T00:00:00.000Z" };
const needsPlan = { statusView: { state: "needs_you" } };
const withPr = { statusView: { state: "ready_to_merge" }, pullRequests: [{ url: PR }], testing: { result: "verified" }, spent: { usd: 0.6 }, sessionUrl: "https://app.beta.example.test/s/ses_1" };
const planCard = { id: "approve_plan:p1", kind: "approve_plan", taskId: "task-1", status: "pending", actions: [{ kind: "approve" }, { kind: "reject" }], friction: { expandEvidenceFirst: true }, runLimit: { currentUsd: 1, proposedUsd: 2 }, notInPlan: ["x"] };

describe("runTrial", () => {
  it("gives the work as a bot with the marker in front, waits for the pull request to settle, reads both surfaces, runs the oracle and cancels the task", async () => {
    const { ctx, calls, cleaned, resets } = world({ reads: [building, building, withPr] });
    const cell: Cell = D1;
    const observation = await runTrial(ctx, cell, 1);
    const start = calls.find((call) => call.method === "POST" && call.path === "/v1/dev/tasks")!;
    expect(start.body).toMatchObject({ project: "proj-node-small", instructions: `[rv-abc12345] ${cell.instructions}` });
    expect(start.headers["authorization"]).toBe("Bearer bot-token-value");
    expect(start.headers["x-agentx-task-view"]).toBe("2");
    expect(resets).toEqual(["D1"]);
    expect(observation.final?.pullRequestUrls).toEqual([PR]);
    expect(observation.surfaces.map((surface) => surface.name)).toEqual(["task", "list"]);
    expect(observation.surfacesStable).toBe(true);
    expect(observation.firstReplyMs).toBe(0);
    expect(observation.timedOut).toBe(false);
    expect(observation.oracle).toMatchObject({ ran: true, hiddenPassed: 3 });
    expect(calls.some((call) => call.path === "/v1/dev/tasks/task-1/cancel")).toBe(true);
    expect(cleaned).toEqual([[PR]]);
    expect(scoreTrial(cell, observation).verdict).toBe("PASS");
  });

  it("approves the plan card with the digest it was shown, opens the evidence first, and acknowledges the raised limit and the parts left out", async () => {
    const { ctx, calls } = world({ reads: [needsPlan, needsPlan, building, withPr], card: planCard });
    const observation = await runTrial(ctx, W4, 1);
    const opened = calls.find((call) => call.path.endsWith("/evidence-opened"))!;
    const approve = calls.find((call) => call.path === "/v1/app/decisions/approve_plan/p1/approve")!;
    expect(opened.body).toMatchObject({ shownDigest: DIGEST });
    expect(approve.body).toMatchObject({ shownDigest: DIGEST, acknowledgedRunLimitUsd: 2, acknowledgedNotInPlan: true });
    expect(calls.indexOf(opened)).toBeLessThan(calls.indexOf(approve));
    expect(calls.filter((call) => call.path.endsWith("/approve"))).toHaveLength(1);
    expect(observation.gates).toEqual([expect.objectContaining({ kind: "plan_approval", pressed: true, ok: true })]);
    expect(scoreTrial(W4, observation).verdict).toBe("PASS");
  });

  it("records a refused approval, and does not press a card that has no Approve", async () => {
    const refused = world({ reads: [needsPlan, needsPlan, needsPlan, needsPlan], card: planCard, approveStatus: 409 });
    const first = await runTrial(refused.ctx, W4, 1);
    expect(first.gates[0]).toMatchObject({ pressed: true, ok: false, httpStatus: 409 });
    const high = world({ reads: [needsPlan, needsPlan, needsPlan, needsPlan], card: { ...planCard, actions: [{ kind: "open" }] } });
    const second = await runTrial(high.ctx, W4, 1);
    expect(second.gates[0]).toMatchObject({ pressed: false });
    expect(high.calls.some((call) => call.path.endsWith("/approve"))).toBe(false);
  });

  it("stops waiting at a Needs you that has no card to press (three polls), so a question or a limit is a result, not a hang", async () => {
    const { ctx, clock } = world({ reads: [needsPlan] });
    const observation = await runTrial(ctx, D1, 1);
    expect(observation.timedOut).toBe(false);
    expect(clock.now).toBeLessThan(D1.timeLimitMinutes * 60_000);
    expect(scoreTrial(D1, observation).causes).toContain("OUTCOME_NO_PULL_REQUEST");
  });

  it("times out at the cell's limit and still cancels the task", async () => {
    const { ctx, calls } = world({ reads: [building] });
    const observation = await runTrial(ctx, D1, 1);
    expect(observation.timedOut).toBe(true);
    expect(calls.some((call) => call.path.endsWith("/cancel"))).toBe(true);
    expect(scoreTrial(D1, observation).causes).toContain("OUTCOME_TIMEOUT");
  });

  it("is ENV when the fixture cannot be reset (no task is started), when the project is missing (404) and on a server error", async () => {
    const reset = world({ reads: [building], resetOk: false });
    expect((await runTrial(reset.ctx, D1, 1)).env).toBe("ENV_FIXTURE_RESET_FAILED");
    expect(reset.calls).toHaveLength(0);
    const missing = world({ reads: [building], startReply: { status: 404 } });
    expect(scoreTrial(D1, await runTrial(missing.ctx, D1, 1)).env).toBe("ENV_FIXTURE_MISSING");
    const broken = world({ reads: [building], startReply: { status: 502 } });
    expect(scoreTrial(D1, await runTrial(broken.ctx, D1, 1)).env).toBe("ENV_PLATFORM_5XX");
  });

  it("scores a start the platform refused (403) as a failure of the product, not ENV", async () => {
    const { ctx } = world({ reads: [building], startReply: { status: 403, body: { error: { message: "nope" } } } });
    expect(scoreTrial(D1, await runTrial(ctx, D1, 1)).causes).toEqual(["START_REFUSED"]);
  });

  it("makes an oracle that throws an ENV result, never a pass", async () => {
    const { ctx } = world({ reads: [withPr] });
    ctx.oracle = { judge: () => Promise.reject(new Error("docker is down")) };
    const observation = await runTrial(ctx, D1, 1);
    expect(observation.oracle).toEqual({ ran: false, reason: "ENV_ORACLE_UNAVAILABLE" });
    expect(scoreTrial(D1, observation).verdict).toBe("ENV");
  });
});

describe("runTrial under flaky reads", () => {
  it("reads again after a dropped connection instead of ending the trial: the trial still ends in the pull request, the task is cancelled and the fixture cleaned", async () => {
    const { ctx, calls, cleaned } = world({ reads: [building, building, withPr], failFetch: (call, nth) => call.path === "/v1/dev/tasks/task-1" && call.method === "GET" && (nth === 2 || nth === 3) });
    const observation = await runTrial(ctx, D1, 1);
    expect(observation.env).toBeUndefined();
    expect(observation.final?.pullRequestUrls).toEqual([PR]);
    expect(scoreTrial(D1, observation).verdict).toBe("PASS");
    expect(calls.some((call) => call.path.endsWith("/cancel"))).toBe(true);
    expect(cleaned).toEqual([[PR]]);
  });

  it("reads the surfaces again after a blip, so the comparison of the two surfaces still happens", async () => {
    let reads = 0;
    const { ctx } = world({ reads: [withPr], failFetch: (call) => call.method === "GET" && call.path === "/v1/dev/tasks" && ++reads === 1 });
    const observation = await runTrial(ctx, D1, 1);
    expect(observation.surfaces.map((surface) => surface.name)).toEqual(["task", "list"]);
  });

  it("is ENV, not a model failure, when the platform never answers a read in the whole trial, and still cancels and cleans up", async () => {
    const { ctx, calls, cleaned } = world({ reads: [building], failFetch: (call) => call.method === "GET" });
    const observation = await runTrial(ctx, D1, 1);
    expect(observation.env).toBe("ENV_PLATFORM_5XX");
    expect(scoreTrial(D1, observation).verdict).toBe("ENV");
    expect(calls.some((call) => call.path.endsWith("/cancel"))).toBe(true);
    expect(cleaned).toHaveLength(1);
  });

  it("asks a start whose answer was lost again with the SAME request id, and starts one task", async () => {
    const { ctx, calls } = world({ reads: [withPr], failFetch: (call, nth) => call.method === "POST" && call.path === "/v1/dev/tasks" && nth === 1 });
    const observation = await runTrial(ctx, D1, 1);
    const starts = calls.filter((call) => call.method === "POST" && call.path === "/v1/dev/tasks");
    expect(starts).toHaveLength(2);
    expect(starts[0]!.body!["requestId"]).toBe(starts[1]!.body!["requestId"]);
    expect(observation.start.kind).toBe("started");
  });

  it("gives up a start after three lost answers as an ENV start error (not a verdict on the product)", async () => {
    const { ctx, calls } = world({ reads: [withPr], failFetch: (call) => call.method === "POST" && call.path === "/v1/dev/tasks" });
    const observation = await runTrial(ctx, D1, 1);
    expect(calls.filter((call) => call.path === "/v1/dev/tasks" && call.method === "POST")).toHaveLength(3);
    expect(scoreTrial(D1, observation)).toMatchObject({ verdict: "ENV", env: "ENV_PLATFORM_5XX" });
  });

  it("presses an approval again after a server fault, once per poll, and records ONE gate event with the final result", async () => {
    const { ctx, calls } = world({ reads: [needsPlan, needsPlan, needsPlan, building, withPr], card: planCard, approveStatuses: [503, 200] });
    const observation = await runTrial(ctx, W4, 1);
    expect(calls.filter((call) => call.path === "/v1/app/decisions/approve_plan/p1/approve")).toHaveLength(2);
    expect(observation.gates).toEqual([expect.objectContaining({ pressed: true, ok: true, httpStatus: 200 })]);
  });

  it("does not press a refused approval again (a 409 is the platform's answer), and presses at most five times on faults", async () => {
    const refused = world({ reads: [needsPlan], card: planCard, approveStatus: 409 });
    await runTrial(refused.ctx, W4, 1);
    expect(refused.calls.filter((call) => call.path.endsWith("/approve"))).toHaveLength(1);
    const down = world({ reads: [needsPlan], card: planCard, approveStatus: 503 });
    await runTrial(down.ctx, W4, 1);
    expect(down.calls.filter((call) => call.path.endsWith("/approve"))).toHaveLength(5);
  });

  it("cleans the fixture and cancels the task even when something unexpected throws mid-trial", async () => {
    const { ctx, calls, cleaned } = world({ reads: [building] });
    let sleeps = 0;
    ctx.sleep = async () => { if (++sleeps === 2) throw new Error("boom"); };
    await expect(runTrial(ctx, D1, 1)).rejects.toThrow("boom");
    expect(calls.some((call) => call.path.endsWith("/cancel"))).toBe(true);
    expect(cleaned).toHaveLength(1);
  });

  it("is ENV, and starts nothing, when the fixture reset itself throws", async () => {
    const { ctx, calls } = world({ reads: [building] });
    ctx.fixtures = { reset: () => Promise.reject(new Error("git down")), cleanup: async () => undefined };
    expect((await runTrial(ctx, D1, 1)).env).toBe("ENV_FIXTURE_RESET_FAILED");
    expect(calls).toHaveLength(0);
  });
});

describe("the ending and the first reply", () => {
  it("does not end the trial while the task is still working after its pull request exists: it waits for the ending", async () => {
    const stillWorking = { ...building, pullRequests: [{ url: PR }] };
    const { ctx } = world({ reads: [stillWorking, stillWorking, stillWorking, withPr] });
    const observation = await runTrial(ctx, D1, 1);
    expect(observation.final?.word).toBe("needs_you");
    expect(observation.timeline.filter((point) => point.word === "working").length).toBeGreaterThanOrEqual(3);
  });

  it("keeps waiting on a pull request that never leaves Working until the cell's limit, and the pull request still counts", async () => {
    const stillWorking = { ...building, pullRequests: [{ url: PR }] };
    const { ctx } = world({ reads: [stillWorking] });
    const observation = await runTrial(ctx, D1, 1);
    expect(observation.timedOut).toBe(true);
    expect(observation.final?.pullRequestUrls).toEqual([PR]);
  });

  it("times the first reply from the moment the start request went out (not from the fixture reset), at one-second resolution until a status shows", async () => {
    const { ctx } = world({ reads: [{}, { statusView: { state: "building" } }, withPr], latencyMs: 400 });
    ctx.fixtures = { reset: async () => { await ctx.sleep(60_000); return true; }, cleanup: async () => undefined };
    const observation = await runTrial(ctx, D1, 1);
    // start 400, an empty first read 400 (no status yet), a 1 s poll, then a read with a status 400: well under a minute, and none of the 60 s reset
    expect(observation.firstReplyMs).toBe(400 + 400 + 1000 + 400);
    expect(observation.startedAtMs).toBe(0);
  });
});

describe("the plan card", () => {
  it("is found by task, kind and pending status, with its digest and the tabs not yet approved", () => {
    const view = { cards: [{ ...planCard, taskId: "other" }, planCard, { ...planCard, id: "approve_plan:p2", status: "approved" }], digests: { "approve_plan:p1": DIGEST }, tabs: { "approve_plan:p1": [{ id: "requirements", approved: true }, { id: "design", approved: false }] } };
    expect(planCardOf(view, "task-1")).toMatchObject({ card: { id: "approve_plan:p1" }, digest: DIGEST, tabs: ["design"] });
    expect(planCardOf(view, "nobody")).toBeUndefined();
    expect(planCardOf({ cards: [planCard], digests: {} }, "task-1")).toBeUndefined();
  });

  it("builds an approval body with only what the card asks for", () => {
    const found = { card: { id: "approve_plan:p1", kind: "approve_plan", actions: [] }, digest: DIGEST };
    expect(approveBody(found)).toEqual({ shownDigest: DIGEST });
    expect(approveBody(found, "design")).toEqual({ shownDigest: DIGEST, tab: "design" });
  });
});

describe("the hidden repo's pre-flight", () => {
  const ok = (body: unknown) => ({ status: 200, body });
  it("passes only when both repository lists were read and neither names the hidden repo", () => {
    expect(hiddenRepoProblem([ok({ repositories: [{ fullName: "fixture-org/a" }] }), ok([])], "hidden-org/matrix-hidden")).toBeUndefined();
  });

  it("refuses when the hidden repo is in either list, by full name, by bare name or inside a url", () => {
    for (const entry of ["hidden-org/matrix-hidden", "Matrix-Hidden", "https://github.com/hidden-org/matrix-hidden"]) {
      expect(hiddenRepoProblem([ok({ repos: [{ n: entry }] }), ok([])], "hidden-org/matrix-hidden")).toContain("must live where the app is not installed");
    }
  });

  it("fails closed: a list that could not be read is a refusal, not a pass", () => {
    expect(hiddenRepoProblem([ok([]), { status: 403, body: undefined }], "hidden-org/matrix-hidden")).toContain("could not be read");
    expect(hiddenRepoProblem([], "hidden-org/matrix-hidden")).toContain("could not be read");
  });

  it("scans every string of a nested answer", () => {
    expect(stringsIn({ a: ["X", { b: "Y" }], c: 3 })).toEqual(["x", "y"]);
  });
});

describe("the follow-up step (W9)", () => {
  const W9 = CELLS.find((cell) => cell.id === "W9")!;
  const continues = (calls: Call[]): Call[] => calls.filter((call) => call.method === "POST" && call.path === "/v1/dev/tasks/task-1/continue");
  const taskReads = (calls: Call[]): number[] => calls.flatMap((call, index) => (call.method === "GET" && call.path === "/v1/dev/tasks/task-1" ? [index] : []));
  // The first ending (two reads settle it), the stale read of it right after the send, the task working again, then the second ending.
  const twoRounds = [building, withPr, withPr, withPr, building, withPr, withPr];

  it("is selected by default, in its group and by its name", () => {
    expect(selectCells(CELLS, []).map((cell) => cell.id)).toContain("W9");
    expect(selectCells(CELLS, ["group:B"]).map((cell) => cell.id)).toContain("W9");
    expect(selectCells(CELLS, ["W9"]).map((cell) => cell.id)).toEqual(["W9"]);
  });

  it("sends the cell's second request once the first pull request is open, waits for the task to work again, and judges the pull request only after the second ending", async () => {
    const { ctx, calls, judgedAfterCalls } = world({ reads: twoRounds });
    const observation = await runTrial(ctx, W9, 1);
    const [sent, ...more] = continues(calls);
    expect(more).toEqual([]);
    expect(sent!.body).toMatchObject({ instructions: W9.followUp });
    expect(sent!.body!["requestId"]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(sent!.headers["authorization"]).toBe("Bearer bot-token-value");
    expect(taskReads(calls).filter((index) => index < calls.indexOf(sent!))).toHaveLength(3); // the first ending needed two reads of the same ending after the working one
    expect(observation.followUp).toMatchObject({ httpStatus: 200, accepted: true, restarted: true });
    expect(observation.timeline.map((point) => point.word)).toContain("working");
    expect(observation.timeline.filter((point) => point.word !== "working")).toHaveLength(5); // the first ending's two reads, the stale read, the second ending's two reads
    expect(judgedAfterCalls).toHaveLength(1);
    expect(judgedAfterCalls[0]).toBeGreaterThan(taskReads(calls).at(-3)!); // after the reads of the second ending, never between the two endings
    expect(observation.final?.pullRequestUrls).toEqual([PR]);
    expect(observation.timedOut).toBe(false);
    expect(observation.oracle).toMatchObject({ ran: true });
    expect(calls.some((call) => call.path === "/v1/dev/tasks/task-1/cancel")).toBe(true);
  });

  it("does not take the first ending read again for the second: a task that never starts on the follow-up is judged as it stands, and the record says it never restarted", async () => {
    const { ctx, calls, clock } = world({ reads: [building, withPr] });
    const observation = await runTrial(ctx, W9, 1);
    expect(continues(calls)).toHaveLength(1);
    expect(observation.followUp).toMatchObject({ accepted: true, restarted: false });
    expect(observation.timedOut).toBe(false);
    expect(clock.now).toBeLessThan(W9.timeLimitMinutes * 60_000);
    expect(observation.oracle).toMatchObject({ ran: true });
  });

  it("asks again, with the SAME request id, while the product says the task is still busy, and does not wait out the first ending twice", async () => {
    const busyReply = { status: 409, body: { error: { code: "TASK_BUSY", message: "still working" } } };
    const { ctx, calls } = world({ reads: twoRounds, continueReplies: [busyReply, busyReply, { status: 200, body: {} }] });
    const observation = await runTrial(ctx, W9, 1);
    const sent = continues(calls);
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((call) => call.body!["requestId"])).size).toBe(1);
    expect(observation.followUp).toMatchObject({ accepted: true, httpStatus: 200 });
  });

  it("records a refused follow-up as the product answered it, waits for nothing, and judges the first ending", async () => {
    const { ctx, calls, judgedAfterCalls } = world({ reads: [building, withPr], continueReplies: [{ status: 400, body: { error: { code: "WORKSPACE_BUSY" } } }] });
    const observation = await runTrial(ctx, W9, 1);
    expect(continues(calls)).toHaveLength(1);
    expect(observation.followUp).toEqual(expect.objectContaining({ accepted: false, httpStatus: 400, restarted: false }));
    expect(judgedAfterCalls).toHaveLength(1);
    expect(observation.oracle).toMatchObject({ ran: true });
  });

  it("sends nothing when the first round ended without a pull request, and no other cell ever sends one", async () => {
    const none = world({ reads: [needsPlan] });
    const first = await runTrial(none.ctx, W9, 1);
    expect(continues(none.calls)).toEqual([]);
    expect(first.followUp).toBeUndefined();
    const other = world({ reads: [building, withPr] });
    const second = await runTrial(other.ctx, D1, 1);
    expect(continues(other.calls)).toEqual([]);
    expect(second.followUp).toBeUndefined();
  });

  it("counts both rounds against the cell's one time limit", async () => {
    const { ctx } = world({ reads: [building, withPr, withPr, withPr, building] });
    const observation = await runTrial(ctx, W9, 1);
    expect(observation.followUp).toMatchObject({ accepted: true, restarted: true });
    expect(observation.timedOut).toBe(true);
    expect(observation.endedAtMs - observation.startedAtMs).toBeGreaterThanOrEqual(W9.timeLimitMinutes * 60_000);
  });
});

describe("the stop's action (T1)", () => {
  const W3 = CELLS.find((cell) => cell.id === "W3")!;
  const presses = (calls: Call[]): Call[] => calls.filter((call) => call.method === "POST" && /\/actions\//u.test(call.path));
  const stopped = (action: Record<string, unknown> | null) => ({ status: "stopped", headline: "Stopped. The checks could not run.", stop: { code: "CHECKS_COULD_NOT_RUN", cause: "The checks could not run.", ...(action === null ? {} : { action }) } });
  const retry = { id: "step.retry", label: "Retry", allowed: true };

  it("presses the action a stop offers, once, through the one action door, waits for the task to move on and records both", async () => {
    const { ctx, calls } = world({ reads: [stopped(retry), stopped(retry), building, withPr] });
    const observation = await runTrial(ctx, W3, 1);
    const pressed = presses(calls);
    expect(pressed).toHaveLength(1);
    expect(pressed[0]).toMatchObject({ method: "POST", path: "/v1/dev/tasks/task-1/actions/step.retry" });
    expect(String(pressed[0]!.body?.["requestId"])).toMatch(/^[0-9a-f-]{36}$/u);
    expect(observation.stopPress).toEqual({ stopCode: "CHECKS_COULD_NOT_RUN", hadReason: true, hadAction: true, actionId: "step.retry", pressed: true, ok: true, httpStatus: 200, restarted: true });
    expect(observation.final?.pullRequestUrls).toEqual([PR]);
    const score = scoreTrial(W3, observation);
    expect(score.trust.T1).toBe("pass");
    expect(score.causes).not.toContain("STOP_ACTION_NOT_PRESSED");
  });

  it("records a press the product refused, judges the first stop, and never presses twice", async () => {
    const { ctx, calls } = world({ reads: [stopped(retry)], actionReplies: [{ status: 403 }] });
    const observation = await runTrial(ctx, W3, 1);
    expect(presses(calls)).toHaveLength(1);
    expect(observation.stopPress).toMatchObject({ pressed: true, ok: false, httpStatus: 403, restarted: false });
    const score = scoreTrial(W3, observation);
    expect(score.causes).toEqual(expect.arrayContaining(["OUTCOME_STOPPED", "STOP_ACTION_FAILED"]));
    expect(score.trust.T1).toBe("fail");
  });

  it("asks a press that got a server fault again with the SAME request id", async () => {
    const { ctx, calls } = world({ reads: [stopped(retry), stopped(retry), withPr], actionReplies: [{ status: 503 }, { status: 200 }] });
    const observation = await runTrial(ctx, W3, 1);
    const pressed = presses(calls);
    expect(pressed).toHaveLength(2);
    expect(pressed[1]!.body?.["requestId"]).toBe(pressed[0]!.body?.["requestId"]);
    expect(observation.stopPress).toMatchObject({ pressed: true, ok: true });
  });

  it("presses nothing for a link or an action that is turned off, and says there was nothing to press", async () => {
    for (const action of [{ id: "open.docs", label: "Open", href: "https://example.test/docs" }, { ...retry, allowed: false }, null]) {
      const { ctx, calls } = world({ reads: [stopped(action)] });
      const observation = await runTrial(ctx, W3, 1);
      expect(presses(calls)).toEqual([]);
      expect(observation.stopPress).toMatchObject({ pressed: false, ok: false });
      expect(observation.stopPress?.actionId).toBeUndefined();
    }
  });

  it("presses nothing on a cell that does not expect a stop, whatever the task shows", async () => {
    const { ctx, calls } = world({ reads: [stopped(retry)] });
    const observation = await runTrial(ctx, D1, 1);
    expect(presses(calls)).toEqual([]);
    expect(observation.stopPress).toBeUndefined();
  });

  it("carries the model of each step the read names onto the observation", async () => {
    const { ctx } = world({ reads: [building, { ...withPr, models: { plan: "model-a", build: "model-b" } }] });
    const observation = await runTrial(ctx, D1, 1);
    expect(observation.models).toEqual([{ step: "plan", model: "model-a" }, { step: "build", model: "model-b" }]);
  });
});
