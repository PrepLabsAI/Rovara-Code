// E2E-1215c (5g): Slack said "Ready to merge" two minutes before the "Rovara" Check on the pull request turned green. The ready pass committed the pull request's readiness (which the task view reads at once) and ran out of its allowance
// before it wrote the Check, so the Check caught up only on the next pass. A ready notice now waits for the Check of the same head (for a short while), and is owed meanwhile.
import { describe, expect, it } from "vitest";
import { mergeTrackingDecisionDigest, mergeTrackingKey, type OrgId, type TaskView } from "@agentx/contracts";
import { createNotifier, documentSeenStore, type Binding, type Sink } from "../../packages/broker/src/core/notifier/index.js";
import { READY_CHECK_HOLD_MS, readyRunsAheadOfCheck } from "../../packages/broker/src/core/merge/check-hold.js";
import { SUMMARY_CHECK_ENTITY, summaryCheckKey } from "../../packages/broker/src/core/merge/summary-check.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";

const ORG = "org_corehost00000000000a" as OrgId;
const TASK = "11111111-2222-4333-8444-555555555555";
const HEAD = "b".repeat(40);
const READY_AT = Date.parse("2026-12-15T19:52:44.000Z");

const trackingItem = (overrides: Record<string, unknown> = {}) => {
  const fields = {
    orgId: ORG, taskId: TASK, repositoryId: "seller-intel", number: 21, headSha: HEAD, draft: false, state: "open" as const, baseBranch: "main", ci: "none" as const, ciBasis: "all_checks" as const, checksEverSeen: false,
    failingChecks: [] as string[], review: "not_requested" as const, branch: "up_to_date" as const, headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-12-15", count: 0 }, readyAt: new Date(READY_AT).toISOString(), ...overrides,
  };
  return { ...fields, version: 1, decisionDigest: mergeTrackingDecisionDigest(fields), observedAt: new Date(READY_AT).toISOString() };
};

async function world(options: { item?: Record<string, unknown>; check?: Record<string, unknown> | undefined } = {}) {
  const store = new MemoryDocumentStore();
  await store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK, "seller-intel", 21), entityType: "MERGE_TRACKING", ...trackingItem(options.item) })) as never });
  if (options.check !== undefined) {
    await store.put({ item: JSON.parse(JSON.stringify({ ...summaryCheckKey(ORG, TASK, "seller-intel", 21), entityType: SUMMARY_CHECK_ENTITY, orgId: ORG, taskId: TASK, repositoryId: "seller-intel", number: 21, headSha: HEAD, firstSeenAtMs: READY_AT - 18 * 60_000, runId: "77", ...options.check })) as never });
  }
  return store;
}

const readyView = (state: "proven" | "partly" = "proven"): Pick<TaskView, "wait" | "mergeAsk"> => ({
  wait: { code: "READY_TO_MERGE" },
  mergeAsk: { state, ask: "Merge the pull request", oneTap: state === "proven", openLabel: "Merge", headline: "Ready to merge", primary: state === "proven", mergeLabel: "Merge" } as TaskView["mergeAsk"],
});

describe("a ready notice never runs ahead of the Rovara Check of the same head", () => {
  it("holds while the Check is still in progress, or was written for an older head, or (fully proven) finished grey; lets it go once the Check is green", async () => {
    const now = READY_AT + 60_000;
    expect(await readyRunsAheadOfCheck(await world({ check: { status: "in_progress" } }), ORG, TASK, readyView(), now)).toBe(true);
    expect(await readyRunsAheadOfCheck(await world({ check: { status: "completed", conclusion: "neutral", headSha: "c".repeat(40) } }), ORG, TASK, readyView(), now)).toBe(true);
    expect(await readyRunsAheadOfCheck(await world({ check: { status: "completed", conclusion: "neutral" } }), ORG, TASK, readyView("proven"), now)).toBe(true);
    expect(await readyRunsAheadOfCheck(await world({ check: { status: "completed", conclusion: "success" } }), ORG, TASK, readyView("proven"), now)).toBe(false);
    // A grey Check written before readiness is left over (held); one the ready pass wrote itself is its verdict (a Rovara problem, CI not readable, a full suite not run): GitHub says why, and the notice is not held for it.
    expect(await readyRunsAheadOfCheck(await world({ check: { status: "completed", conclusion: "neutral", writtenAtMs: READY_AT - 60_000 } }), ORG, TASK, readyView("proven"), now)).toBe(true);
    expect(await readyRunsAheadOfCheck(await world({ check: { status: "completed", conclusion: "neutral", writtenAtMs: READY_AT + 1_000 } }), ORG, TASK, readyView("proven"), now)).toBe(false);
    // "Review needed" (partly proven) is grey on GitHub too: a finished neutral Check agrees with it.
    expect(await readyRunsAheadOfCheck(await world({ check: { status: "completed", conclusion: "neutral" } }), ORG, TASK, readyView("partly"), now)).toBe(false);
  });

  it("never holds where there is nothing to wait for: no Check record, a refused Checks permission, a view that does not wait at the merge, a readiness older than the hold, or a pull request that is not open", async () => {
    const now = READY_AT + 60_000;
    expect(await readyRunsAheadOfCheck(await world({}), ORG, TASK, readyView(), now)).toBe(false);
    expect(await readyRunsAheadOfCheck(await world({ check: { status: undefined, runId: undefined, noPermissionAtMs: READY_AT } }), ORG, TASK, readyView(), now)).toBe(false);
    expect(await readyRunsAheadOfCheck(await world({ check: { status: "in_progress" } }), ORG, TASK, { wait: { code: "CI_RUNNING" } }, now)).toBe(false);
    expect(await readyRunsAheadOfCheck(await world({ check: { status: "in_progress" } }), ORG, TASK, readyView(), READY_AT + READY_CHECK_HOLD_MS + 1)).toBe(false);
    expect(await readyRunsAheadOfCheck(await world({ item: { readyAt: undefined }, check: { status: "in_progress" } }), ORG, TASK, readyView(), now)).toBe(false);
    expect(await readyRunsAheadOfCheck(await world({ item: { state: "merged" }, check: { status: "in_progress" } }), ORG, TASK, readyView(), now)).toBe(false);
  });

  it("a read that fails holds nothing (the notice is never lost to a read)", async () => {
    const store = await world({ check: { status: "in_progress" } });
    store.get = async () => { throw new Error("store down"); };
    expect(await readyRunsAheadOfCheck(store, ORG, TASK, readyView(), READY_AT + 60_000)).toBe(false);
  });
});

describe("the notifier tells nobody a held ready view, and the task stays owed until the Check catches up", () => {
  const view: TaskView = {
    id: TASK, version: 5, project: { id: "p_1", name: "Seller intel" }, source: { kind: "slack", requestedBy: { id: "u_1", name: "Dana" } }, asked: "add a line", title: "Add a line to README",
    stage: "pull_request", status: "needs_you", headline: "Ready to merge: review the pull request and merge it.", move: { who: "you" }, secondary: [], wait: { code: "READY_TO_MERGE" },
    proof: { level: "proven", requirements: [], checks: [], pictures: [], notChecked: [] }, cost: { spentUsd: 0, limitUsd: 5 }, prs: [], proofHere: "Proof here: tests and pictures. Not CI.", updatedAt: "2026-12-15T19:52:44Z",
  };
  const binding: Binding = { kind: "slack", ref: "T1/C1/1.1", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" }, ctx: { taskUrl: "https://app.rovara.example/s/ses_1", mention: "<@U1>" } };

  it("says nothing while held (owed), then says it once the hold lets go", async () => {
    const store = new MemoryDocumentStore();
    const said: string[] = [];
    const logged: string[] = [];
    const sink: Sink = { async send(_b, notice) { if (notice.target === "slack") said.push(`${notice.mode}:${notice.message.text}`); } };
    let held = true;
    const notifier = createNotifier({ viewOf: async () => view, bindings: async () => [binding], seen: documentSeenStore(store, () => 1_000), sinks: { slack: sink }, now: () => 1_000, log: (event) => { logged.push(event); }, holdReady: async () => held });
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 0, failed: 0, owed: 1 });
    expect(said).toEqual([]);
    expect(logged).toContain("notifier.ready_held");
    held = false;
    expect(await notifier.notify(TASK)).toMatchObject({ failed: 0, owed: 0 });
    expect(said.some((line) => line.includes("Ready to merge"))).toBe(true);
  });

  it("a hold that cannot be read holds nothing", async () => {
    const said: string[] = [];
    const sink: Sink = { async send(_b, notice) { if (notice.target === "slack") said.push(notice.message.text); } };
    const notifier = createNotifier({ viewOf: async () => view, bindings: async () => [binding], seen: documentSeenStore(new MemoryDocumentStore(), () => 1_000), sinks: { slack: sink }, now: () => 1_000, log: () => undefined, holdReady: async () => { throw new Error("down"); } });
    expect(await notifier.notify(TASK)).toMatchObject({ failed: 0, owed: 0 });
    expect(said.length).toBeGreaterThan(0);
  });
});
