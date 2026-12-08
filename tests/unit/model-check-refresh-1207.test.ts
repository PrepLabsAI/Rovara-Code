// A company's saved model check that ran out while a step waited in the dispatch queue is redone by the helper function that runs as the broker's role (the dispatcher asks it; it signs nothing); it never moves the step onto a model the setup or its sources disallow.
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, agentModelIdentity, type ModelRules } from "@agentx/contracts";
import { publishFreshModelCheck } from "../../packages/broker/src/aws/model-access-helper.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { dispatcherStoredAgentModelChoice } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const INSTALL = "claude-sonnet-5-5";
const route = { alias: INSTALL, api: "anthropic-messages" as const, catalog: INSTALL };
const rules: ModelRules = { ...DEFAULT_MODEL_RULES, sources: ["openai_key"] };
const setup = { pattern: "balanced" as const, slots: { strong: agentModelIdentity("gpt-6.2-sol"), fast: agentModelIdentity("gpt-6.1-terra") }, stepUp: true, by: "person-priya", at: "2026-12-07T00:00:00.000Z" };
let n = 0;

/** A company whose check the broker published at NOW; 61 s later the dispatcher picks the step up. */
async function company(withSetup: boolean) {
  const ORG = `org_refresh120700000000${n++}`;
  const store = new MemoryDocumentStore();
  const reader = createFakeOfferedModels();
  reader.set(ORG, [INSTALL, "gpt-6.2-sol", "gpt-6.1-terra"]);
  const clock = { ms: NOW };
  const broker = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG }), now: () => new Date(clock.ms) }), reader, defaultModel: async () => INSTALL, now: () => clock.ms });
  await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: withSetup ? rules : DEFAULT_MODEL_RULES, pins: {}, ...(withSetup ? { setup } : {}), by: "person-priya", at: "2026-12-07T00:00:00.000Z" }));
  await broker.stepModels.choose({ stage: "build" });
  const refreshes: string[] = [];
  // "real": the helper function's own refresh (what BrokerModelAccess runs: the same publish as the broker's); the dispatcher itself writes nothing.
  const dispatcher = (refresh: (() => Promise<void>) | "real" | null = "real") => dispatcherStoredAgentModelChoice({ store, companyId: ORG, now: () => clock.ms, defaultRoute: async () => route, log: () => undefined,
    ...(refresh === null ? {} : { refresh: async () => { refreshes.push("refresh"); await (refresh === "real" ? publishFreshModelCheck({ store, companyId: ORG, reader, install: { route: async () => route }, now: () => clock.ms }) : refresh()); } }) });
  return { store, reader, clock, refreshes, dispatcher, ORG, broker };
}

describe("an expired model check is redone by the helper function, at the dispatcher's request, before the step runs", () => {
  it("expired, then refreshed and passing: the step runs on the setup's own model, and the fresh row is written", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    const result = await w.dispatcher().choose({ stage: "build" });
    expect(result).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
    expect(w.refreshes).toHaveLength(1);
    expect(w.reader.asked).toContain(w.ORG);
    // The next step in the same minute reads the written row: no second refresh.
    expect(await w.dispatcher().choose({ stage: "plan" })).toMatchObject({ ok: true });
    expect(w.refreshes).toHaveLength(1);
  });

  it("expired, then refreshed and failing (the company's sources no longer offer the setup's models): the step stops, never on the install default", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    w.reader.set(w.ORG, [INSTALL]);
    const result = await w.dispatcher().choose({ stage: "build" });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(`"modelId":"${INSTALL}"`);
  });

  it("expired, and the install default is no longer offered so the check cannot be written: the step stops", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    w.reader.set(w.ORG, ["gpt-6.2-sol", "gpt-6.1-terra"]);
    expect(await w.dispatcher().choose({ stage: "build" })).toMatchObject({ ok: false, code: "MODEL_STALE" });
  });

  it("expired, and the refresh read throws: the step stops with MODEL_STALE (fail-closed), and a company with no saved setup keeps today's install default", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    w.reader.fail();
    for (const stage of ["understand", "build", "code_review"] as const) expect(await w.dispatcher().choose({ stage }), stage).toMatchObject({ ok: false, code: "MODEL_STALE" });
    const none = await company(false);
    none.clock.ms += 61_000;
    none.reader.fail();
    expect(await none.dispatcher().choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: { modelId: INSTALL }, reason: "INSTALL_MODEL" } });
  });

  it("a refresh that throws on its own (not through the reader) also stops the step", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    expect(await w.dispatcher(async () => { throw new Error("boom"); }).choose({ stage: "build" })).toMatchObject({ ok: false, code: "MODEL_STALE" });
  });

  it("a refresh that reports success but leaves the check expired is tried once, never in a loop", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    expect(await w.dispatcher(async () => undefined).choose({ stage: "build" })).toMatchObject({ ok: false, code: "MODEL_STALE" });
    expect(w.refreshes).toHaveLength(1);
  });

  it("an unexpired check is not refreshed", async () => {
    const w = await company(true);
    w.clock.ms += 59_000;
    const asked = w.reader.asked.length;
    expect(await w.dispatcher().choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
    expect(w.refreshes).toEqual([]);
    expect(w.reader.asked).toHaveLength(asked);
  });

  it("without a refresh (the preview, or no broker function on the dispatcher) an expired check stops the step as before", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    expect(await w.dispatcher(null).choose({ stage: "build" })).toMatchObject({ ok: false, code: "MODEL_STALE" });
  });
});
