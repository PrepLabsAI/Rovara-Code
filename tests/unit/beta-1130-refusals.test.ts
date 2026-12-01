// BETA-FIXES-1130 (beta 2026-11-30 evening). Three things the beta showed:
//   1. A refused Send back answered 403 FORBIDDEN and left nothing in the log. The hosted admission's money refusals (the task's cap, its project's cap, the company's day cap, a spend that cannot be read) fell through
//      `admissionRefusal` to FORBIDDEN; they are money (402, a stable reason, nothing written). Every refused owner move leaves one log line with the code, the status, the reason and the words.
//   2. The tier pass said only `grown=did_not_run`; the line now carries the failure kind, the hosted meter says WHY it refused (its reasons were one `false`), and a failed review call names its error and the gateway's status.
//   3. A no-CI draft held by the reviews a grown change owes said the general "Rovara marks it ready once its own checks and reviews pass"; it now says the reviews' own words.
import { describe, expect, it } from "vitest";
import { GROWTH_WORDS, MERGE_NOT_READY_MESSAGES as M } from "../../packages/contracts/src/index.js";
import { admissionRefusal } from "../../packages/broker/src/core/task-flow/admission.js";
import { createTaskActions } from "../../packages/broker/src/core/task-flow/task-actions.js";
import { growthOwedOf } from "../../packages/broker/src/core/merge/grown-owed.js";
import { hostedTierReview } from "../../packages/broker/src/core-host/hosted-tier-review.js";
import { COMPANY_DAY_CAP_REACHED, PROJECT_TASK_CAP_REACHED, SPEND_UNKNOWN, TASK_CAP_REACHED } from "../../packages/broker/src/core-host/hosted-modules.js";
import { mergeReadiness, type MergePullRequestFacts, type ReadinessInput } from "../../packages/broker/src/core/merge/merge.js";
import { runPriceFor } from "../support/hosted-run-price.js";
import { signingWorld } from "../support/model-gateway.js";

describe("a refused admission is money, not 'forbidden'", () => {
  it.each([
    ["task_cap", TASK_CAP_REACHED, "BUDGET_EXCEEDED", 402, "over_limit"],
    ["project_task_cap", PROJECT_TASK_CAP_REACHED, "PROJECT_BUDGET_EXCEEDED", 402, "over_limit"],
    ["company_day_cap", COMPANY_DAY_CAP_REACHED, "ORG_BUDGET_EXCEEDED", 402, "over_limit"],
    ["spend_unknown", SPEND_UNKNOWN, "BUDGET_EXCEEDED", 402, "unavailable"],
  ] as const)("%s answers %s (%s) with its own words, its reason and nothing written", (code, message, expected, status, reason) => {
    const refusal = admissionRefusal({ allowed: false, code, message });
    expect(refusal).toMatchObject({ code: expected, statusCode: status, detail: { reason, writes: "none" } });
    expect(refusal.message).toContain(message);
  });
  it("keeps every other refusal as it was (an unknown code is FORBIDDEN, the budget codes keep theirs)", () => {
    expect(admissionRefusal({ allowed: false, code: "company_not_allowed", message: "no" })).toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    expect(admissionRefusal({ allowed: false, code: "org_budget_exceeded", message: "no" })).toMatchObject({ code: "ORG_BUDGET_EXCEEDED", statusCode: 402 });
    expect(admissionRefusal({ allowed: false, code: "trial_locked", message: "no" })).toMatchObject({ code: "TRIAL_LOCKED", statusCode: 403 });
  });
});

describe("a refused owner move is logged", () => {
  const lines: Array<Record<string, unknown>> = [];
  const deps = { companyId: "org_corehost00000000000a", log: (entry: Record<string, unknown>) => { lines.push(entry); } } as never;
  const caller = { principal: { personId: "p1", companyId: "org_corehost00000000000a", roles: [] } } as never;
  it("names the move, the task, the refusal's code, status and words, and rethrows it unchanged", async () => {
    lines.length = 0;
    const actions = createTaskActions(deps);
    // A body the move's own schema refuses is the cheapest refusal: it names the field, never the person's words.
    await expect(actions.sendBack(caller, "7c1d4529-4491-4c70-bacf-db72cad3e030", { requestId: "not-a-uuid", instructions: "private words" })).rejects.toMatchObject({ code: "CONFIG_INVALID", statusCode: 400 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: "task_actions.send_back_refused", taskId: "7c1d4529-4491-4c70-bacf-db72cad3e030", code: "CONFIG_INVALID", status: 400 });
    expect(JSON.stringify(lines[0])).not.toContain("private words");
  });
  it("does the same for the other owner moves, each under its own event", async () => {
    lines.length = 0;
    const actions = createTaskActions(deps);
    await expect(actions.continue(caller, "t", {})).rejects.toBeDefined();
    await expect(actions.resolveFindings(caller, "t", {})).rejects.toBeDefined();
    expect(lines.map((line) => line["event"])).toEqual(["task_actions.continue_refused", "task_actions.review_findings_refused"]);
  });
});

describe("the hosted tier review says why it refused", () => {
  const COMPANY = "org_corehost00000000000a";
  const MODEL = "claude-sonnet-4-6";
  const signer = signingWorld().signer;
  const price = { ...runPriceFor(MODEL), companyId: COMPANY };
  function wired(input: { admit?: boolean | "project"; room?: number; status?: number }) {
    const lines: Array<Record<string, unknown>> = [];
    const task = { pk: "TASK#t1", sk: "TASK", taskId: "t1", companyId: COMPANY, project: "demo", workflow: { stage: "WAIT_FOR_MERGE" } };
    const flow = { store: { get: async () => task, query: async () => ({ items: [] }), put: async () => undefined, delete: async () => undefined }, companyId: COMPANY, log: (entry: Record<string, unknown>) => { lines.push(entry); },
      admission: { admit: async () => (input.admit === false ? { allowed: false, code: "company_day_cap", message: COMPANY_DAY_CAP_REACHED } : input.admit === "project" ? { allowed: false, code: "project_task_cap", message: PROJECT_TASK_CAP_REACHED } : { allowed: true }) }, modelAccess: { route: async () => ({ alias: MODEL }) } };
    const fetchStub = (async () => Response.json({ runPrice: { ...price, expiresAt: Date.now() + 300_000 } })) as unknown as typeof fetch;
    const built = hostedTierReview({ env: { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example", ROVARA_CORE_AGENT_MODEL: MODEL }, taskTokens: () => ({ signer, issuer: "https://api.example/v1/auth" }), flow: flow as never, companyId: COMPANY, now: () => new Date(),
      taskRoomUsd: async () => input.room ?? 5, booking: { bookUsageReport: async () => true }, fetch: fetchStub })!;
    return { lines, meter: built.meter };
  }
  const ask = (meter: ReturnType<typeof wired>["meter"]) => meter({ taskId: "t1", purpose: "code_review", model: undefined, promptChars: 1_000 });
  it("logs which admission code stopped the run (the company's day, not the task's)", async () => {
    const world = wired({ admit: false });
    expect(await ask(world.meter), "the company's day limit has its own answer").toBe("day_cap");
    expect(world.lines).toContainEqual(expect.objectContaining({ event: "tier_review.meter_refused", taskId: "t1", reason: "run_not_admitted", admission: "company_day_cap" }));
  });
  it("answers project_cap for the project's per-task limit, and false (the task's own) for no room", async () => {
    expect(await ask(wired({ admit: "project" }).meter)).toBe("project_cap");
    expect(await ask(wired({ room: 0 }).meter)).toBe(false);
  });
  it("logs no room, and a call whose worst case does not fit in what is left", async () => {
    const none = wired({ room: 0 });
    expect(await ask(none.meter)).toBe(false);
    expect(none.lines).toContainEqual(expect.objectContaining({ event: "tier_review.meter_refused", reason: "no_room" }));
    const tight = wired({ room: 0.0000001 });
    expect(await ask(tight.meter)).toBe(false);
    expect(tight.lines).toContainEqual(expect.objectContaining({ event: "tier_review.meter_refused", reason: "worst_case_over_room", roomUsd: 0.0000001 }));
  });
  it("logs nothing when the call may go ahead", async () => {
    const ok = wired({});
    expect(await ask(ok.meter)).toBe(true);
    expect(ok.lines).toEqual([]);
  });
});

describe("a no-CI pull request held by the reviews a grown change owes says so", () => {
  const facts = (overrides: Partial<MergePullRequestFacts>): MergePullRequestFacts => ({
    repositoryId: "app", number: 1, headSha: "a".repeat(40), state: "open", draft: false, baseBranch: "main", ci: "passing", branch: "up_to_date", behindRequired: false, ...overrides,
  });
  const input = (pr: MergePullRequestFacts, more: Partial<ReadinessInput> = {}): ReadinessInput => ({
    pullRequests: [pr], approvals: new Map([["app#1", { approved: true as const, commitId: "a".repeat(40), by: { hostUserId: "1", login: "priya" }, approvers: [{ hostUserId: "1", login: "priya" }] }]]),
    workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING" }, recordedBases: new Map([["app#1", "main"]]), presser: { hostUserId: "2" }, allowSelfApproval: true, requesterName: "Priya", ...more,
  });
  const owed = GROWTH_WORDS.cap("standard");
  it("a no-CI draft says the reviews' own words, not the general promise", () => {
    expect(mergeReadiness(input(facts({ draft: true, ci: "none" })))).toEqual({ ready: false, message: M.draftNoCi });
    expect(mergeReadiness(input(facts({ draft: true, ci: "none" }), { growthOwedWords: owed }))).toEqual({ ready: false, message: owed });
  });
  it("a no-CI pull request that is not a draft, and a hosted Merge on it, say the same", () => {
    expect(mergeReadiness(input(facts({ ci: "none" }), { requirePassingCi: true }))).toEqual({ ready: false, message: M.noCi });
    expect(mergeReadiness(input(facts({ ci: "none" }), { requirePassingCi: true, growthOwedWords: owed }))).toEqual({ ready: false, message: owed });
  });
  it("leaves every other refusal alone (a draft with CI, a new head, failing checks)", () => {
    expect(mergeReadiness(input(facts({ draft: true, ci: "passing" }), { growthOwedWords: owed }))).toEqual({ ready: false, message: M.draft });
    expect(mergeReadiness(input(facts({ ci: "failing" }), { growthOwedWords: owed })).ready).toBe(false);
  });
});

describe("the card says whose spending limit stopped the reviews", () => {
  it("has its own sentence and next step for the task, the project and the company's day", () => {
    const words = [GROWTH_WORDS.cap("standard"), GROWTH_WORDS.cap("standard", "project"), GROWTH_WORDS.cap("standard", "day")];
    expect(new Set(words).size).toBe(3);
    expect(words[0]).toContain("task's spending limit");
    expect(words[1]).toContain("project's per-task spending limit");
    expect(words[2]).toContain("company's spending limit for today");
    for (const sentence of words) { expect(sentence.length).toBeLessThanOrEqual(200); expect(sentence).not.toMatch(/\d/u); }
    expect(new Set([GROWTH_WORDS.nextRaiseLimit, GROWTH_WORDS.nextRaiseProjectLimit, GROWTH_WORDS.nextDayLimit]).size).toBe(3);
  });
  const head = "a".repeat(40);
  const items = [{ repositoryId: "web", number: 1, headSha: head, state: "open" as const }];
  const flowWith = (failure: string) => ({ flow: { rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at: "2026-11-30T20:00:00.000Z", headSha: head }, grewAfterBuild: { from: "small", to: "standard", at: "2026-11-30T20:00:00.000Z" },
    quickChecks: [{ kind: "code_config", outcome: "failed", at: "2026-11-30T20:00:00.000Z", detail: `check review level=standard head=${head} 0 findings, 0 must be fixed; did not run (${failure}); runs=0` }] } }) as never;
  it.each([
    ["cap", GROWTH_WORDS.cap("standard"), GROWTH_WORDS.nextRaiseLimit],
    ["cap_project", GROWTH_WORDS.cap("standard", "project"), GROWTH_WORDS.nextRaiseProjectLimit],
    ["cap_day", GROWTH_WORDS.cap("standard", "day"), GROWTH_WORDS.nextDayLimit],
  ])("a review stopped by %s reads in those words, and is still a limit stop (needs you, cap)", (failure, expected, next) => {
    expect(growthOwedOf(flowWith(failure), items)).toMatchObject({ state: "needs_you", cap: true, words: expected, next });
  });
  it("a review that could not run is not a limit stop, even beside one", () => {
    expect(growthOwedOf(flowWith("unavailable, cap_day"), items)).toMatchObject({ state: "reviewing" });
  });
});
