// Pricing review PR 13 (owner decision 3, 2026-12-02): the hidden $25-a-day install cap is gone for customers. By default (`companyDayCapMicros` 0) nothing about the company's day refuses or holds anything: parallel
// starts are all admitted, a run is not stopped for the day, a day row that cannot be read does not block a start, and no start quote lists a daily limit. Only the monthly company limit (the gateway) and the per-task cap apply.
// A staff-only emergency stop (the same install setting, set to a dollar amount) still stops work when an operator turns it on; its words, holds and refusals are unchanged.
import { describe, expect, it } from "vitest";
import type { AdmissionRequest, MeterEntry, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { companyDayKey } from "../../packages/broker/src/core/cost/ledger.js";
import { createHostedAdmission, createHostedLedger, EMERGENCY_STOP_WORDS, installStopped, readHostedAdmissionSettings, runSpendState, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { RUN_START_ACTION } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { hostedAutofixDayBudgetHasRoom } from "../../packages/broker/src/core-host/autofix-day-budget.js";
import { hostedPreviewContext } from "../../packages/broker/src/core-host/start-estimates.js";

const ORG = "org_staging0000000000001" as OrgId;
const NOW = new Date("2026-11-15T10:00:00.000Z");
const OFF: HostedAdmissionSettings = { taskCapMicros: 5_000_000, companyDayCapMicros: 0 };
const STOP: HostedAdmissionSettings = { taskCapMicros: 5_000_000, companyDayCapMicros: 25_000_000 };
const STOPPED: HostedAdmissionSettings = { taskCapMicros: 5_000_000, companyDayCapMicros: 0, emergencyStop: true };
const meter = { async price() { return null; }, async record(e: MeterEntry) { return { cost: { micros: e.usage.tokens.input, currency: "USD" }, source: "price-table" as const }; } };
const taskId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function setup(settings: HostedAdmissionSettings) {
  const store = new MemoryDocumentStore();
  const now = () => NOW;
  const ledger = createHostedLedger({ store, metering: meter, now });
  return { store, ledger, now, admission: createHostedAdmission({ settings, store, ledger, now, runStopWired: true }) };
}
const start = (n: number): AdmissionRequest => ({ companyId: ORG, idempotencyKey: `task.start:${taskId(n)}:1`, action: "task.start", subject: { type: "task", id: taskId(n) }, taskStart: { workflow: true, path: "FULL", pathFrom: "request" } });
async function startTask(w: ReturnType<typeof setup>, n: number) {
  const staged = await w.admission.stage(start(n));
  if (!staged.decision.allowed) return { allowed: false as const, code: staged.decision.code };
  const committed = await w.store.transact([...staged.items, { kind: "put", item: { pk: `TASK#${taskId(n)}`, sk: "META" }, condition: { op: "notExists", path: ["pk"] } }]);
  return { allowed: committed.applied, code: undefined };
}

describe("no daily limit for a customer (emergency stop off, the default)", () => {
  it("the old stored day-cap value is read by nothing: an install holding 25 (or any value) has no daily limit; the stop is its own explicit setting", () => {
    // The task ceiling now defaults to $50 (a safety net, pricing PR 12); only the day limit is asserted off here.
    const off = { settings: { taskCapMicros: 50_000_000, companyDayCapMicros: 0 } };
    expect(readHostedAdmissionSettings({})).toEqual(off);
    expect(readHostedAdmissionSettings({ ROVARA_CORE_COMPANY_DAY_CAP_USD: "25" })).toEqual(off);
    expect(readHostedAdmissionSettings({ ROVARA_CORE_COMPANY_DAY_CAP_USD: "garbage" })).toEqual(off);
    expect(readHostedAdmissionSettings({ ROVARA_CORE_EMERGENCY_STOP: "off" })).toEqual(off);
    expect(readHostedAdmissionSettings({ ROVARA_CORE_EMERGENCY_STOP: "on" })).toEqual({ settings: { taskCapMicros: 50_000_000, companyDayCapMicros: 0, emergencyStop: true } });
    expect(readHostedAdmissionSettings({ ROVARA_CORE_EMERGENCY_STOP: "yes" })).toHaveProperty("problem");
    expect([installStopped(OFF), installStopped(STOPPED)]).toEqual([false, true]);
  });

  it("ten parallel Full starts are all admitted (the old $25 cap refused the sixth after five waiting plans)", async () => {
    const off = setup(OFF);
    const results = await Promise.all(Array.from({ length: 10 }, (_unused, index) => startTask(off, index + 1)));
    expect(results.every((result) => result.allowed)).toBe(true);
    // The same ten against the old default cap: the day fills at the fifth, and the sixth is refused with the day's words.
    const old = setup({ ...OFF, companyDayCapMicros: 25_000_000 });
    const refused = [] as Array<string | undefined>;
    for (let index = 1; index <= 10; index += 1) refused.push((await startTask(old, index)).code);
    expect(refused.slice(0, 5).every((code) => code === undefined)).toBe(true);
    expect(refused.slice(5).every((code) => code === "company_day_cap")).toBe(true);
  });

  it("a day row that cannot be read (usage with no dollar figure) does not block a start or a run", async () => {
    const off = setup(OFF);
    await off.store.put({ item: { ...companyDayKey(ORG, "2026-11-15"), entityType: "COST_DAY", companyId: ORG, day: "2026-11-15", usdMicros: 0, entries: 1, uncountedEntries: 3, loadMicros: 0 } });
    expect(await startTask(off, 1)).toMatchObject({ allowed: true });
    expect(await runSpendState({ store: off.store, ledger: off.ledger, settings: OFF, now: off.now }, ORG, taskId(1))).toBe("within");
    const stop = setup(STOP);
    await stop.store.put({ item: { ...companyDayKey(ORG, "2026-11-15"), entityType: "COST_DAY", companyId: ORG, day: "2026-11-15", usdMicros: 0, entries: 1, uncountedEntries: 3, loadMicros: 0 } });
    expect(await startTask(stop, 1)).toMatchObject({ allowed: false, code: "spend_unknown" });
  });

  it("a company already past $25 booked today still starts and runs; the per-task cap still stops a task", async () => {
    const off = setup(OFF);
    for (let index = 1; index <= 8; index += 1) await off.ledger.recordUsage({ companyId: ORG, entryId: `e${index}`, at: NOW.toISOString(), taskId: taskId(100 + index), usage: { provider: "anthropic", modelId: "m", tokens: { input: 4_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } } });
    expect(await startTask(off, 1)).toMatchObject({ allowed: true });
    expect(await runSpendState({ store: off.store, ledger: off.ledger, settings: OFF, now: off.now }, ORG, taskId(101))).toBe("within");
    await off.ledger.recordUsage({ companyId: ORG, entryId: "over", at: NOW.toISOString(), taskId: taskId(1), usage: { provider: "anthropic", modelId: "m", tokens: { input: 5_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } } });
    expect(await runSpendState({ store: off.store, ledger: off.ledger, settings: OFF, now: off.now }, ORG, taskId(1))).toBe("task_cap");
  });

  it("automatic fixing is not held back by the day, and a start quote lists no daily limit", async () => {
    const off = setup(OFF);
    await off.store.put({ item: { ...taskKey(taskId(1)), companyId: ORG, taskId: taskId(1) } });
    const room = hostedAutofixDayBudgetHasRoom({ store: off.store, companyId: ORG, settings: OFF, now: off.now });
    expect(await room({ companyId: ORG, taskId: taskId(1), project: "p" } as never, 3)).toBe(true);
    const context = await hostedPreviewContext({ store: off.store, companyId: ORG, project: "p", now: off.now, settings: OFF, defaultRoute: async () => undefined });
    expect(context.limits.map((limit) => limit.scope)).toEqual(["engine_task"]);
    expect(context.initialHoldCeilingMicros).toBe(5_000_000);
    const on = await hostedPreviewContext({ store: off.store, companyId: ORG, project: "p", now: off.now, settings: STOP, defaultRoute: async () => undefined });
    expect(on.limits.map((limit) => limit.scope)).toEqual(["engine_day", "engine_task"]);
  });
});

describe("the staff emergency stop (CoreCompanyEmergencyStop on)", () => {
  it("refuses every new start and model call with its own words, stops a run in flight and leaves automatic fixing no room; off, none of that", async () => {
    const stopped = setup(STOPPED);
    expect((await stopped.admission.stage(start(1))).decision).toMatchObject({ allowed: false, code: "install_paused", message: EMERGENCY_STOP_WORDS, stop: { limit: "install_paused" } });
    expect(await stopped.admission.admit({ companyId: ORG, idempotencyKey: "k", action: "model.call", estimate: { cost: { micros: 1_000, currency: "USD" } } })).toMatchObject({ allowed: false, code: "install_paused", message: EMERGENCY_STOP_WORDS, stop: { limit: "install_paused" } });
    expect(await runSpendState({ store: stopped.store, ledger: stopped.ledger, settings: STOPPED, now: stopped.now }, ORG, taskId(1))).toBe("install_paused");
    await stopped.store.put({ item: { ...taskKey(taskId(1)), companyId: ORG, taskId: taskId(1) } });
    expect(await hostedAutofixDayBudgetHasRoom({ store: stopped.store, companyId: ORG, settings: STOPPED, now: stopped.now })({ companyId: ORG, taskId: taskId(1), project: "p" } as never, 3)).toBe(false);
    // The run-start gate says the same plain words, never "reached today's spending limit".
    expect(await stopped.admission.admit({ companyId: ORG, idempotencyKey: "r", action: RUN_START_ACTION, subject: { type: "task", id: taskId(1) } })).toMatchObject({ allowed: false, code: "install_paused", message: EMERGENCY_STOP_WORDS, stop: { limit: "install_paused" } });
    expect(EMERGENCY_STOP_WORDS).not.toMatch(/limit|tomorrow/iu);
    const normal = setup(OFF);
    expect(await startTask(normal, 1)).toMatchObject({ allowed: true });
  });
});
