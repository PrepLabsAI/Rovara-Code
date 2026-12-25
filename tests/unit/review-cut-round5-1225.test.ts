// OP-CUT 1225, review of ed584231c. `it.fails` marks what is still OPEN on that sha: each passes once the rule is fixed (take the `.fails` off then). (1) A slip inside the entry that is cut hides the entries after it, so a
// visible "no" reads as "not begun" and is asked again. (2) The page check drops an answer under an id it was not asked and asks that requirement again. (3) A cut picture answer that shows a "looks wrong" on the new page is
// settled as "malformed", which leaves the row Proven. No paid call: every reviewer is a script.
import { describe, expect, it } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { reviewPageChecks } from "../../packages/broker/src/core/build-step/page-check-review.js";
import { TierReviewAnswerCut } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { runVisionReviews, visionReviewsKey } from "../../packages/broker/src/core/build-step/vision-review.js";
import { withVisionRead } from "../../packages/broker/src/core/proof/vision-lower.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { cutAsk } from "../support/cut-ask-1225.js";
import { PASSED } from "../support/cut-world-1225.js";

const J = JSON.stringify;
const ONE = J({ id: "1", ...PASSED });
/** Requirement 2's entry, begun, with a "no" already written. */
const NO_2 = `{"id":"2","checks":{"pass":false,"reason":"the text is never read"},"failsForRightReason":{"pass":true`;

describe("a slip in an entry must not hide the entries after it", () => {
  it("the same text with no slip: 2 is stopped, 1 and 3 are asked again", async () => {
    expect(await cutAsk(`{"answers":[${ONE},${NO_2}`)).toEqual({ "1": "ask_again", "2": "stopped", "3": "ask_again" });
  });
  it.fails.each([
    ["the closing brace of 1 is missing", `{"answers":[${ONE.slice(0, -1)},${NO_2}`],
    ["the closing brace of a question of 1 is missing", `{"answers":[{"id":"1","checks":{"pass":true,"reason":"a","real":{"pass":true,"reason":"c"}},${NO_2}`],
    ["one quote not escaped in a reason of 1", `{"answers":[{"id":"1","checks":{"pass":true,"reason":"the 5" gap is kept"}},${NO_2}`],
    ["two ids in the entry that is cut", `{"answers":[${ONE},${NO_2}},"id":"3"`],
  ])("%s: requirement 2's visible no is not asked again", async (_label, text) => {
    expect((await cutAsk(text))["2"]).toBe("stopped");
  });
  it("an id that is an object holding a string is no id: every requirement without a complete entry is stopped", async () => {
    expect(await cutAsk(`{"answers":[{"id":{"x":"3"},"checks":{"pass":false`)).toEqual({ "1": "stopped", "2": "stopped", "3": "stopped" });
  });
  it("an id in a nested object is not the entry's own", async () => {
    expect((await cutAsk(`{"answers":[${ONE},{"note":{"id":"3"},"id":"2","checks":{"pass":false`))["2"]).toBe("stopped");
  });
});

describe("the page check: an answer under an id that was not asked", () => {
  const inputs = ["1", "2"].map((claimId) => ({ claimId, requirement: "The badge shows", checks: [], measured: [] })) as never;
  const statuses = async (answers: object[]) => (await reviewPageChecks({ call: async () => J({ answers }), model: { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false }, inputs, meter: async () => true })).map((verdict) => verdict.status);
  it("a requirement the reply simply leaves out is asked again", async () => {
    expect(await statuses([{ id: "2", agrees: true, reason: "ok" }])).toEqual(["not_asked", "reviewed"]);
  });
  it.fails.each(["requirement 1", "1 ", "#1"])("a no under %j: requirement 1 is not asked again", async (id) => {
    expect((await statuses([{ id, agrees: false, reason: "requirement 1 is wrong" }, { id: "2", agrees: true, reason: "ok" }]))[0]).not.toBe("not_asked");
  });
});

describe("the picture check: a cut answer that shows the new page looks wrong", () => {
  const COMPANY = "org_corehost00000000000a", WORKFLOW = { candidate: { digest: "d1" } } as never, workspace = workspaceKey(COMPANY, "ws-1");
  const PLAN = { claims: [{ id: "c1", text: "The badge is green" }], pageChecks: [{ id: "pc1", route: "/orders", proves: ["c1"], expect: [{ kind: "visible", by: { text: "badge" } }] }] };
  const pair = { before: 0, after: 0 };
  const PROOF = { plan: PLAN, pictures: [{ page: "/orders", before: "evidence:aa", after: "evidence:bb", consoleErrors: pair, failedRequests: pair, bytes: { before: 1, after: 1 } }], pageAssertions: [{ id: "pc1.1", before: "fail", after: "pass" }] } as unknown as ProofContext;
  const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 720 >> 8, 720 & 0xff, 1280 >> 8, 1280 & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
  const RIGHT_OLD = { id: "p1", verdict: "looks_right", reason: "matches_requirement", region: null }, WRONG_NEW = { id: "p2", verdict: "looks_wrong", reason: "wrong_colour", region: null };
  /** A Proven row after the review's passes: the first call answers `first`, every later one repeats the no. */
  const rowAfter = async (first: string | Error): Promise<string> => {
    const store = new MemoryDocumentStore();
    await store.put({ item: { ...workspace, companyId: COMPANY, entityType: "WORKSPACE" } });
    let calls = 0;
    const call = async (): Promise<string> => { calls += 1; if (calls > 1) return J({ pictures: [RIGHT_OLD, WRONG_NEW] }); if (typeof first !== "string") throw first; return first; };
    const deps = { store, companyId: COMPANY, now: () => new Date("2026-12-19T12:00:00.000Z"), tierReviewCall: call, tierReviewMeter: async () => true as const, browserEvidence: { pictureBytesOf: async () => JPEG } } as never;
    for (let pass = 0; pass < 4; pass += 1) await runVisionReviews(deps, { taskId: "t1", companyId: COMPANY, workspaceId: "ws-1", project: "demo" } as never, { workflow: WORKFLOW, proof: PROOF });
    const reads = (await store.get(visionReviewsKey(workspace, "d1")))?.["reads"] as Parameters<typeof withVisionRead>[1];
    return withVisionRead({ claimId: "c1", result: "proven" } as never, reads, PLAN).result;
  };
  it("whole, the same answer lowers the row", async () => {
    expect(await rowAfter(J({ pictures: [RIGHT_OLD, WRONG_NEW] }))).toBe("passed");
  });
  it.fails("cut after the no, the row does not stay Proven", async () => {
    expect(await rowAfter(new TierReviewAnswerCut(`{"pictures":[${J(WRONG_NEW)},{"id":"p1"`))).not.toBe("proven");
  });
});
