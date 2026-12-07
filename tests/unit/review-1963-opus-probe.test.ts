// Opus review probes for #1963 (dispatcher redoes an expired model check). Reviewer-only: pins what the review found.
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, agentModelIdentity, type ModelRules, type OrgId } from "@agentx/contracts";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { dispatcherStoredAgentModelChoice, storedOfferedList } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { refreshModelChoice, refreshOption } from "../../packages/broker/src/aws/worker-machines/dispatcher-core.js";
import { companyEngineModelRoute } from "../../packages/broker/src/core-host/company-engine-model.js";
import { offeredModelsReaderFromEnvironment } from "../../packages/broker/src/core-host/offered-models-http.js";
import { modelSelectionPolicyKey, policyWrite, readModelSelectionPolicy } from "../../packages/broker/src/core/model-selection/policy-store.js";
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

async function company(withSetup: boolean, list: readonly string[] = [INSTALL, "gpt-6.2-sol", "gpt-6.1-terra"]) {
  const ORG = `org_probe1963${String(n++).padStart(11, "0")}` as OrgId;
  const store = new MemoryDocumentStore();
  const reader = createFakeOfferedModels();
  reader.set(ORG, list);
  const clock = { ms: NOW };
  const broker = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG }), now: () => new Date(clock.ms) }), reader, defaultModel: async () => INSTALL, now: () => clock.ms });
  await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: withSetup ? rules : DEFAULT_MODEL_RULES, pins: {}, ...(withSetup ? { setup } : {}), by: "person-priya", at: "2026-12-07T00:00:00.000Z" }));
  await broker.stepModels.choose({ stage: "build" });
  return { store, reader, clock, ORG, broker };
}

describe("#1963 review probes", () => {
  it("F1: the deployed dispatcher has no task key (TASK_TOKEN_KEY_ARN is given to the broker and sign-in only), so no reader and no refresh is wired", () => {
    // The dispatcher's environment as infra builds it: the gateway and the issuer (developer-signin.ts:298), never TASK_TOKEN_KEY_ARN (developer-signin.ts:246 is the sign-in function; the broker gets it packed).
    const env = { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example.test", ROVARA_CORE_AGENT_MODEL: INSTALL, DEVELOPER_TOKEN_ISSUER: "https://signin.example.test/v1/auth" } as NodeJS.ProcessEnv;
    const tokens = () => { const keyId = env.TASK_TOKEN_KEY_ARN ?? ""; return keyId === "" ? undefined : { signer: undefined as never, issuer: env.DEVELOPER_TOKEN_ISSUER! }; };
    const reader = offeredModelsReaderFromEnvironment(env, tokens);
    expect(reader).toBeUndefined();
    expect(refreshOption({ store: new MemoryDocumentStore(), companyId: "org_probe1963x" as OrgId, reader, modelAccess: { route: async () => route }, now: () => NOW })).toEqual({});
  });

  it("F2: an install whose default is a Bedrock id (no slash): the dispatcher's route resolves without a live list, and the refresh succeeds", async () => {
    const BEDROCK = "us.amazon.nova-pro-v1:0";
    const w = await company(true, [BEDROCK, "gpt-6.2-sol", "gpt-6.1-terra"]);
    // Re-publish with the Bedrock default the way the broker would.
    const b2 = createAgentModelChoice({ store: w.store, companyId: w.ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: w.ORG }), now: () => new Date(w.clock.ms) }), reader: w.reader, defaultModel: async () => BEDROCK, now: () => w.clock.ms });
    await b2.stepModels.choose({ stage: "build" });
    w.clock.ms += 61_000;
    const install = { route: async () => ({ alias: BEDROCK, api: "anthropic-messages" as const, catalog: BEDROCK }) };
    // As dispatcher-core.ts:344 builds it: no `offered`, only the stored copy for the default.
    const modelAccess = companyEngineModelRoute({ store: w.store, companyId: w.ORG, install, defaultList: storedOfferedList({ store: w.store, companyId: w.ORG }), now: () => w.clock.ms });
    const refresh = refreshModelChoice({ store: w.store, companyId: w.ORG, reader: w.reader, modelAccess, now: () => w.clock.ms });
    const d = dispatcherStoredAgentModelChoice({ store: w.store, companyId: w.ORG, now: () => w.clock.ms, defaultRoute: async () => modelAccess.route(), log: () => undefined, refresh });
    expect(await d.choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
  });

  it("F3: no saved setup; the stored copy lacks the install default but the live list has it: the dispatcher writes a different default than the broker would (both on the live list)", async () => {
    const w = await company(false, ["gpt-6.2-sol", "gpt-6.1-terra"]);
    // The broker could not publish (install default off the list), so no validation exists; write one as an earlier broker did with a then-best default.
    const key = modelSelectionPolicyKey(w.ORG);
    const row = await w.store.get(key);
    const validation = { choice: { revision: (await readModelSelectionPolicy(w.store, w.ORG)).revision, stepOverrides: {}, defaultModel: "gpt-6.2-sol" }, offered: { version: 1, models: [{ model: "gpt-6.2-sol" }, { model: "gpt-6.1-terra" }] }, validatedAt: NOW, expiresAt: NOW + 60_000 };
    await w.store.put({ item: { ...(row ?? { ...key, entityType: "MODEL_SELECTION_POLICY", orgId: w.ORG, version: 1, revision: 0, rankingVersion: "g3-v1", stepOverrides: {} }), agentModelValidation: validation } } as never);
    w.clock.ms += 61_000;
    w.reader.set(w.ORG, [INSTALL, "gpt-6.2-sol", "gpt-6.1-terra"]);
    const modelAccess = companyEngineModelRoute({ store: w.store, companyId: w.ORG, install: { route: async () => route }, defaultList: storedOfferedList({ store: w.store, companyId: w.ORG }), now: () => w.clock.ms });
    await refreshModelChoice({ store: w.store, companyId: w.ORG, reader: w.reader, modelAccess, now: () => w.clock.ms })();
    const written = (await w.store.get(key))!["agentModelValidation"] as { choice: { defaultModel: string } };
    expect(written.choice.defaultModel).toBe("gpt-6.2-sol"); // the broker (live list) would write INSTALL
  });

  it("R1: a Save that lands between the refresh's policy read and its fenced write: the write fails and the step stops (never the install default)", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    let raced = false;
    const store = { get: (k: never) => w.store.get(k), put: (r: never) => w.store.put(r), transact: async (ops: never) => {
      if (!raced) { raced = true; const p = await readModelSelectionPolicy(w.store, w.ORG); await w.store.transact(policyWrite({ orgId: w.ORG, seenRevision: p.revision, rules, pins: {}, setup, by: "person-priya", at: "2026-12-07T00:01:00.000Z" })); }
      return w.store.transact(ops);
    } };
    const modelAccess = { route: async () => route };
    const d = dispatcherStoredAgentModelChoice({ store: w.store, companyId: w.ORG, now: () => w.clock.ms, defaultRoute: async () => route, log: () => undefined, refresh: refreshModelChoice({ store: store as never, companyId: w.ORG, reader: w.reader, modelAccess, now: () => w.clock.ms }) });
    const result = await d.choose({ stage: "build" });
    expect(raced).toBe(true);
    expect(result).toMatchObject({ ok: false, code: "MODEL_STALE" });
    expect(JSON.stringify(result)).not.toContain(`"modelId":"${INSTALL}"`);
  });

  it("R2: two dispatchers refreshing at once (and a broker publish between): both steps run on the setup's model", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    const modelAccess = { route: async () => route };
    const mk = () => dispatcherStoredAgentModelChoice({ store: w.store, companyId: w.ORG, now: () => w.clock.ms, defaultRoute: async () => route, log: () => undefined, refresh: refreshModelChoice({ store: w.store, companyId: w.ORG, reader: w.reader, modelAccess, now: () => w.clock.ms }) });
    const [a, b] = await Promise.all([mk().choose({ stage: "build" }), mk().choose({ stage: "build" }), w.broker.stepModels.choose({ stage: "build" })]);
    expect(a).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
    expect(b).toMatchObject({ ok: true, step: { model: { modelId: "gpt-6.1-terra" } } });
  });

  it("R3: a refresh whose list dropped a setup model: the validated row leaves it out, and the step never runs on it", async () => {
    const w = await company(true);
    w.clock.ms += 61_000;
    w.reader.set(w.ORG, [INSTALL, "gpt-6.2-sol"]);
    const modelAccess = { route: async () => route };
    const d = dispatcherStoredAgentModelChoice({ store: w.store, companyId: w.ORG, now: () => w.clock.ms, defaultRoute: async () => route, log: () => undefined, refresh: refreshModelChoice({ store: w.store, companyId: w.ORG, reader: w.reader, modelAccess, now: () => w.clock.ms }) });
    const result = await d.choose({ stage: "build" });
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
    const d = dispatcherStoredAgentModelChoice({ store: w.store, companyId: w.ORG, now: () => w.clock.ms, defaultRoute: async () => route, log: () => undefined, refresh });
    expect(await d.choose({ stage: "build" })).toMatchObject({ ok: false, code: "MODEL_STALE" });
  });
});
