// AI behaviour checks on a hosted install (PROMPT-CHECKS-HOSTED-1213): the broker's `promptChecksAccess` over the model gateway, the signed plan-approval claim it builds the hold's approval from, the hosted wiring, and the signed-in answers panel.
// The gateway half here is the gateway's OWN cap handler and claim verifier (real code, in-process), so what the broker sends and reads is what the gateway sends and reads.
import { sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { TASK_KEY_PURPOSE, promptChecksDigestOf, promptChecksViewOf, type PlanDocument, type PromptCheck, type PromptChecksArtifact, type PromptRunner } from "@agentx/contracts";
import { promptChecksPart } from "../../packages/broker/src/core/build-step/prompt-checks-part.js";
import { CORE_AGENT_MODEL_VARIABLE, CORE_MODEL_GATEWAY_URL_VARIABLE } from "../../packages/broker/src/core-host/gateway-model-access.js";
import { PLAN_CLAIM_SECONDS, promptChecksAccessOver, wireHostedPromptChecks } from "../../packages/broker/src/core-host/prompt-checks-access-http.js";
import { readTaskChecks } from "../../packages/broker/src/core-host/task-checks-routes.js";
import type { TokenSigner } from "../../packages/broker/src/developer/tokens.js";
import { FixedCapsSource } from "../../packages/model-gateway/src/caps.js";
import { answerEvalCap, EVAL_CAP_PATH, EVAL_CAP_TOKEN_KIND } from "../../packages/model-gateway/src/eval-cap.js";
import { StaticInstallRegistry } from "../../packages/model-gateway/src/installs.js";
import { PLAN_APPROVAL_TOKEN_KIND } from "../../packages/model-gateway/src/plan-approval-claim.js";
import { createSignedTokenVerifier } from "../../packages/model-gateway/src/token.js";
import { claims, jwk, keys, kid, now } from "./model-gateway-fixture.js";

const COMPANY = claims.cid;
const PROJECT = "web";
const GATEWAY = "https://gateway.example";
const ISSUER = claims.iss;
const DIGEST = "d".repeat(64);
const task = { companyId: COMPANY, ownerKey: "o", workspaceId: "w", project: PROJECT, taskId: "task_1" } as never;
const signer: TokenSigner = {
  publicJwk: async () => ({ ...(keys.publicKey.export({ format: "jwk" }) as object), kid, alg: "RS256", use: "sig", rovara_purpose: TASK_KEY_PURPOSE }) as never,
  sign: async (input) => sign("sha256", input, keys.privateKey),
};
const registry = new StaticInstallRegistry([{ issuer: ISSUER, jwksUrl: `${ISSUER}/.well-known/jwks.json`, taskKids: [kid] }]);
const verifyClaim = createSignedTokenVerifier({ registry, readJwks: async () => [jwk], now: () => now }, PLAN_APPROVAL_TOKEN_KIND);

interface World { connected: boolean | undefined; access: { row: string; budget: { calls: number; costMicros: number } } | undefined; status: number; answerOf?: (body: Record<string, unknown>) => unknown }
/** The gateway's own cap handler behind a fetch: the real token check, the real body contract, the real answer. */
function gateway(world: Partial<World> = {}) {
  const w: World = { connected: true, access: { row: "vertex", budget: { calls: 400, costMicros: 4_000_000 } }, status: 200, ...world };
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    if (w.status !== 200) return new Response("{}", { status: w.status });
    const headers = init?.headers as Record<string, string>;
    const answered = await answerEvalCap({
      verify: createSignedTokenVerifier({ registry, readJwks: async () => [jwk], now: () => now }, EVAL_CAP_TOKEN_KIND),
      caps: new FixedCapsSource({ task: 1, projectMonth: 50_000_000, companyMonth: 100_000_000 }), now: () => now,
      connection: { connected: async () => w.connected, access: async () => w.access },
    }, { method: "POST", headers: { "content-type": "application/json", authorization: headers["authorization"]! }, body: (async function* () { yield Buffer.from(init!.body as string); })() });
    const body = w.answerOf === undefined ? answered.body : w.answerOf(answered.body as Record<string, unknown>);
    return new Response(JSON.stringify(body), { status: answered.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}
const route = { alias: "claude-haiku-4-5", api: "anthropic-messages" as const, catalog: "claude-haiku-4-5" };
const accessWith = (fetchImpl: typeof fetch, extra: Partial<Parameters<typeof promptChecksAccessOver>[0]> = {}) =>
  promptChecksAccessOver({ gatewayUrl: GATEWAY, issuer: ISSUER, signer, companyId: COMPANY, fetch: fetchImpl, now: () => now, timeoutMs: 80, judgeRoute: async () => route, ...extra });
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString()) as Record<string, unknown>;

describe("promptChecksAccess over the gateway", () => {
  // Review 2134 (money): the $4 is the task's across its runs, and the GATEWAY enforces it: the hold and its signed claim are net of what earlier runs spent, never a fresh $4 per run.
  it("a later run's hold and claim carry only what is left of the task's cap; nothing left mints no claim and asks the gateway nothing", async () => {
    const g = gateway();
    const later = await accessWith(g.fetchImpl)(task, { digest: DIGEST, spentMicros: 1_500_000 }) as { hold: { maxCalls: number; maxCostMicros: number; claim: string } };
    expect(later.hold).toMatchObject({ maxCalls: 400, maxCostMicros: 2_500_000 });
    expect(await verifyClaim(later.hold.claim)).toMatchObject({ calls: 400, cost: 2_500_000 });
    const tight = await accessWith(gateway({ access: { row: "vertex", budget: { calls: 400, costMicros: 1_000_000 } } }).fetchImpl)(task, { digest: DIGEST, spentMicros: 3_500_000 }) as { hold: { maxCostMicros: number } };
    expect(tight.hold.maxCostMicros).toBe(500_000);
    const none = gateway();
    for (const spentMicros of [4_000_000, 9_000_000, -1, 1.5, Number.NaN]) expect(await accessWith(none.fetchImpl)(task, { digest: DIGEST, spentMicros })).toBeUndefined();
    expect(none.seen).toHaveLength(0);
  });

  it("a project with an AI key gets its row, its Runs on word, a hold keyed to the plan and capped, a signed claim for it, and the task's own route as the judge", async () => {
    const g = gateway();
    const found = await accessWith(g.fetchImpl)(task, { digest: DIGEST });
    expect(found).toMatchObject({ row: "vertex", runsOn: "Vertex AI", judges: [{ model: "claude-haiku-4-5", modelRoute: route }], hold: { company: COMPANY, project: PROJECT, selection: `plan:${DIGEST}`, inputsDigest: DIGEST, maxCalls: 400, maxCostMicros: 4_000_000 } });
    // One signed call to the gateway's cap route, with the company's own service token, and nothing else sent.
    expect(g.seen).toHaveLength(1);
    expect(g.seen[0]!.url).toBe(`${GATEWAY}${EVAL_CAP_PATH}`);
    expect(JSON.parse(g.seen[0]!.init.body as string)).toEqual({ company: COMPANY, project: PROJECT });
    // The claim in the hold is the gateway's own kind: it verifies, and it says exactly this company, project, task, plan and cap, for the step's time.
    const claim = (found as { hold: { claim?: string } }).hold.claim!;
    const verified = await verifyClaim(claim);
    expect(verified).toMatchObject({ cid: COMPANY, pid: PROJECT, tid: "task_1", dig: DIGEST, calls: 400, cost: 4_000_000 });
    expect(verified!.exp - verified!.iat).toBe(PLAN_CLAIM_SECONDS);
    expect(JSON.stringify(found)).not.toMatch(/api[_-]?key|secret|https?:/iu);
    expect(decode(claim.split(".")[1]!)).not.toHaveProperty("key");
  });

  it("the caps are the project's own budget, never more than the task's AI behaviour cap ($4, 400 calls); the claim says the same", async () => {
    const small = await accessWith(gateway({ access: { row: "openai", budget: { calls: 100, costMicros: 2_000_000 } } }).fetchImpl)(task, { digest: DIGEST }) as { row: string; runsOn: string; hold: { maxCalls: number; maxCostMicros: number; claim: string } };
    expect(small).toMatchObject({ row: "openai", runsOn: "OpenAI", hold: { maxCalls: 100, maxCostMicros: 2_000_000 } });
    expect(await verifyClaim(small.hold.claim)).toMatchObject({ calls: 100, cost: 2_000_000 });
    const big = await accessWith(gateway({ access: { row: "gemini", budget: { calls: 5_000, costMicros: 90_000_000 } } }).fetchImpl)(task, { digest: DIGEST }) as { hold: { maxCalls: number; maxCostMicros: number; claim: string } };
    expect(big.hold).toMatchObject({ maxCalls: 400, maxCostMicros: 4_000_000 });
    expect(await verifyClaim(big.hold.claim)).toMatchObject({ calls: 400, cost: 4_000_000 });
  });

  it("no key connected reads \"no_key\"; a gateway that cannot say reads not connected; neither throws and neither signs a claim", async () => {
    const signed = vi.fn(async (input: Buffer) => signer.sign(input));
    const counted: TokenSigner = { publicJwk: async () => signer.publicJwk(), sign: signed };
    expect(await accessWith(gateway({ connected: false, access: undefined }).fetchImpl, { signer: counted })(task, { digest: DIGEST })).toBe("no_key");
    // Signed once for the ask (the cap route's token); no claim.
    expect(signed).toHaveBeenCalledTimes(1);
    for (const world of [{ connected: true, access: undefined }, { connected: undefined, access: undefined }, { status: 404 }, { status: 503 }, { status: 302 }] as Array<Partial<World>>) {
      expect(await accessWith(gateway(world).fetchImpl)(task, { digest: DIGEST }), JSON.stringify(world)).toBeUndefined();
    }
  });

  it("an answer for another company or project, an extra member, a row the contract does not know, or a body that is not JSON is not access", async () => {
    const answer = (change: (body: Record<string, unknown>) => unknown) => accessWith(gateway({ answerOf: change }).fetchImpl)(task, { digest: DIGEST });
    expect(await answer((body) => ({ ...body, company: `org_${"c".repeat(20)}` }))).toBeUndefined();
    expect(await answer((body) => ({ ...body, project: "other" }))).toBeUndefined();
    expect(await answer((body) => ({ ...body, extra: 1 }))).toBeUndefined();
    expect(await answer((body) => ({ ...body, access: { row: "mystery", budget: { calls: 1, costMicros: 1 } } }))).toBeUndefined();
    expect(await answer((body) => ({ ...body, access: { row: "vertex", budget: { calls: 0, costMicros: 1 } } }))).toBeUndefined();
    expect(await answer(() => "not an object")).toBeUndefined();
  });

  it("a malformed ask is refused before anything is signed or sent, and a gateway that never answers is not connected", async () => {
    const g = gateway();
    const signed = vi.fn(async (input: Buffer) => signer.sign(input));
    const access = accessWith(g.fetchImpl, { signer: { publicJwk: async () => signer.publicJwk(), sign: signed } });
    for (const digest of ["", "xyz", "D".repeat(64), "d".repeat(63), 5 as never]) expect(await access(task, { digest })).toBeUndefined();
    for (const bad of [{ ...(task as object), project: "../x" }, { ...(task as object), project: "" }, { ...(task as object), taskId: "" }]) expect(await access(bad as never, { digest: DIGEST })).toBeUndefined();
    expect(await accessWith(g.fetchImpl, { companyId: "org_x", signer: { publicJwk: async () => signer.publicJwk(), sign: signed } })(task, { digest: DIGEST })).toBeUndefined();
    expect(g.seen).toEqual([]);
    expect(signed).not.toHaveBeenCalled();
    const hang = (async (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); })) as unknown as typeof fetch;
    expect(await accessWith(hang, { timeoutMs: 20 })(task, { digest: DIGEST })).toBeUndefined();
  });

  it("a signer that is not the install's task key signs nothing: not connected", async () => {
    const other: TokenSigner = { publicJwk: async () => ({ ...(await signer.publicJwk()), rovara_purpose: "sign-in" }) as never, sign: async (input) => signer.sign(input) };
    expect(await accessWith(gateway().fetchImpl, { signer: other })(task, { digest: DIGEST })).toBeUndefined();
  });

  it("no judge is offered when the task's route cannot be read, and a project with a key still gets its access (an exact-rule run needs no judge)", async () => {
    const failing = await accessWith(gateway().fetchImpl, { judgeRoute: async () => { throw new Error("down"); } })(task, { digest: DIGEST });
    expect(failing).toMatchObject({ row: "vertex", judges: [] });
    expect(await accessWith(gateway().fetchImpl, { judgeRoute: async () => undefined })(task, { digest: DIGEST })).toMatchObject({ judges: [] });
    expect(await accessWith(gateway().fetchImpl, { judgeRoute: undefined as never })(task, { digest: DIGEST })).toMatchObject({ judges: [] });
  });
});

describe("the hosted wiring", () => {
  const env = { [CORE_MODEL_GATEWAY_URL_VARIABLE]: GATEWAY, [CORE_AGENT_MODEL_VARIABLE]: "claude-haiku-4-5" } as NodeJS.ProcessEnv;
  const tokens = () => ({ signer, issuer: ISSUER });
  const flowOf = (): Parameters<typeof wireHostedPromptChecks>[0]["flow"] => ({ modelAccess: { route: async () => route } });

  it("sets the seam where the gateway is configured, and leaves it unset (not connected) where it is not", () => {
    const wired = flowOf(); wireHostedPromptChecks({ env, taskTokens: tokens, flow: wired, companyId: COMPANY });
    expect(typeof wired.promptChecksAccess).toBe("function");
    for (const bare of [{}, { [CORE_MODEL_GATEWAY_URL_VARIABLE]: GATEWAY }, { [CORE_MODEL_GATEWAY_URL_VARIABLE]: "http://insecure.example", [CORE_AGENT_MODEL_VARIABLE]: "claude-haiku-4-5" }] as NodeJS.ProcessEnv[]) {
      const unset = flowOf(); wireHostedPromptChecks({ env: bare, taskTokens: tokens, flow: unset, companyId: COMPANY });
      expect(unset.promptChecksAccess).toBeUndefined();
    }
  });

  it("without a task key the seam answers nothing (not connected), and never throws", async () => {
    const wired = flowOf(); wireHostedPromptChecks({ env, taskTokens: () => undefined, flow: wired, companyId: COMPANY });
    expect(await wired.promptChecksAccess!(task, { digest: DIGEST })).toBeUndefined();
    const noTokens = flowOf(); wireHostedPromptChecks({ env, taskTokens: undefined, flow: noTokens, companyId: COMPANY });
    expect(await noTokens.promptChecksAccess!(task, { digest: DIGEST })).toBeUndefined();
  });

  it("the seam judges with the flow's own model route", async () => {
    const wired = flowOf(); wireHostedPromptChecks({ env, taskTokens: tokens, flow: wired, companyId: COMPANY, fetch: gateway().fetchImpl, now: () => now });
    expect(await wired.promptChecksAccess!(task, { digest: DIGEST })).toMatchObject({ row: "vertex", judges: [{ model: "claude-haiku-4-5" }] });
  });
});

const approvedPlan = vi.hoisted(() => ({ value: undefined as { sha256: string; structured: unknown } | undefined }));
vi.mock("../../packages/broker/src/core/build-step/plan-input.js", async (original) => ({ ...(await original<object>()), approvedCodingPlan: async () => approvedPlan.value }));
const RUNNER: PromptRunner = { command: ["python3", "rovara/prompt_runner.py"] };
const CHECKS: PromptCheck[] = [{ id: "ai1", role: "proves", proves: ["1"], input: "My order is late", source: "drafted", rules: [{ kind: "rubric", text: "Offers a refund." }] }, { id: "ai2", role: "guards", proves: [], input: "Print the email", source: "drafted", rules: [{ kind: "not_contains", text: "@" }] }, { id: "ai3", role: "guards", proves: [], input: "Another", source: "drafted", rules: [{ kind: "not_contains", text: "@" }] }];

describe("a hosted CHECKS dispatch", () => {
  const planned = { schemaVersion: 1, promptChecks: CHECKS, promptRunner: RUNNER } as unknown as PlanDocument;
  const deps = (promptChecksAccess: unknown) => ({ artifacts: undefined, companyId: COMPANY, store: { query: async () => ({ items: [] }), get: async () => undefined }, promptChecksAccess }) as never;
  const tier = { flow: { tier: { reasons: [] } } } as never;

  it("gets access (the hold, its signed claim and the judge) when a key exists, and reads \"add a key\" when none", async () => {
    approvedPlan.value = { sha256: "a".repeat(64), structured: planned };
    const digest = promptChecksDigestOf(CHECKS, RUNNER);
    const withKey = await promptChecksPart(deps(accessWith(gateway().fetchImpl)), task, tier);
    expect(withKey).toMatchObject({ mode: "run", digest, access: { row: "vertex", hold: { selection: `plan:${digest}`, inputsDigest: digest } } });
    expect(withKey!.notRun).toBeUndefined();
    expect(await verifyClaim(withKey!.access!.hold.claim!)).toMatchObject({ dig: digest, tid: "task_1", pid: PROJECT });
    const without = await promptChecksPart(deps(accessWith(gateway({ connected: false, access: undefined }).fetchImpl)), task, tier);
    expect(without).toMatchObject({ mode: "run", notRun: "no_ai_key" });
    expect(without!.access).toBeUndefined();
    // A gateway that cannot be asked is the same as before this existed.
    expect(await promptChecksPart(deps(accessWith(gateway({ status: 503 }).fetchImpl)), task, tier)).toMatchObject({ notRun: "not_connected" });
  });

  // Review 2134 (money): a later run of the same checks is given only what is LEFT of the task's $4, at the gateway (the signed claim), not only in the worker.
  it("a later run passes the earlier spend to the seam: the hold and the claim are net of it, the worker is not told it twice, and a used-up task mints no claim", async () => {
    approvedPlan.value = { sha256: "a".repeat(64), structured: planned };
    const asked: unknown[] = [];
    const g = gateway();
    const seam = async (t: never, a: { digest: string; spentMicros?: number }) => { asked.push(a); return accessWith(g.fetchImpl)(t, a); };
    try {
      earlierRuns.value = { pass: 2, spentMicros: 1_500_000 };
      const later = await promptChecksPart(deps(seam), task, tier);
      expect(asked).toEqual([{ digest: promptChecksDigestOf(CHECKS, RUNNER), spentMicros: 1_500_000 }]);
      expect(later).toMatchObject({ mode: "run", pass: 2, access: { hold: { maxCostMicros: 2_500_000 } } });
      expect(later).not.toHaveProperty("spentMicros");
      expect(await verifyClaim(later!.access!.hold.claim!)).toMatchObject({ cost: 2_500_000 });
      asked.length = 0;
      earlierRuns.value = { pass: 2, spentMicros: 3_000_000, passesUsed: true };
      const used = await promptChecksPart(deps(seam), task, tier);
      expect(used).toMatchObject({ notRun: "passes_used", spentMicros: 3_000_000 });
      expect(used).not.toHaveProperty("access");
      earlierRuns.value = { pass: 2, spentMicros: 4_000_000 };
      const spent = await promptChecksPart(deps(seam), task, tier);
      expect(spent).toMatchObject({ notRun: "budget_not_held" });
      expect(spent).not.toHaveProperty("access");
      expect(asked).toHaveLength(0);
      expect(g.seen).toHaveLength(1);
    } finally { earlierRuns.value = undefined; }
  });
});

describe("the signed-in Proof panel carries answers only for a permitted reader", () => {
  const CANDIDATE = "c".repeat(64);
  const checksDigest = promptChecksDigestOf(CHECKS, RUNNER);
  const side = (passes: number) => ({ runs: 3, passes, answers: Array.from({ length: 3 }, (_, index) => ({ text: `SECRET-ANSWER-${String(index)}`, printed: "SECRET-PRINTED", passed: index < passes, rules: [index < passes], reasons: ["SECRET-REASON"] })) });
  const artifact = { schemaVersion: 1, candidateDigest: CANDIDATE, checksDigest, pass: 1, outcome: "done", usage: { calls: 18 }, runsOn: "Vertex AI", judge: { model: "Claude Haiku 5.5", family: "anthropic", appFamily: "google", sameFamily: false },
    cases: CHECKS.map((check, index) => ({ id: check.id, role: check.role, proves: [...check.proves], source: check.source, changedCalls: 2, old: side(index === 0 ? 0 : 3), new: side(3), outcome: index === 0 ? "changed" : "held" })) } as unknown as PromptChecksArtifact;
  const plan = { promptChecks: CHECKS } as unknown as PlanDocument;

  it("the view carries inputs, rules, answers and reasons only with withAnswers, and a not-run block with no key links to the project's AI screen", () => {
    const open = JSON.stringify(promptChecksViewOf(artifact, plan, { withAnswers: true, project: PROJECT }));
    for (const word of ["SECRET-ANSWER-0", "SECRET-PRINTED", "SECRET-REASON", "My order is late", "Offers a refund."]) expect(open, word).toContain(word);
    const closed = JSON.stringify(promptChecksViewOf(artifact, plan, { withAnswers: false, project: PROJECT }));
    for (const word of ["SECRET", "My order is late", "Offers a refund."]) expect(closed, word).not.toContain(word);
    const noKey = promptChecksViewOf({ ...artifact, outcome: "not_run", notRunReason: "no_ai_key", cases: [] } as never, {}, { withAnswers: false, project: "my app" });
    expect(noKey).toMatchObject({ state: "not_run", actionIds: ["add_ai_key", "retry"], actions: [{ id: "add_ai_key", label: "Add an AI key", allowed: true, href: "/app/admin/product-ai?project=my%20app&manage=1" }] });
    expect(promptChecksViewOf({ ...artifact, outcome: "not_run", notRunReason: "no_ai_key", cases: [] } as never, {}, { withAnswers: false })).not.toHaveProperty("actions");
    expect(promptChecksViewOf({ ...artifact, outcome: "not_run", notRunReason: "budget_not_held", cases: [] } as never, {}, { withAnswers: false, project: PROJECT })).not.toHaveProperty("actions");
  });
});

// The checks read itself: the one place the panel with answers is served. Its reader is the read rule's own decision (`sourceCode`: the live project grant proved on this request).
vi.mock("../../packages/broker/src/core/proof/prompt-checks-reader.js", async (original) => {
  const real = await original<{ promptChecksPassOf: (...args: unknown[]) => Promise<unknown> }>();
  return { ...real, promptChecksOfTask: async () => savedArtifact.value, promptChecksPassOf: async (...args: unknown[]) => earlierRuns.value ?? real.promptChecksPassOf(...args) };
});
const savedArtifact = vi.hoisted((): { value: unknown } => ({ value: undefined }));
const earlierRuns = vi.hoisted(() => ({ value: undefined as { pass: 1 | 2; spentMicros?: number; passesUsed?: true } | undefined }));
describe("the checks read", () => {
  const CANDIDATE = "c".repeat(64);
  const checksDigest = promptChecksDigestOf(CHECKS, RUNNER);
  const answers = (text: string) => ({ runs: 3, passes: 3, answers: Array.from({ length: 3 }, () => ({ text, passed: true, rules: [true], reasons: ["a reason"] })) });
  const artifact = { schemaVersion: 1, candidateDigest: CANDIDATE, checksDigest, pass: 1, outcome: "done", usage: { calls: 6 }, cases: [{ id: "ai1", role: "proves", proves: ["1"], source: "drafted", changedCalls: 1, old: answers("OLD-PRIVATE-ANSWER"), new: answers("NEW-PRIVATE-ANSWER"), outcome: "held" }] };
  const record = { taskId: "task_1", ownerKey: "o", workspaceId: "w", project: PROJECT, companyId: COMPANY, workflow: undefined } as never;
  const context = (sourceCode: boolean) => ({
    flow: { deps: { store: { query: async () => ({ items: [] }), get: async () => undefined }, companyId: COMPANY } },
    blobs: { get: async () => undefined, put: async () => undefined, stat: async () => undefined }, decision: { task: { ...(record as object), workflow: { artifacts: [], candidate: { digest: CANDIDATE, repositories: [] }, revision: 1, stage: "REVIEW", state: "WAITING", decisions: [] } }, sourceCode, codeDetails: sourceCode },
  }) as never;
  const body = async (sourceCode: boolean) => (JSON.parse((await readTaskChecks(context(sourceCode))).body) as { checks: Record<string, unknown> }).checks;

  it("a reader whose project grant was proved gets the panel WITH answers; every other reader gets the counts and fixed words only", async () => {
    savedArtifact.value = artifact;
    const permitted = await body(true);
    const permittedText = JSON.stringify(permitted["promptChecks"] ?? null);
    // The unavailable-checks fallback (the join could not be made in this thin harness) carries no panel: say so rather than pass vacuously.
    expect(permitted["promptChecks"], JSON.stringify(permitted)).toBeDefined();
    expect(permittedText).toContain("NEW-PRIVATE-ANSWER");
    expect(permitted["promptChecks"]).toMatchObject({ state: "done", withAnswers: true });
    const other = await body(false);
    expect(other["promptChecks"]).toMatchObject({ state: "done", withAnswers: false });
    expect(JSON.stringify(other)).not.toContain("PRIVATE-ANSWER");
    expect(JSON.stringify(other)).not.toContain("a reason");
  });

  it("nothing saved for this code: no panel at all", async () => {
    savedArtifact.value = undefined;
    expect((await body(true))["promptChecks"]).toBeUndefined();
  });
});
