// OP-CUT 1225, F4: the page-check review and the picture check asked again after a reply they could not read, also when it visibly said "no". Both run through their real runners (`runPageMeasureReviews`, `runVisionReviews`) with a
// scripted reviewer, over several passes whose later answers all agree. The principle (as the test review's): a reply that arrived with any text and does not read is final "couldn't check", never a second draw; a CUT answer is asked
// again only by the cut-start rule (`cutAskOf`) and, for a requirement, only while what is visible is no "no". The picture check can only LOWER, so (round 5) a visible no for a NEW picture is kept as a read, and what shows none is asked again as on mainline (`vision-review-no-1225`). Outages, the meter's refusals and empty replies keep today's retries. No paid call.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE_MEASURE_POLICY, type PageMeasureCheck } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { pageMeasureReviewsKey } from "../../packages/broker/src/core/proof/kept-page-measure-reviews.js";
import { pageMeasureReviewsSettled, runPageMeasureReviews } from "../../packages/broker/src/core/build-step/page-check-review-run.js";
import { TierReviewAnswerCut, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { VISION_ANSWER_CUT_ATTEMPTS_MAX, runVisionReviews, visionReviewsKey, visionReviewsState } from "../../packages/broker/src/core/build-step/vision-review.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { planDocument } from "../support/plan-documents.js";
import { ORG } from "../support/service-host.js";

const J = JSON.stringify;
const DIGEST = "d1";
const WORKFLOW = { candidate: { digest: DIGEST } } as never;
const now = "2026-12-25T10:00:00.000Z";

// ---- the page-check review --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const badge = { text: "SHIPPED", caseSensitive: true } as const;
const CHECKS: PageMeasureCheck[] = [{ id: "pm1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: badge }] }, { id: "pm2", proves: ["2"], route: "/", expect: [{ kind: "visible", by: { text: "PAID", caseSensitive: true } }] }];
const PLAN = planDocument({ claims: [{ id: "1", text: "The order status shows SHIPPED" }, { id: "2", text: "The order status shows PAID" }], decisions: [], pageMeasures: CHECKS });
const side = (result: "fail" | "pass") => (result === "fail" ? { result, reads: [{ type: "absent" as const, what: "element" as const }, { type: "absent" as const, what: "element" as const }] } : { result, reads: [{ type: "flag" as const, value: true }, { type: "flag" as const, value: true }] });
const RUN = { schemaVersion: "page-measure-run/v1" as const, policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: ["pm1.1", "pm2.1"].map((id) => ({ id, viewport: { width: 1280, height: 720 }, before: side("fail"), after: side("pass") })) };
const entry = (id: string, agrees: boolean) => ({ id, agrees, reason: "the check says it" });
const reply = (...entries: object[]): string => J({ answers: entries });

/** What the reviewer does on its n-th call (0 first), given the ids asked: the text it answers, an error it throws. */
type Reviewer = (call: number, ids: string[]) => string | Error;
async function pageWorld(reviewer: Reviewer, options: { meter?: () => Promise<boolean> } = {}) {
  const store = new MemoryDocumentStore();
  const taskId = randomUUID();
  const task = { taskId, companyId: ORG, workspaceId: "ws-f4b", project: "fx-web", startingRevision: 1, title: "t", workflow: WORKFLOW };
  await store.put({ item: { ...workspaceKey(ORG, task.workspaceId), entityType: "WORKSPACE", companyId: ORG } });
  const asked: string[][] = [];
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined,
    stepModels: { choose: async () => ({ ok: true, step: { model: { provider: "test", modelId: "reviewer" }, thinkingLevel: null, sameModelAsChecked: false } }) },
    tierReviewCall: (async ({ prompt }: { prompt: string }) => {
      const ids = [...new Set([...prompt.matchAll(/"id":"(\d)"/gu)].map((match) => match[1]!))];
      asked.push(ids);
      const out = reviewer(asked.length - 1, ids);
      if (typeof out !== "string") throw out;
      return out;
    }) as unknown as TierReviewCall,
    tierReviewMeter: options.meter ?? (async () => true),
  } as never;
  const proof = { plan: PLAN, pageMeasureRun: RUN } as unknown as ProofContext;
  const workspace = (await workspaceKeys(deps, task.workspaceId)).workspaceKey;
  const passes = async (count = 5): Promise<string[]> => { const out: string[] = []; for (let i = 0; i < count; i += 1) out.push(await runPageMeasureReviews(deps, task as never, { workflow: WORKFLOW, proof })); return out; };
  const verdicts = async (): Promise<Record<string, string>> => {
    const row = await store.get(pageMeasureReviewsKey(workspace, DIGEST)) as unknown as { verdicts: Array<{ claimId: string; status: string; verdict?: string }> } | undefined;
    return Object.fromEntries((row?.verdicts ?? []).map((verdict) => [verdict.claimId, verdict.status === "reviewed" ? `reviewed:${String(verdict.verdict)}` : verdict.status]));
  };
  const settled = async (): Promise<boolean> => pageMeasureReviewsSettled(await store.get(pageMeasureReviewsKey(workspace, DIGEST)) as never, ["1", "2"]);
  return { asked, passes, verdicts, settled };
}
const agreeAll: Reviewer = (_call, ids) => reply(...ids.map((id) => entry(id, true)));
/** The first call answers this, every later one agrees with everything it is asked. */
const first = (text: string | Error): Reviewer => (call, ids) => (call === 0 ? text : agreeAll(call, ids));

describe("the page-check review: a reply that arrived and does not read is final", () => {
  it("a reply with a stray top-level key that visibly says requirement 1 disagrees: one call, couldn't check for both, never a second draw", async () => {
    const w = await pageWorld(first(J({ answers: [entry("1", false), entry("2", true)], summary: "1 fails" })));
    await w.passes();
    expect(w.asked).toHaveLength(1);
    expect(await w.verdicts()).toEqual({ "1": "gave_up", "2": "gave_up" });
    expect(await w.settled()).toBe(true);
  });
  it("prose that is not JSON: one call, final", async () => {
    const w = await pageWorld(first("I think requirement 1 is wrong: the badge is not shipped."));
    await w.passes();
    expect(w.asked).toHaveLength(1);
    expect(await w.verdicts()).toEqual({ "1": "gave_up", "2": "gave_up" });
  });
  it("an id answered twice, a no and a yes: that requirement is final, the other is read", async () => {
    const w = await pageWorld(first(reply(entry("1", false), entry("1", true), entry("2", true))));
    await w.passes();
    expect(w.asked).toHaveLength(1);
    expect(await w.verdicts()).toEqual({ "1": "gave_up", "2": "reviewed:agrees" });
  });
  it("a requirement the reply does not mention is asked again (nothing was said of it), alone", async () => {
    const w = await pageWorld(first(reply(entry("1", true))));
    await w.passes();
    expect(w.asked).toEqual([["1", "2"], ["2"]]);
    expect(await w.verdicts()).toEqual({ "1": "reviewed:agrees", "2": "reviewed:agrees" });
  });
});

describe("the page-check review: a cut answer", () => {
  it("cut after a complete no for 1: 1 is final, 2 (not begun) is asked again, alone", async () => {
    const w = await pageWorld(first(new TierReviewAnswerCut(`{"answers":[${J(entry("1", false))},`)));
    await w.passes();
    expect(w.asked).toEqual([["1", "2"], ["2"]]);
    expect(await w.verdicts()).toEqual({ "1": "gave_up", "2": "reviewed:agrees" });
  });
  it("cut in the middle of 2 after a complete yes for 1: 2 is final, 1 is asked again, alone", async () => {
    const w = await pageWorld(first(new TierReviewAnswerCut(`{"answers":[${J(entry("1", true))},{"id":"2","agrees":fa`)));
    await w.passes();
    expect(w.asked).toEqual([["1", "2"], ["1"]]);
    expect(await w.verdicts()).toEqual({ "1": "reviewed:agrees", "2": "gave_up" });
  });
  it("cut where the format is not the format: final for both, one call", async () => {
    const w = await pageWorld(first(new TierReviewAnswerCut("Looking at the checks, requirement 1 is wrong because")));
    await w.passes();
    expect(w.asked).toHaveLength(1);
    expect(await w.verdicts()).toEqual({ "1": "gave_up", "2": "gave_up" });
  });
  it("a cut with nothing visible is asked again, as it always was", async () => {
    const w = await pageWorld(first(new TierReviewAnswerCut("")));
    await w.passes();
    expect(w.asked).toEqual([["1", "2"], ["1", "2"]]);
    expect(await w.verdicts()).toEqual({ "1": "reviewed:agrees", "2": "reviewed:agrees" });
  });
});

describe("the page-check review: what keeps today's retries", () => {
  it("an outage: asked again by the next pass", async () => {
    const w = await pageWorld(first(new Error("the model host is down")));
    await w.passes();
    expect(w.asked).toHaveLength(2);
    expect(await w.verdicts()).toEqual({ "1": "reviewed:agrees", "2": "reviewed:agrees" });
  });
  it("the meter's refusal: nothing is sent, asked again once it lets the call through", async () => {
    let allowed = false;
    const w = await pageWorld(agreeAll, { meter: async () => allowed });
    await w.passes(1);
    expect(w.asked).toHaveLength(0);
    allowed = true;
    await w.passes(2);
    expect(await w.verdicts()).toEqual({ "1": "reviewed:agrees", "2": "reviewed:agrees" });
  });
  it("an empty reply: asked again", async () => {
    const w = await pageWorld(first(""));
    await w.passes();
    expect(w.asked).toHaveLength(2);
    expect(await w.verdicts()).toEqual({ "1": "reviewed:agrees", "2": "reviewed:agrees" });
  });
  it("a whole reply that reads is kept, with its no", async () => {
    const w = await pageWorld(first(reply(entry("1", false), entry("2", true))));
    await w.passes();
    expect(w.asked).toHaveLength(1);
    expect(await w.verdicts()).toEqual({ "1": "reviewed:disagrees", "2": "reviewed:agrees" });
  });
});

// ---- the picture check ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const COMPANY = "org_corehost00000000000a";
const WS = "ws-1";
const TASK = { taskId: "t1", companyId: COMPANY, workspaceId: WS, project: "demo" } as never;
const VPLAN = { claims: [{ id: "c1", text: "The badge is green" }], pageChecks: [{ id: "pc1", route: "/orders", proves: ["c1"], expect: [{ kind: "visible", by: { text: "badge" } }] }] };
const PICTURE = { page: "/orders", before: "evidence:aa", after: "evidence:bb", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 }, bytes: { before: 1, after: 1 } };
const VPROOF = { plan: VPLAN, pictures: [PICTURE], pageAssertions: [{ id: "pc1.1", before: "fail", after: "pass" }] } as unknown as ProofContext;
const jpeg = (width: number, height: number): Uint8Array => Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
const right = (id: string) => ({ id, verdict: "looks_right", reason: "matches_requirement", region: null });
const wrong = (id: string) => ({ id, verdict: "looks_wrong", reason: "wrong_colour", region: null });
const answer = (...pictures: object[]): string => J({ pictures });
const AGREES = answer(wrong("p1"), right("p2"));

async function visionWorld(call: (n: number) => string | Error) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...workspaceKey(COMPANY, WS), companyId: COMPANY, entityType: "WORKSPACE" } });
  let calls = 0;
  const deps = {
    store, companyId: COMPANY, now: () => new Date("2026-12-19T12:00:00.000Z"),
    tierReviewCall: async () => { const out = call(calls); calls += 1; if (typeof out !== "string") throw out; return out; },
    tierReviewMeter: async () => true as const, browserEvidence: { pictureBytesOf: async () => jpeg(1280, 720) },
  } as never;
  const workspace = workspaceKey(COMPANY, WS);
  const read = async () => ((await store.get(visionReviewsKey(workspace, DIGEST)))?.["reads"] as Record<string, unknown> | undefined)?.["c1"];
  const passes = async (count = 4) => { for (let i = 0; i < count; i += 1) await runVisionReviews(deps, TASK, { workflow: WORKFLOW, proof: VPROOF }); };
  return { passes, read, calls: () => calls, state: () => visionReviewsState(deps, workspace, DIGEST) };
}
const CUT_AFTER_NO = `{"pictures":[${J(wrong("p1"))},{"id":"p2","verdict":"looks_wrong","reason":"wrong_colour"`;
const later = (n: number): string => (n === 0 ? "" : AGREES);

describe("the picture check: a visible no for a new picture is kept at once; what shows none is asked again as before", () => {
  it("a cut answer that shows a no for the new picture (the next entry cut after its verdict): kept as that no, one call, never asked again", async () => {
    const w = await visionWorld((n) => (n === 0 ? new TierReviewAnswerCut(CUT_AFTER_NO) : AGREES));
    await w.passes();
    expect(w.calls()).toBe(1);
    expect(await w.read()).toMatchObject({ ran: true, reads: [{ side: "new", verdict: "looks_wrong", reason: "wrong_colour" }] });
    expect(await w.state()).toBe("settled");
  });
  it("a cut answer whose complete entry is a looks_right and the next not begun: asked once more (as it always was), and read then", async () => {
    const w = await visionWorld((n) => (n === 0 ? new TierReviewAnswerCut(`{"pictures":[${J(right("p1"))},`) : AGREES));
    await w.passes();
    expect(w.calls()).toBe(2);
    expect(await w.read()).toMatchObject({ ran: true });
  });
  it("a cut in the middle of an entry that shows no no: asked once more, as mainline does (a second ask can only lower)", async () => {
    const w = await visionWorld((n) => (n === 0 ? new TierReviewAnswerCut(`{"pictures":[{"id":"p1","verdict":"looks_ri`) : AGREES));
    await w.passes();
    expect(w.calls()).toBe(2);
    expect(await w.read()).toMatchObject({ ran: true });
  });
  it("a cut that is not the format and shows no no: asked once more, as mainline does", async () => {
    const w = await visionWorld((n) => (n === 0 ? new TierReviewAnswerCut("The second picture looks wrong because the badge") : AGREES));
    await w.passes();
    expect(w.calls()).toBe(2);
    expect(await w.read()).toMatchObject({ ran: true });
  });
  it("a cut with nothing visible is asked again, at most VISION_ANSWER_CUT_ATTEMPTS_MAX times in all", async () => {
    const w = await visionWorld(() => new TierReviewAnswerCut(""));
    await w.passes();
    expect(w.calls()).toBe(VISION_ANSWER_CUT_ATTEMPTS_MAX);
    expect(await w.read()).toEqual({ ran: false, failure: "answer_cut" });
    expect(await w.state()).toBe("settled");
  });
  it("a whole answer that reads is kept as it was, and a plain outage is asked again", async () => {
    const whole = await visionWorld(() => AGREES);
    await whole.passes();
    expect(whole.calls()).toBe(1);
    expect(await whole.read()).toMatchObject({ ran: true });
    const outage = await visionWorld((n) => (n === 0 ? new Error("down") : AGREES));
    await outage.passes();
    expect(outage.calls()).toBe(2);
    void later;
  });
});
