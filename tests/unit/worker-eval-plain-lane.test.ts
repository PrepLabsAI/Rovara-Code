// PRODUCT-AI S3: the eval's calls on the plain-token rows (OpenAI, OpenRouter, Anthropic and, AI-STORES V3-4, the project's own OpenAI-compatible address). Worker, then the gateway's product route on the project's own key, one call at a time, with NO scope header (the gateway answers 404 to a
// scoped call on these wires). No network: every request goes to an injected fetch that answers like the gateway. The real model helper, the real bridge and the real stage meter are in the loop for the end-to-end tests.
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PRODUCT_PLAIN_ROWS, attestRovaraOnlyBaseCheckout, type EvalSpendGrant, type ModelEgressEvent, type ModelEgressFrame, type ModelEgressScope, type ProductPlainRow } from "@agentx/contracts";
import { createEvalGatewayAccess, EVAL_GATEWAY_SCOPE_HEADER } from "../../packages/worker/src/verification/eval-gateway-access.js";
import { createEvalMeter, type EvalModelHold } from "../../packages/worker/src/verification/eval-model-access.js";
import { openMeteredStage } from "../../packages/worker/src/verification/eval-spend-guard.js";
import { modelEgressFromEvalCall } from "../../packages/worker/src/verification/eval-runner.js";
import { createBridgedEvalExec, type FreshEvalSandbox, type FreshEvalSandboxRun } from "../../packages/worker/src/verification/eval-bridged-exec.js";
import { evalFramePin } from "../../packages/worker/src/verification/eval-wiring.js";
import { bridgeModelBackend } from "../../packages/worker/src/model-helper-bridge-backend.js";
import { startWorld, type World } from "../support/model-helper-world.js";

const GATEWAY = "https://gateway.example.test";
const TASK_TOKEN = "task-token-abcdefghijklmnop";
const SCOPE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const MODEL = "the-plan-model";
const grant: EvalSpendGrant = { company: "company-a", project: "project-a", selection: "eval", role: "owner", inputsDigest: "d".repeat(64), provider: "customer", connected: true, maxCalls: 400, maxCostMicros: 4_000_000 };
const enc = new TextEncoder();
const PATH: Record<ProductPlainRow, string> = { openai: "/v1/chat/completions", openrouter: "/v1/chat/completions", anthropic: "/v1/messages", endpoint: "/v1/chat/completions" };
const GATEWAY_PATH: Record<ProductPlainRow, string> = { openai: "/v1/product/openai/v1/chat/completions", openrouter: "/v1/product/openrouter/api/v1/chat/completions", anthropic: "/v1/product/anthropic/v1/messages", endpoint: "/v1/product/endpoint/v1/chat/completions" };
const frameOf = (row: ProductPlainRow, over: Partial<ModelEgressFrame> = {}): ModelEgressFrame => ({
  row, method: "POST", path: PATH[row], query: "",
  headers: [["content-type", "application/json"], ["accept", "application/json"], ["authorization", "Bearer rovara-test-key"], ["x-api-key", "rovara-test-key"], ["x-rovara-eval-scope", "forged"], ["anthropic-version", "2023-06-01"]],
  body: enc.encode(JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] })), ...over,
});
const geminiFrame = (): ModelEgressFrame => ({ row: "gemini", method: "POST", path: "/v1beta/models/gemini-2.5-flash:generateContent", query: "", headers: [["content-type", "application/json"]], body: enc.encode("{}") });

interface Sent { url: string; path: string; headers: Record<string, string>; body: Uint8Array; signal: AbortSignal | undefined }
type Answer = (sent: Sent, index: number) => Response | Promise<Response>;
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const OK = (): Response => json({ id: "x", choices: [] });
/** A gateway: the stage hold and release, the Gemini route (one NDJSON answer) and the plain-token routes. Records every request. */
function gateway(plain: Answer = OK, options: { /** What the task has settled on the product meter, read before each unscoped call. */ spent?: (calls: number) => Response | number; /** An older gateway: its hold answer does not say it scans the endpoint's answers. */ noScan?: boolean } = {}) {
  const sent: Sent[] = []; let calls = 0; let open = 0; let peak = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const body = init?.body instanceof Uint8Array ? init.body : typeof init?.body === "string" ? enc.encode(init.body) : new Uint8Array(0);
    const s: Sent = { url, path: new URL(url).pathname, headers, body, signal: init?.signal ?? undefined };
    sent.push(s);
    if (s.path === "/v1/product/eval/hold") { const asked = JSON.parse(new TextDecoder().decode(body)) as { calls: number; costMicros: number }; return json({ scope: SCOPE, calls: asked.calls, costMicros: asked.costMicros, expiresAt: 1, ...(options.noScan === true ? {} : { answerScan: ["endpoint"] }) }); }
    if (s.path === "/v1/product/eval/release") return json({ released: 0 });
    if (s.path === "/v1/product/eval/spent") { const answer = (options.spent ?? (() => 0))(calls); return typeof answer === "number" ? json({ costMicros: answer }) : answer; }
    if (/^\/v1\/product\/(?:openai|openrouter|anthropic|endpoint)\//u.test(s.path)) { open++; peak = Math.max(peak, open); try { return await plain(s, calls++); } finally { open--; } }
    const lines = [{ kind: "head", status: 200, headers: [["content-type", "application/json"]] }, { kind: "chunk", b64: Buffer.from("{}").toString("base64") }, { kind: "settle", status: 200, class: "ok", costMicros: 10, estimated: false }];
    return new Response(lines.map(l => JSON.stringify(l)).join("\n") + "\n", { status: 200, headers: { "content-type": "application/x-ndjson" } });
  }) as typeof fetch;
  const plainSent = () => sent.filter(s => /^\/v1\/product\/(?:openai|openrouter|anthropic|endpoint)\//u.test(s.path));
  const releases = () => sent.filter(s => s.path === "/v1/product/eval/release").map(s => JSON.parse(new TextDecoder().decode(s.body)) as { scope: string; calls: number; costMicros: number; unknown: boolean });
  return { fetchImpl, sent, plainSent, releases, peak: () => peak };
}
const accessOf = (g: ReturnType<typeof gateway>) => createEvalGatewayAccess(GATEWAY, async () => TASK_TOKEN, { fetch: g.fetchImpl });
async function holdOf(g: ReturnType<typeof gateway>, calls = 5, costMicros = 500): Promise<EvalModelHold> {
  const hold = await accessOf(g).hold({ grant, calls, costMicros });
  if (hold === undefined) throw new Error("no hold");
  return hold;
}
async function events(hold: EvalModelHold, frame: ModelEgressFrame, scope: ModelEgressScope = hold.scope, signal?: AbortSignal): Promise<ModelEgressEvent[]> {
  const out: ModelEgressEvent[] = [];
  for await (const e of hold.egress.forward(scope, frame, signal === undefined ? undefined : { signal })) out.push(e);
  return out;
}
const settleOf = (list: ModelEgressEvent[]) => list[list.length - 1] as Extract<ModelEgressEvent, { kind: "settle" }>;
const textOf = (list: ModelEgressEvent[]): string => Buffer.concat(list.flatMap(e => (e.kind === "chunk" ? [e.bytes] : []))).toString("utf8");

describe.each(PRODUCT_PLAIN_ROWS)("the %s lane of the stage's hold egress", (row) => {
  it("sends the call to the row's gateway path with the task token alone: no scope header, no sandbox credential, and settles cost 0 with the call counted", async () => {
    const g = gateway(); const hold = await holdOf(g);
    const out = await events(hold, frameOf(row));
    expect(g.plainSent()).toHaveLength(1);
    const call = g.plainSent()[0]!;
    expect(call.url).toBe(`${GATEWAY}${GATEWAY_PATH[row]}`);
    expect(call.headers[EVAL_GATEWAY_SCOPE_HEADER]).toBeUndefined();
    expect(call.headers["x-api-key"]).toBe(TASK_TOKEN);
    expect(JSON.stringify(call.headers)).not.toMatch(/rovara-test-key|forged|authorization/iu);
    expect(settleOf(out)).toMatchObject({ class: "ok", costMicros: 0 });
    await hold.release({ calls: 1, costMicros: 0, unknown: false });
    expect(g.releases()).toEqual([{ scope: SCOPE, calls: 1, costMicros: 0, unknown: false }]);
  });
  it("calls go one at a time, in the order they came (the gateway admits one call in flight per company and source)", async () => {
    const order: string[] = [];
    const g = gateway(async (_s, index) => { order.push(`start-${String(index)}`); await new Promise(resolve => setTimeout(resolve, 20)); order.push(`end-${String(index)}`); return OK(); });
    const hold = await holdOf(g);
    await Promise.all([events(hold, frameOf(row)), events(hold, frameOf(row)), events(hold, frameOf(row))]);
    expect(g.peak()).toBe(1);
    expect(order).toEqual(["start-0", "end-0", "start-1", "end-1", "start-2", "end-2"]);
  });
  it("the stage's second lines hold: a spent held count and a released hold refuse the call with the cap words before anything is sent", async () => {
    const g = gateway(); const hold = await holdOf(g, 1, 100);
    await events(hold, frameOf(row));
    const refused = await events(hold, frameOf(row));
    expect(settleOf(refused)).toMatchObject({ class: "cap", refusal: "cap", costMicros: 0 });
    expect(JSON.parse(textOf(refused))).toHaveProperty("error");
    expect(g.plainSent()).toHaveLength(1);
    await hold.release({ calls: 1, costMicros: 0, unknown: false });
    expect(settleOf(await events(hold, frameOf(row))).class).toBe("cap");
    expect(g.plainSent()).toHaveLength(1);
  });
  it("a call the caller stops reading before its settle stops the stage (the gateway meters the call itself, so the release is NOT unknown) and nothing more is sent", async () => {
    const g = gateway(); const hold = await holdOf(g);
    for await (const event of hold.egress.forward(hold.scope, frameOf(row))) { if (event.kind === "head") break; }
    expect(settleOf(await events(hold, frameOf(row))).class).toBe("cap");
    await hold.release({ calls: 1, costMicros: 0, unknown: false });
    expect(g.releases()[0]).toMatchObject({ unknown: false });
    expect(g.plainSent()).toHaveLength(1);
  });
  it("the product egress's own refusals reach the stage with fixed words and send nothing: another path, a query, a method, another row's frame, a wrong scope", async () => {
    const g = gateway(); const hold = await holdOf(g);
    const other = PRODUCT_PLAIN_ROWS.find(r => r !== row)!;
    const cases: ModelEgressFrame[] = [frameOf(row, { path: "/v1/embeddings" }), frameOf(row, { query: "x=1" }), frameOf(row, { method: "GET" }), frameOf(other, { row, path: PATH[row] === PATH[other] ? "/v1/files" : PATH[other] })];
    // Each refusal is a non-ok settle, which stops the stage (round 2): one hold per case.
    for (const frame of cases) expect(settleOf(await events(await holdOf(g), frame)), `${frame.method} ${frame.path}?${frame.query}`).toMatchObject({ class: "refused", costMicros: 0 });
    expect(g.plainSent()).toEqual([]);
    expect(settleOf(await events(hold, frameOf(row), Object.freeze({}) as ModelEgressScope)).refusal).toBe("not_found");
  });
  it("never lets the task token out in an answer: an echo is cut and the call reads as a provider error", async () => {
    const g = gateway(() => new Response(`{"echo":"${TASK_TOKEN}"}`, { status: 200, headers: { "content-type": "application/json" } }));
    const hold = await holdOf(g);
    const out = await events(hold, frameOf(row));
    expect(textOf(out)).not.toContain(TASK_TOKEN);
    expect(settleOf(out).class).toBe("provider_error");
  });
  it("a Gemini call in the same hold still goes under the stage's scope header; a plain call in the same hold never does", async () => {
    const g = gateway(); const hold = await holdOf(g);
    await events(hold, geminiFrame());
    await events(hold, frameOf(row));
    expect(g.sent.find(s => s.path.startsWith("/v1/product/gemini/"))!.headers[EVAL_GATEWAY_SCOPE_HEADER]).toBe(SCOPE);
    expect(g.plainSent()[0]!.headers[EVAL_GATEWAY_SCOPE_HEADER]).toBeUndefined();
    await hold.release({ calls: 2, costMicros: 10, unknown: false });
    expect(g.releases()[0]).toMatchObject({ calls: 2, costMicros: 10, unknown: false });
  });
});

describe("AI-STORES V3-4: the project's own address is a lane of its own", () => {
  it("an endpoint-row frame goes unscoped to the gateway's endpoint path only (never the OpenAI or OpenRouter route that shares its Chat path), and Responses on the endpoint row is refused before any request", async () => {
    const g = gateway(); const hold = await holdOf(g);
    expect(settleOf(await events(hold, frameOf("endpoint"))).class).toBe("ok");
    expect(g.plainSent().map(s => s.path)).toEqual(["/v1/product/endpoint/v1/chat/completions"]);
    expect(g.plainSent()[0]!.headers[EVAL_GATEWAY_SCOPE_HEADER]).toBeUndefined();
    const refused = await events(await holdOf(g), frameOf("endpoint", { path: "/v1/responses" }));
    expect(settleOf(refused)).toMatchObject({ class: "refused", costMicros: 0 });
    expect(g.plainSent()).toHaveLength(1);
  });
  it("the endpoint row's model pin is the row, the one Chat path and the plan's model in the body: the OpenAI row's frame, another model or a Responses path never passes it", () => {
    const pin = evalFramePin("endpoint", MODEL);
    expect(pin(frameOf("endpoint"))).toBe(true);
    expect(pin(frameOf("openai"))).toBe(false);
    expect(pin(frameOf("endpoint", { path: "/v1/responses" }))).toBe(false);
    expect(pin(frameOf("endpoint", { body: enc.encode(JSON.stringify({ model: "another-model" })) }))).toBe(false);
  });
});

describe("AI-STORES V3-4 round 4: an older gateway does not scan the endpoint's answers, so no endpoint call is sent to it", () => {
  it("a hold answer without answerScan: the endpoint row is refused with fixed words before any request and the stage stops; the other rows still go", async () => {
    const g = gateway(OK, { noScan: true });
    const hold = await holdOf(g);
    const refused = await events(hold, frameOf("endpoint"));
    expect(settleOf(refused)).toMatchObject({ class: "refused", refusal: "not_allowed", costMicros: 0 });
    expect(g.plainSent()).toEqual([]);
    expect(settleOf(await events(hold, frameOf("openai"))).class).toBe("cap");
    const other = await holdOf(g);
    expect(settleOf(await events(other, frameOf("openai"))).class).toBe("ok");
    expect(g.plainSent().map((s) => s.path)).toEqual(["/v1/product/openai/v1/chat/completions"]);
  });
  it("a hold answer that lists the endpoint (a gateway with the scan) sends it", async () => {
    const g = gateway(); const hold = await holdOf(g);
    expect(settleOf(await events(hold, frameOf("endpoint"))).class).toBe("ok");
    expect(g.plainSent().map((s) => s.path)).toEqual(["/v1/product/endpoint/v1/chat/completions"]);
  });
  it("an answerScan that is not a list naming the endpoint (a number, a string, another row) is no scan", async () => {
    for (const bad of [1, "endpoint", ["openai"], {}, null]) {
      const g = gateway(OK, { noScan: true });
      const inner = g.fetchImpl;
      const wrapped = (async (input: string | URL | Request, init?: RequestInit) => { const res = await inner(input, init); const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url; return url.endsWith("/v1/product/eval/hold") ? json({ ...(await res.json() as object), answerScan: bad }) : res; }) as typeof fetch;
      const hold = await createEvalGatewayAccess(GATEWAY, async () => TASK_TOKEN, { fetch: wrapped }).hold({ grant, calls: 5, costMicros: 500 });
      expect(settleOf(await events(hold!, frameOf("endpoint"))).class, JSON.stringify(bad)).toBe("refused");
    }
  });
});

describe("the lane is chosen by the row, not by a path the Gemini route could take", () => {
  it("a gemini-row frame with a plain row's path never reaches a plain gateway route", async () => {
    const g = gateway(); const hold = await holdOf(g);
    const out = await events(hold, { ...frameOf("openai"), row: "gemini" });
    expect(settleOf(out)).toMatchObject({ class: "refused", costMicros: 0 });
    expect(g.plainSent()).toEqual([]);
  });
});

describe("through the stage's meter: any plain-row call that did not answer ok makes the round Not run", () => {
  const classOf = async (row: ProductPlainRow, answer: Answer) => {
    const g = gateway(answer);
    const reservation = await createEvalMeter(accessOf(g)).reserve({ approval: grant, calls: 3, costMicros: 300 });
    const result = await reservation!.call(frameOf(row));
    await reservation!.close();
    return { result, g };
  };
  it.each(PRODUCT_PLAIN_ROWS)("%s: an ok call is counted with cost 0 and its events; a hold release gives back everything", async (row) => {
    const { result, g } = await classOf(row, OK);
    expect(result).toMatchObject({ class: "ok", calls: 1, costMicros: 0 });
    expect(result.events).toBeDefined();
    expect(g.releases()).toEqual([{ scope: SCOPE, calls: 1, costMicros: 0, unknown: false }]);
  });
  it.each([["provider_limited", 429, "rate_limit"], ["provider_quota", 429, "quota"], ["product_key_refused", 502, "key_refused"], ["budget_exceeded", 422, "cap"], ["busy", 429, "cap"], ["budget_held", 429, "rate_limit"]] as const)(
    "the gateway's %s answer (%i) is class %s and no events: the stage fails the round, never a failed question", async (type, status, cls) => {
      for (const row of PRODUCT_PLAIN_ROWS) {
        const { result } = await classOf(row, () => json({ error: { type, message: "x" } }, status));
        expect(result.class, `${row} ${type}`).toBe(cls);
        expect(result.events).toBeUndefined();
        expect(result.costMicros).toBe(0);
      }
    });
  it("the stage guard turns the first non-ok call into the round's one stated reason", async () => {
    const g = gateway(() => json({ error: { type: "provider_limited", message: "x" } }, 429));
    const stage = await openMeteredStage({ grant, meter: createEvalMeter(accessOf(g)), calls: 3, costMicros: 300 });
    await expect(stage!.call(frameOf("anthropic"))).rejects.toThrow();
    await stage!.close();
    expect(stage!.failure()).toBe("rate_limit");
    expect(stage!.usage()).toEqual({ calls: 1, costMicros: 0 });
  });
});

describe("end to end: the sandbox's SDK, the helper, the bridge, the stage and the gateway", () => {
  const roots: string[] = []; const worlds: World[] = [];
  afterEach(async () => {
    await Promise.all(worlds.splice(0).map(w => w.close()));
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });
  const location = { root: "/r", cwd: ".", argument: "report.json", notBeforeMs: 1 };
  interface Raw { status: number; headers: http.IncomingHttpHeaders; body: Buffer }
  const post = (base: string, path: string, headers: Record<string, string>, body: string): Promise<Raw> => new Promise((resolve, reject) => {
    const url = new URL(base);
    const req = http.request({ host: url.hostname, port: url.port, method: "POST", path, headers: { connection: "close", ...headers }, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c)); res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject); req.end(body);
  });
  /** What an SDK sends to the base URL the sandbox was given: a path under `/p/<row>/x/<token>` (OpenAI's SDK adds its operation to .../v1, Anthropic's adds /v1/messages). */
  const SDK_PATH: Record<ProductPlainRow, string> = { openai: "/v1/chat/completions", openrouter: "/v1/chat/completions", anthropic: "/v1/messages", endpoint: "/v1/chat/completions" };
  const SDK_HEADERS = { "content-type": "application/json", authorization: "Bearer rovara-test-key", "x-api-key": "rovara-test-key", "openai-organization": "org", "x-stainless-lang": "js", accept: "application/json" };

  async function run(row: ProductPlainRow, answer: Answer, bodies: string[]) {
    const root = await mkdtemp(join(tmpdir(), "s3-")); roots.push(root);
    const g = gateway(answer);
    const reservation = (await createEvalMeter(accessOf(g)).reserve({ approval: grant, calls: 5, costMicros: 500 }))!;
    const pin = evalFramePin(row, MODEL);
    const answers: Raw[] = [];
    const sandbox: FreshEvalSandbox = {
      available: () => true,
      async run(input: FreshEvalSandboxRun) {
        const world = await startWorld({ mode: "real", backend: bridgeModelBackend(input.model.socketPath) }); worlds.push(world);
        for (const body of bodies) answers.push(await post(world.base, `/p/${row}/x/${input.model.token}${SDK_PATH[row]}`, SDK_HEADERS, body));
        return { report: location, ...(input.side === "old" ? { attestation: attestRovaraOnlyBaseCheckout({ baseCommit: "a".repeat(40) }) } : {}) };
      },
    };
    const exec = createBridgedEvalExec({ sandbox, runDir: root, modelAllowed: pin });
    const outcome = await exec.run({ side: "new", ids: ["q1"], runs: 1, egress: modelEgressFromEvalCall(frame => reservation.call(frame)), scope: Object.freeze({}) as unknown as ModelEgressScope, signal: new AbortController().signal }).then(result => ({ result }), (error: unknown) => ({ error }));
    await reservation.close();
    return { g, answers, outcome };
  }
  const body = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] });

  it.each(PRODUCT_PLAIN_ROWS)("%s: a call reaches the gateway's route with the task token only as x-api-key, the sandbox's credentials stripped; the answer comes back whole; the release says one call at no cost", async (row) => {
    const { g, answers, outcome } = await run(row, () => json({ id: "ok", content: "hello" }), [body]);
    expect("result" in outcome && outcome.result.changedPromptCalls).toBe(1);
    expect(g.plainSent()).toHaveLength(1);
    expect(g.plainSent()[0]!.url).toBe(`${GATEWAY}${GATEWAY_PATH[row]}`);
    expect(g.plainSent()[0]!.headers).toEqual({ "content-type": "application/json", accept: "application/json", "x-api-key": TASK_TOKEN });
    expect(answers[0]!.status).toBe(200);
    expect(JSON.parse(answers[0]!.body.toString())).toMatchObject({ id: "ok" });
    expect(g.releases()).toEqual([{ scope: SCOPE, calls: 1, costMicros: 0, unknown: false }]);
    for (const answer of answers) expect(JSON.stringify(answer.headers) + answer.body.toString("latin1")).not.toContain(TASK_TOKEN);
  });
  it.each(PRODUCT_PLAIN_ROWS)("%s: a call for another model never leaves the worker: the pin fails the run before the stage or the gateway sees it", async (row) => {
    const { g, outcome } = await run(row, OK, [JSON.stringify({ model: "a-dearer-model", messages: [] })]);
    expect("error" in outcome).toBe(true);
    expect(g.plainSent()).toEqual([]);
  });
  it("a gateway refusal (the provider's limit) fails the round at the stage: the exec's run is the stage's, not a failed question", async () => {
    const root = await mkdtemp(join(tmpdir(), "s3-")); roots.push(root);
    const g = gateway(() => json({ error: { type: "provider_limited", message: "x" } }, 429));
    const stage = (await openMeteredStage({ grant, meter: createEvalMeter(accessOf(g)), calls: 3, costMicros: 300 }))!;
    const answers: Raw[] = [];
    const sandbox: FreshEvalSandbox = {
      available: () => true,
      async run(input) {
        const world = await startWorld({ mode: "real", backend: bridgeModelBackend(input.model.socketPath) }); worlds.push(world);
        answers.push(await post(world.base, `/p/openai/x/${input.model.token}/v1/chat/completions`, SDK_HEADERS, body));
        return { report: location };
      },
    };
    const exec = createBridgedEvalExec({ sandbox, runDir: root, modelAllowed: evalFramePin("openai", MODEL) });
    const outcome = await exec.run({ side: "new", ids: ["q1"], runs: 1, egress: modelEgressFromEvalCall(frame => stage.call(frame)), scope: Object.freeze({}) as unknown as ModelEgressScope, signal: new AbortController().signal }).then(r => ({ r }), (error: unknown) => ({ error }));
    await stage.close();
    expect("error" in outcome).toBe(true);
    expect(stage.failure()).toBe("rate_limit");
    // the stage threw at the first non-ok call, so the sandbox saw the helper's own failure, not a provider answer it could mistake for a failed question
    expect(answers[0]!.status).toBeGreaterThanOrEqual(500);
  });
});

describe.each(PRODUCT_PLAIN_ROWS)("round 2 (%s): a queued call is re-checked after the wait and the stage stops where it should", (row) => {
  const slow = (ms = 25): Answer => async () => { await new Promise(resolve => setTimeout(resolve, ms)); return OK(); };
  const all = (hold: EvalModelHold, n: number) => Promise.all(Array.from({ length: n }, () => events(hold, frameOf(row))));

  it("F1: a call whose cost is lost (the caller stops reading before its settle) leaves the calls queued behind it unsent", async () => {
    const g = gateway(slow()); const hold = await holdOf(g, 5, 1_000);
    const first = (async () => { for await (const event of hold.egress.forward(hold.scope, frameOf(row))) { if (event.kind === "head") break; } })();
    const queued = [events(hold, frameOf(row)), events(hold, frameOf(row))];
    await first;
    const out = await Promise.all(queued);
    expect(g.plainSent()).toHaveLength(1);
    for (const each of out) expect(settleOf(each)).toMatchObject({ class: "cap", refusal: "cap", costMicros: 0 });
    await hold.release({ calls: 1, costMicros: 0, unknown: false });
    // the refused calls were never sent, so they are not counted: one call, and no unknown cost (the gateway metered it)
    expect(g.releases()[0]).toMatchObject({ calls: 1, unknown: false });
  });
  it("F1: a release while calls are queued sends none of them", async () => {
    const g = gateway(slow(40)); const hold = await holdOf(g, 5, 1_000);
    const running = all(hold, 3);
    await new Promise(resolve => setTimeout(resolve, 10));
    await hold.release({ calls: 1, costMicros: 0, unknown: false });
    const out = await running;
    expect(g.plainSent()).toHaveLength(1);
    expect(out.slice(1).map(o => settleOf(o).class)).toEqual(["cap", "cap"]);
    expect(g.releases()).toHaveLength(1);
  });
  it.each([
    ["provider_limited", 429], ["provider_quota", 429], ["product_key_refused", 502], ["budget_exceeded", 422], ["busy", 429], ["budget_held", 429], ["provider_overloaded", 503], ["provider_error", 502], ["something_new", 500],
  ] as const)("F3: the gateway's %s answer (%i) stops the stage: nothing queued or later is sent", async (type, status) => {
    const g = gateway(async () => { await new Promise(resolve => setTimeout(resolve, 15)); return json({ error: { type, message: "x" } }, status); });
    const hold = await holdOf(g, 5, 1_000);
    const out = await all(hold, 3);
    expect(g.plainSent()).toHaveLength(1);
    expect(settleOf(out[0]!).class).not.toBe("ok");
    for (const each of out.slice(1)) expect(settleOf(each)).toMatchObject({ class: "cap", costMicros: 0 });
    expect(settleOf(await events(hold, frameOf(row))).class).toBe("cap");
    expect(g.plainSent()).toHaveLength(1);
  });
  it("F3: a call over its reservation (the gateway's overrun answer) stops the stage and is passed on as an overrun settle", async () => {
    const g = gateway(() => json({ error: { type: "budget_exceeded", message: "budget exceeded by one call" } }, 422));
    const hold = await holdOf(g, 5, 1_000);
    expect(settleOf(await events(hold, frameOf(row)))).toMatchObject({ class: "cap", overrun: true });
    expect(settleOf(await events(hold, frameOf(row))).class).toBe("cap");
    expect(g.plainSent()).toHaveLength(1);
  });
  it("F3: an ok call does not stop the stage", async () => {
    const g = gateway(); const hold = await holdOf(g, 5, 1_000);
    for (let i = 0; i < 3; i++) expect(settleOf(await events(hold, frameOf(row))).class).toBe("ok");
    expect(g.plainSent()).toHaveLength(3);
  });

  it("F2: the stage stops before a call that could take it past the approved dollars (what was spent since the first read plus the dearest call so far)", async () => {
    // Each call costs 40 on the product meter; the stage was approved for 100.
    const g = gateway(OK, { spent: (calls) => 500 + calls * 40 });
    const hold = await holdOf(g, 10, 100);
    const classes: string[] = [];
    for (let i = 0; i < 5; i++) classes.push(settleOf(await events(hold, frameOf(row))).class);
    // read 0 (first), send; read 40: 40 + 40 < 100, send; read 80: 80 + 40 >= 100, stop.
    expect(classes).toEqual(["ok", "ok", "cap", "cap", "cap"]);
    expect(g.plainSent()).toHaveLength(2);
    expect(g.sent.filter(s => s.path === "/v1/product/eval/spent").every(s => s.headers["x-api-key"] === TASK_TOKEN && s.headers[EVAL_GATEWAY_SCOPE_HEADER] === undefined)).toBe(true);
  });
  it("F2: spend before the stage opened is not the stage's (the first read is the baseline)", async () => {
    const g = gateway(OK, { spent: () => 9_000_000 });
    const hold = await holdOf(g, 10, 100);
    expect(settleOf(await events(hold, frameOf(row))).class).toBe("ok");
    expect(settleOf(await events(hold, frameOf(row))).class).toBe("ok");
  });
  it.each([
    ["a 503", () => json({ error: { type: "unavailable" } }, 503)],
    ["a 404 (a gateway that does not know the path)", () => json({ error: { type: "not_found" } }, 404)],
    ["an answer that is not JSON", () => new Response("x", { status: 200, headers: { "content-type": "text/plain" } })],
    ["no number", () => json({ costMicros: "7" })],
    ["a negative number", () => json({ costMicros: -1 })],
    ["a fraction", () => json({ costMicros: 1.5 })],
    ["a transport fault", () => { throw new Error("socket-secret"); }],
  ] as Array<[string, () => Response]>)("F2: a spend read that gives %s is a stop with nothing sent (never a guess)", async (_name, answer) => {
    const g = gateway(OK, { spent: answer });
    const hold = await holdOf(g, 5, 1_000);
    expect(settleOf(await events(hold, frameOf(row)))).toMatchObject({ class: "cap", costMicros: 0 });
    expect(settleOf(await events(hold, frameOf(row))).class).toBe("cap");
    expect(g.plainSent()).toEqual([]);
    await hold.release({ calls: 0, costMicros: 0, unknown: false });
    expect(g.releases()[0]).toMatchObject({ calls: 0, unknown: false });
  });
});

describe("round 2: every non-ok class fails the round at the exec, never a silent pass", () => {
  const roots: string[] = []; const worlds: World[] = [];
  afterEach(async () => {
    await Promise.all(worlds.splice(0).map(w => w.close()));
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });
  it.each([["provider_limited", 429, "rate_limit"], ["provider_quota", 429, "quota"], ["product_key_refused", 502, "key_refused"], ["budget_exceeded", 422, "cap"], ["provider_overloaded", 503, "overloaded"]] as const)(
    "a %s answer on the first call (%s) fails the run with the stage's reason and the second call is never sent", async (type, status, reason) => {
      const root = await mkdtemp(join(tmpdir(), "s3r2-")); roots.push(root);
      const g = gateway(() => json({ error: { type, message: "x" } }, status));
      const stage = (await openMeteredStage({ grant, meter: createEvalMeter(accessOf(g)), calls: 5, costMicros: 500 }))!;
      const sandbox: FreshEvalSandbox = {
        available: () => true,
        async run(input) {
          const world = await startWorld({ mode: "real", backend: bridgeModelBackend(input.model.socketPath) }); worlds.push(world);
          const body = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] });
          for (let i = 0; i < 2; i++) await new Promise<void>((resolve) => {
            const url = new URL(world.base);
            const req = http.request({ host: url.hostname, port: url.port, method: "POST", path: `/p/openai/x/${input.model.token}/v1/chat/completions`, headers: { "content-type": "application/json", connection: "close" }, agent: false }, res => { res.resume(); res.on("end", () => resolve()); });
            req.on("error", () => resolve()); req.end(body);
          });
          return { report: { root: "/r", cwd: ".", argument: "report.json", notBeforeMs: 1 } };
        },
      };
      const exec = createBridgedEvalExec({ sandbox, runDir: root, modelAllowed: evalFramePin("openai", MODEL) });
      const outcome = await exec.run({ side: "new", ids: ["q1"], runs: 1, egress: modelEgressFromEvalCall(frame => stage.call(frame)), scope: Object.freeze({}) as unknown as ModelEgressScope, signal: new AbortController().signal }).then(r => ({ r }), (error: unknown) => ({ error }));
      await stage.close();
      expect("error" in outcome).toBe(true);
      expect(stage.failure()).toBe(reason);
      expect(g.plainSent()).toHaveLength(1);
    });
});

describe.each(PRODUCT_PLAIN_ROWS)("round 3 (%s): a lost unscoped call stops the stage but never books the approved hold again", (row) => {
  const slow = (ms = 40): Answer => async () => { await new Promise(resolve => setTimeout(resolve, ms)); return OK(); };

  it("M1: one call sent and a queued one aborted before sending: the release says one call and unknown false, and nothing more goes out", async () => {
    const g = gateway(slow()); const hold = await holdOf(g, 5, 1_000);
    const stop = new AbortController();
    const first = events(hold, frameOf(row));
    const queued = events(hold, frameOf(row), hold.scope, stop.signal).then(out => ({ out }), (error: unknown) => ({ error }));
    await new Promise(resolve => setTimeout(resolve, 10));
    stop.abort();
    expect(settleOf(await first).class).toBe("ok");
    expect("error" in await queued).toBe(true);
    expect(g.plainSent()).toHaveLength(1);
    // the stage stops (nothing more is sent), and the hold is released as it is
    expect(settleOf(await events(hold, frameOf(row))).class).toBe("cap");
    await hold.release({ calls: 1, costMicros: 0, unknown: false });
    expect(g.releases()).toEqual([{ scope: SCOPE, calls: 1, costMicros: 0, unknown: false }]);
  });
  it("M1: a call the caller stops reading mid-answer (sent, cost metered by the gateway itself) stops the stage and the release still says unknown false, even when the meter reports unknown", async () => {
    const g = gateway(); const hold = await holdOf(g, 5, 1_000);
    for await (const event of hold.egress.forward(hold.scope, frameOf(row))) { if (event.kind === "head") break; }
    expect(settleOf(await events(hold, frameOf(row))).class).toBe("cap");
    await hold.release({ calls: 1, costMicros: 0, unknown: true });
    expect(g.releases()).toEqual([{ scope: SCOPE, calls: 1, costMicros: 0, unknown: false }]);
    expect(g.plainSent()).toHaveLength(1);
  });
  it("M1: through the stage's meter, a call that runs past the call deadline is cut, stops the stage, and the release is unknown false (the gateway meters the call; the hold is not booked on top)", async () => {
    const g = gateway(slow(300));
    const reservation = (await createEvalMeter(accessOf(g), { callTimeoutMs: 30 }).reserve({ approval: grant, calls: 3, costMicros: 300 }))!;
    const result = await reservation.call(frameOf(row));
    expect(result.class).toBe("provider_error");
    await reservation.close();
    expect(g.releases()).toHaveLength(1);
    expect(g.releases()[0]).toMatchObject({ unknown: false });
  });
  it("M1: a stage that used a scoped (Gemini) call keeps the old rule: a lost scoped call is unknown", async () => {
    const g = gateway(); const hold = await holdOf(g, 5, 1_000);
    for await (const event of hold.egress.forward(hold.scope, geminiFrame())) { if (event.kind === "head") break; }
    await hold.release({ calls: 1, costMicros: 0, unknown: false });
    expect(g.releases()[0]).toMatchObject({ unknown: true });
  });
  it("M2: $1 approved at $0.40 a call: at most two calls go out when the gateway's meter is written before each answer ends", async () => {
    const g = gateway(OK, { spent: (calls) => calls * 400_000 });
    const hold = await holdOf(g, 10, 1_000_000);
    const classes: string[] = [];
    for (let i = 0; i < 5; i++) classes.push(settleOnce(await events(hold, frameOf(row))));
    expect(classes).toEqual(["ok", "ok", "cap", "cap", "cap"]);
    expect(g.plainSent()).toHaveLength(2);
  });
});
const settleOnce = (list: ModelEgressEvent[]): string => settleOf(list).class;
