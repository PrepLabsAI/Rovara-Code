// Opus review probes for #1963 (an expired model check is redone by the helper function that runs as the broker's role, at the dispatcher's request). Reviewer-only: pins what the review found (the fence races, and F1: the dispatcher holds no signer, so the refresh path must not need one).
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, agentModelIdentity, type ModelRules, type OrgId } from "@agentx/contracts";
import { publishFreshModelCheck } from "../../packages/broker/src/aws/model-access-helper.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { dispatcherStoredAgentModelChoice } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { readModelSelectionPolicy, policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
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

/** The helper function's refresh over `store` (what BrokerModelAccess runs), so a probe can race the store. */
const refreshOver = (store: Parameters<typeof createAgentModelChoice>[0]["store"], ORG: OrgId, reader: ReturnType<typeof createFakeOfferedModels>, clock: { ms: number }) => () => publishFreshModelCheck({ store, companyId: ORG, reader, install: { route: async () => route }, now: () => clock.ms });

/** A broker over `store` (it publishes the first check), so a probe can race the store. */
const brokerOver = (store: Parameters<typeof createAgentModelChoice>[0]["store"], ORG: OrgId, reader: ReturnType<typeof createFakeOfferedModels>, clock: { ms: number }) =>
  createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG }), now: () => new Date(clock.ms) }), reader, defaultModel: async () => INSTALL, now: () => clock.ms });

async function company(withSetup: boolean, list: readonly string[] = [INSTALL, "gpt-6.2-sol", "gpt-6.1-terra"]) {
  const ORG = `org_probe1963${String(n++).padStart(11, "0")}`;
  const store = new MemoryDocumentStore();
  const reader = createFakeOfferedModels();
  reader.set(ORG, list);
  const clock = { ms: NOW };
  const broker = brokerOver(store, ORG, reader, clock);
  await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: withSetup ? rules : DEFAULT_MODEL_RULES, pins: {}, ...(withSetup ? { setup } : {}), by: "person-priya", at: "2026-12-07T00:00:00.000Z" }));
  await broker.stepModels.choose({ stage: "build" });
  return { store, reader, clock, ORG, broker };
}

const dispatcherOf = (w: Awaited<ReturnType<typeof company>>, refresh: () => Promise<void>) => dispatcherStoredAgentModelChoice({ store: w.store, companyId: w.ORG, now: () => w.clock.ms, defaultRoute: async () => route, log: () => undefined, refresh });

describe("#1963 review probes", () => {
  it("R1: a Save that lands between the broker's policy read and its fenced write: the write fails and the step stops (never the install default)", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    let raced = false;
    const racing = { get: (k: never) => w.store.get(k), put: (r: never) => w.store.put(r), transact: async (ops: never) => {
      if (!raced) { raced = true; const p = await readModelSelectionPolicy(w.store, w.ORG); await w.store.transact(policyWrite({ orgId: w.ORG, seenRevision: p.revision, rules, pins: {}, setup, by: "person-priya", at: "2026-12-07T00:01:00.000Z" })); }
      return w.store.transact(ops);
    } };
    const result = await dispatcherOf(w, refreshOver(racing, w.ORG, w.reader, w.clock)).choose({ stage: "build" });
    expect(raced).toBe(true);
    expect(result).toMatchObject({ ok: false, code: "MODEL_STALE" });
    expect(JSON.stringify(result)).not.toContain(`"modelId":"${INSTALL}"`);
  });

  it("R2: two dispatchers asking at once (and a broker publish between): both steps run on the setup's model", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    const [a, b] = await Promise.all([dispatcherOf(w, refreshOver(w.store, w.ORG, w.reader, w.clock)).choose({ stage: "build" }), dispatcherOf(w, refreshOver(w.store, w.ORG, w.reader, w.clock)).choose({ stage: "build" }), w.broker.stepModels.choose({ stage: "build" })]);
    expect(a).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
    expect(b).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
  });

  it("R3: a refresh whose list dropped a setup model: the validated row leaves it out, and the step never runs on it", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    w.reader.set(w.ORG, [INSTALL, "gpt-6.2-sol"]);
    const result = await dispatcherOf(w, refreshOver(w.store, w.ORG, w.reader, w.clock)).choose({ stage: "build" });
    expect(JSON.stringify(result)).not.toContain("gpt-6.1-terra\"");
  });

  it("R4: a company with no setup saves one while the refresh runs (the refresh then fails its fence): the step stops, never on the install default", async () => {
    const w = await company(false);
    w.clock.ms += 61_000;
    const refresh = async () => {
      const p = await readModelSelectionPolicy(w.store, w.ORG);
      await w.store.transact(policyWrite({ orgId: w.ORG, seenRevision: p.revision, rules, pins: {}, setup, by: "person-priya", at: "2026-12-07T00:01:00.000Z" }));
      throw new Error("fenced");
    };
    expect(await dispatcherOf(w, refresh).choose({ stage: "build" })).toMatchObject({ ok: false, code: "MODEL_STALE" });
  });
});
