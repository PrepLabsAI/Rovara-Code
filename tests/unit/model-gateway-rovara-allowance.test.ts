// AI-ALLOWANCE 1214: a new company's ONE-TIME Rovara AI allowance, enforced where every AI call is admitted (the gateway), so no surface can go around it.
//   - the meter's lifetime `allowance` row: present only when the caps carry `rovaraAllowance`, never reset by a new month, refused at its own cap BEFORE anything is held or sent, and a race at the
//     boundary cannot overspend: holds are reserved in one conditional transaction, so parallel calls together never commit past the cap (only one call's own overrun can pass it);
//   - a combined meter (the answers and learning routes) draws down the AGENT meter's one row, so the routes share one allowance;
//   - admission (`allowanceCaps`): only a call Rovara bills to the company carries the cap; an own-key call and an operator-exempt company never do; no record means no allowance (every existing company);
//     a record that does not read, or a failed read, refuses the call;
//   - the refusal's words reach the task as the `rovara_allowance` stop, whose typed stop links to where a company AI key is connected.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { beforeAll, describe, expect, it } from "vitest";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoMeter } from "../../packages/model-gateway/src/dynamo-meter.js";
import { InMemoryMeter, type Meter, type MeterScope } from "../../packages/model-gateway/src/meter.js";
import { allowanceCaps } from "../../packages/model-gateway/src/server.js";
import { allowanceOfItem, CompanyRovaraAllowance, DEFAULT_ALLOWANCE_FALLBACK, fallbackAllowance, readAllowanceFallback } from "../../packages/model-gateway/src/company-caps.js";
import { ROVARA_AI_ALLOWANCE_USED_MESSAGE as GATEWAY_WORDS } from "../../packages/model-gateway/src/rovara-ai-stop.js";
import { validCaps } from "../../packages/model-gateway/src/caps.js";
import { GATEWAY_COMPANY_ROVARA_AI_ALLOWANCE } from "../../packages/model-gateway/src/deploy.js";
import { ANSWER_WORDS, LessonsPauseCodeSchema, SLACK_MODEL_WORDS, lessonsPauseLine, modelRefusalFor, ROVARA_AI_ALLOWANCE_USED_MESSAGE, ROVARA_AI_ALLOWANCE_STOP_WORDS, ROVARA_ALLOWANCE_REASON, WorkflowSnapshotSchema, blockWorkflow, budgetExhaustedWords, createWorkflowSnapshot, readStop, stopFixLinkOf, stopOf, stopWords, workflowStopOf, type WorkflowSnapshot } from "@agentx/contracts";
import { projectTaskViewCore, stateOf, type StandingFacts } from "../../packages/broker/src/core/task-view/index.js";
import { budgetScopeOfProxyBody, ModelBudgetExhaustedError } from "../../packages/model-runtime/src/budget.js";
import { pauseScopeOf } from "../../packages/broker/src/lessons/pause.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";

const AGENT = { meter: "gw-meter", ledger: "gw-ledger", markers: "gw-markers" };
const OTHER = { meter: "gw-o-meter", ledger: "gw-o-ledger", markers: "gw-o-markers" };
const credentials = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real", sessionToken: "test-session" });
const T0 = Date.UTC(2026, 0, 1);
const A = `org_${"a".repeat(20)}`;
const B = `org_${"b".repeat(20)}`;
const scope = (cid = A, tid = "task_1", pid = "web"): MeterScope => ({ iss: "https://install.example/v1/auth", cid, pid, tid });
const ROOMY = 1_000_000_000;
const caps = (rovaraAllowance?: number) => ({ task: ROOMY, projectMonth: ROOMY, companyMonth: ROOMY, combinedCompanyMonth: ROOMY, ...(rovaraAllowance === undefined ? {} : { rovaraAllowance }) });
const allowanceRow = async (meter: Meter, cid = A) => (await meter.read(scope(cid), { allowance: true })).find((r) => r.item === "allowance");

const meters: Array<[string, () => { make: (clock?: () => number) => Meter }]> = [
  ["InMemoryMeter", () => ({ make: (clock = () => T0) => new InMemoryMeter(clock) })],
  ["DynamoMeter", () => { const wire = new WireDynamo([...Object.values(AGENT), "gw-prices"]); const db = new Dynamo({ region: "us-west-2", credentials, transport: wire.transport }); return { make: (clock = () => T0) => new DynamoMeter({ db, tables: AGENT, now: clock }) }; }],
];

for (const [name, build] of meters) {
  describe(`${name}: the one-time Rovara AI allowance row`, () => {
    it("is held only when the caps carry the allowance, and counts what each such call settles at", async () => {
      const meter = build().make();
      const plain = await meter.reserve({ scope: scope(), caps: caps(), estimateMicros: 10 });
      expect(plain.ok).toBe(true);
      expect(await allowanceRow(meter)).toMatchObject({ committed: 0, spentMicros: 0 });
      const held = await meter.reserve({ scope: scope(), caps: caps(50_000_000), estimateMicros: 4_000_000 });
      expect(held.ok).toBe(true); if (!held.ok) return;
      expect(await allowanceRow(meter)).toMatchObject({ reservedMicros: 4_000_000, committed: 4_000_000 });
      await meter.settle(held.reservation, 2_500_000);
      expect(await allowanceRow(meter)).toMatchObject({ spentMicros: 2_500_000, committed: 2_500_000, reservedMicros: 0 });
      // The ordinary read is unchanged.
      expect((await meter.read(scope())).map((r) => r.item)).not.toContain("allowance");
    });

    it("refuses at its own cap before anything is held, naming the allowance row; the company's other rows are untouched", async () => {
      const meter = build().make();
      const first = await meter.reserve({ scope: scope(), caps: caps(50), estimateMicros: 45 });
      expect(first.ok).toBe(true); if (!first.ok) return;
      await meter.settle(first.reservation, 45);
      const refused = await meter.reserve({ scope: scope(A, "task_2"), caps: caps(50), estimateMicros: 10 });
      expect(refused).toMatchObject({ ok: false, reason: "cap", item: "allowance", held: false, limit: { item: "allowance", spentMicros: 45, capMicros: 50 } });
      expect((await meter.read(scope())).find((r) => r.item === "company")).toMatchObject({ committed: 45 });
      // The same company's call on its OWN key carries no allowance and goes on.
      expect((await meter.reserve({ scope: scope(A, "task_2"), caps: caps(), estimateMicros: 10 })).ok).toBe(true);
    });

    it("is a one-time total: a new month does not reset it", async () => {
      let clock = T0;
      const meter = build().make(() => clock);
      const held = await meter.reserve({ scope: scope(), caps: caps(50), estimateMicros: 50 });
      expect(held.ok).toBe(true); if (!held.ok) return;
      await meter.settle(held.reservation, 50);
      clock = Date.UTC(2026, 1, 3);
      expect(await meter.reserve({ scope: scope(A, "task_2"), caps: caps(50), estimateMicros: 1 })).toMatchObject({ ok: false, item: "allowance" });
      // The company's month row did reset.
      expect((await meter.read(scope())).find((r) => r.item === "company")).toMatchObject({ committed: 0 });
    });

    it("a race at the boundary cannot overspend: of many parallel calls only those that fit together are held", async () => {
      const meter = build().make();
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => meter.reserve({ scope: scope(A, `task_${String(i)}`), caps: caps(50), estimateMicros: 10 })));
      const held = results.filter((r) => r.ok);
      expect(held.length).toBeLessThanOrEqual(5);
      expect(held.length).toBeGreaterThan(0);
      expect((await allowanceRow(meter))!.committed).toBeLessThanOrEqual(50);
      for (const r of results) if (r.ok) await meter.settle(r.reservation, 10);
      expect((await allowanceRow(meter))!.spentMicros).toBeLessThanOrEqual(50);
    });

    it("only one call's own overrun can pass the cap, and then the row stops every next call", async () => {
      const meter = build().make();
      const held = await meter.reserve({ scope: scope(), caps: caps(50), estimateMicros: 40 });
      expect(held.ok).toBe(true); if (!held.ok) return;
      await meter.settle(held.reservation, 60);
      expect(await meter.reserve({ scope: scope(A, "task_2"), caps: caps(50), estimateMicros: 1 })).toMatchObject({ ok: false, item: "allowance" });
      // The row is one-time (never reset by a month), so it never latches: an operator's raise above what was spent frees it, and a raise below it does not.
      expect(await meter.reserve({ scope: scope(A, "task_2"), caps: caps(60), estimateMicros: 1 })).toMatchObject({ ok: false, item: "allowance" });
      expect((await meter.reserve({ scope: scope(A, "task_2"), caps: caps(100), estimateMicros: 30 })).ok).toBe(true);
    });

    it("is per company, and an operator's raise frees it for the next call", async () => {
      const meter = build().make();
      const full = await meter.reserve({ scope: scope(A), caps: caps(30), estimateMicros: 30 });
      expect(full.ok).toBe(true); if (!full.ok) return;
      await meter.settle(full.reservation, 30);
      expect(await meter.reserve({ scope: scope(A, "task_2"), caps: caps(30), estimateMicros: 1 })).toMatchObject({ ok: false, item: "allowance" });
      expect((await meter.reserve({ scope: scope(B), caps: caps(30), estimateMicros: 30 })).ok).toBe(true);
      expect((await meter.reserve({ scope: scope(A, "task_2"), caps: caps(100), estimateMicros: 30 })).ok).toBe(true);
    });
  });
}

describe("a combined meter (answers, learning) draws down the AGENT meter's one allowance row", () => {
  it("in memory", async () => {
    const agent = new InMemoryMeter(() => T0);
    const learning = new InMemoryMeter(() => T0, undefined, undefined, { combineCompanyWith: agent });
    const first = await learning.reserve({ scope: scope(), caps: caps(50), estimateMicros: 30 });
    expect(first.ok).toBe(true); if (!first.ok) return;
    await learning.settle(first.reservation, 30);
    expect(await allowanceRow(agent)).toMatchObject({ spentMicros: 30 });
    expect(await agent.reserve({ scope: scope(A, "task_2"), caps: caps(50), estimateMicros: 30 })).toMatchObject({ ok: false, item: "allowance" });
  });

  it("in DynamoDB, the row is the agent table's", async () => {
    const wire = new WireDynamo([...Object.values(AGENT), ...Object.values(OTHER), "gw-prices"], { namespaceTables: true });
    const db = new Dynamo({ region: "us-west-2", credentials, transport: wire.transport });
    const agent = new DynamoMeter({ db, tables: AGENT, now: () => T0 });
    const learning = new DynamoMeter({ db, tables: OTHER, now: () => T0, combinedCompany: { meter: AGENT.meter, markers: AGENT.markers } });
    const first = await learning.reserve({ scope: scope(), caps: caps(50), estimateMicros: 30 });
    expect(first.ok).toBe(true); if (!first.ok) return;
    await learning.settle(first.reservation, 30);
    expect(await allowanceRow(agent)).toMatchObject({ spentMicros: 30, committed: 30 });
    expect(await agent.reserve({ scope: scope(A, "task_2"), caps: caps(50), estimateMicros: 30 })).toMatchObject({ ok: false, item: "allowance" });
  });
});

describe("admission: which calls carry the allowance", () => {
  const reader = (answer: number | null | undefined | Error) => ({ allowanceFor: async () => { if (answer instanceof Error) throw answer; return answer; } });
  const base = { task: 10, projectMonth: 10, companyMonth: 10 };
  const rovara = { source: "rovara_ai" as const, charge: "customer" as const, model: "claude-x" };
  const signal = new AbortController().signal;

  it("public admission requires the exact one-time grant and never accepts an exemption", async () => {
    const cid = "org_plg1aaaaaaaaaaaaaaaa";
    for (const amount of [undefined, null, 49_999_999, 50_000_001]) {
      expect(validCaps(await allowanceCaps(reader(amount), base, rovara, cid, signal))).toBe(false);
    }
    expect(validCaps(await allowanceCaps(undefined, base, rovara, cid, signal))).toBe(false);
    expect(validCaps(await allowanceCaps(reader(50_000_000), base, { ...rovara, charge: "exempt" }, cid, signal))).toBe(false);
    expect(await allowanceCaps(reader(50_000_000), base, rovara, cid, signal)).toEqual({ ...base, rovaraAllowance: 50_000_000 });
  });
  it("a call Rovara bills to the company carries the company's allowance", async () => {
    expect(await allowanceCaps(reader(50_000_000), base, rovara, A, signal)).toEqual({ ...base, rovaraAllowance: 50_000_000 });
  });
  it("a company with no allowance record (every company made before it) is unaffected", async () => {
    expect(await allowanceCaps(reader(undefined), base, rovara, A, signal)).toEqual(base);
  });
  it("an own-key call and an operator-exempt company's call never carry it, and no caps source can put it there", async () => {
    expect(await allowanceCaps(reader(1), { ...base, rovaraAllowance: 1 }, undefined, A, signal)).toEqual(base);
    expect(await allowanceCaps(reader(1), base, { ...rovara, charge: "exempt" }, A, signal)).toEqual(base);
    expect(await allowanceCaps(undefined, { ...base, rovaraAllowance: 1 }, rovara, A, signal)).toEqual(base);
  });
  it("a record that does not read, or a failed read, refuses the call (fail closed)", async () => {
    expect(validCaps(await allowanceCaps(reader(null), base, rovara, A, signal))).toBe(false);
    expect(validCaps(await allowanceCaps(reader(new Error("read failed")), base, rovara, A, signal))).toBe(false);
  });
  it("the caps with an allowance are valid caps", () => {
    expect(validCaps({ ...base, rovaraAllowance: 0 })).toBe(true);
    expect(validCaps({ ...base, rovaraAllowance: -1 })).toBe(false);
  });
});

describe("the stored allowance item (Cloud's Companies table)", () => {
  const item = (fields: Record<string, unknown>) => ({ pk: `COMPANY#${A}`, sk: "ROVARA_AI_ALLOWANCE", companyId: A, allowanceUsdMicros: 50_000_000, version: 1, updatedAt: "2026-12-14T00:00:00.000Z", updatedBy: "x", ...fields });
  it("reads as micro-dollars, none, or does-not-read", () => {
    expect(allowanceOfItem(undefined, A)).toBeUndefined();
    expect(allowanceOfItem(item({}), A)).toBe(50_000_000);
    expect(allowanceOfItem(item({ companyId: B }), A)).toBeNull();
    expect(allowanceOfItem(item({ allowanceUsdMicros: "50" }), A)).toBeNull();
    expect(allowanceOfItem(item({ allowanceUsdMicros: 2_000_000_000_000 }), A)).toBeNull();
    expect(allowanceOfItem(item({ version: 0 }), A)).toBeNull();
  });
  it("is read strongly consistent, by this company's key", async () => {
    const seen: unknown[] = [];
    const db = { get: async (table: string, key: unknown, options: unknown) => { seen.push({ table, key, options }); return item({}); } } as unknown as Dynamo;
    expect(await new CompanyRovaraAllowance(db, "companies").allowanceFor(A)).toBe(50_000_000);
    expect(seen).toEqual([{ table: "companies", key: { pk: `COMPANY#${A}`, sk: GATEWAY_COMPANY_ROVARA_AI_ALLOWANCE.sortKey }, options: { consistent: true } }]);
    expect(await new CompanyRovaraAllowance(db, "companies").allowanceFor("not-a-company")).toBeNull();
  });
});

describe("fail closed: a company with NO allowance item set up at or after the cutoff is held to the install's default", () => {
  // Cloud's settings item for a company, as Cloud writes it: `createdAt` is its first save (at creation, or the first lazy save), kept by every later save; an item saved before that change has none.
  const settings = (fields: Record<string, unknown> = {}) => ({ pk: `COMPANY#${A}`, sk: "SETTINGS", companyId: A, settings: { budgets: {} }, version: 1, updatedAt: "2026-12-15T10:00:00.000Z", updatedBy: "x", ...fields });
  const table = (items: Record<string, Record<string, unknown> | undefined>) => {
    const reads: unknown[] = [];
    const db = { get: async (_t: string, key: { sk: string }, options: unknown) => { reads.push({ sk: key.sk, options }); return items[key.sk]; } } as unknown as Dynamo;
    return { db, reads };
  };
  const held = async (items: Record<string, Record<string, unknown> | undefined>) => new CompanyRovaraAllowance(table(items).db, "companies").allowanceFor(A);

  it("public and code cohorts never inherit an allowance from a settings timestamp", async () => {
    for (const cid of ["org_plg1aaaaaaaaaaaaaaaa", "org_inv1aaaaaaaaaaaaaaaa"]) {
      const { db, reads } = table({ SETTINGS: settings({ companyId: cid, createdAt: "2026-12-24T10:00:00.000Z" }) });
      expect(await new CompanyRovaraAllowance(db, "companies").allowanceFor(cid)).toBeNull();
      expect(reads).toHaveLength(1);
    }
  });

  it("Code's create answer lost, then retried as \"already\" (no item; the first lazy save stamped the settings): held to $50, the same as a company that has its item", async () => {
    expect(await held({ SETTINGS: settings({ createdAt: "2026-12-15T10:00:05.000Z", updatedBy: "system:default-limit-backfill" }) })).toBe(50_000_000);
  });

  it("the allowance save failed twice and was swallowed (no item; the creation's settings save stamped it): held to $50", async () => {
    expect(await held({ SETTINGS: settings({ createdAt: "2026-12-15T10:00:00.000Z" }) })).toBe(50_000_000);
  });

  it("both failure shapes are then refused at $50 by the meter: admission adds the row, a call past it is refused naming the allowance", async () => {
    const reader = new CompanyRovaraAllowance(table({ SETTINGS: settings({ createdAt: "2026-12-15T10:00:00.000Z" }) }).db, "companies");
    const withAllowance = await allowanceCaps(reader, caps(), { source: "rovara_ai", charge: "customer", model: "claude-sonnet-5-5" }, A, new AbortController().signal);
    expect(withAllowance.rovaraAllowance).toBe(50_000_000);
    const meter = new InMemoryMeter(() => T0);
    const first = await meter.reserve({ scope: scope(), caps: withAllowance, estimateMicros: 50_000_000 });
    expect(first.ok).toBe(true); if (!first.ok) return;
    await meter.settle(first.reservation, 50_000_000);
    expect(await meter.reserve({ scope: scope(A, "task_2"), caps: withAllowance, estimateMicros: 1 })).toMatchObject({ ok: false, item: "allowance" });
  });

  it("a company set up before the cutoff (no set-up time, or one before it) keeps no allowance; its own item always wins; the install's default `off` holds none", async () => {
    expect(await held({ SETTINGS: settings() })).toBeUndefined();
    expect(await held({ SETTINGS: settings({ createdAt: "2026-12-13T23:59:59.999Z" }) })).toBeUndefined();
    expect(await held({ ROVARA_AI_ALLOWANCE: { companyId: A, allowanceUsdMicros: 200_000_000, version: 2 }, SETTINGS: settings({ createdAt: "2026-12-15T10:00:00.000Z" }) })).toBe(200_000_000);
    expect(fallbackAllowance(settings({ createdAt: "2026-12-15T10:00:00.000Z" }), A, { ...DEFAULT_ALLOWANCE_FALLBACK, amountMicros: undefined })).toBeUndefined();
    expect(fallbackAllowance(settings({ createdAt: "2026-12-20T00:00:00.000Z" }), A, readAllowanceFallback("2026-12-21T00:00:00.000Z", "75"))).toBeUndefined();
    expect(fallbackAllowance(settings({ createdAt: "2026-12-21T00:00:00.000Z" }), A, readAllowanceFallback("2026-12-21T00:00:00.000Z", "75"))).toBe(75_000_000);
  });

  it("a set-up time that does not read, or settings that are missing or another company's, refuse the call (503)", async () => {
    expect(await held({ SETTINGS: settings({ createdAt: "yesterday" }) })).toBeNull();
    expect(await held({ SETTINGS: settings({ createdAt: 1_765_000_000_000 }) })).toBeNull();
    expect(await held({})).toBeNull();
    expect(await held({ SETTINGS: settings({ companyId: B, createdAt: "2026-12-15T10:00:00.000Z" }) })).toBeNull();
    expect(validCaps(await allowanceCaps(new CompanyRovaraAllowance(table({ SETTINGS: settings({ createdAt: "garbage" }) }).db, "companies"), caps(), { source: "rovara_ai", charge: "customer", model: "m" }, A, new AbortController().signal))).toBe(false);
  });

  it("reads both items strongly consistent; the install's rule refuses settings that do not read", async () => {
    const t = table({ SETTINGS: settings({ createdAt: "2026-12-15T10:00:00.000Z" }) });
    await new CompanyRovaraAllowance(t.db, "companies").allowanceFor(A);
    expect(t.reads).toEqual([{ sk: "ROVARA_AI_ALLOWANCE", options: { consistent: true } }, { sk: "SETTINGS", options: { consistent: true } }]);
    expect(readAllowanceFallback(undefined, undefined)).toEqual({ sinceMs: Date.parse("2026-12-14T00:00:00.000Z"), amountMicros: 50_000_000 });
    expect(readAllowanceFallback(undefined, "off")).toMatchObject({ amountMicros: undefined });
    for (const [since, usd] of [["2026-12-14", undefined], ["soon", undefined], [undefined, "50.5"], [undefined, "2000000"], [undefined, "-1"]] as const) expect(() => readAllowanceFallback(since, usd)).toThrow();
  });
});

describe("Ask, Slack and lessons say the allowance words, never the monthly limit", () => {
  it("each surface has its own allowance sentence, and lessons count it for the whole company", () => {
    expect(modelRefusalFor("allowance_used")).toBe("allowanceUsed");
    expect(SLACK_MODEL_WORDS.allowanceUsed).toContain("Rovara AI allowance");
    expect(ANSWER_WORDS.allowanceUsed).toContain("Rovara AI allowance used");
    expect(LessonsPauseCodeSchema.parse("allowance_used")).toBe("allowance_used");
    expect(pauseScopeOf("allowance_used")).toBe("company");
    expect(lessonsPauseLine({ code: "allowance_used", scope: "company" })).toBe("Lessons paused: Rovara AI allowance used. Connect your own AI key (for the whole company, every project)");
    for (const words of [SLACK_MODEL_WORDS.allowanceUsed, ANSWER_WORDS.allowanceUsed]) expect(words).not.toMatch(/month/u);
  });
});

describe("the stop a task pauses with", () => {
  it("the gateway's words and the contracts' are the same sentence", () => {
    expect(GATEWAY_WORDS).toBe(ROVARA_AI_ALLOWANCE_USED_MESSAGE);
  });
  it("a refusal at the allowance row is the rovara_allowance stop, with words that keep the work and name the fix", () => {
    const body = JSON.stringify({ error: { type: "budget_exceeded", message: GATEWAY_WORDS, limit: "allowance" } });
    expect(budgetScopeOfProxyBody(422, body)).toBe("rovara_allowance");
    const error = new ModelBudgetExhaustedError("rovara_allowance");
    expect(error.stop).toEqual({ limit: "rovara_allowance" });
    expect(error.message).toBe(ROVARA_AI_ALLOWANCE_STOP_WORDS);
    expect(stopWords({ limit: "rovara_allowance" })).toBe(ROVARA_AI_ALLOWANCE_STOP_WORDS);
    expect(budgetExhaustedWords("rovara_allowance")).toMatch(/Rovara AI allowance.*work so far is kept.*own AI key/u);
    expect(readStop({ limit: "rovara_allowance" })).toEqual({ limit: "rovara_allowance" });
  });
  it("its typed stop is a company admin's, with a link to connect the company's own AI", () => {
    const typed = stopOf("AI_NOT_SET_UP", { reason: ROVARA_ALLOWANCE_REASON });
    expect(typed.fixer).toBe("admin");
    expect(typed.cause).toMatch(/Rovara AI allowance/u);
    expect(stopFixLinkOf("AI_NOT_SET_UP", {}, { reason: ROVARA_ALLOWANCE_REASON })).toEqual({ label: "Connect your own AI", href: "/app/admin/ai-spending" });
    // The other AI_NOT_SET_UP states keep their link words.
    expect(stopFixLinkOf("AI_NOT_SET_UP", {})).toEqual({ label: "Open AI and spending", href: "/app/admin/ai-spending" });
  });
});

describe("the task page of a task paused at the used-up allowance", () => {
  const NOW = "2026-12-14T12:00:00.000Z";
  const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
  const offerOf = (id: string) => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 1 } }) as never;
  const blocked = (): WorkflowSnapshot => {
    const running = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "IMPLEMENT", state: "RUNNING" });
    return blockWorkflow(running, stopWords({ limit: "rovara_allowance" }), NOW, { stop: { limit: "rovara_allowance" } });
  };
  const view = (readerIsAdmin: boolean, readerIsOwner: boolean) => {
    const facts = { workflow: blocked(), closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false } as unknown as StandingFacts;
    return projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [offerOf("step.retry")], readerIsAdmin, readerIsOwner, incidentSeed: TASK });
  };

  it("keeps the work (the step is blocked, not failed) and says the allowance is used up", () => {
    const workflow = blocked();
    expect(workflow.state).toBe("BLOCKED");
    expect(workflowStopOf(workflow)).toEqual({ limit: "rovara_allowance" });
    const stop = view(true, true).stop!;
    expect(stop).toMatchObject({ code: "AI_NOT_SET_UP", params: { reason: ROVARA_ALLOWANCE_REASON }, fixer: "admin" });
    expect(stop.cause).toMatch(/used its Rovara AI allowance/u);
  });

  it("a company admin gets the link to connect the company's own AI, and Continue beside it", () => {
    const core = view(true, true);
    expect(core.stop!.action).toMatchObject({ label: "Connect your own AI", href: "/app/admin/ai-spending", allowed: true });
    expect(core.secondary?.some((offer) => offer.id === "step.retry" && offer.label === "Continue")).toBe(true);
  });

  it("a reader who is not an admin is told to ask one, and is never offered the link", () => {
    const stop = view(false, true).stop!;
    expect(stop.action.href).toBeUndefined();
    expect(stop.action.allowed).toBe(false);
  });
});
