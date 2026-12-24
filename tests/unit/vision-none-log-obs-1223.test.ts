// OBS 12-23 (DEEP-CHECK-FX4-1223 issue 6). A run with nothing eligible for the picture check wrote no log line at all, so "no picture check" could not be told from "never reached" (BV-14). It now writes one line,
// `vision_review.none`, with the requirements counted by fixed-word reason. Nothing else changes: the outcome is still `not_applicable`, no read is asked, nothing is kept, and a run with something to ask writes no such line.
import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE_MEASURE_POLICY, type PageMeasureCheck, type PageMeasureOutcome, type PageMeasureReviewVerdict, type PageMeasureRun, type PageMeasureSide, type PageMeasuredValue } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { runVisionReviews, visionReviewsKey } from "../../packages/broker/src/core/build-step/vision-review.js";
import { visionAsksOf, visionSkipsOf } from "../../packages/broker/src/core/proof/vision-asks.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";

const COMPANY = "org_corehost00000000000a";
const DIGEST = "d1";
const TASK = { taskId: "t1", companyId: COMPANY, workspaceId: "ws-1", project: "demo" } as never;
const policy = DEFAULT_PAGE_MEASURE_POLICY;
const side = (result: "pass" | "fail", read: PageMeasuredValue): PageMeasureSide => ({ result, reads: [read, read] });
const NO = { type: "flag", value: false } as const;
const YES = { type: "flag", value: true } as const;
const outcome = (id: string, after: "pass" | "fail" = "pass"): PageMeasureOutcome => ({ id, viewport: { width: 1280, height: 720 }, before: side("fail", NO), after: side(after, after === "pass" ? YES : NO), canary: "caught" });
const agrees = (claimId: string, checkIds: string[]): PageMeasureReviewVerdict => ({ status: "reviewed", claimId, reviewerId: "review-call-1", policyId: policy.id, verdict: "agrees", checkIds });
const TRAP_OUT = (ok: boolean): PageMeasuredValue => ({ type: "focusTrap", stayedInside: ok, wrapped: ok, escapeClosed: ok, focusReturned: ok });
const trapOutcome = (id: string): PageMeasureOutcome => ({ id, viewport: { width: 1280, height: 720 }, before: side("fail", TRAP_OUT(false)), after: side("pass", TRAP_OUT(true)), canary: "caught" });
const run = (outcomes: PageMeasureOutcome[]): PageMeasureRun => ({ schemaVersion: "page-measure-run/v1", policyId: policy.id, outcomes });
const SHOWN: PageMeasureCheck = { id: "pm1", proves: ["1"], route: "/", steps: [{ do: "click", target: { role: "button", name: "Add habit" } }], expect: [{ kind: "visible", by: { role: "textbox", name: "Title" } }] };
const FOCUS: PageMeasureCheck = { id: "pm1", proves: ["1"], route: "/", steps: [{ do: "click", target: { role: "button", name: "Add habit" } }], expect: [{ kind: "focusTrap", dialog: { role: "dialog", name: "Add habit" }, opener: { role: "button", name: "Add habit" }, tabs: 3 }] };
const claims = [{ id: "1", text: "Pressing Add habit opens a form with a Title field", kind: "change" }];
const PICTURE = [{ page: "/", checks: ["pm1"], viewport: "desktop" as const, before: "evidence:old", after: "evidence:new" }];
interface Over { check?: PageMeasureCheck; noCheck?: unknown; claimList?: unknown[]; after?: "pass" | "fail"; statePictures?: ProofContext["statePictures"]; noPlan?: true }
const proofOf = (over: Over = {}): ProofContext => ({
  ...(over.noPlan === true ? {} : { plan: { claims: over.claimList ?? claims, pageMeasures: [over.check ?? SHOWN], ...(over.noCheck === undefined ? {} : { noCheck: over.noCheck }) } as never }),
  pictures: [], pageAssertions: undefined, pageMeasureRun: run([over.check === undefined ? outcome("pm1.1", over.after) : trapOutcome("pm1.1")]), pageMeasureReviews: [agrees("1", ["pm1"])], pageMeasureNotReviewers: [], statePictures: over.statePictures ?? PICTURE,
});
const EXTRA = { id: "2", text: "Nothing names this", kind: "change" };

async function ran(proof: ProofContext | undefined, digest: string | null = DIGEST) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...workspaceKey(COMPANY, "ws-1"), companyId: COMPANY, entityType: "WORKSPACE" } });
  const logs: Array<Record<string, unknown>> = [];
  const calls: unknown[] = [];
  const deps = { store, companyId: COMPANY, now: () => new Date("2026-12-23T12:00:00.000Z"), log: (entry: Record<string, unknown>) => { logs.push(entry); }, tierReviewCall: async (sent: unknown) => { calls.push(sent); return "{}"; } } as never;
  const outcomeOf = await runVisionReviews(deps, TASK, { workflow: { candidate: digest === null ? undefined : { digest } } as never, proof });
  const none = logs.filter((entry) => entry["event"] === "vision_review.none");
  return { outcomeOf, none, logs, calls, kept: await store.get(visionReviewsKey(workspaceKey(COMPANY, "ws-1"), DIGEST)) };
}

describe("a run with nothing eligible for the picture check says so", () => {
  // Kills: the zero-ask case staying silent (BV-14: "no event at all"), or a reason word or count that is wrong.
  it.each<[string, ProofContext, Record<string, number>]>([
    ["a browser check that failed, so no read could change it", proofOf({ after: "fail" }), { browser_check_not_live: 1 }],
    ["a check about focus, not about what is shown", proofOf({ check: FOCUS }), { not_visual: 1 }],
    ["a check with no picture of its state", proofOf({ statePictures: [] }), { no_picture: 1 }],
  ])("%s: one line with the reason counts", async (_name, proof, reasons) => {
    const result = await ran(proof);
    expect(visionAsksOf(proof, DIGEST)).toEqual([]);
    expect(result.outcomeOf).toBe("not_applicable");
    expect(result.none).toEqual([expect.objectContaining({ taskId: "t1", reasons })]);
  });

  it("each reason counts its requirements", async () => {
    const mixed = await ran(proofOf({ after: "fail", claimList: [...claims, EXTRA] }));
    expect(mixed.none).toEqual([expect.objectContaining({ reasons: { browser_check_not_live: 1, no_browser_check: 1 } })]);
  });

  // Kills: the line written on every pass of every task that has no picture to check (log volume): no code, no plan, a look row, a requirement no browser check names.
  it.each<[string, ProofContext | undefined, string | null]>([
    ["no plan", proofOf({ noPlan: true }), DIGEST],
    ["no proof", undefined, DIGEST],
    ["a look row a person judges", proofOf({ noCheck: { "1": { kind: "appearance" } } }), DIGEST],
    ["a requirement no browser check names", proofOf({ claimList: [EXTRA], check: { ...SHOWN, proves: ["9"] } }), DIGEST],
    ["no code", proofOf(), null],
  ])("%s: no line, outcome as before", async (_name, proof, digest) => {
    const result = await ran(proof, digest);
    expect(result.outcomeOf).toBe("not_applicable");
    expect(result.logs).toEqual([]);
    expect(result.calls).toEqual([]);
  });

  // Kills: a behaviour change (a call, a kept row, a different outcome) riding on the log line.
  it("nothing is asked or kept, and the outcome is as before", async () => {
    const quiet = await ran(proofOf({ statePictures: [] }));
    expect(quiet.outcomeOf).toBe("not_applicable");
    expect(quiet.calls).toEqual([]);
    expect(quiet.kept).toBeUndefined();
    expect(quiet.logs.map((entry) => entry["event"])).toEqual(["vision_review.none"]);
  });

  // Kills: the line written when there IS something to ask (it would make "no picture check" ambiguous the other way).
  it("a run with a row to ask writes no such line", async () => {
    expect(visionAsksOf(proofOf(), DIGEST)).toHaveLength(1);
    expect((await ran(proofOf())).none).toEqual([]);
  });

  // Kills: the counter changing what is asked: it is the same pass over the same rules.
  it("counting the reasons never changes which rows are asked", () => {
    for (const proof of [proofOf(), proofOf({ statePictures: [] }), proofOf({ check: FOCUS })]) {
      const before = JSON.stringify(visionAsksOf(proof, DIGEST));
      visionSkipsOf(proof, DIGEST);
      expect(JSON.stringify(visionAsksOf(proof, DIGEST))).toBe(before);
    }
    expect(visionSkipsOf(undefined, DIGEST)).toEqual({});
  });
});
