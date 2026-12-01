// BETA-FIXES-1130 (beta 2026-11-30 evening). Three things the beta showed:
//   1. A refused Send back answered 403 FORBIDDEN and left nothing in the log. The hosted admission's money refusals (the task's cap, its project's cap, the company's day cap, a spend that cannot be read) fell through
//      `admissionRefusal` to FORBIDDEN; they are money (402, a stable reason, nothing written). Every refused owner move leaves one log line with the code, the status, the reason and the words.
//   2. The tier pass said only `grown=did_not_run`; the line now carries the failure kind, the hosted meter says WHY it refused (its reasons were one `false`), and a failed review call names its error and the gateway's status.
//   3. A no-CI draft held by the reviews a grown change owes said the general "Rovara marks it ready once its own checks and reviews pass"; it now says the reviews' own words.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GROWTH_WORDS, MERGE_NOT_READY_MESSAGES as M } from "../../packages/contracts/src/index.js";
import { admissionRefusal } from "../../packages/broker/src/core/task-flow/admission.js";
import { createTaskActions } from "../../packages/broker/src/core/task-flow/task-actions.js";
import { growthOwedOf } from "../../packages/broker/src/core/merge/grown-owed.js";
import { runGrownReviews } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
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
  ] as const)("%s answers %s (%s) with its own words and its reason", (code, message, expected, status, reason) => {
    const refusal = admissionRefusal({ allowed: false, code, message });
    // The adapter's refusal names the reason only: whether anything was written depends on where it is asked (the owner round says `none`, it asks before it writes; a task start has already set marks).
    expect(refusal).toMatchObject({ code: expected, statusCode: status, detail: { reason } });
    expect(refusal.detail.writes).toBeUndefined();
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
  function wired(input: { admit?: boolean | string; room?: number; roomLimit?: "task" | "project"; status?: number }) {
    const lines: Array<Record<string, unknown>> = [];
    const task = { pk: "TASK#t1", sk: "TASK", taskId: "t1", companyId: COMPANY, project: "demo", workflow: { stage: "WAIT_FOR_MERGE" } };
    const flow = { store: { get: async () => task, query: async () => ({ items: [] }), put: async () => undefined, delete: async () => undefined }, companyId: COMPANY, log: (entry: Record<string, unknown>) => { lines.push(entry); },
      admission: { admit: async () => (input.admit === false ? { allowed: false, code: "company_day_cap", message: COMPANY_DAY_CAP_REACHED } : typeof input.admit === "string" ? { allowed: false, code: input.admit, message: "refused" } : { allowed: true }) }, modelAccess: { route: async () => ({ alias: MODEL }) } };
    const fetchStub = (async () => Response.json({ runPrice: { ...price, expiresAt: Date.now() + 300_000 } })) as unknown as typeof fetch;
    const built = hostedTierReview({ env: { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example", ROVARA_CORE_AGENT_MODEL: MODEL }, taskTokens: () => ({ signer, issuer: "https://api.example/v1/auth" }), flow: flow as never, companyId: COMPANY, now: () => new Date(),
      taskRoomUsd: async () => input.room ?? 5, ...(input.roomLimit === undefined ? {} : { roomLimit: async () => input.roomLimit! }), booking: { bookUsageReport: async () => true }, fetch: fetchStub })!;
    return { lines, meter: built.meter };
  }
  const ask = (meter: ReturnType<typeof wired>["meter"]) => meter({ taskId: "t1", purpose: "code_review", model: undefined, promptChars: 1_000 });
  it("logs which admission code stopped the run (the company's day, not the task's)", async () => {
    const world = wired({ admit: false });
    expect(await ask(world.meter), "the company's day limit has its own answer").toBe("day_cap");
    expect(world.lines).toContainEqual(expect.objectContaining({ event: "tier_review.meter_refused", taskId: "t1", reason: "run_not_admitted", admission: "company_day_cap" }));
  });
  it.each([
    ["task_cap", false],
    ["project_task_cap", "project_cap"],
    ["company_day_cap", "day_cap"],
    ["spend_unknown", "spend_unknown"],
    ["company_not_allowed", "unavailable"],
    ["reservation_closed", "unavailable"],
  ])("a run the admission refuses with %s answers %s: each cause its own, and what is no spending limit is not worded as one", async (code, answer) => {
    expect(await ask(wired({ admit: code }).meter)).toBe(answer);
  });
  it("no room and a worst case over the room say so, and name the project when its per-task limit is the one that binds", async () => {
    expect(await ask(wired({ room: 0 }).meter)).toBe("no_room");
    expect(await ask(wired({ room: 0.0000001 }).meter)).toBe("room_short");
    expect(await ask(wired({ room: 0, roomLimit: "project" }).meter)).toBe("project_cap");
    expect(await ask(wired({ room: 0.0000001, roomLimit: "project" }).meter)).toBe("project_cap");
    expect(await ask(wired({ room: 0, roomLimit: "task" }).meter)).toBe("no_room");
  });
  it("logs no room, and a call whose worst case does not fit in what is left", async () => {
    const none = wired({ room: 0 });
    expect(await ask(none.meter)).toBe("no_room");
    expect(none.lines).toContainEqual(expect.objectContaining({ event: "tier_review.meter_refused", reason: "no_room" }));
    const tight = wired({ room: 0.0000001 });
    expect(await ask(tight.meter)).toBe("room_short");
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
    // The way out the general words give (mark it ready on GitHub) stays beside the reason.
    expect(mergeReadiness(input(facts({ draft: true, ci: "none" }), { growthOwedWords: owed }))).toEqual({ ready: false, message: `${owed} You can also mark it ready on GitHub.` });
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

describe("the card says what stopped the reviews", () => {
  const LIMITS = ["task", "project", "day", "spend_unknown", "no_room", "room_short"] as const;
  it("has its own sentence for each cause, and its own next step where the person's move differs", () => {
    const words = LIMITS.map((limit) => GROWTH_WORDS.cap("standard", limit));
    expect(new Set(words).size).toBe(6);
    expect(words[0]).toContain("task's spending limit");
    expect(words[1]).toContain("project's per-task spending limit");
    expect(words[2]).toContain("company's spending limit for today");
    expect(words[3]).toContain("could not work out what has been spent");
    expect(words[3]).not.toContain("spending limit");
    expect(words[4]).toContain("no spending room left");
    expect(words[4], "an unreadable room is worded too: the room read answers 0 when it cannot be read").toContain("could not read how much is left");
    expect(words[5]).toContain("less than the standard reviews could cost");
    for (const sentence of words) { expect(sentence.length).toBeLessThanOrEqual(200); expect(sentence).not.toMatch(/\d/u); expect(sentence).toContain("standard"); }
    expect(new Set([GROWTH_WORDS.nextRaiseLimit, GROWTH_WORDS.nextRaiseProjectLimit, GROWTH_WORDS.nextDayLimit, GROWTH_WORDS.nextSpendUnknown]).size).toBe(4);
  });
  const head = "a".repeat(40);
  const items = [{ repositoryId: "web", number: 1, headSha: head, state: "open" as const }];
  const AT = "2026-11-30T20:00:00.000Z";
  const stored = (tail: string) => `check review level=standard head=${head} 0 findings, 0 must be fixed; did not run (cap); runs=0${tail}`;
  const flowWith = (detail: string) => ({ flow: { rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at: AT, headSha: head }, grewAfterBuild: { from: "small", to: "standard", at: AT }, quickChecks: [{ kind: "code_config", outcome: "failed", at: AT, detail }] } }) as never;
  it.each([
    ["", "task", GROWTH_WORDS.nextRaiseLimit],
    ["; limit=task", "task", GROWTH_WORDS.nextRaiseLimit],
    ["; limit=project", "project", GROWTH_WORDS.nextRaiseProjectLimit],
    ["; limit=day", "day", GROWTH_WORDS.nextDayLimit],
    ["; limit=spend_unknown", "spend_unknown", GROWTH_WORDS.nextSpendUnknown],
    ["; limit=no_room", "no_room", GROWTH_WORDS.nextRaiseLimit],
    ["; limit=room_short", "room_short", GROWTH_WORDS.nextRaiseLimit],
    ["; limit=something_new", "task", GROWTH_WORDS.nextRaiseLimit],
  ] as const)("a stop stored as %j reads in the %s words (an unknown token reads as the task's)", (tail, limit, next) => {
    expect(growthOwedOf(flowWith(stored(tail)), items)).toMatchObject({ state: "needs_you", cap: true, words: GROWTH_WORDS.cap("standard", limit), next });
  });
  it("a review that could not run is not a limit stop, even beside one", () => {
    expect(growthOwedOf(flowWith(`check review level=standard head=${head} 0 findings, 0 must be fixed; did not run (unavailable, cap); runs=0; limit=day`), items)).toMatchObject({ state: "reviewing" });
  });
});

// Rollback safety: the stored record is the one the build before this change wrote. The failure kind is still the one word `cap`; whose limit it was rides in a separate `limit=` token that an older reader never looks at. These
// are the older build's own reading rules (tier-checks.ts isOutageEntry / reviewAttempted, grown-owed.ts failureKindsOf and runs), copied.
describe("what a stop by a limit stores is read by the build before it", () => {
  const head = "b".repeat(40);
  const oldKinds = (detail: string): string[] => /did not run \(([^)]*)\)/u.exec(detail)?.[1]?.split(", ") ?? [];
  const oldIsOutage = (detail: string): boolean => { const kinds = oldKinds(detail); return /\breview level=/u.test(detail) && kinds.length > 0 && kinds.every((kind) => kind === "unavailable" || kind === "refused" || kind === "cap") && /\b0 must be fixed/u.test(detail); };
  it.each(["task", "project", "day", "spend_unknown", "no_room", "room_short"] as const)("limit=%s: kind cap, an outage the older build runs again for free, runs counted as before", (limit) => {
    const detail = `review level=standard head=${head} 0 findings, 0 must be fixed; did not run (cap); runs=0; limit=${limit}`;
    expect(oldKinds(detail)).toEqual(["cap"]);
    expect(oldIsOutage(detail)).toBe(true);
    expect(Number(/\bruns=(\d+)/u.exec(detail)?.[1])).toBe(0);
    expect(detail.length).toBeLessThan(300);
  });
});

describe("the reviews record a stop by a limit under the old kind, with the limit beside it", () => {
  const model = { model: undefined, refused: undefined } as never;
  const run = (answer: Parameters<typeof runGrownReviews>[0]["meter"] extends infer M ? M extends (...a: never[]) => Promise<infer R> ? R : never : never) =>
    runGrownReviews({ call: async () => { throw new Error("must not be called"); }, model, level: "standard", files: ["a.ts"], patchText: "diff --git a/a.ts b/a.ts\n+x\n", meter: async () => answer });
  it.each([
    [false, "task"], ["project_cap", "project"], ["day_cap", "day"], ["spend_unknown", "spend_unknown"], ["no_room", "no_room"], ["room_short", "room_short"],
  ] as const)("a meter answer of %j fails the review as `cap` with limit %s", async (answer, limit) => {
    expect(await run(answer)).toMatchObject({ completed: false, failure: "cap", capLimit: limit });
  });
  it("an unavailable meter is an outage, never a limit", async () => {
    const result = await run("unavailable");
    expect(result).toMatchObject({ completed: false, failure: "unavailable" });
    expect(result.capLimit).toBeUndefined();
  });
});

describe("a refusal's words are redacted before they are logged", () => {
  it("a key-shaped key name a person sent never reaches the log", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const deps = { companyId: "org_corehost00000000000a", log: (entry: Record<string, unknown>) => { lines.push(entry); } } as never;
    const caller = { principal: { personId: "p1", companyId: "org_corehost00000000000a", roles: [] } } as never;
    const secret = "sk-ant-api03-AbCdEf0123456789AbCdEf0123456789AbCdEf0123456789";
    await expect(createTaskActions(deps).sendBack(caller, "7c1d4529-4491-4c70-bacf-db72cad3e030", { requestId: "11111111-1111-4111-8111-111111111111", instructions: "x", [secret]: 1 })).rejects.toBeDefined();
    expect(lines, "the refusal is logged").toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain(secret);
  });
});

describe("the CLI's exit code for a money refusal (docs/cli-reference.md says 7)", () => {
  it("the four money refusals exit 7, the code a lost grant (4) no longer shares with them", async () => {
    const { exitCodeForError } = await import("../../packages/cli/src/output.js");
    for (const code of ["BUDGET_EXCEEDED", "PROJECT_BUDGET_EXCEEDED", "ORG_BUDGET_EXCEEDED"] as const) expect(exitCodeForError(code), code).toBe(7);
    expect(exitCodeForError("FORBIDDEN")).toBe(4);
    expect(readFileSync(new URL("../../docs/cli-reference.md", import.meta.url), "utf8")).toContain("a spent limit (HTTP 402");
  });
});
