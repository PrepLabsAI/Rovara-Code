// Opus round 6 (confirm) probes for #1936. `it` = a claim that holds. R6-1b (an unreadable model-setting row gave the install default's bound) failed on 2ae4b086b and is fixed in next-call-bound.ts.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, WorkflowSnapshotSchema, agentModelIdentity, createWorkflowSnapshot, type OrgId, type Principal } from "@agentx/contracts";
import { MODEL_CHANGE_QUOTE_UNREAD, MODEL_CHANGE_SECURITY_SHARES_REVIEW, MODEL_CHANGE_NOT_QUOTED, setTaskModelChange } from "../../packages/broker/src/core/task-flow/model-change.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { modelMembersOf } from "../../packages/broker/src/core/task-flow/model-picks.js";
import { developerCharge, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { modelSelectionPolicyKey, policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { nextCallMaxMicros, nextCallReaderOver } from "../../packages/broker/src/core-host/next-call-bound.js";
import { previewRateQuoteReader } from "../../packages/broker/src/core-host/start-estimates-rate-read.js";
import { taskKeySigner } from "../../packages/broker/src/core-host/gateway-model-access.js";
import { localSigner } from "../support/developer-fakes.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";
import { COMPANY, plain } from "../support/second-review-world.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const ORG = COMPANY_A_ID as OrgId;
const OPUS = agentModelIdentity("claude-opus-5-5");
const SONNET_CALL = 210_000;
const OPUS_CALL = 1_010_000;
const quote = (scale: number) => ({ model: { provider: "bedrock", modelId: "served" }, source: { kind: "company_key" as const, id: "k", name: "Company AI", provider: "bedrock", connectionRevision: "1" },
  ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-07T11:59:00.000Z" }, expiresAt: "2026-12-07T13:05:00.000Z",
  rates: { input: 3_000_000 * scale, output: 15_000_000 * scale, cacheRead: 300_000 * scale, cacheWrite: 3_750_000 * scale } });
const defaultRoute = async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages" as const, catalog: "claude-sonnet-5-5" });
const AT = "2026-12-06T00:00:00.000Z";
const priced = async (_c: string, alias: string) => quote(alias === "claude-opus-5-5" ? 5 : 1);

async function opusBuildWorld(locked = false) {
  const store = new MemoryDocumentStore();
  const reader = createFakeOfferedModels();
  reader.set(ORG, ["claude-sonnet-5-5", "claude-opus-5-5"]);
  const clock = Date.parse("2026-12-07T12:00:00.000Z");
  const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG }), now: () => new Date(clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => clock });
  await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: DEFAULT_MODEL_RULES, by: "person-priya", at: AT, pins: { build: { model: OPUS, source: "rovara", by: "person-priya", at: AT, ...(locked ? { locked: true, thinkingLevel: null } : {}) } } }));
  const built = await choice.stepModels.choose({ stage: "build" });
  return { store, clock, built };
}

describe("R6-1: memo, concurrency and stale quotes", () => {
  it("control: Opus-locked build, everything quoted: Opus's call", async () => {
    const { store, clock } = await opusBuildWorld(true);
    expect(await nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: priced, defaultRoute })!(ORG, "web")).toBe(OPUS_CALL);
  });

  it("a failed read is never memoised: the next call (within the minute) reads again and gets the real bound", async () => {
    const { store, clock } = await opusBuildWorld();
    let fail = true;
    let reads = 0;
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (c, alias) => { reads += 1; return fail && alias === "claude-opus-5-5" ? { state: "read_failed" as const } : priced(c, alias); }, defaultRoute })!;
    expect(await bound(ORG, "web")).toBeUndefined();
    const before = reads;
    fail = false;
    expect(await bound(ORG, "web")).toBe(OPUS_CALL);
    expect(reads).toBeGreaterThan(before);
  });

  it("a failed read after a good one in the same minute is answered from the memo with the GOOD figure (never a lower one)", async () => {
    const { store, clock } = await opusBuildWorld();
    let fail = false;
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (c, alias) => (fail && alias === "claude-opus-5-5" ? { state: "read_failed" as const } : priced(c, alias)), defaultRoute })!;
    expect(await bound(ORG, "web")).toBe(OPUS_CALL);
    fail = true;
    expect(await bound(ORG, "web")).toBe(OPUS_CALL);
  });

  it("concurrent reads, one failing: each answer is its own; neither is a defined low figure", async () => {
    const { store, clock } = await opusBuildWorld();
    let n = 0;
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (c, alias) => { n += 1; await new Promise((r) => setTimeout(r, n % 3)); return alias === "claude-opus-5-5" && n % 2 === 0 ? { state: "read_failed" as const } : priced(c, alias); }, defaultRoute })!;
    const answers = await Promise.all(Array.from({ length: 8 }, () => bound(ORG, "web")));
    for (const answer of answers) expect(answer === undefined || answer === OPUS_CALL).toBe(true);
  });

  it("a reader that THROWS synchronously (not a rejected promise) still fails closed (the pre-call check catches it)", async () => {
    const { store, clock } = await opusBuildWorld();
    const syncThrow = ((_c: string, alias: string) => { if (alias === "claude-opus-5-5") throw new Error("boom"); return priced(_c, alias); }) as never;
    await expect(nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: syncThrow, defaultRoute })!(ORG, "web").catch(() => "threw")).resolves.toSatisfy((v: unknown) => v === undefined || v === "threw");
  });

  it("the HTTP reader: a quote dated in the future (asOf > now) is read_failed, the same quote dated now is quoted (stale-quote edge the existing suite does not cover)", async () => {
    const companyId = "org_corehost00000000000a", now = Date.parse("2026-11-18T12:00:00.000Z");
    const value = { version: 1, currency: "USD", unit: "micros_per_million_tokens", model: { provider: "anthropic", modelId: "claude-sonnet-4-6" }, source: { kind: "company_key", id: "key-1", name: "Company AI", provider: "anthropic", connectionRevision: "1" }, ref: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: "2026-11-18T11:00:00.000Z" }, asOf: "2026-11-18T12:00:00.000Z", expiresAt: "2026-11-18T12:05:00.000Z", region: "global", base: { input: 1, output: 2, cacheRead: 1, cacheWrite5m: 2, cacheWrite1h: 3 }, longContext: [], derived: [] };
    const read = (v: unknown) => previewRateQuoteReader({ gatewayUrl: "https://gateway.example", issuer: "https://api.example/v1/auth", signer: taskKeySigner(localSigner()), now: () => now, fetch: async () => new Response(JSON.stringify({ state: "available", value: v })) })(companyId, "claude-sonnet-4-6");
    expect(await read(value)).toMatchObject({ expiresAt: value.expiresAt });
    expect(await read({ ...value, asOf: "2026-11-18T12:01:00.000Z" })).toEqual({ state: "read_failed" });
    expect(await read({ ...value, expiresAt: "2026-11-18T12:00:00.000Z" })).toEqual({ state: "read_failed" });
  });
});

describe("R6-1b: a failed read of the company's MODEL SETTING row (not a quote) at bound time", () => {
  // The policy row holds both the validated choice and the offered list. If its read throws, every step's model is "unreadable", the offered list is empty,
  // and the stand-in is the install default alone. The dispatcher, reading the same row a moment later, runs the build on the LOCKED Opus.
  it("a locked Opus build and a throttled read of the setting row: the bound must be unknown, not Sonnet's call", async () => {
    const { store, clock } = await opusBuildWorld(true);
    const key = modelSelectionPolicyKey(ORG);
    const get = store.get.bind(store);
    store.get = async (at) => { if (at.pk === key.pk && at.sk === key.sk) throw new Error("throttled"); return get(at); };
    const answer = await nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: priced, defaultRoute })!(ORG, "web");
    expect(answer).toBeUndefined();
  });

  it("the stored offered list does not read (malformed check on the row): unknown, never the install default alone", async () => {
    const { store, clock } = await opusBuildWorld(true);
    const key = modelSelectionPolicyKey(ORG);
    const get = store.get.bind(store);
    store.get = async (at) => { const row = await get(at); return at.pk === key.pk && at.sk === key.sk && row !== undefined ? { ...row, agentModelValidation: { broken: true } } : row; };
    expect(await nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: priced, defaultRoute })!(ORG, "web")).toBeUndefined();
  });

  it("control: a company with no stored check yet (no validation on the row) still gets a defined bound from the install default", async () => {
    const store = new MemoryDocumentStore();
    const clock = Date.parse("2026-12-07T12:00:00.000Z");
    expect(await nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: priced, defaultRoute })!(ORG, "web")).toBe(SONNET_CALL);
  });
});

describe("R6-3: security review", () => {
  const taskId = "6b2f2c3b-4a59-4687-8695-a4b3c2d1e0f9";
  const workspaceId = "1f1d2c3b-4a59-4687-8695-a4b3c2d1e0f9";
  const person = (personId: string, displayName: string): Principal => ({ ...testOwnerPrincipal({ companyId: COMPANY, personId, displayName }), roles: [] });
  const caller = { principal: person("task-owner", "Tara Owner"), companyRole: "member" } as never;
  async function seeded(stored?: unknown): Promise<Harness> {
    const h = createHarness({ companyId: COMPANY, audit: "recording" });
    await h.registerProject();
    const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: AT, definitionVersion: "1.1.0" }), stage: "IMPLEMENT", state: "WAITING" });
    await h.store.put({ item: {
      ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: COMPANY, developerId: "task-owner", provider: "local-owner", developerName: "Task owner", client: "test", project: "payments", title: "Fix the route",
      workspaceId, ownerKey: "task-owner", conversationId: randomUUID(), startingRevision: 1, charge: plain(developerCharge({ companyId: COMPANY, developerId: "task-owner" })), shared: false, createdAt: AT, updatedAt: AT, workflow: plain(workflow),
      ...(stored === undefined ? {} : { modelChange: stored }),
    } as never });
    await h.store.put({ item: { ...workspaceKey(COMPANY, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: COMPANY, orgId: COMPANY, ownerKey: "task-owner", projectName: "payments", projectRevision: 1, status: "READY", activeOperationId: null, fence: 0,
      workspaceProject: "payments", workspaceCreatedAt: AT, createdAt: AT, updatedAt: AT } });
    h.deps.access.ownerActing = async (principal, task) => (principal.personId === task.developerId ? { actorId: task.ownerKey } : undefined);
    h.deps.access.canAct = async (principal) => principal.companyId === COMPANY;
    return h;
  }
  const savedSecurity = { mode: "one_job", job: "security_review", model: { provider: "anthropic", modelId: "claude-opus-5-5" }, by: "Tara Owner", at: AT };

  it("refused on every task with the shared-review words, before any lock/quote read, and nothing is written", async () => {
    const h = await seeded();
    let asked = 0;
    h.deps.modelQuoted = async () => { asked += 1; return "quoted"; };
    await expect(setTaskModelChange(h.deps, caller, taskId, { mode: "one_job", job: "security_review", model: { provider: "anthropic", modelId: "claude-opus-5-5" } })).rejects.toThrow(MODEL_CHANGE_SECURITY_SHARES_REVIEW);
    expect(asked).toBe(0);
    expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
    expect(MODEL_CHANGE_SECURITY_SHARES_REVIEW).toBe("The security review runs on the code review's model, so a different model cannot be chosen for it. Choose the model for the code review instead.");
  });

  it("a security_review change saved before this rule still reads, shows and can be cleared (no crash)", async () => {
    const h = await seeded(savedSecurity);
    const task = (await readTask(h.deps, taskId))!;
    expect(task.modelChange?.job).toBe("security_review");
    const members = await modelMembersOf(h.deps, task);
    expect(members.modelChange?.job).toBe("security_review");
    const cleared = await setTaskModelChange(h.deps, caller, taskId, { clear: true });
    expect(cleared.modelChange).toBeUndefined();
  });

  it("a saved security_review change does not break the next-call bound (it is a number or unknown, never a throw)", async () => {
    const { store, clock } = await opusBuildWorld();
    const answer = await nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: priced, defaultRoute })!(ORG, "web", savedSecurity as never);
    expect(answer === undefined || answer >= OPUS_CALL).toBe(true);
  });

  it("modelQuoted three states: not_priced and read_failed (and a throw) are each refused with their own words", async () => {
    for (const [state, words] of [["not_priced", MODEL_CHANGE_NOT_QUOTED("Claude Opus 5.5")], ["read_failed", MODEL_CHANGE_QUOTE_UNREAD("Claude Opus 5.5")], ["throw", MODEL_CHANGE_QUOTE_UNREAD("Claude Opus 5.5")]] as const) {
      const h = await seeded();
      h.deps.modelQuoted = async () => { if (state === "throw") throw new Error("down"); return state; };
      const err = await setTaskModelChange(h.deps, caller, taskId, { mode: "one_job", job: "build", model: { provider: "anthropic", modelId: "claude-opus-5-5" } }).then(() => undefined, (e: Error) => e);
      expect(err?.message.startsWith(words.split(" ")[0]!) || err?.message.includes("could not be read") || err?.message.includes("has no price")).toBe(true);
      expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
    }
  });
});

void SONNET_CALL; void nextCallMaxMicros;
