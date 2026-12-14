// LIMIT-001: a task's per-task limit is checked BEFORE a model call, not only after the booking of one. The limit was checked after each booking, so a limit smaller than one call was always overshot ($0.0228 spent
// against $0.01). Now the spend so far plus the most the NEXT call can cost (the worker governors' own `estimateNextTurnCents`, over the gateway's rates) must fit the limit, or the run is stopped with the limit's
// reason and makes no call. The post-booking check stays as the backstop, and nothing here changes what is charged.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { estimateNextTurnCents, type MeterEntry, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { PROJECT_TASK_CAP_REACHED, TASK_CAP_REACHED, createHostedAdmission, createHostedLedger, runSpendReading, type HostedAdmissionSettings, type ProjectTaskCap } from "../../packages/broker/src/core-host/hosted-modules.js";
import { NEXT_CALL_INPUT_TOKENS, NEXT_CALL_MAX_OUTPUT_TOKENS, nextCallMaxMicros, nextCallReaderOver, type NextCallReader } from "../../packages/broker/src/core-host/next-call-bound.js";
import { RUN_START_ACTION } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { estimateNextTurnCents as workerEstimateNextTurnCents } from "../../packages/worker/src/run-governor.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";
import { FAKE_COMPANY } from "../support/core-host-fakes.js";

const A = COMPANY_A_ID as OrgId;
const NOW = new Date("2026-12-03T10:00:00.000Z");
const SETTINGS: HostedAdmissionSettings = { taskCapMicros: 5_000_000, companyDayCapMicros: 0 };
const exactMeter = {
  async price() { return null; },
  async record(e: MeterEntry) { return { cost: { micros: e.usage.tokens.input, currency: "USD" }, source: "price-table" as const }; },
};
/** The bound of one call in the tests: 21 cents (what a $3 / $15 model costs at the default context, see below). */
const ONE_CALL = 210_000;

function setup(options: { projectLimit?: number; nextCall?: NextCallReader | undefined }) {
  const store = new MemoryDocumentStore();
  const now = () => NOW;
  const ledger = createHostedLedger({ store, metering: exactMeter, now });
  const projectTaskCap: ProjectTaskCap = async () => options.projectLimit;
  const admission = createHostedAdmission({ settings: SETTINGS, store, ledger, now, runStopWired: true, projectTaskCap, ...(options.nextCall === undefined ? {} : { nextCallMicros: options.nextCall }) });
  const book = (taskId: string, micros: number) =>
    ledger.recordUsage({ companyId: A, entryId: randomUUID(), at: NOW.toISOString(), taskId, usage: { provider: "anthropic", modelId: "m", tokens: { input: micros, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  const task = async () => {
    const taskId = randomUUID();
    await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: A, project: "web" } });
    return taskId;
  };
  const runStart = (taskId: string) => admission.admit({ companyId: A, idempotencyKey: `${RUN_START_ACTION}:${randomUUID()}`, action: RUN_START_ACTION, projectName: "web", subject: { type: "task", id: taskId } });
  const reading = (taskId: string) => runSpendReading({ store, ledger, settings: SETTINGS, now, projectTaskCap, ...(options.nextCall === undefined ? {} : { nextCallMicros: options.nextCall }) }, A, taskId);
  return { store, book, task, runStart, reading };
}

describe("the bound of the next call", () => {
  // $3 in, $15 out per million, cache write $3.75: the dearest input rate is the write rate, as the worker governor prices a turn.
  const rates = { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite: 3_750_000 };

  it("is the worker governor's own estimate (the whole context at the dearest input rate, the full output cap at the output rate), in micro-dollars", () => {
    const cents = estimateNextTurnCents({ inputTokens: NEXT_CALL_INPUT_TOKENS, maxOutputTokens: NEXT_CALL_MAX_OUTPUT_TOKENS, inputPerMTok: 3.75, outputPerMTok: 15 });
    expect(cents).toBe(21);
    expect(nextCallMaxMicros(rates)).toBe(ONE_CALL);
    // The worker's name for the function is the same function, not a copy that can drift.
    expect(workerEstimateNextTurnCents).toBe(estimateNextTurnCents);
    expect(nextCallMaxMicros(rates, 100_000, 8_192)).toBe(estimateNextTurnCents({ inputTokens: 100_000, maxOutputTokens: 8_192, inputPerMTok: 3.75, outputPerMTok: 15 }) * 10_000);
  });

  it("uses the long-context band's rates for a call above it, and the base rates below it", () => {
    const banded = { ...rates, longContext: [{ aboveInputTokens: 200_000, rates: { input: 6_000_000, output: 22_500_000, cacheRead: 600_000, cacheWrite: 7_500_000 } }] };
    expect(nextCallMaxMicros(banded, 100_000)).toBe(nextCallMaxMicros(rates, 100_000));
    expect(nextCallMaxMicros(banded, 250_000)).toBe(estimateNextTurnCents({ inputTokens: 250_000, maxOutputTokens: 8_192, inputPerMTok: 7.5, outputPerMTok: 22.5 }) * 10_000);
  });

  it("is undefined for a rate that is not a number, never a guess", () => {
    expect(nextCallMaxMicros({ ...rates, output: Number.NaN })).toBeUndefined();
    expect(nextCallMaxMicros({ ...rates, output: -1 })).toBeUndefined();
  });
});

describe("a run is stopped before a call that could pass the task's limit", () => {
  it("a limit smaller than one call makes no call: the run is refused at its start, with the limit's own words and nothing spent", async () => {
    const w = setup({ projectLimit: 10_000, nextCall: async () => ONE_CALL });
    const taskId = await w.task();
    const refused = await w.runStart(taskId);
    expect(refused).toMatchObject({ allowed: false, code: "project_task_cap", figures: { spentMicros: 0, limitMicros: 10_000, nextMicros: ONE_CALL } });
    expect((refused as { message: string }).message).toContain(PROJECT_TASK_CAP_REACHED.slice(0, 40));
    expect((refused as { message: string }).message).toContain("(under $0.01 spent of $0.01)");
  });

  it("the stop after a booking names the limit before the next call: $0.0078 booked of $0.01 with a call that can cost more stops, with the real figures", async () => {
    const w = setup({ projectLimit: 10_000, nextCall: async () => ONE_CALL });
    const taskId = await w.task();
    await w.book(taskId, 7_798);
    // TODAY-SPEED 1214: the stop came from the estimate, before the next call, so it carries that estimate (the words say "before starting", never "reached").
    expect(await w.reading(taskId)).toEqual({ state: "project_task_cap", figures: { spentMicros: 7_798, limitMicros: 10_000, nextMicros: ONE_CALL } });
  });

  it("the comparison is spent plus the next call against the limit: exactly the limit still runs, one micro over stops", async () => {
    const taskId = (w: ReturnType<typeof setup>) => w.task();
    for (const [spent, next, stops] of [[400_000, 600_000, false], [400_000, 600_001, true], [0, 1_000_000, false], [0, 1_000_001, true], [999_999, 1, false], [999_999, 2, true]] as const) {
      const w = setup({ projectLimit: 1_000_000, nextCall: async () => next });
      const id = await taskId(w);
      if (spent > 0) await w.book(id, spent);
      expect((await w.reading(id)).state, `spent ${spent} + next ${next}`).toBe(stops ? "project_task_cap" : "within");
    }
  });

  it("the install's own task cap stops the same way, in its own words", async () => {
    const w = setup({ nextCall: async () => ONE_CALL });
    const store = new MemoryDocumentStore();
    const now = () => NOW;
    const ledger = createHostedLedger({ store, metering: exactMeter, now });
    const admission = createHostedAdmission({ settings: { taskCapMicros: 100_000, companyDayCapMicros: 0 }, store, ledger, now, runStopWired: true, nextCallMicros: async () => ONE_CALL });
    const taskId = randomUUID();
    await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: A, project: "web" } });
    const refused = await admission.admit({ companyId: A, idempotencyKey: `${RUN_START_ACTION}:x`, action: RUN_START_ACTION, subject: { type: "task", id: taskId } });
    expect(refused).toMatchObject({ allowed: false, code: "task_cap", figures: { spentMicros: 0, limitMicros: 100_000 } });
    expect((refused as { message: string }).message).toContain(TASK_CAP_REACHED.slice(0, 30));
    void w;
  });

  it("a limit with room for the call runs: the check does not stop a task that fits", async () => {
    const w = setup({ projectLimit: 5_000_000, nextCall: async () => ONE_CALL });
    const taskId = await w.task();
    await w.book(taskId, 1_000_000);
    expect(await w.runStart(taskId)).toEqual({ allowed: true });
    expect(await w.reading(taskId)).toEqual({ state: "within", taskFigures: { spentMicros: 1_000_000, limitMicros: 5_000_000 } });
  });
});

describe("the post-booking check is still the backstop", () => {
  it("with no bound reader wired at all (an install without the gateway), a task at or past its limit is stopped by its booked spend, and one under it runs", async () => {
    const w = setup({ projectLimit: 10_000 });
    const over = await w.task();
    await w.book(over, 22_765);
    // The booked spend is already past the limit: $0.0228 against $0.01 is the case that was overshot, now only reached when no bound could be read.
    expect(await w.reading(over)).toEqual({ state: "project_task_cap", figures: { spentMicros: 22_765, limitMicros: 10_000 } });
    const under = await w.task();
    await w.book(under, 7_798);
    expect((await w.reading(under)).state).toBe("within");
    expect(await w.runStart(under)).toEqual({ allowed: true });
  });

  it("a bound that cannot be had (the reader says nothing, or fails) fails closed: the run stops as unknown spend, it is never admitted on a guess; a task past its limit still stops with its real spend", async () => {
    for (const nextCall of [async () => undefined, async (): Promise<number | undefined> => { throw new Error("rates unreadable"); }]) {
      const w = setup({ projectLimit: 10_000, nextCall });
      const over = await w.task();
      await w.book(over, 22_765);
      expect(await w.reading(over)).toEqual({ state: "project_task_cap", figures: { spentMicros: 22_765, limitMicros: 10_000 } });
      const under = await w.task();
      await w.book(under, 7_798);
      expect(await w.reading(under)).toEqual({ state: "spend_unknown" });
      expect(await w.runStart(under)).toMatchObject({ allowed: false, code: "spend_unknown" });
    }
  });

  it("a task whose project cannot be told, with a bound reader wired, is unknown spend too", async () => {
    const w = setup({ projectLimit: 1_000_000, nextCall: async () => ONE_CALL });
    const taskId = randomUUID();
    await w.store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: A } });
    expect(await w.reading(taskId)).toEqual({ state: "spend_unknown" });
  });

  it("with a bound too, a task already past its limit is stopped by the backstop with its real spend", async () => {
    const w = setup({ projectLimit: 10_000, nextCall: async () => 1 });
    const taskId = await w.task();
    await w.book(taskId, 22_765);
    expect(await w.reading(taskId)).toEqual({ state: "project_task_cap", figures: { spentMicros: 22_765, limitMicros: 10_000 } });
  });
});

describe("the bound is read for the task's own project", () => {
  it("asks for the project the run is in (the request's, else the task record's), never a stand-in name", async () => {
    const asked: string[] = [];
    const w = setup({ projectLimit: 1_000_000, nextCall: async (_company, project) => { asked.push(project); return ONE_CALL; } });
    const taskId = await w.task();
    await w.reading(taskId); // no project named on the call: the task record's own ("web")
    await w.runStart(taskId); // the request names "web"
    expect(asked).toEqual(["web", "web"]);
    expect(asked).not.toContain("next-call");
  });
  it("remembers a bound per project: a second project is read afresh", async () => {
    let reads = 0;
    const counted = async () => { reads += 1; return { model: { provider: "bedrock", modelId: "m" }, source: { kind: "company_key" as const, id: "k", name: "Company AI", provider: "bedrock", connectionRevision: "1" }, ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-03T09:00:00.000Z" }, expiresAt: "2026-12-03T10:05:00.000Z", rates: { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite: 3_750_000 } }; };
    const reader = nextCallReaderOver({ store: new MemoryDocumentStore(), now: () => NOW, rateQuote: counted, defaultRoute: async () => ({ alias: "claude-sonnet-4-6", api: "anthropic-messages" as const, catalog: "anthropic" }) })!;
    await reader(FAKE_COMPANY, "web");
    const after = reads;
    await reader(FAKE_COMPANY, "web");
    expect(reads).toBe(after);
    await reader(FAKE_COMPANY, "api");
    expect(reads).toBeGreaterThan(after);
  });
});

describe("the reader over the gateway's rate quotes", () => {
  const quote = (scale: number) => async () => ({
    model: { provider: "bedrock", modelId: "served-model" }, source: { kind: "company_key" as const, id: "company-key", name: "Company AI", provider: "bedrock", connectionRevision: "1" },
    ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-03T09:00:00.000Z" }, expiresAt: "2026-12-03T10:05:00.000Z",
    rates: { input: 3_000_000 * scale, output: 15_000_000 * scale, cacheRead: 300_000 * scale, cacheWrite: 3_750_000 * scale },
  });
  const route = async () => ({ alias: "claude-sonnet-4-6", api: "anthropic-messages" as const, catalog: "anthropic" });

  it("reads the call's bound from the company's models' quoted rates, and remembers it for a minute", async () => {
    let reads = 0;
    const counted = async (...args: Parameters<ReturnType<typeof quote>>) => { reads += 1; return quote(1)(...args); };
    const store = new MemoryDocumentStore();
    let clock = NOW.getTime();
    const reader = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: counted, defaultRoute: route })!;
    expect(await reader(FAKE_COMPANY, "web")).toBe(ONE_CALL);
    const readsAfterFirst = reads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    expect(await reader(FAKE_COMPANY, "web")).toBe(ONE_CALL);
    expect(reads).toBe(readsAfterFirst);
    clock += 61_000;
    expect(await reader(FAKE_COMPANY, "web")).toBe(ONE_CALL);
    expect(reads).toBeGreaterThan(readsAfterFirst);
  });

  it("is the dearer model's bound, and undefined where nothing is quoted (the check then does not run)", async () => {
    const store = new MemoryDocumentStore();
    const dearer = nextCallReaderOver({ store, now: () => NOW, rateQuote: quote(5), defaultRoute: route })!;
    expect(await dearer(FAKE_COMPANY, "web")).toBeGreaterThan(ONE_CALL * 4);
    const none = nextCallReaderOver({ store, now: () => NOW, rateQuote: async () => ({ state: "not_priced" as const }), defaultRoute: route })!;
    expect(await none(FAKE_COMPANY, "web")).toBeUndefined();
    expect(nextCallReaderOver({ store, now: () => NOW, rateQuote: undefined, defaultRoute: route })).toBeUndefined();
  });
});
