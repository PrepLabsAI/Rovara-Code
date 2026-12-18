// E2E-C-R7 INV3 (Fix A), TE2: a tier review call whose cost the broker cannot know (cut by the broker's own deadline with nothing back, or a reply with no figure) is HELD at its worst case, never booked as spend, and
// settled at the gateway's own figure for that call, read from the call's OWN billing run (its key's `op` is the call's id; `core-host/tier-review-estimate.ts`). The live case: Bedrock gave nothing for 60 s, the broker cut the call, the gateway settled it at $0, and the task page showed
// the worst case ($0.03-0.13) the gateway never charged, which also counted against the task's limit.
// Real in-memory store, the real ledger (pending estimates, holds), the real hosted call; the gateway is a stub `fetch` and a stub run-charges reader; the clock is a variable.
import { describe, expect, it, vi } from "vitest";
import type { MeterEntry, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { admittedTaskSpend, costPartition } from "../../packages/broker/src/core/cost/ledger.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { tierReviewTask } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { hostedTierReview } from "../../packages/broker/src/core-host/hosted-tier-review.js";
import { createHostedLedger } from "../../packages/broker/src/core-host/hosted-modules.js";
import { createUsageBooking } from "../../packages/broker/src/core-host/usage-booking.js";
import {
  HELD_BACKOFF_BASE_MS, HELD_BACKOFF_MAX_MS, HELD_GIVE_UP_MS, HELD_SWEEP_MAX_MS, HELD_UNREADABLE_BOOK_MS, RECEIPT_CLOCK_SKEW_MS, SWEEP_CURSOR_SK, callFigure, heldReviewCallSk, heldReviewCallsPk, holdReviewCall, keepHeldReviewCall, nextTryAfter, provablyNeverHeld,
  readHeldReviewCall, settleReviewCall, settleSpendRead, settleTaskHeldReviewCalls, sweepHeldReviewCalls, tierReviewEstimateEntryId, tierReviewSettledEntryId, type HeldReviewCall,
} from "../../packages/broker/src/core-host/tier-review-estimate.js";
import { readRunCharges, type GatewayRunReader, type RunCharges } from "../../packages/broker/src/core-host/gateway-run-charges-http.js";
import { chargeReceipt } from "./charge-receipt-fixture.js";
import { runPriceFor } from "../support/hosted-run-price.js";
import { signingWorld } from "../support/model-gateway.js";

const OPERATION = "22222222-2222-4222-8222-222222222222";
vi.mock("../../packages/broker/src/core/task-flow/stage-machine.js", async (original) => ({ ...(await original<object>()), readWorkspace: async () => ({ id: "11111111-1111-4111-8111-111111111111", projectName: "demo" }) }));
vi.mock("../../packages/broker/src/core/task-flow/reads.js", async (original) => ({ ...(await original<object>()), workspaceOperations: async () => [{ kind: "task", id: "22222222-2222-4222-8222-222222222222", fence: 3, companyId: "org_corehost00000000000a" }] }));
vi.mock("../../packages/broker/src/core/model-gateway/describer.js", async (original) => ({ ...(await original<object>()), taskPayerOf: async () => ({ payer: { kind: "project", project: "demo" }, person: undefined, origin: "app", repairDraft: false }) }));

const COMPANY = "org_corehost00000000000a" as OrgId;
const TASK_ID = "t1";
const MODEL = "claude-sonnet-4-6";
const CAP_MICROS = 5_000_000;
const START = Date.parse("2026-12-17T01:40:00.000Z");
const signer = signingWorld().signer;
const price = { ...runPriceFor(MODEL), companyId: COMPANY };
const PROMPT = "review this ".repeat(50);
/** The usage booking's meter: tokens at a fixed price, else the figure the report carries. */
const meter = { async price() { return null; }, async record(entry: MeterEntry) { return { cost: { micros: entry.reportedCost?.micros ?? entry.usage.tokens.input * 10 + entry.usage.tokens.output * 50, currency: "USD" }, source: "price-table" as const }; } };

type Reply = "hang" | "answer" | "answer_no_usage" | { status: number; cost?: string };
type Receipt = NonNullable<RunCharges["receipts"]>[number];
type Purpose = "code_review" | "security_review";
/** What the gateway saw of each request: the run its key was bound to (`op`) and the review's slot. */
type Sent = { op: string; slot: string };
const claimsOf = (init?: RequestInit): Sent => {
  const token = String((init?.headers as Record<string, string> | undefined)?.["x-api-key"] ?? "");
  const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { op: string; reviewer: { slot: string } };
  return { op: claims.op, slot: claims.reviewer.slot };
};

type Answer = Awaited<ReturnType<GatewayRunReader>>;
function world(input: { store?: MemoryDocumentStore; replies?: Reply[]; replyFor?: (sent: Sent) => Reply; charges?: (operationId: string) => Promise<Answer> } = {}) {
  const clock = { now: START };
  const now = () => new Date(clock.now);
  const store = input.store ?? new MemoryDocumentStore();
  const replies = [...(input.replies ?? [])];
  let posts = 0;
  const sent: Sent[] = [];
  const fetchStub = (async (url: string | URL, init?: RequestInit) => {
    if (new URL(String(url)).pathname.endsWith("/rate-quote")) return Response.json({ runPrice: { ...price, expiresAt: Date.now() + 300_000 } });
    posts += 1;
    const seen = claimsOf(init); sent.push(seen);
    const reply = input.replyFor?.(seen) ?? replies.shift() ?? "answer";
    if (reply === "answer") return Response.json({ content: [{ type: "text", text: "{\"findings\":[]}" }], usage: { input_tokens: 10, output_tokens: 5 } }, { headers: { "x-rovara-cost-usd": "0.0021" } });
    if (reply === "answer_no_usage") return Response.json({ content: [{ type: "text", text: "{\"findings\":[]}" }] });
    if (reply === "hang") return new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => { clock.now += 60_000; reject(new Error("aborted")); }); });
    return new Response("{}", { status: reply.status, ...(reply.cost === undefined ? {} : { headers: { "x-rovara-cost-usd": reply.cost } }) });
  }) as unknown as typeof fetch;
  const reads: string[] = [];
  const runCharges: GatewayRunReader = async (companyId, taskId, operationId) => { reads.push(`${companyId}|${taskId}|${operationId}`); return input.charges === undefined ? "not_served" : await input.charges(operationId); };
  const ledger = createHostedLedger({ store, metering: meter, now });
  const cost = () => ledger.taskCost(COMPANY, TASK_ID);
  /** The room the reviewers read (`reviewerRoomUsd`): the cap less the spend and the pending estimates (ADMISSION-SAFETY). */
  const room = async () => Math.max(0, CAP_MICROS - admittedTaskSpend(await cost()).micros) / 1_000_000;
  const lines: Array<Record<string, unknown>> = [];
  const flow = { store, companyId: COMPANY, admission: { admit: async () => ({ allowed: true }) }, modelAccess: { route: async () => ({ alias: MODEL }) }, log: (entry: Record<string, unknown>) => { lines.push(entry); } };
  const roomOverride: { usd?: number } = {};
  const built = hostedTierReview({
    env: { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example", ROVARA_CORE_AGENT_MODEL: MODEL }, taskTokens: () => ({ signer, issuer: "https://api.example/v1/auth" }), flow: flow as never, companyId: COMPANY, now,
    taskRoomUsd: async () => roomOverride.usd ?? await room(), booking: createUsageBooking({ store, metering: meter, now }), fetch: fetchStub, runCharges, timeoutMs: 20,
  })!;
  const call = (purpose: Purpose = "code_review") => tierReviewTask.run({ taskId: TASK_ID }, () => built.call({ model: undefined, prompt: PROMPT, purpose, signal: new AbortController().signal }));
  const meterAsk = () => built.meter({ taskId: TASK_ID, purpose: "code_review", model: undefined, promptChars: 10, prompt: PROMPT });
  const entries = async () => (await store.query({ pk: costPartition(COMPANY, TASK_ID), sk: { op: "beginsWith", prefix: "ENTRY#" } })).items;
  const settleDeps = { store, runCharges, now, companyId: COMPANY, log: (entry: Record<string, unknown>) => { lines.push(entry); } };
  return { store, clock, call, meterAsk, cost, room, roomOverride, entries, reads, lines, posts: () => posts, sent, built, settleDeps };
}

async function seed(store: MemoryDocumentStore): Promise<void> {
  await store.put({ item: { ...taskKey(TASK_ID), entityType: "DEVELOPER_TASK", taskId: TASK_ID, companyId: COMPANY, project: "demo", workspaceId: "11111111-1111-4111-8111-111111111111", workflow: { stage: "WAIT_FOR_MERGE" } } });
}

/** The gateway's record of the call's own run: what the review call came to (its receipt(s), taken 0.2 s after it was sent). Only the review call is on its run. */
const record = (review: Array<Omit<Receipt, "occurredAtMs">>, extra: Partial<RunCharges> = {}): RunCharges => {
  const receipts: Receipt[] = review.map((receipt) => ({ occurredAtMs: START + 200, micros: receipt.micros, status: receipt.status }));
  return { complete: true, actualMicros: receipts.reduce((sum, receipt) => sum + receipt.micros, 0), final: true, calls: receipts.length, indexedSinceMs: START - 86_400_000, receipts, ...extra };
};
function charges(review: Array<Omit<Receipt, "occurredAtMs">>, extra: Partial<RunCharges> = {}): (operationId: string) => Promise<RunCharges> {
  return async () => record(review, extra);
}

const idOf = (entry: Record<string, unknown>): string => (typeof entry["entryId"] === "string" ? entry["entryId"] : "");
const settledLater = async (w: ReturnType<typeof world>) => { w.clock.now += 5 * 60_000; return await w.meterAsk(); };
const estimateEntry = async (w: ReturnType<typeof world>) => (await w.entries()).find((entry) => idOf(entry).startsWith("tier-review:estimate:"));

describe("a tier review call whose cost is not known is held, then settled at the gateway's figure", () => {
  it("cut by the broker's deadline with nothing back, the gateway settling it at $0: never spend; the ledger equals the gateway's meter (nothing), and the hold is taken out", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["hang"], charges: charges([{ micros: 0, status: "final" }]) });
    await expect(w.call()).rejects.toThrow();
    expect(w.posts(), "one request, never repeated").toBe(1);
    const held = await w.cost();
    expect(held.micros, "the page's spent figure: no worst case as spend").toBe(0);
    expect(held.estimateMicros, "the worst case is held as a pending estimate").toBeGreaterThan(30_000);
    expect(await estimateEntry(w)).toMatchObject({ provider: "rovara-unflushed-estimate", estimatePending: true });
    expect(await settledLater(w)).toBe(true);
    expect(w.sent, "one request, its key bound to a run of its own, never the task's run").toHaveLength(1);
    expect(w.sent[0]!.op).not.toBe(OPERATION);
    expect(w.reads, "the gateway's record of the call's own run").toEqual([`${COMPANY}|${TASK_ID}|${w.sent[0]!.op}`]);
    const after = await w.cost();
    expect(after.micros, "ledger = meter: $0").toBe(0);
    expect(after.estimateMicros ?? 0, "the hold is taken out").toBe(0);
    expect((await w.entries()).some((entry) => idOf(entry).startsWith("tier-review:settled:")), "$0 books nothing").toBe(false);
    expect(await estimateEntry(w)).toMatchObject({ estimatePending: false, estimateResolution: "gateway_actual" });
    expect(w.lines).toContainEqual(expect.objectContaining({ event: "tier_review.estimate_settled", settledMicros: 0, final: true }));
  });

  it("a partial settle (the call produced something before it was cut) books exactly the gateway's figure for that call, not the worst case", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["hang"], charges: charges([{ micros: 1_234, status: "final" }]) });
    await expect(w.call()).rejects.toThrow();
    expect(await settledLater(w)).toBe(true);
    const after = await w.cost();
    expect(after.micros).toBe(1_234);
    expect(after.estimateMicros ?? 0).toBe(0);
    const settled = (await w.entries()).find((entry) => idOf(entry).startsWith("tier-review:settled:"));
    expect(settled).toMatchObject({ provider: "rovara-tier-review-settle", modelId: "gateway-actual", micros: 1_234, currency: "USD" });
    expect(w.lines, "one final receipt: the actual figure").toContainEqual(expect.objectContaining({ event: "tier_review.estimate_settled", settledMicros: 1_234, final: true }));
  });

  it("a normal call is unchanged: booked once at once, as spend, at the reply's figure; nothing is held or read from the gateway", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["answer"], charges: charges([]) });
    expect(await w.call()).toBe("{\"findings\":[]}");
    const after = await w.cost();
    expect(after.micros).toBe(2_100);
    expect(after.estimateMicros ?? 0).toBe(0);
    const ids = (await w.entries()).map((entry) => idOf(entry));
    expect(ids).toHaveLength(1);
    expect(ids[0], "the known figure's entry is the call's own id (its run)").toBe(`tier-review:${w.sent[0]!.op}`);
    expect(await w.meterAsk()).toBe(true);
    expect(w.reads).toEqual([]);
  });

  it("while the figure is not known the worst case is held against the task's limit: the room shrinks by it and a call it no longer fits is refused; settling gives the room back", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const gateway: { answer?: RunCharges } = {};
    const w = world({ store, replies: ["hang"], charges: async () => gateway.answer });
    const before = await w.room();
    await expect(w.call()).rejects.toThrow();
    const worst = (await w.cost()).estimateMicros!;
    expect(Math.round((before - await w.room()) * 1_000_000), "the pending worst case is out of the room").toBe(worst);
    // A task whose room is now below one more call's worst case: the meter refuses it (the hold counts), while the page still shows nothing spent.
    await store.put({ item: { ...(await store.get({ pk: costPartition(COMPANY, TASK_ID), sk: "TOTAL" }))!, micros: CAP_MICROS - worst - 10 } });
    expect(await settledLater(w), "not settled yet (no answer): the hold stays and the call does not fit").not.toBe(true);
    expect(w.lines).toContainEqual(expect.objectContaining({ event: "tier_review.meter_refused" }));
    gateway.answer = record([{ micros: 0, status: "final" }]);
    expect(await w.meterAsk(), "settled at $0: the hold is given back and the call fits again").toBe(true);
  });

  it("idempotent: settled once whatever repeats it (a second pass, a restarted adapter over the same store, a duplicate answer)", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const answer = charges([{ micros: 900, status: "final" }]);
    const w = world({ store, replies: ["hang"], charges: answer });
    await expect(w.call()).rejects.toThrow();
    // Two passes at once (two processes reading the same held row), then a restart over the same store, then another pass.
    w.clock.now += 5 * 60_000;
    const restarted = world({ store, charges: answer });
    restarted.clock.now = w.clock.now;
    await Promise.all([w.meterAsk(), restarted.meterAsk()]);
    await restarted.meterAsk();
    await w.meterAsk();
    const after = await w.cost();
    expect(after.micros, "booked once").toBe(900);
    expect(after.estimateMicros ?? 0, "taken out once (never below zero)").toBe(0);
    expect((await w.entries()).filter((entry) => idOf(entry).startsWith("tier-review:settled:"))).toHaveLength(1);
    expect((await store.query({ pk: heldReviewCallsPk(COMPANY), sk: { op: "beginsWith", prefix: "TASK#" } })).items, "nothing left to settle").toEqual([]);
  });

  it("waits, held and never spend, while the figure cannot be had: no route or a run it does not know (404), a failed read, an open call, a run not complete, a run indexed after the call, no receipts, or a key still usable", async () => {
    for (const answer of [
      async () => "not_served" as const,
      async () => undefined,
      charges([{ micros: 4_525, status: "awaiting_usage" }]),
      charges([{ micros: 900, status: "final" }], { complete: false }),
      charges([{ micros: 0, status: "final" }], { indexedSinceMs: START + 1 }),
      charges([]),
    ]) {
      const store = new MemoryDocumentStore(); await seed(store);
      const w = world({ store, replies: ["hang"], charges: answer });
      await expect(w.call()).rejects.toThrow();
      await settledLater(w);
      const cost = await w.cost();
      expect(cost.micros).toBe(0);
      expect(cost.estimateMicros).toBeGreaterThan(0);
      expect((await estimateEntry(w))?.["estimatePending"]).toBe(true);
    }
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["hang"], charges: charges([{ micros: 0, status: "final" }]) });
    await expect(w.call()).rejects.toThrow();
    expect(await w.meterAsk(), "right after the cut the call's key can still be used (a call could still join its run): held").toBe(true);
    expect((await w.cost()).estimateMicros).toBeGreaterThan(0);
  });

  it("a reply with no figure at all (a 502 with no cost, a 2xx with no usage) is held the same way; a 502 with the gateway's figure is booked at it", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: [{ status: 502 }, { status: 502, cost: "0.0031" }], charges: charges([{ micros: 0, status: "final" }]) });
    await expect(w.call()).rejects.toThrow();
    expect((await w.cost()).micros).toBe(0);
    expect((await w.cost()).estimateMicros).toBeGreaterThan(0);
    await expect(w.call()).rejects.toThrow();
    expect((await w.cost()).micros, "the gateway's own figure is spend at once").toBe(3_100);
    const ids = (await w.entries()).map((entry) => idOf(entry));
    expect(ids.filter((id) => /^tier-review:[0-9a-f-]{36}$/u.test(id)), "a known figure is never labelled an estimate").toHaveLength(1);
  });

  it("a 2xx with a readable answer but neither usage nor the gateway's figure: the answer is used, the worst case is held (never spend, never $0), and the call is settled at its receipt", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["answer_no_usage"], charges: charges([{ micros: 2_345, status: "final" }]) });
    expect(await w.call()).toBe("{\"findings\":[]}");
    expect(w.posts(), "one request").toBe(1);
    const held = await w.cost();
    expect(held.micros, "not booked as spend at the worst case, nor at $0 tokens").toBe(0);
    expect(held.estimateMicros).toBeGreaterThan(30_000);
    expect(await settledLater(w)).toBe(true);
    const after = await w.cost();
    expect(after.micros, "the gateway's figure for the call").toBe(2_345);
    expect(after.estimateMicros ?? 0).toBe(0);
  });

  it("a hold that cannot be written is kept, and the task's next call is refused until it is held", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["hang"] });
    const transact = store.transact.bind(store);
    let failing = true;
    store.transact = (async (items: Parameters<typeof transact>[0]) => { if (failing) throw new Error("ledger down"); return await transact(items); });
    await expect(w.call()).rejects.toThrow();
    expect(await w.meterAsk()).toBe("unavailable");
    failing = false;
    expect(await w.meterAsk()).toBe(true);
    expect((await w.cost()).estimateMicros).toBeGreaterThan(0);
  });
});

describe("TE2 F1: each call is settled against its OWN receipts only", () => {
  it("a code review and a security review at once, the code review held: each is booked at exactly its own figure, nothing twice (ledger = the gateway's two receipts, 4,100)", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    // The gateway: each review's key names its own run, and each run holds only that review's receipt.
    const byRun = new Map<string, number>();
    const w = world({ store, replyFor: (sent) => { byRun.set(sent.op, sent.slot === "tier_code" ? 2_000 : 2_100); return sent.slot === "tier_code" ? "answer_no_usage" : "answer"; },
      charges: async (operationId) => (byRun.has(operationId) ? record([{ micros: byRun.get(operationId)!, status: "final" }]) : "not_served") });
    await Promise.all([w.call("code_review"), w.call("security_review")]);
    expect(w.sent.map((sent) => sent.slot).sort()).toEqual(["tier_code", "tier_security"]);
    const [first, second] = w.sent.map((sent) => sent.op);
    expect(first, "two runs, one per call").not.toBe(second);
    expect(w.sent.map((sent) => sent.op), "neither is the task's run").not.toContain(OPERATION);
    expect((await w.cost()).micros, "the security review's own figure, at once").toBe(2_100);
    expect(await settledLater(w)).toBe(true);
    const after = await w.cost();
    expect(after.micros, "2,000 + 2,100: the held call took only its own receipt").toBe(4_100);
    expect(after.estimateMicros ?? 0).toBe(0);
    const codeRun = w.sent.find((sent) => sent.slot === "tier_code")!.op;
    expect(w.reads, "only the held call's own run was read").toEqual([`${COMPANY}|${TASK_ID}|${codeRun}`]);
    expect((await w.entries()).find((entry) => idOf(entry) === tierReviewSettledEntryId(codeRun))).toMatchObject({ micros: 2_000 });
  });

  it("a receipt the gateway cannot attribute to the call's run (it names another run) makes the read unreadable: the call stays held, never guessed", async () => {
    const ids = { companyId: COMPANY, taskId: TASK_ID };
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["hang"], charges: async (operationId) => readRunCharges({ version: 1, operationId, seen: true, complete: true, indexedSince: new Date(START - 86_400_000).toISOString(),
      receipts: [chargeReceipt({ ...ids, operationId: "33333333-3333-4333-8333-333333333333", callId: "c1", amountMicros: { state: "available", value: 500 } })] }, { ...ids, operationId }) });
    await expect(w.call()).rejects.toThrow();
    await settledLater(w);
    await settledLater(w);
    const cost = await w.cost();
    expect(cost.micros, "nothing booked").toBe(0);
    expect(cost.estimateMicros, "still held at the worst case").toBeGreaterThan(30_000);
    expect((await estimateEntry(w))?.["estimatePending"]).toBe(true);
  });
});

describe("TE2 F2: a held call is settled after its task closed, merged or ended", () => {
  it("the last review of a task is held and the task closes: the periodic sweep settles it at its receipt, and the admission hold is given back", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["answer_no_usage"], charges: charges([{ micros: 1_777, status: "final" }]) });
    expect(await w.call()).toBe("{\"findings\":[]}");
    const worst = (await w.cost()).estimateMicros!;
    expect(admittedTaskSpend(await w.cost()).micros, "admission counts the hold").toBe(worst);
    // The task merges: no further review meter call will ever come for it.
    await store.put({ item: { ...(await store.get(taskKey(TASK_ID)))!, workflow: { stage: "MERGED" }, closedAt: new Date(START).toISOString() } });
    expect(await w.built.sweep(5_000), "the key can still be used: nothing settles yet").toMatchObject({ settled: 0, waiting: 1 });
    w.clock.now += 5 * 60_000;
    expect(await w.built.sweep(5_000)).toMatchObject({ settled: 1, waiting: 0, complete: true });
    const after = await w.cost();
    expect(after.micros, "the gateway's figure for the call").toBe(1_777);
    expect(after.estimateMicros ?? 0, "the hold is taken out").toBe(0);
    expect(admittedTaskSpend(after).micros, "admission counts only what was spent").toBe(1_777);
    expect(await w.built.sweep(5_000), "nothing left: a second pass books nothing more").toMatchObject({ settled: 0, waiting: 0 });
    expect((await w.cost()).micros).toBe(1_777);
  });

  it("the task's spend read (the lost-run settler's hook) settles the task's held calls too; another task's and another company's rows are never touched", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["hang"], charges: charges([{ micros: 640, status: "final" }]) });
    await expect(w.call()).rejects.toThrow();
    const kept = (await store.query({ pk: heldReviewCallsPk(COMPANY), sk: { op: "beginsWith", prefix: "TASK#" } })).items[0]!;
    const keptId = kept["callId"] as string;
    await store.put({ item: { ...kept, sk: `TASK#t2#CALL#${keptId}`, taskId: "t2" } });
    const other = "org_otherco0000000000a" as OrgId;
    await store.put({ item: { ...kept, pk: heldReviewCallsPk(other), companyId: other } });
    w.clock.now += 5 * 60_000;
    expect(await settleTaskHeldReviewCalls(w.settleDeps, TASK_ID)).toBe(1);
    expect((await w.cost()).micros).toBe(640);
    expect((await store.query({ pk: heldReviewCallsPk(COMPANY), sk: { op: "beginsWith", prefix: "TASK#t2#" } })).items, "another task's row is not this task's").toHaveLength(1);
    expect((await store.query({ pk: heldReviewCallsPk(other), sk: { op: "beginsWith", prefix: "TASK#" } })).items, "another company's partition is never read").toHaveLength(1);
    // A row in this company's partition that names another company is never settled by the sweep.
    await store.put({ item: { ...kept, sk: `TASK#t3#CALL#${keptId}`, taskId: "t3", companyId: other } });
    expect((await sweepHeldReviewCalls(w.settleDeps)).settled).toBe(1);
    expect((await store.query({ pk: heldReviewCallsPk(COMPANY), sk: { op: "beginsWith", prefix: "TASK#t3#" } })).items).toHaveLength(1);
  });
});

describe("TE2 F3: the task's run never holds a review call", () => {
  it("every review call's key is bound to a run of its own, so the task run's gateway total (what the run-level settle books, less the worker's reports) has no review receipt to count again", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["answer", "answer", "hang"], charges: charges([{ micros: 10, status: "final" }]) });
    await w.call("code_review"); await w.call("security_review"); await expect(w.call("code_review")).rejects.toThrow();
    expect(new Set(w.sent.map((sent) => sent.op)).size, "three calls, three runs").toBe(3);
    expect(w.sent.map((sent) => sent.op)).not.toContain(OPERATION);
    await settledLater(w);
    expect(w.reads.every((read) => !read.endsWith(OPERATION)), "the task's run is never read for a review").toBe(true);
  });
});

describe("which receipts are the call (callFigure)", () => {
  const call = { sentAt: new Date(START).toISOString(), keyExpiresAt: new Date(START + 120_000).toISOString(), worstMicros: 40_000 };
  const read = (receipts: Receipt[], extra: Partial<RunCharges> = {}): RunCharges => ({ complete: true, actualMicros: 0, final: true, calls: receipts.length, indexedSinceMs: 0, receipts, ...extra });
  const later = START + 120_000 + RECEIPT_CLOCK_SKEW_MS;
  const at = START + 200;
  it("the call's own run, whole: its receipts summed, never above the worst case", () => {
    expect(callFigure(call, read([{ occurredAtMs: at, micros: 7, status: "final" }]), later)).toEqual({ micros: 7, final: true });
    expect(callFigure(call, read([{ occurredAtMs: at, micros: 0, status: "final" }]), later)).toEqual({ micros: 0, final: true });
    expect(callFigure(call, read([{ occurredAtMs: at, micros: 99_000, status: "final" }]), later)).toEqual({ micros: 40_000, final: true });
  });
  it("more than one receipt, or one the gateway still estimates, is an estimate; an open one, a run not complete, an index begun after the send, no receipts or a key still usable is unknown", () => {
    expect(callFigure(call, read([{ occurredAtMs: at, micros: 5, status: "final" }, { occurredAtMs: at, micros: 6, status: "final" }]), later)).toEqual({ micros: 11, final: false });
    expect(callFigure(call, read([{ occurredAtMs: at, micros: 5, status: "estimated" }]), later)).toEqual({ micros: 5, final: false });
    expect(callFigure(call, read([{ occurredAtMs: at, micros: 5, status: "awaiting_usage" }]), later)).toBeUndefined();
    expect(callFigure(call, read([{ occurredAtMs: at, micros: 5, status: "final" }], { complete: false }), later)).toBeUndefined();
    expect(callFigure(call, read([{ occurredAtMs: at, micros: 5, status: "final" }], { indexedSinceMs: START - RECEIPT_CLOCK_SKEW_MS + 1 }), later)).toBeUndefined();
    expect(callFigure(call, read([{ occurredAtMs: at, micros: 5, status: "final" }], { indexedSinceMs: START - RECEIPT_CLOCK_SKEW_MS }), later)).toEqual({ micros: 5, final: true });
    expect(callFigure(call, read([]), later)).toBeUndefined();
    expect(callFigure(call, read([{ occurredAtMs: at, micros: 5, status: "final" }]), later - 1)).toBeUndefined();
    const older: RunCharges = { complete: true, actualMicros: 0, final: true, calls: 0, indexedSinceMs: 0 };
    expect(callFigure(call, older, later), "an older reader with no receipts: unknown").toBeUndefined();
  });
  it("names the entries by the call", () => {
    expect(tierReviewEstimateEntryId("c1")).toBe("tier-review:estimate:c1");
    expect(tierReviewSettledEntryId("c1")).toBe("tier-review:settled:c1");
  });
});

describe("TE3 M1: a held call that would wait forever ends, bounded, audited and once", () => {
  const heldOf = async (store: MemoryDocumentStore): Promise<HeldReviewCall> => readHeldReviewCall((await store.query({ pk: heldReviewCallsPk(COMPANY), sk: { op: "beginsWith", prefix: "TASK#" } })).items[0]!, COMPANY)!;
  const heldRows = async (store: MemoryDocumentStore) => (await store.query({ pk: heldReviewCallsPk(COMPANY), sk: { op: "beginsWith", prefix: "TASK#" } })).items;
  /** The gateway's signed "run unknown": every hold of a call begun after a day before START is in its run index. */
  const UNKNOWN = { allHeldSinceMs: START - 86_400_000 };
  const released = (w: ReturnType<typeof world>) => w.lines.filter((line) => line["event"] === "tier_review.estimate_released");

  it("class A: the gateway never held the call (its signed \"run unknown\"): released at $0 only once 2 h have passed since the key expired, nothing booked, one audit line, the row gone", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["hang"], charges: async () => UNKNOWN });
    await expect(w.call()).rejects.toThrow();
    const call = await heldOf(store);
    const expires = Date.parse(call.keyExpiresAt);
    for (const at of [expires + RECEIPT_CLOCK_SKEW_MS, expires + 60 * 60_000, expires + HELD_GIVE_UP_MS - 1]) {
      w.clock.now = at;
      expect(await w.meterAsk()).toBe(true);
      expect((await estimateEntry(w))?.["estimatePending"], `still held ${at - expires} ms after the key expired`).toBe(true);
    }
    expect(released(w)).toEqual([]);
    w.clock.now = expires + HELD_GIVE_UP_MS;
    expect(await w.meterAsk()).toBe(true);
    const after = await w.cost();
    expect(after.micros, "nothing booked").toBe(0);
    expect(after.estimateMicros ?? 0, "the hold is given back").toBe(0);
    expect(await estimateEntry(w)).toMatchObject({ estimatePending: false, estimateResolution: "no_gateway_record" });
    expect((await w.entries()).some((entry) => idOf(entry).startsWith("tier-review:settled:")), "$0: no settlement entry").toBe(false);
    expect(await heldRows(store)).toEqual([]);
    expect(released(w)).toEqual([expect.objectContaining({ event: "tier_review.estimate_released", taskId: TASK_ID, callId: call.callId, reason: "no_gateway_record", bookedMicros: 0, worstMicros: call.worstMicros, keyExpiresAt: call.keyExpiresAt })]);
  });

  it("class A needs the proof: a plain 404 (an older gateway, a load balancer), a failed read, or a call sent before every hold was in the index waits forever, never $0", async () => {
    for (const answer of [async () => "not_served" as const, async () => undefined, async () => ({ allHeldSinceMs: START - RECEIPT_CLOCK_SKEW_MS })]) {
      const store = new MemoryDocumentStore(); await seed(store);
      const w = world({ store, replies: ["hang"], charges: answer });
      await expect(w.call()).rejects.toThrow();
      w.clock.now = Date.parse((await heldOf(store)).keyExpiresAt) + 30 * 86_400_000;
      await w.meterAsk();
      expect((await w.cost()).estimateMicros).toBeGreaterThan(0);
      expect((await estimateEntry(w))?.["estimatePending"]).toBe(true);
      expect(released(w)).toEqual([]);
    }
  });

  it("the proof is exact: past the give-up time AND sent after every hold was indexed (pure)", () => {
    const call = { sentAt: new Date(START).toISOString(), keyExpiresAt: new Date(START + 120_000).toISOString() };
    const giveUp = START + 120_000 + HELD_GIVE_UP_MS;
    expect(provablyNeverHeld(call, { allHeldSinceMs: START - RECEIPT_CLOCK_SKEW_MS - 1 }, giveUp)).toBe(true);
    expect(provablyNeverHeld(call, { allHeldSinceMs: START - RECEIPT_CLOCK_SKEW_MS }, giveUp)).toBe(false);
    expect(provablyNeverHeld(call, UNKNOWN, giveUp - 1)).toBe(false);
    expect(provablyNeverHeld({ ...call, keyExpiresAt: "never" }, UNKNOWN, giveUp)).toBe(false);
  });

  it("never while the key can be used: the gateway is not even asked, whatever it would say", async () => {
    const store = new MemoryDocumentStore();
    let asked = 0;
    const now = { ms: START };
    const deps = { store, now: () => new Date(now.ms), runCharges: async () => { asked += 1; return UNKNOWN; } };
    const call: HeldReviewCall = { callId: "44444444-4444-4444-8444-444444444444", companyId: COMPANY, taskId: TASK_ID, modelId: MODEL, worstMicros: 40_000, sentAt: new Date(START - 10 * HELD_GIVE_UP_MS).toISOString(), endedAt: new Date(START).toISOString(), keyExpiresAt: new Date(START + 60 * 60_000).toISOString() };
    expect(await settleReviewCall(deps, call)).toEqual({ outcome: "wait", asked: false });
    now.ms = START + 60 * 60_000 + RECEIPT_CLOCK_SKEW_MS - 1;
    expect(await settleReviewCall(deps, call)).toEqual({ outcome: "wait", asked: false });
    expect(asked).toBe(0);
    now.ms += 1;
    expect(await settleReviewCall(deps, call), "asked once the key is gone; still not past the give-up time").toEqual({ outcome: "wait", asked: true });
    expect(asked).toBe(1);
  });

  it("class B: the gateway cannot read the call's run (its own \"run_unreadable\"): after 7 days the worst case is booked as an estimated settlement, once, with one audit line", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["hang"], charges: async () => ({ runUnreadable: true as const }) });
    await expect(w.call()).rejects.toThrow();
    const call = await heldOf(store);
    const expires = Date.parse(call.keyExpiresAt);
    for (const at of [expires + HELD_GIVE_UP_MS, expires + HELD_UNREADABLE_BOOK_MS - 1]) {
      w.clock.now = at;
      await w.meterAsk();
      expect((await w.cost()).micros, "never booked before the 7 days").toBe(0);
      expect((await estimateEntry(w))?.["estimatePending"]).toBe(true);
    }
    w.clock.now = expires + HELD_UNREADABLE_BOOK_MS;
    const restarted = world({ store, charges: async () => ({ runUnreadable: true as const }) });
    restarted.clock.now = w.clock.now;
    await Promise.all([w.meterAsk(), restarted.meterAsk(), sweepHeldReviewCalls(restarted.settleDeps)]);
    await w.meterAsk();
    const after = await w.cost();
    expect(after.micros, "the worst case, booked once").toBe(call.worstMicros);
    expect(after.estimateMicros ?? 0).toBe(0);
    const settled = (await w.entries()).filter((entry) => idOf(entry).startsWith("tier-review:settled:"));
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ entryId: tierReviewSettledEntryId(call.callId), provider: "rovara-tier-review-settle", modelId: "gateway-estimate", micros: call.worstMicros, chargeStatus: "estimated" });
    expect(await estimateEntry(w)).toMatchObject({ estimatePending: false, estimateResolution: "run_unreadable" });
    expect(await store.get({ pk: costPartition(COMPANY, TASK_ID), sk: "TOTAL" }), "marked an estimate on the task's total too: its cost reads as partial, never a final figure").toMatchObject({ provisionalCalls: 1 });
    expect(await heldRows(store)).toEqual([]);
    expect([...released(w), ...released(restarted)], "one audit line across both processes").toEqual([expect.objectContaining({ callId: call.callId, reason: "run_unreadable", bookedMicros: call.worstMicros, worstMicros: call.worstMicros })]);
  });

  it("exactly once for class A too: two processes and the sweep at once release the estimate once, book nothing and write one audit line", async () => {
    const store = new MemoryDocumentStore(); await seed(store);
    const w = world({ store, replies: ["hang"], charges: async () => UNKNOWN });
    await expect(w.call()).rejects.toThrow();
    w.clock.now = Date.parse((await heldOf(store)).keyExpiresAt) + HELD_GIVE_UP_MS;
    const restarted = world({ store, charges: async () => UNKNOWN });
    restarted.clock.now = w.clock.now;
    await Promise.all([w.meterAsk(), restarted.meterAsk(), sweepHeldReviewCalls(w.settleDeps), settleTaskHeldReviewCalls(restarted.settleDeps, TASK_ID)]);
    const total = await store.get({ pk: costPartition(COMPANY, TASK_ID), sk: "TOTAL" });
    expect(total).toMatchObject({ micros: 0, estimateMicros: 0, estimateEntries: 0 });
    expect([...released(w), ...released(restarted)]).toHaveLength(1);
  });
});

describe("TE3 M2: the sweep reaches every held call, however many wait forever", () => {
  /** A company with `waiting` held calls that wait forever (a plain 404) sorting before one that settles, every store read and gateway read taking 100 ms of the pass. */
  async function crowded(waiting: number) {
    const store = new MemoryDocumentStore();
    const clock = { now: START };
    const call = (taskId: string, n: number): HeldReviewCall => ({ callId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, companyId: COMPANY, taskId, modelId: MODEL, worstMicros: 40_000, sentAt: new Date(START - 2 * 3_600_000).toISOString(), endedAt: new Date(START - 2 * 3_600_000).toISOString(), keyExpiresAt: new Date(START - 3_600_000).toISOString() });
    for (let n = 0; n < waiting; n += 1) await keepHeldReviewCall(store, call(`a${String(n).padStart(4, "0")}`, n));
    const good = call("zz", 999_999);
    await keepHeldReviewCall(store, good);
    const get = store.get.bind(store);
    store.get = async (key: Parameters<typeof get>[0]) => { clock.now += 100; return await get(key); };
    const reads = new Map<string, number>();
    const runCharges: GatewayRunReader = async (_companyId, _taskId, operationId) => {
      clock.now += 100; reads.set(operationId, (reads.get(operationId) ?? 0) + 1);
      return operationId === good.callId ? record([{ micros: 321, status: "final" }], { indexedSinceMs: START - 86_400_000 }) : "not_served";
    };
    const lines: Array<Record<string, unknown>> = [];
    const deps = { store, runCharges, now: () => new Date(clock.now), companyId: COMPANY, log: (entry: Record<string, unknown>) => { lines.push(entry); } };
    return { store, clock, deps, good, reads, lines };
  }

  it("500 calls waiting forever ahead of one that settles: the cursor moves on each pass, so the settleable call is reached and settled; the pass is always held to its time", async () => {
    const c = await crowded(500);
    let passes = 0, settled = 0;
    const cursors: string[] = [];
    while (settled === 0 && passes < 60) {
      const started = c.clock.now;
      const pass = await sweepHeldReviewCalls(c.deps);
      passes += 1; settled += pass.settled;
      expect(c.clock.now - started, "a pass never runs much past its time").toBeLessThan(HELD_SWEEP_MAX_MS + 1_000);
      const cursor = (await c.store.get({ pk: heldReviewCallsPk(COMPANY), sk: SWEEP_CURSOR_SK }))?.["after"];
      if (typeof cursor === "string") cursors.push(cursor);
      c.clock.now += 60_000;
    }
    expect(settled, `settled after ${passes} passes`).toBe(1);
    expect(passes).toBeGreaterThan(1);
    expect(new Set(cursors).size, "the cursor moved on every pass that stopped short").toBe(cursors.length);
    expect(cursors.slice(0, -1).every((cursor, i) => i === 0 || cursor > cursors[i - 1]!), "and only forward through the partition (the settling pass wrapped round to the top)").toBe(true);
    expect(c.lines).toContainEqual(expect.objectContaining({ event: "tier_review.estimate_settled", callId: c.good.callId, settledMicros: 321 }));
    expect(await c.store.get({ pk: heldReviewCallsPk(COMPANY), sk: heldReviewCallSk("zz", c.good.callId) })).toBeUndefined();
  });

  it("a whole round wraps: after the end of the partition the next pass starts at the top again, and a pass that saw every row says complete and keeps no cursor", async () => {
    const c = await crowded(3);
    const first = await sweepHeldReviewCalls(c.deps);
    expect(first).toMatchObject({ settled: 1, waiting: 3, complete: true });
    expect(await c.store.get({ pk: heldReviewCallsPk(COMPANY), sk: SWEEP_CURSOR_SK })).toBeUndefined();
    // A cursor kept mid-way: the pass goes from it to the end, then from the top up to it, each row once.
    await c.store.put({ item: { pk: heldReviewCallsPk(COMPANY), sk: SWEEP_CURSOR_SK, after: heldReviewCallSk("a0001", "00000000-0000-4000-8000-000000000001") } });
    c.clock.now += 3_600_000;
    c.reads.clear();
    expect(await sweepHeldReviewCalls(c.deps, 60_000)).toMatchObject({ settled: 0, waiting: 3, complete: true });
    expect([...c.reads.values()], "each waiting row read once in the round").toEqual([1, 1, 1]);
  });

  it("backoff: a call the gateway answered \"wait\" is not asked again before its next try (1 minute, doubling, at most 30 minutes); a call whose key can still be used is never asked", async () => {
    expect([1, 2, 3, 4, 5, 6, 50].map((tries) => Date.parse(nextTryAfter(0, tries)))).toEqual([HELD_BACKOFF_BASE_MS, 2 * HELD_BACKOFF_BASE_MS, 4 * HELD_BACKOFF_BASE_MS, 8 * HELD_BACKOFF_BASE_MS, 16 * HELD_BACKOFF_BASE_MS, HELD_BACKOFF_MAX_MS, HELD_BACKOFF_MAX_MS]);
    const c = await crowded(1);
    const waiting = "00000000-0000-4000-8000-000000000000";
    const row = async () => readHeldReviewCall((await c.store.get({ pk: heldReviewCallsPk(COMPANY), sk: heldReviewCallSk("a0000", waiting) }))!, COMPANY)!;
    await sweepHeldReviewCalls(c.deps);
    const t0 = c.clock.now;
    expect(c.reads.get(waiting)).toBe(1);
    expect(await row()).toMatchObject({ tries: 1 });
    const next = Date.parse((await row()).nextTryAt!);
    expect(next - t0).toBeLessThanOrEqual(HELD_BACKOFF_BASE_MS);
    expect(next - t0).toBeGreaterThan(HELD_BACKOFF_BASE_MS - 2_000);
    c.clock.now = next - 1_000;
    await sweepHeldReviewCalls(c.deps);
    expect(await settleTaskHeldReviewCalls(c.deps, "a0000")).toBe(0);
    expect(c.reads.get(waiting), "not asked before its next try, by the sweep or the spend read").toBe(1);
    c.clock.now = next;
    await sweepHeldReviewCalls(c.deps);
    expect(c.reads.get(waiting)).toBe(2);
    expect(await row(), "the wait doubles").toMatchObject({ tries: 2 });
    // A fresh call whose key can still be used: held, never read.
    const fresh: HeldReviewCall = { callId: "55555555-5555-4555-8555-555555555555", companyId: COMPANY, taskId: "b1", modelId: MODEL, worstMicros: 40_000, sentAt: new Date(c.clock.now).toISOString(), endedAt: new Date(c.clock.now).toISOString(), keyExpiresAt: new Date(c.clock.now + 120_000).toISOString() };
    await keepHeldReviewCall(c.store, fresh);
    await sweepHeldReviewCalls(c.deps);
    expect(c.reads.get(fresh.callId)).toBeUndefined();
    expect(await c.store.get({ pk: costPartition(COMPANY, "b1"), sk: `ENTRY#${tierReviewEstimateEntryId(fresh.callId)}` }), "but its worst case is held").toMatchObject({ estimatePending: true });
  });
});

describe("TE3 L2: the spend read's settle of held calls is short and always runs", () => {
  const expired = (n: number): HeldReviewCall => ({ callId: `66666666-6666-4666-8666-${String(n).padStart(12, "0")}`, companyId: COMPANY, taskId: TASK_ID, modelId: MODEL, worstMicros: 40_000, sentAt: new Date(START - 7_200_000).toISOString(), endedAt: new Date(START - 7_200_000).toISOString(), keyExpiresAt: new Date(START - 3_600_000).toISOString() });

  it("a gateway that never answers holds the spend read for no more than its time limit; the call stays held", async () => {
    const store = new MemoryDocumentStore();
    for (const n of [1, 2, 3]) { await keepHeldReviewCall(store, expired(n)); await holdReviewCall(store, expired(n)); }
    const deps = { store, runCharges: (() => new Promise<never>(() => undefined)) as GatewayRunReader, now: () => new Date(START), companyId: COMPANY };
    const began = performance.now();
    expect(await settleTaskHeldReviewCalls(deps, TASK_ID, 80)).toBe(0);
    expect(performance.now() - began).toBeLessThan(1_000);
    expect((await store.get({ pk: costPartition(COMPANY, TASK_ID), sk: "TOTAL" }))?.["estimateMicros"]).toBe(120_000);
  });

  it("a store that never answers holds it no longer either (the whole settle has the limit, not only each gateway read)", async () => {
    const store = new MemoryDocumentStore();
    store.query = () => new Promise<never>(() => undefined);
    const deps = { store, runCharges: (async () => "not_served" as const) as GatewayRunReader, now: () => new Date(START), companyId: COMPANY };
    const began = performance.now();
    expect(await settleTaskHeldReviewCalls(deps, TASK_ID, 80)).toBe(0);
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  it("the sweep holds each gateway read to the time its pass has left: a gateway that never answers cannot hang the tier-checks pass", async () => {
    const store = new MemoryDocumentStore();
    await keepHeldReviewCall(store, expired(7));
    const deps = { store, runCharges: (() => new Promise<never>(() => undefined)) as GatewayRunReader, now: () => new Date(START), companyId: COMPANY };
    const began = performance.now();
    expect(await sweepHeldReviewCalls(deps, 80)).toMatchObject({ settled: 0, waiting: 1 });
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  it("the held calls are settled even when the lost-run settler throws, and its fault still reaches the read", async () => {
    const store = new MemoryDocumentStore();
    await keepHeldReviewCall(store, expired(4));
    const deps = { store, runCharges: (async () => record([{ micros: 555, status: "final" }], { indexedSinceMs: START - 86_400_000 })) as GatewayRunReader, now: () => new Date(START), companyId: COMPANY };
    await expect(settleSpendRead(deps, TASK_ID, async () => { throw new Error("lost-run settler down"); })).rejects.toThrow("lost-run settler down");
    expect((await store.get({ pk: costPartition(COMPANY, TASK_ID), sk: "TOTAL" }))).toMatchObject({ micros: 555, estimateMicros: 0 });
    let order = "";
    await settleSpendRead(deps, TASK_ID, async () => { order += "settler;"; });
    expect(order).toBe("settler;");
  });
});
