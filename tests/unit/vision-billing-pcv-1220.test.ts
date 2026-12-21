// PCV: the picture check's own model slot is billed EXACTLY ONCE per read, through the existing per-call path (core-host/hosted-tier-review.ts: its own billing run per call, TE2; the gateway's figure booked once), and the call
// the gateway receives is the slot's model (Sonnet 5.5), not the code review's Haiku. The whole read runs end to end: the reviews pass's picture check (`runVisionReviews`) over the hosted transport, with the hosted meter.
import { describe, expect, it, vi } from "vitest";
import { agentModelName } from "@agentx/contracts";
import { hostedTierReview } from "../../packages/broker/src/core-host/hosted-tier-review.js";
import { runVisionReviews, visionReviewsKey } from "../../packages/broker/src/core/build-step/vision-review.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { runPriceFor } from "../support/hosted-run-price.js";
import { signingWorld } from "../support/model-gateway.js";

vi.mock("../../packages/broker/src/core/task-flow/stage-machine.js", async (original) => ({ ...(await original<object>()), readWorkspace: async () => ({ id: "11111111-1111-4111-8111-111111111111", projectName: "demo" }) }));
vi.mock("../../packages/broker/src/core/task-flow/reads.js", async (original) => ({ ...(await original<object>()), workspaceOperations: async () => [{ kind: "task", id: "22222222-2222-4222-8222-222222222222", fence: 3, companyId: "org_corehost00000000000a" }] }));
vi.mock("../../packages/broker/src/core/model-gateway/describer.js", async (original) => ({ ...(await original<object>()), taskPayerOf: async () => ({ payer: { kind: "project", project: "demo" }, person: undefined, origin: "app", repairDraft: false }) }));

const COMPANY = "org_corehost00000000000a";
const HAIKU = { provider: "anthropic", modelId: "claude-haiku-5-5" } as const;
const SONNET = agentModelName({ provider: "anthropic", modelId: "claude-sonnet-5-5" });
const signer = signingWorld().signer;
const TASK_ROW = { pk: "TASK#t1", sk: "TASK", taskId: "t1", companyId: COMPANY, project: "demo", workspaceId: "w1", workflow: { stage: "WAIT_FOR_MERGE" } };
const TASK = { taskId: "t1", companyId: COMPANY, workspaceId: "ws-1", project: "demo" } as never;
const DIGEST = "d1";
const PLAN = { claims: [{ id: "c1", text: "The badge is green" }], pageChecks: [{ id: "pc1", route: "/orders", proves: ["c1"], expect: [{ kind: "visible", by: { text: "badge" } }] }] };
const PROOF = { plan: PLAN, pageAssertions: [{ id: "pc1.1", before: "fail", after: "pass" }], pictures: [{ page: "/orders", before: "evidence:aa", after: "evidence:bb", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 }, bytes: { before: 1, after: 1 } }] } as never;
const ANSWER = JSON.stringify({ pictures: [{ id: "p1", verdict: "looks_wrong", reason: "missing", region: null }, { id: "p2", verdict: "looks_right", reason: "matches_requirement", region: null }] });

function jpeg(width: number, height: number): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
}
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { op: string; mdl?: string[]; runPrice?: { model: string }; reviewer?: { kind: string; slot: string } };

async function world() {
  const quoted: string[] = [];
  const posts: Array<{ headers: Headers; body: string }> = [];
  const booked: Array<{ entryId: string } | object> = [];
  const fetchStub = (async (url: string | URL, init?: RequestInit) => {
    const where = new URL(String(url));
    if (where.pathname.endsWith("/rate-quote")) { const model = where.searchParams.get("model")!; quoted.push(model); return Response.json({ runPrice: { ...runPriceFor(model), companyId: COMPANY, expiresAt: Date.now() + 300_000 } }); }
    posts.push({ headers: new Headers(init?.headers), body: init?.body as string });
    return Response.json({ content: [{ type: "text", text: ANSWER }], usage: { input_tokens: 2_000, output_tokens: 40 } });
  }) as unknown as typeof fetch;
  const hostedRows = new Map<string, Record<string, unknown>>();
  const hostedStore = {
    get: async () => TASK_ROW, put: async ({ item }: { item: { pk: string; sk: string } }) => { hostedRows.set(`${item.pk}|${item.sk}`, item); },
    query: async ({ pk }: { pk: string }) => ({ items: [...hostedRows.values()].filter((row) => row["pk"] === pk) }), delete: async () => undefined, update: async () => ({ applied: true }),
  };
  const flow = { store: hostedStore, companyId: COMPANY, admission: { admit: async () => ({ allowed: true }) }, modelAccess: { route: async () => ({ alias: agentModelName(HAIKU) }) } };
  const built = hostedTierReview({
    env: { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example", ROVARA_CORE_AGENT_MODEL: agentModelName(HAIKU) }, taskTokens: () => ({ signer, issuer: "https://api.example/v1/auth" }), flow: flow as never, companyId: COMPANY, now: () => new Date(),
    taskRoomUsd: async () => 5, booking: { bookUsageReport: async (report) => { booked.push(report); return true; } }, fetch: fetchStub,
  })!;
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...workspaceKey(COMPANY, "ws-1"), companyId: COMPANY, entityType: "WORKSPACE" } });
  const deps = {
    store, companyId: COMPANY, now: () => new Date(),
    // The checking stage's rule picks the code review's Haiku, as on beta.
    // The code review's default, unlocked model (nobody set it), on an account that offers Sonnet 5.5 (PCV review: only then is it moved).
    stepModels: { choose: async () => ({ ok: true, step: { model: HAIKU, sameModelAsChecked: false, reason: "BUILTIN_DEFAULT" } }), offers: async () => true },
    tierReviewCall: built.call, tierReviewMeter: built.meter,
    browserEvidence: { pictureBytesOf: async () => jpeg(1280, 720) },
  } as never;
  return { deps, store, quoted, posts, booked };
}

describe("the picture check's own model slot, billed exactly once", () => {
  it("one read: one priced quote of the slot's model, one gateway call under its own billing run (tier_vision, Sonnet 5.5), one booking; asked again, nothing more is called or billed", async () => {
    const w = await world();
    expect(await runVisionReviews(w.deps, TASK, { workflow: { candidate: { digest: DIGEST } } as never, proof: PROOF })).toBe("reviewed");
    expect(w.posts, "one call to the gateway").toHaveLength(1);
    const token = claimsOf(w.posts[0]!.headers.get("x-api-key")!);
    expect(token.reviewer).toMatchObject({ kind: "tier_review", slot: "tier_vision" });
    expect(token.mdl, "the slot's model, not the code review's").toEqual([SONNET]);
    expect(token.runPrice?.model, "priced at the slot's model").toBe(SONNET);
    expect(new Set(w.quoted)).toEqual(new Set([SONNET]));
    expect(w.booked, "booked once").toHaveLength(1);
    expect((w.booked[0] as { entryId: string }).entryId).toBe(`tier-review:${token.op}`);
    const kept = await w.store.get(visionReviewsKey(workspaceKey(COMPANY, "ws-1"), DIGEST));
    expect((kept?.["reads"] as Record<string, { ran: boolean }>)["c1"]?.ran).toBe(true);
    // A paid read is never asked again: no second call, no second billing run.
    expect(await runVisionReviews(w.deps, TASK, { workflow: { candidate: { digest: DIGEST } } as never, proof: PROOF })).toBe("already");
    expect(w.posts).toHaveLength(1);
    expect(w.booked).toHaveLength(1);
  });
});
