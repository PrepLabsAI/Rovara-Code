// B3 (Batch B, one typed stop reason end to end): every stop reason kind, from every source, renders the same words and action on every surface, from ONE table (typed-stop-words.ts `STOP_REASON_ROWS`) and ONE words function
// (stop-reason.ts `stopReasonWords`). Three kinds of test: the exhaustive table (EVERY kind x EVERY surface), the property (no stop reaches a surface as a generic failure unless it is a Rovara-side stop with an incident ref), and fault
// injection at each source (the worker's refused model call, the control plane's key-mint refusal, the hosted admission, the broker's own end of a run).
import { describe, expect, it } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import {
  AI_PAUSED_WORDS, GATEWAY_STOPS, SOURCE_STOP_ASK_ADMIN, OPEN_SPENDING_LIMITS_LABEL, ROVARA_AI_PAUSED_MESSAGE, RUN_PRICE_ROSE_SIGNAL, STOP_LIMITS, STOP_PAUSE_KINDS, STOP_REASON_ROWS, WorkflowSnapshotSchema, blockWorkflow, createWorkflowSnapshot, errorBody,
  isWaitReason, readStop, stopFixLinkOf, stopOfWorkflow, stopReasonScopeOf, stopReasonWords, stopWords, typedStopOfReason, type Stop, type StopLimit, type TypedStop, type WorkflowSnapshot,
} from "../../packages/contracts/src/index.js";
import { createConfiguredModelRuntime, GATEWAY_5XX_RETRY } from "../../packages/model-runtime/src/index.js";
import { modelNotAllowedFromMarker } from "../../packages/model-runtime/src/budget.js";
import { RUN_PRICE_REFUSED_SIGNAL, modelCallStopOf } from "../../packages/model-runtime/src/provider-failure.js";
import { failedTurn } from "../../packages/worker/src/session-events.js";
import { refuseModelAccess } from "../../packages/worker/src/cx-c/model-access-response.js";
import type { ModelBudgetExhaustedError } from "../../packages/model-runtime/src/budget.js";
import { workflowMessage } from "../../packages/broker/src/developer/workflow-messages.js";
import { taskPageStage } from "../../packages/broker/src/aws/developer-tasks.js";
import { ticketStopOf, ticketStopText } from "../../packages/broker/src/core/ticket-updates/stop-notice.js";
import { stopNoticeText } from "../../packages/broker/src/core/notifier/ack.js";
import { admissionRefusal, admissionStopOf } from "../../packages/broker/src/core/task-flow/admission.js";
import { legacyStopOfWords } from "../../packages/broker/src/core/task-flow/step-stops.js";
import { createHostedAdmission, createHostedLedger, readHostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { projectTaskViewCore, standingFactsOf, stateOf } from "../../packages/broker/src/core/task-view/index.js";
import type { WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";

GATEWAY_5XX_RETRY.delaysMs = [0, 0];

const GENERIC = "Something failed on Rovara's side";
const PLATFORM_KINDS: readonly StopLimit[] = ["spend_unknown", "spend_read_failed"];
const at = "2026-12-16T03:00:00.000Z";
const KINDS = [...STOP_LIMITS] as StopLimit[];
const NON_WAIT = KINDS.filter((kind) => !isWaitReason({ limit: kind }));

/** A planning step blocked at `stop`, exactly as the broker writes it (its words, and the reason beside them). */
function blockedAt(stop: Stop): WorkflowSnapshot {
  const running = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: at }), state: "RUNNING" });
  return blockWorkflow(running, stopWords(stop), at, { stop });
}

describe("the reason table: every kind has a row, words, a scope and a typed stop (or is the planned gate)", () => {
  it.each(KINDS)("%s", (kind) => {
    const words = stopReasonWords(kind);
    expect(words.length).toBeGreaterThan(10);
    expect(STOP_REASON_ROWS[kind]).toBeDefined();
    expect(stopReasonScopeOf(kind)).toMatch(/^(task|project|company|member|install|source|run)$/u);
    const typed = typedStopOfReason({ limit: kind });
    if (isWaitReason({ limit: kind })) { expect(typed).toBeUndefined(); return; }
    expect(typed).toBeDefined();
    expect(typed!.cause.length).toBeGreaterThan(10);
    expect(typed!.short?.length ?? 0).toBeGreaterThan(3);
    expect(typed!.action.label.length).toBeGreaterThan(0);
    // Rovara-side stops are the money reads that fail closed, and only those.
    expect(typed!.code === "PLATFORM_ERROR").toBe(PLATFORM_KINDS.includes(kind));
  });

  it("the paused-AI sentence is the model-sources one (two constants, one sentence)", () => {
    expect(AI_PAUSED_WORDS).toBe(ROVARA_AI_PAUSED_MESSAGE);
  });

  it.each([...STOP_PAUSE_KINDS])("the pause %s is no spending limit: its words and its stop never say one, and never link to Spending limits", (kind) => {
    const typed = typedStopOfReason({ limit: kind })!;
    for (const text of [stopReasonWords(kind), typed.cause, typed.short ?? ""]) expect(text, kind).not.toMatch(/spending limit|Spending limits|monthly AI spending/iu);
    expect(stopFixLinkOf(typed.code, { project: "payments" }, typed.params)?.label).not.toBe(OPEN_SPENDING_LIMITS_LABEL);
  });

  it("the emergency stop is its own kind: Rovara paused AI work, the person tries again, no admin and no link", () => {
    const typed = typedStopOfReason({ limit: "install_paused" })!;
    expect(typed).toMatchObject({ code: "AI_NOT_SET_UP", params: { reason: "maintenance" }, fixer: "rovara", action: { id: "step.retry", allowed: true } });
    expect(typed.cause).toBe(stopReasonWords("install_paused"));
    expect(stopFixLinkOf(typed.code, { project: "payments" }, typed.params)).toBeUndefined();
  });

  it("the gateway's fixed stops render exactly the typed stop the model-call monitor gives them (the stop is unchanged, only where it is read from)", () => {
    const pairs: Array<[StopLimit, TypedStop]> = [
      ["limit_not_set", modelCallStopOf({ class: "request-rejected", signal: GATEWAY_STOPS.company_limit_not_set.signal, status: 403 })],
      ["ai_not_confirmed", modelCallStopOf({ class: "request-rejected", signal: GATEWAY_STOPS.rovara_ai_not_confirmed.signal, status: 403 })],
      ["price_changed", modelCallStopOf({ class: "request-rejected", signal: RUN_PRICE_REFUSED_SIGNAL, status: 409 })],
      ["price_rose", modelCallStopOf({ class: "request-rejected", signal: RUN_PRICE_ROSE_SIGNAL, status: 409 })],
    ];
    for (const [kind, monitor] of pairs) expect(typedStopOfReason({ limit: kind }), kind).toEqual(monitor);
  });
});

describe("EVERY stop kind x EVERY surface: the same words and the same action, from the one table", () => {
  it.each(KINDS)("%s", (kind) => {
    const stop = readStop({ limit: kind })!;
    const workflow = blockedAt(stop);
    const typed = typedStopOfReason(stop);
    // The one read every surface makes.
    expect(stopOfWorkflow(workflow)).toEqual(typed);
    const slack = workflowMessage({ taskId: "t-1", workflow, taskPageUrl: "https://app.rovara.dev/app/tasks/t-1" })!.text;
    const ticket = ticketStopText(ticketStopOf(workflow)!, "https://app.rovara.dev/app/tasks/t-1");
    const page = taskPageStage(workflow, false, true);
    const surfaces = { slack, ticket, page: `${page.status} ${page.nextStep}` };
    for (const [surface, text] of Object.entries(surfaces)) expect(text, `${kind} on ${surface}`).not.toContain(GENERIC);
    if (typed === undefined) {
      // The task's own limit: the "Keep going?" decision's words, on every surface that words it.
      expect(ticket).toContain(stopReasonWords(kind).replace(/\s+/gu, " "));
      return;
    }
    const notice = stopNoticeText(typed, { format: "plain" });
    expect(notice).toContain(typed.cause);
    // The same cause on Slack, the ticket and the Slack task page: none re-derives it.
    expect(slack, `${kind} on slack`).toContain(typed.cause.slice(0, 40));
    expect(ticket, `${kind} on ticket`).toContain(typed.cause.slice(0, 40));
    expect(page.status, `${kind} on the task page stage`).toContain(typed.cause);
    for (const [surface, text] of Object.entries(surfaces)) expect(text, `${kind} on ${surface}`).not.toMatch(/I couldn't finish|Coding stopped before it finished/u);
  });
});

describe("property: no stop reaches a surface as a generic failure unless it is a Rovara-side stop with an incident ref", () => {
  // A seeded generator (no randomness between runs): kinds, near-kinds, junk strings and junk shapes, as a worker, a record or a newer Code could send them.
  function* values(count: number): Generator<unknown> {
    let seed = 1215;
    const next = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed; };
    const junk = ["", "ORG", "org ", "spend", "company-day", "__proto__", "constructor", "toString", "x".repeat(40), "install_paused\n"];
    for (let i = 0; i < count; i += 1) {
      const pick = next() % 5;
      if (pick === 0) yield { limit: KINDS[next() % KINDS.length] };
      else if (pick === 1) yield { limit: junk[next() % junk.length] };
      else if (pick === 2) yield { limit: KINDS[next() % KINDS.length], overMicros: next() % 10_000_000, spentMicros: next() % 5_000_000, limitMicros: next() % 5_000_000 };
      else if (pick === 3) yield [null, 7, "org", [], {}, { limit: 3 }][next() % 6];
      else yield { limit: String.fromCharCode(97 + (next() % 26)).repeat(1 + (next() % 12)) };
    }
  }
  it("holds for 2,000 generated stops", () => {
    for (const value of values(2_000)) {
      const stop = readStop(value);
      if (stop === undefined) continue;
      const typed = typedStopOfReason(stop, { incidentRef: "INC-B3" });
      if (typed === undefined) { expect(isWaitReason(stop)).toBe(true); continue; }
      expect(typed.cause, JSON.stringify(value)).not.toContain(GENERIC);
      if (typed.code === "PLATFORM_ERROR") {
        expect(PLATFORM_KINDS).toContain(stop.limit);
        expect(typed.incidentRef).toBe("INC-B3");
        expect(typed.cause).toContain("INC-B3");
      }
      // A kind this release does not know is the generic BUDGET stop, never a Rovara error.
      if (!KINDS.includes(String((value as { limit?: unknown }).limit) as StopLimit)) expect(typed).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: "budget" } });
    }
  });
});

// ---- fault injection at each source

const MODEL = "claude-sonnet-5";
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
async function gatewayRefused(reply: () => Response) {
  const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: MODEL }, { fetch: (async () => reply()) as unknown as typeof fetch, proxy: { baseUrl: "https://gateway.example", apiKey: "one-task-token", route: { alias: MODEL, api: "anthropic-messages" as const, catalog: MODEL } } });
  return runtime.completeSimple(runtime.getModel("rovara-route", MODEL)!, context);
}

describe("fault injection: the worker's refused model call carries its typed stop to the run's end", () => {
  it.each([
    ["the run price authorization", () => Response.json({ error: { type: "run_price_authorization_required", message: "x" } }, { status: 409 }), "price_changed"],
    ["no monthly AI limit", () => Response.json({ error: { type: "company_limit_not_set", message: "x" } }, { status: 403 }), "limit_not_set"],
    ["Rovara AI not confirmed", () => Response.json({ error: { type: "rovara_ai_not_confirmed", message: "x" } }, { status: 403 }), "ai_not_confirmed"],
  ])("%s", async (_name, reply, kind) => {
    const message = await gatewayRefused(reply);
    const error = failedTurn(message, { note: undefined }) as Error & { stop?: unknown };
    expect(readStop(error.stop)).toEqual({ limit: kind });
    expect(error.message).toBe(`MODEL_NOT_ALLOWED: ${stopReasonWords(kind)}`);
  });

  it("every fixed refusal model-runtime writes reads back as its own kind, and no other text does", () => {
    for (const kind of ["ai_paused", "price_rose", "price_changed", "limit_not_set", "ai_not_confirmed"] as const) expect(modelNotAllowedFromMarker(stopReasonWords(kind))?.stop, kind).toEqual({ limit: kind });
    expect(modelNotAllowedFromMarker("Model not allowed: ask an admin")?.stop).toBeUndefined();
  });
});

describe("fault injection: the control plane's key-mint refusal is read from its typed stop", () => {
  const refusal = (code: string, message: string, stop?: unknown) => Response.json({ error: { code, message, ...(stop === undefined ? {} : { stop }) } }, { status: 402 });
  it("a typed stop decides, whatever the words", async () => {
    const day = await refuseModelAccess(refusal("ORG_BUDGET_EXCEEDED", "words that name no day", { limit: "company_day" }), undefined).catch((error: unknown) => error);
    expect((day as ModelBudgetExhaustedError).scope).toBe("company_day");
    const task = await refuseModelAccess(refusal("BUDGET_EXCEEDED", "anything", { limit: "task" }), undefined).catch((error: unknown) => error);
    expect((task as ModelBudgetExhaustedError).scope).toBe("task");
  });
  it("a kind that is no budget, or a malformed stop, is not read as one: the code decides", async () => {
    for (const stop of [{ limit: "install_paused" }, { limit: 3 }, "company_day", null]) {
      const error = await refuseModelAccess(refusal("ORG_BUDGET_EXCEEDED", "This company has used its monthly AI budget.", stop), undefined).catch((caught: unknown) => caught);
      expect((error as ModelBudgetExhaustedError).scope, JSON.stringify(stop)).toBe("org");
    }
  });
});

describe("fault injection: the hosted admission names its stop as data, on the wire too", () => {
  it("the emergency stop is install_paused: a 503 with its typed stop, never a money refusal", async () => {
    const store = new MemoryDocumentStore();
    const now = () => new Date(at);
    const settings = readHostedAdmissionSettings({ ROVARA_CORE_EMERGENCY_STOP: "on" });
    if (!("settings" in settings)) throw new Error("settings");
    const ledger = createHostedLedger({ store, metering: { async price() { return null; }, async record() { return { cost: { micros: 0, currency: "USD" }, source: "price-table" as const }; } }, now });
    const admission = createHostedAdmission({ settings: settings.settings, store, ledger, now, runStopWired: true });
    const decision = await admission.admit({ companyId: "org_aaaaaaaaaaaaaaaaaaaa", idempotencyKey: "k", action: "model.call", estimate: { cost: { micros: 1_000, currency: "USD" } } });
    expect(decision).toMatchObject({ allowed: false, code: "install_paused", stop: { limit: "install_paused" } });
    if (decision.allowed) throw new Error("allowed");
    const error = admissionRefusal(decision);
    expect(error.code).toBe("RUNTIME_UNAVAILABLE");
    expect(admissionStopOf(error)).toEqual({ limit: "install_paused" });
    expect(errorBody(error).error).toMatchObject({ code: "RUNTIME_UNAVAILABLE", stop: { limit: "install_paused" } });
    expect(typedStopOfReason(admissionStopOf(error))!.cause).not.toMatch(/limit/iu);
  });
});

describe("fault injection: the broker's end of a run is worded from the worker's typed stop, never its words", () => {
  async function runningPlan(h: Harness) {
    await h.registerProject();
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Rename the flag", workflow: true, workflowPath: "FULL" });
    const drain = async () => { for (let round = 0; round < 12; round += 1) { if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) return; h.clock.advance(70); } };
    await drain();
    const workspace = (await h.store.get(workspaceKey(h.deps.companyId, started.task.workspaceId))) as unknown as WorkspaceRecord;
    const machineId = workspace.machine!.machineId;
    const prepare = h.machines.delivered(machineId).at(-1)!;
    h.machines.finish(machineId, prepare.operationId);
    await h.flow.recordResult({ workspaceId: workspace.id, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared" } });
    await drain();
    const plan = h.machines.delivered(machineId).at(-1)!;
    return { taskId: started.task.taskId, workspaceId: workspace.id, operationId: plan.operationId, fence: plan.fence };
  }
  const world = () => {
    const logs: Array<Record<string, unknown>> = [];
    const h = createHarness({ machines: { features: ["task.workflowMode", "task.structuredPlans"] }, extra: () => ({ log: (entry: Record<string, unknown>) => { logs.push(entry); } }) });
    return { h, logs };
  };
  const view = async (h: Harness, taskId: string, admin: boolean) => {
    const task = (await readTask(h.deps, taskId))!;
    const facts = await standingFactsOf(h.deps, task);
    return { task, core: projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [], readerIsAdmin: admin, readerIsOwner: true, incidentSeed: taskId, project: "payments" }) };
  };

  it.each(NON_WAIT)("%s: the step is blocked with the kind's own words and typed stop, though the worker's text said something else", async (kind) => {
    const { h } = world();
    const run = await runningPlan(h);
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "FAILED", error: "the worker's text, which nothing reads", stop: { limit: kind } });
    const { task, core } = await view(h, run.taskId, true);
    expect(task.workflow).toMatchObject({ state: "BLOCKED", blockReason: stopWords({ limit: kind }) });
    const typed = typedStopOfReason({ limit: kind })!;
    expect(core.stop, kind).toMatchObject({ code: typed.code, params: typed.params });
    expect(core.stop!.cause).not.toContain(GENERIC);
    if (typed.code === "PLATFORM_ERROR") expect(core.stop!.incidentRef, kind).toMatch(/\S/u);
    // Only an admin is given a link to raise a limit; anyone else sees whom to ask.
    const member = (await view(h, run.taskId, false)).core;
    expect(member.stop!.action.href, kind).toBeUndefined();
    // B3 + B5-HOLDS: a project's paused own AI account is cleared by an owner's or admin's Continue: anyone else is told whom to ask.
    if (kind === "customer_source") expect(member.stop!.action).toMatchObject({ allowed: false, whyNot: SOURCE_STOP_ASK_ADMIN });
  });

  it("an end with no typed stop (a worker of the release before) is read by its exact words only, and each such read is logged", async () => {
    const { h, logs } = world();
    const run = await runningPlan(h);
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "FAILED", error: `MODEL_NOT_ALLOWED: ${stopReasonWords("price_rose")}` });
    const { core } = await view(h, run.taskId, true);
    expect(core.stop).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: "price_rose" } });
    expect(logs).toContainEqual(expect.objectContaining({ event: "task_flow.stop_read_from_words", kind: "price_rose" }));
    // Near words are never a stop.
    expect(legacyStopOfWords(`${stopReasonWords("price_rose")} `)).toBeUndefined();
    expect(legacyStopOfWords(stopReasonWords("price_rose").slice(0, 30))).toBeUndefined();
  });
});
