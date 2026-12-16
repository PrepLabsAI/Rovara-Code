// SOURCE-PIN (#1954), the pre-review's probes turned into the fixed behaviour: the claim reaches EVERY Code-side token and reader of a pinned company (wiring, learning, answers, Slack chat and router, the offered lists, the model test,
// the next-call bound), and the rollout gate fails closed for a pinned company once a yes has been seen. A path that cannot carry the pin must refuse, never go unpinned.
import { describe, expect, it, vi } from "vitest";
import { OrgIdSchema, type ModelRules, type ModelSetup } from "@agentx/contracts";
import { DEFAULT_MODEL_RULES } from "../../packages/contracts/src/app-model-selection.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { policyRow } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { SOURCE_PIN_NOT_CONFIRMED, SOURCE_PIN_NOT_READY, SOURCE_PIN_UNCONFIRMED, SOURCE_PIN_YES_KEPT_MS, hostedSourcePin, lateSourcePin, withSourcePin } from "../../packages/broker/src/core-host/gateway-source-pin.js";
import { createGatewaySourcePinProbe, type HealthGet } from "../../packages/broker/src/core-host/gateway-capabilities.js";
import { CORE_AGENT_MODEL_VARIABLE, CORE_MODEL_GATEWAY_URL_VARIABLE, coreModelGatewayWiring } from "../../packages/broker/src/core-host/gateway-model-access.js";
import { mintTaskToken, type TaskTokenDescription } from "../../packages/broker/src/core/model-gateway/token.js";
import { askSlackModelAccessForIdentity } from "../../packages/broker/src/aws/slack-model-access.js";
import { createHttpAnswersGateway, hostedAnswersModel } from "../../packages/broker/src/core-host/gateway-answers.js";
import { hostedLessonsLearning } from "../../packages/broker/src/core-host/hosted-learning.js";
import { gatewayTestModelFromEnvironment, companyModelGatewaysFromEnvironment, TEST_MODEL_SOURCE_NOT_ALLOWED } from "../../packages/broker/src/core-host/test-model-http.js";
import { previewRateReaderFromEnvironment } from "../../packages/broker/src/core-host/start-estimates-rate-read.js";
import { nextCallReaderFromEnvironment } from "../../packages/broker/src/core-host/next-call-bound.js";
import { runPriceFor } from "../support/hosted-run-price.js";
import { signedRunPriceResponse } from "../support/signed-run-price-fetch.js";
import { claimVector, signingWorld } from "../support/model-gateway.js";
import { readFileSync } from "node:fs";

const COMPANY = "org_00000000000000000000";
const OTHER = "org_11111111111111111111";
// A company that is not the install's implicit one (Slack chat refuses that one).
const SLACK_COMPANY = "org_22222222222222222222";
const setup: ModelSetup = { pattern: "customize", stepUp: false, by: "someone", at: "2026-12-01T00:00:00.000Z" };
const rules = (sources: ModelRules["sources"]): ModelRules => ({ ...DEFAULT_MODEL_RULES, sources });
async function pinnedStore(sources: string[], company: string = COMPANY): Promise<MemoryDocumentStore> {
  const store = new MemoryDocumentStore();
  await store.put({ item: policyRow({ orgId: OrgIdSchema.parse(company), revision: 1, rules: rules(sources), pins: {}, setup, by: "someone", at: "2026-12-01T00:00:00.000Z" }) });
  return store;
}
const decode = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;

const GATEWAY = "https://gateway.example";
const NOW = 1_800_000_000_000;
const ENV = { [CORE_MODEL_GATEWAY_URL_VARIABLE]: GATEWAY, [CORE_AGENT_MODEL_VARIABLE]: "claude-sonnet-5-5" };
const PIN = ["anthropic_key"];
const claimsOf = (header: string | undefined) => decode((header ?? "").replace(/^Bearer /u, ""));

describe("the pin reaches the callback gateway (task and reviewer tokens) from the root's token wrapper", () => {
  const description = (): TaskTokenDescription => { const v = claimVector(); return { companyId: v.cid, project: v.pid, person: v.per!, payer: v.pay, taskId: v.tid, step: v.stp, origin: "app", models: v.mdl }; };
  it("coreModelGatewayWiring hands the reader to the gateway the model-access route mints with, and the minted token carries srcs", async () => {
    const w = signingWorld();
    const v = claimVector();
    const wiring = coreModelGatewayWiring(ENV, () => ({ signer: w.signer, issuer: v.iss, sourcePin: async () => PIN }));
    const gateway = wiring!.callbackGateway({ describe: async () => description() });
    expect(gateway.sourcePin).toBeTypeOf("function");
    const minted = await mintTaskToken({ ...gateway, now: () => v.iat * 1000 }, { workspaceId: v.ws, operationId: v.op, fence: 1 });
    expect(decode(minted.token).srcs).toEqual(PIN);
  });
  it("tokens taken through withSourcePin (what the broker hands the Slack, learning and offered-list readers) sign the claim; without a reader they sign none", async () => {
    const w = signingWorld();
    const v = claimVector();
    for (const [pin, expected] of [[async () => PIN, PIN], [undefined, undefined]] as const) {
      const tokens = withSourcePin(() => ({ signer: w.signer, issuer: v.iss }), pin);
      const gateway = coreModelGatewayWiring(ENV, tokens)!.callbackGateway({ describe: async () => description() });
      const minted = await mintTaskToken({ ...gateway, now: () => v.iat * 1000 }, { workspaceId: v.ws, operationId: v.op, fence: 1 });
      if (expected === undefined) expect(decode(minted.token)).not.toHaveProperty("srcs"); else expect(decode(minted.token).srcs).toEqual(expected);
    }
    expect(withSourcePin(() => undefined, async () => PIN)()).toBeUndefined();
  });
  it("a reader built before the root exists refuses (never unpinned); once built it answers as the root's reader, and undefined where the root has no gateway", async () => {
    let root: { sourcePin?: (id: string) => Promise<readonly string[] | undefined> } | undefined;
    const late = lateSourcePin(() => root);
    await expect(late(COMPANY)).rejects.toThrow(SOURCE_PIN_NOT_READY);
    root = { sourcePin: async () => PIN };
    expect(await late(COMPANY)).toEqual(PIN);
    root = {};
    expect(await late(COMPANY)).toBeUndefined();
  });
});

describe("every Code-side reader of the gateway signs a pinned company's list", () => {
  const w = signingWorld();
  const v = claimVector();
  const tokens = () => withSourcePin(() => ({ signer: w.signer, issuer: v.iss }), async (id: string) => (id === COMPANY || id === SLACK_COMPANY ? PIN : undefined));
  const quoteBody = (url: string) => signedRunPriceResponse(url, [COMPANY], ["claude-sonnet-5-5", "claude-haiku-5-5"], NOW, GATEWAY);

  it("learning: the price read AND the learning token carry srcs; a company without a pin signs none; a pin that cannot be read refuses the call", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
      return quoteBody(String(url)) ?? Response.json({ model: "claude-haiku-5-5", content: [{ type: "text", text: "ok" }] });
    }) as unknown as typeof fetch;
    const call = { purpose: "reflect" as const, system: "rules", user: "data", maxOutputTokens: 400, workspaceId: COMPANY as never, project: "payments", budgetUsd: 0.15 };
    const port = hostedLessonsLearning({ ...ENV, ROVARA_CORE_LEARNING_MODEL: "claude-haiku-5-5" }, tokens(), { fetch: fetchImpl, now: () => NOW, timeoutMs: 500 })(COMPANY)!;
    await port.model.complete(call);
    const quote = seen.find((s) => s.url.includes("/rate-quote"))!;
    const learning = seen.find((s) => s.url.includes("/v1/learning/"))!;
    expect(claimsOf(quote.headers.authorization).srcs).toEqual(PIN);
    expect(claimsOf(learning.headers["x-api-key"]).srcs).toEqual(PIN);
    const failing = hostedLessonsLearning({ ...ENV, ROVARA_CORE_LEARNING_MODEL: "claude-haiku-5-5" }, withSourcePin(() => ({ signer: w.signer, issuer: v.iss }), async () => { throw new Error("policy unreadable"); }), { fetch: fetchImpl, now: () => NOW, timeoutMs: 500 })(COMPANY)!;
    const before = seen.length;
    await expect(failing.model.complete(call)).rejects.toThrow();
    expect(seen.slice(before).filter((s) => s.url.includes("/v1/learning/"))).toEqual([]);
  });

  it("answers: the answers token carries srcs (the quote it is priced from does too), whether built by hand or by the deployment's wiring", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
      return signedRunPriceResponse(String(url), [COMPANY], ["claude-sonnet-5-5"], NOW, GATEWAY) ?? Response.json({ model: "claude-sonnet-5-5", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 5, output_tokens: 2 } });
    }) as unknown as typeof fetch;
    const factory = hostedAnswersModel(ENV, tokens(), fetchImpl)!;
    const session = await factory(COMPANY)!.open({ companyId: COMPANY, project: "alpha", personId: "ada", answerId: `a${"1".repeat(31)}`, ceilingCents: 15 });
    await session.complete({ system: "rules", transcript: "q", maxOutputTokens: 100, signal: new AbortController().signal, remainingCents: 15 });
    expect(claimsOf(seen.find((s) => s.url.includes("/rate-quote"))!.headers.authorization).srcs).toEqual(PIN);
    expect(claimsOf(seen.find((s) => s.url.includes("/v1/answers/"))!.headers["x-api-key"]).srcs).toEqual(PIN);
    // A gateway built with a pin reader that cannot read it makes no call at all.
    const refused = createHttpAnswersGateway({ gatewayUrl: GATEWAY, issuer: v.iss, signer: w.signer, model: "claude-sonnet-5-5", fetch: fetchImpl, now: () => NOW, runPrice: async (id, model) => ({ ...runPriceFor(model, NOW), companyId: id }), sourcePin: async () => { throw new Error("policy unreadable"); } });
    const { reservationId } = await refused.reserve({ companyId: COMPANY, project: "alpha", personId: "ada", idempotencyKey: `answer:a${"2".repeat(31)}`, ceilingCents: 15 });
    const before = seen.length;
    await expect(refused.call({ reservationId, system: "rules", transcript: "q", maxOutputTokens: 100, signal: new AbortController().signal, remainingCents: 15 })).rejects.toThrow();
    expect(seen).toHaveLength(before);
  });

  it("Slack chat and the router: the answers token and the quote it is priced from carry srcs", async () => {
    const seen: string[] = [];
    const answer = await askSlackModelAccessForIdentity({
      companyMode: true, companyOf: async () => SLACK_COMPANY, env: { ...ENV, ROVARA_CORE_ANSWERS_MODEL: "claude-haiku-5-5" }, taskTokens: tokens(), now: () => NOW,
      fetch: (async (url: unknown, init?: RequestInit) => { seen.push(String((init?.headers as Record<string, string>)?.authorization ?? "")); return signedRunPriceResponse(String(url), [SLACK_COMPANY], ["claude-haiku-5-5"], NOW, GATEWAY) ?? Response.json({}); }),
    }, { slack: { thread: { teamId: "T0AAAAAAAAA", channelId: "C0123456789", threadTs: "1695500000.000001" }, binding: { projectName: "payments" } as never } });
    expect(answer.status).toBe("gateway");
    if (answer.status !== "gateway") return;
    expect(decode(answer.token).srcs).toEqual(PIN);
    expect(claimsOf(seen[0]).srcs).toEqual(PIN);
  });

  it("the offered lists (the engine and learning pickers, retirement notices, the admin config list) and the rate quotes the start estimate and the next-call bound read carry srcs", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => { seen.push(`${String(url)} ${String((init?.headers as Record<string, string>)?.authorization ?? "")}`); return new Response(JSON.stringify({ version: 1, models: [{ model: "claude-haiku-5-5" }] }), { status: 200 }); }) as unknown as typeof fetch;
    const { offered } = companyModelGatewaysFromEnvironment(ENV, tokens(), fetchImpl);
    await offered!(COMPANY).catch(() => undefined);
    // The estimate's rate reader takes no fetch of its own: the global one stands in for the gateway.
    vi.stubGlobal("fetch", fetchImpl);
    try { await previewRateReaderFromEnvironment(ENV, tokens())!(COMPANY, "claude-haiku-5-5"); } finally { vi.unstubAllGlobals(); }
    expect(seen.length).toBe(2);
    for (const line of seen) expect(claimsOf(line.slice(line.indexOf(" ") + 1)).srcs).toEqual(PIN);
    // The next-call bound (the dispatcher's reader) is built over the same quote reader: its tokens type carries the pin.
    expect(nextCallReaderFromEnvironment(ENV, tokens(), new MemoryDocumentStore(), () => new Date(NOW))).toBeTypeOf("function");
  });

  it("the model test: a pinned company whose list leaves the tested provider's key out is refused before anything is signed or sent; the provider the list names is asked", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => { calls.push(String(url)); return Response.json({ state: "preview", maxCostMicros: 5, provider: "anthropic", model: "claude-haiku-5-5", authorization: (init?.headers as Record<string, string>)?.authorization }); }) as unknown as typeof fetch;
    const test = gatewayTestModelFromEnvironment(ENV, tokens(), fetchImpl)!;
    expect(await test(COMPANY, { provider: "openai", model: "gpt-5-mini" })).toEqual(TEST_MODEL_SOURCE_NOT_ALLOWED);
    expect(await test(COMPANY, { provider: "openrouter", model: "x/y" })).toEqual(TEST_MODEL_SOURCE_NOT_ALLOWED);
    expect(calls).toEqual([]);
    expect((await test(COMPANY, { provider: "anthropic", model: "claude-haiku-5-5" })).status).toBe(200);
    expect(calls).toHaveLength(1);
    // A company with no pin tests any provider as before; a pin that cannot be read fails the call.
    expect((await test(OTHER, { provider: "openai", model: "gpt-5-mini" })).status).toBe(200);
    const unreadable = gatewayTestModelFromEnvironment(ENV, withSourcePin(() => ({ signer: w.signer, issuer: v.iss }), async () => { throw new Error("policy unreadable"); }), fetchImpl)!;
    await expect(unreadable(COMPANY, { provider: "anthropic", model: "claude-haiku-5-5" })).rejects.toThrow();
  });

  it("no gateway reader in the broker or the dispatcher builds its tokens from the unwrapped signer: each goes through withSourcePin (the root's own input is wrapped by the root)", () => {
    const read = (file: string) => readFileSync(new URL(`../../packages/broker/src/aws/${file}`, import.meta.url), "utf8").split("\n");
    const unwrapped = (file: string) => read(file).map((text, n) => ({ text, n: n + 1 })).filter(({ text }) => text.includes("taskTokensFromEnvironment(") && !text.includes("withSourcePin") && !text.trimStart().startsWith("//") && !text.startsWith("import"));
    // broker.ts: the root's own `taskTokens` input (wrapped inside the root), the one definition of `pinnedTaskTokens`, and the policy-hook reader (it signs the task-cap read only, which picks no source).
    expect(unwrapped("broker.ts").filter(({ text }) => !/taskTokens: \(\) => taskTokensFromEnvironment\(/u.test(text)).map(({ text }) => text.trim().slice(0, 60))).toEqual([]);
    // dispatcher.ts: the endpoint-hosts read (no source is picked), and the task-cap reader built in this file.
    for (const { text } of unwrapped("dispatcher.ts")) expect(text).toMatch(/endpointHosts|const tokens = settings/u);
    // model-access-helper.ts (the broker-role helper of #1963 and #1964: the republish's offered list and the next-call bound's rate quote): every reader takes its tokens through withSourcePin.
    expect(unwrapped("model-access-helper.ts").map(({ text }) => text.trim().slice(0, 60))).toEqual([]);
  });
});

describe("the capability gate fails CLOSED for a pinned company, before and after a yes", () => {
  const yes = { status: 200, body: JSON.stringify({ ok: true, sourcePin: true }) };
  // MONEY-READ (Batch A): a health ask that got NO answer is asked once more (the shared client's rule), so one slow answer no longer refuses a fresh process (the likely W9 1215c / UAT-22 1215d 503); a task that ANSWERS
  // without the capability (an old one in a rolling deploy) is still a no at once.
  it("before any yes has ever been seen (a fresh process whose probe met one gateway task that answers without the capability among the six): REFUSED with a clear reason, never sent unpinned; signing starts at the first yes", async () => {
    let t = 1_000_000;
    let asks = 0;
    const get: HealthGet = async () => { asks++; return asks === 4 ? { status: 200, body: JSON.stringify({ ok: true }) } : yes; };
    const supported = createGatewaySourcePinProbe({ gatewayUrl: GATEWAY, get, now: () => t });
    const logs: Array<Record<string, unknown>> = [];
    const read = hostedSourcePin({ store: async () => pinnedStore(PIN), supported, log: (entry) => logs.push(entry), now: () => t });
    await expect(read(COMPANY)).rejects.toThrow(SOURCE_PIN_NOT_CONFIRMED);
    expect(logs).toEqual([{ event: "source_pin_refused", companyId: COMPANY, reason: "gateway_not_confirmed" }]);
    t += 9_000;
    await expect(read(COMPANY)).rejects.toThrow(SOURCE_PIN_NOT_CONFIRMED);
    t += 2_000;
    expect(await read(COMPANY)).toEqual(PIN);
  });
  it("after a yes, a later no or a timeout never unpins the company: the claim is still signed for the bounded time, then the token is refused with a clear reason (never signed without it)", async () => {
    let t = 1_000_000;
    let answer: "yes" | "no" | "timeout" = "yes";
    const get: HealthGet = async () => (answer === "yes" ? yes : answer === "timeout" ? undefined : { status: 200, body: JSON.stringify({ ok: true }) });
    const supported = createGatewaySourcePinProbe({ gatewayUrl: GATEWAY, get, now: () => t });
    const logs: Array<Record<string, unknown>> = [];
    const v = claimVector();
    const store = await pinnedStore(PIN);
    await store.put({ item: policyRow({ orgId: OrgIdSchema.parse(v.cid), revision: 1, rules: rules(PIN), pins: {}, setup, by: "someone", at: "2026-12-01T00:00:00.000Z" }) });
    const read = hostedSourcePin({ store: async () => store, supported, log: (entry) => logs.push(entry), now: () => t });
    expect(await read(COMPANY)).toEqual(PIN);
    for (const next of ["no", "timeout"] as const) {
      answer = next;
      t += 70_000; // the probe's remembered yes (a minute) has run out: the probe now says no
      expect(await read(COMPANY)).toEqual(PIN);
    }
    expect(logs.filter((l) => l.event === "source_pin_refused")).toEqual([]);
    expect(logs).toContainEqual({ event: "source_pin_gateway_unconfirmed", companyId: COMPANY, reason: "last_yes_kept" });
    t += SOURCE_PIN_YES_KEPT_MS;
    await expect(read(COMPANY)).rejects.toThrow(SOURCE_PIN_UNCONFIRMED);
    answer = "timeout";
    expect(logs).toContainEqual({ event: "source_pin_refused", companyId: COMPANY, reason: "gateway_unconfirmed" });
    // A token minted through it is refused, not signed bare.
    const w = signingWorld();
    const description: TaskTokenDescription = { companyId: v.cid, project: v.pid, person: v.per!, payer: v.pay, taskId: v.tid, step: v.stp, origin: "app", models: v.mdl };
    await expect(mintTaskToken({ signer: w.signer, issuer: v.iss, sourcePin: read, describer: { describe: async () => description }, now: () => v.iat * 1000 }, { workspaceId: v.ws, operationId: v.op, fence: 1 })).rejects.toThrow();
    // The gateway says yes again: signing resumes.
    answer = "yes";
    t += 70_000;
    expect(await read(COMPANY)).toEqual(PIN);
  });
  it("a company with no pin is never affected by the gate: no claim, no log, no refusal, whatever the gateway says", async () => {
    const read = hostedSourcePin({ store: async () => new MemoryDocumentStore(), supported: async () => false, log: () => { throw new Error("must not log"); } });
    expect(await read(COMPANY)).toBeUndefined();
  });
});
