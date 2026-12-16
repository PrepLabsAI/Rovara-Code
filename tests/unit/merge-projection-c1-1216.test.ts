// Batch C C1: ONE projection of a pull request's merge state (`personMergeView`) for the card, the rows, the notice and the "Rovara" Check.
//
// General tests, not the matrix's named cells:
//   1. for a large generated spread of stored states (every proof kind, judged or not, every CI and full-suite state, host holds, problems, reruns, two clocks) the card's class equals the Check's class and the notice's
//      hold: finished <=> the Check is completed, Ready <=> the Check is green, "Checking" <=> the Check is in progress, and the row says what the card says;
//   2. the two observed cases: an unjudged standing with no proven requirement shows Checking, and so does a head with no standing stored yet;
//   3. the notice's hold has a time cap, for every reason it can hold (no standing, a Check GitHub never shows, a Check still in progress, a store that fails).
import { describe, expect, it } from "vitest";
import { EMPTY_PROOF, mergeHostWordsOf, rovaraCheckOf, type ProofCheck, type ProofRequirement, type ProofSummary, type TaskViewCore } from "../../packages/contracts/src/index.js";
import {
  COULD_NOT_FINISH_HEADLINE, READY_NOTICE_CONFIRM_MAX_MS, checkInputOf, computeMergeStanding, mergeNoticeHeld, personMergeView, readTaskStandings, summaryCheckKey,
  type MergeStandingFacts, type MergeStandingProof,
} from "../../packages/broker/src/core/merge/index.js";
import { mergeRowOf } from "../../packages/broker/src/core/task-view/view-more.js";
import { ORG, TASK_ID, mergeWorld, wrapStore } from "../support/merge-world.js";
import { storedStandingsOf } from "../support/stored-standings.js";

const requirement = (id: string, state: "proven" | "not_proven" | "could_not_check" | "failed"): ProofRequirement => ({
  id, text: `Requirement ${id}`, status: state === "proven" ? "proven" : "not_proven", state,
  evidence: state === "proven" ? [{ kind: "check", label: "unit test", link: "" }] : [], ...(state === "proven" ? { provenBy: "test" as const } : {}),
});
const proofOf = (requirements: ProofRequirement[], checks: ProofCheck[] = []): ProofSummary => ({ ...EMPTY_PROOF, level: requirements.every((entry) => entry.status === "proven") ? "proven" : "not_proven", requirements, checks });
const PROOFS: MergeStandingProof[] = [
  { kind: "summary", summary: proofOf([requirement("1", "proven"), requirement("2", "proven")]) },
  { kind: "summary", summary: proofOf([requirement("1", "proven"), requirement("2", "not_proven")]) },
  { kind: "summary", summary: proofOf([requirement("1", "not_proven"), requirement("2", "not_proven")]) },
  { kind: "summary", summary: proofOf([requirement("1", "proven"), requirement("2", "failed")]) },
  { kind: "summary", summary: proofOf([requirement("1", "proven"), requirement("2", "could_not_check")]) },
  { kind: "summary", summary: proofOf([requirement("1", "proven")], [{ name: "lint", result: "could_not_run", link: "", coversNoRequirement: true }]) },
  { kind: "summary", summary: proofOf([]) },
  { kind: "no_record" },
];
const NONE_OF_TWO: MergeStandingProof = PROOFS[2]!;
const PROVEN: MergeStandingProof = PROOFS[0]!;
const CI = ["passing", "none", "pending", "failing", "unreadable", "required_missing"] as const;
const FULL_SUITE = ["not_needed", "pending", "passed", "failed", "not_run"] as const;

/** A fixed pseudo-random order (no seed from the clock): the same spread on every run. */
function rng(seed: number): () => number {
  let state = seed;
  return () => { state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296; return state / 4_294_967_296; };
}
const pick = <T,>(next: () => number, values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
const READY_FACTS: MergeStandingFacts = { proof: PROOFS[0]!, taskWaits: true, pullRequestsReady: true, growthOwed: false, noCi: false, judged: true, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed" };
/** Half the spread is a head that is Ready with one or two facts changed (so the edges of Ready are covered); the rest is anything. */
const factsOf = (next: () => number): MergeStandingFacts => {
  const any = anyFacts(next);
  if (next() < 0.5) return any;
  const keys = Object.keys(any) as Array<keyof MergeStandingFacts>;
  const changed = { ...READY_FACTS };
  for (let n = Math.floor(next() * 3); n > 0; n -= 1) { const key = pick(next, keys); Object.assign(changed, { [key]: any[key] }); }
  return changed;
};
const anyFacts = (next: () => number): MergeStandingFacts => ({
  proof: pick(next, PROOFS), taskWaits: next() < 0.9, pullRequestsReady: next() < 0.8, growthOwed: next() < 0.15, noCi: next() < 0.2, hostHold: next() < 0.15 ? "needs_review" : undefined,
  judged: next() < 0.6, ci: pick(next, CI), ciMode: "their_ci_fix", fullSuite: pick(next, FULL_SUITE), problem: next() < 0.1 ? "rovara_problem" : undefined, agentRerun: next() < 0.1 ? "failed" : undefined,
});

const core = (): TaskViewCore => ({
  stage: "pull_request", status: "needs_you", headline: "Ready to merge: review the pull request and merge it.", move: { who: "you" },
  action: { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 7, digest: "a".repeat(16) } },
  secondary: [{ id: "task.close", label: "Close the task", allowed: true }], wait: { code: "READY_TO_MERGE", role: "task owner" } as never, firstStepStarted: true,
});
const READY_VIEW = { wait: { code: "READY_TO_MERGE" as const } };

/** A world with one tracked pull request and, when `standing` is given, its stored head record (the Check treated as confirmed, so only the Check's own state can hold a notice). */
async function worldWith(standing: ReturnType<typeof computeMergeStanding> | undefined, options: { firstSeenAtMs?: number; at?: number; confirmed?: boolean; readyAt?: string } = {}) {
  const w = await mergeWorld();
  await w.seedTracking(options.readyAt === undefined ? {} : { readyAt: options.readyAt });
  const pr = w.prs[0]!;
  if (standing !== undefined) {
    await w.store.put({ item: {
      ...summaryCheckKey(ORG, TASK_ID, pr.repositoryId, pr.number), entityType: "ROVARA_CHECK", orgId: ORG, taskId: TASK_ID, repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head,
      firstSeenAtMs: options.firstSeenAtMs ?? 1_000, standing: { ...standing, at: options.at ?? 1_000 }, ...(options.confirmed === false ? {} : { checkOff: true }), digest: "d", version: 1,
    } as never });
  }
  return w;
}

describe("one projection: the card, the row, the notice and the Check say one thing", () => {
  const CASES = 400;
  for (const nowMs of [2_000, 5 * 3_600_000]) {
    it(`over ${String(CASES)} generated stored states (clock ${String(nowMs)}): finished <=> the Check is completed; Ready <=> green; the row is the card; the notice is held exactly while the Check is in progress`, async () => {
      const next = rng(nowMs + 7);
      let ready = 0;
      let checking = 0;
      let review = 0;
      let gaveUp = 0;
      for (let n = 0; n < CASES; n += 1) {
        const standing = computeMergeStanding(factsOf(next));
        if (standing === undefined) continue;
        const w = await worldWith(standing);
        const read = await readTaskStandings(w.store, ORG, TASK_ID);
        const view = personMergeView(read, { nowMs });
        const check = rovaraCheckOf(checkInputOf(standing, { firstSeenAtMs: 1_000, nowMs }));
        expect(view.final).toBe(check.status === "completed");
        expect(view.kind).toBe(check.status === "in_progress" ? "checking" : check.conclusion === "success" ? "ready" : "review");
        expect(view.ask.oneTap).toBe(check.conclusion === "success");
        expect(view.ask.primary).toBe(check.conclusion === "success");
        // A card that is not final is Checking, whatever the stored proof says: never a result's words.
        if (!view.final) { expect(view.ask.state).toBe("checking"); expect(view.ask.headline).toMatch(/^Checking/u); }
        // Home and the lists: the row says what the card says.
        const row = mergeRowOf(core(), undefined, { stored: read, nowMs }).view.mergeAsk;
        expect(row).toEqual({ state: view.ask.state, ask: view.ask.ask, oneTap: view.ask.oneTap, openLabel: view.ask.openLabel });
        // The Merge button stays while Rovara is still checking (a person may merge on purpose), quiet and never the one-press Ready merge; it is primary only where Ready.
        const rowView = mergeRowOf(core(), undefined, { stored: read, nowMs }).view;
        if (view.kind === "checking") expect(rowView.action).toMatchObject({ id: "task.merge", kind: "secondary" });
        expect(rowView.action?.kind === "primary").toBe(view.kind === "ready");
        // Checking always ends: a head whose Check was still running and which GitHub now shows finished (neutral, "could not finish in time") is a final review in the Check's own words.
        const wasRunning = rovaraCheckOf(checkInputOf(standing, { firstSeenAtMs: nowMs, nowMs })).status === "in_progress";
        if (check.status === "completed" && wasRunning) { expect(view.ask.headline).toBe(COULD_NOT_FINISH_HEADLINE); expect(view.ask.state).toBe("could_not_check"); expect(view.kind).toBe("review"); gaveUp += 1; }
        // The notice (Check confirmed in this world): held exactly while the Check is in progress.
        expect(await mergeNoticeHeld(w.store, ORG, TASK_ID, READY_VIEW, { nowMs })).toBe(check.status === "in_progress");
        if (view.kind === "ready") ready += 1; else if (view.kind === "checking") checking += 1; else review += 1;
      }
      // The spread really covers every class.
      expect(ready).toBeGreaterThan(0);
      // A Check still in progress after its time (4 hours) is finished as neutral: no head is Checking then.
      if (nowMs < 3_600_000) { expect(checking).toBeGreaterThan(0); expect(gaveUp).toBe(0); } else { expect(checking).toBe(0); expect(gaveUp).toBeGreaterThan(0); }
      expect(review).toBeGreaterThan(0);
    });
  }
});

describe("the two observed cases", () => {
  it("an unjudged standing with none proven (0 of 2) shows Checking, on the card and on the row, never 'Review needed: 0 of 2 proven'", async () => {
    const standing = computeMergeStanding({ proof: NONE_OF_TWO, taskWaits: true, pullRequestsReady: true, growthOwed: false, noCi: false, judged: false, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed" })!;
    expect(standing.proof).toMatchObject({ state: "none", counts: { total: 2, proven: 0 } });
    expect(standing.judged).toBe(false);
    const w = await worldWith(standing);
    const read = await readTaskStandings(w.store, ORG, TASK_ID);
    const view = personMergeView(read, { nowMs: 2_000 });
    expect(view).toMatchObject({ final: false, kind: "checking", ask: { state: "checking", oneTap: false, primary: false } });
    expect(view.ask.headline).toMatch(/^Checking/u);
    expect(JSON.stringify(view)).not.toContain("0 of 2");
    expect(mergeRowOf(core(), undefined, { stored: read, nowMs: 2_000 }).view.mergeAsk?.state).toBe("checking");
    // The Check says the same: in progress.
    expect(rovaraCheckOf(checkInputOf(standing, { firstSeenAtMs: 1_000, nowMs: 2_000 })).status).toBe("in_progress");
  });
  it("no standing stored yet (or a read that failed) shows Checking, even where the live proof alone would read none or proven", async () => {
    const w = await worldWith(undefined);
    const read = await readTaskStandings(w.store, ORG, TASK_ID);
    expect(read.complete).toBe(false);
    for (const stored of [read, undefined]) {
      expect(personMergeView(stored, { nowMs: 2_000 })).toMatchObject({ final: false, kind: "checking", ask: { state: "checking", oneTap: false } });
      const live = PROVEN.kind === "summary" ? PROVEN.summary : undefined;
      expect(mergeRowOf(core(), live, { stored, nowMs: 2_000 }).view.mergeAsk).toMatchObject({ state: "checking", oneTap: false });
    }
  });
  it("a judged standing is final: the same none-of-two reads as the review it is", async () => {
    const standing = computeMergeStanding({ proof: NONE_OF_TWO, taskWaits: true, pullRequestsReady: true, growthOwed: false, noCi: false, judged: true, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed" })!;
    const w = await worldWith(standing);
    const view = personMergeView(await readTaskStandings(w.store, ORG, TASK_ID), { nowMs: 2_000 });
    expect(view).toMatchObject({ final: true, kind: "review", ask: { state: "none", oneTap: false } });
    expect(view.ask.headline).toContain("0 of 2");
  });
});

describe("the notice's hold has a time cap, for every reason it holds", () => {
  const judgedProven = (): ReturnType<typeof computeMergeStanding> => computeMergeStanding({ proof: PROVEN, taskWaits: true, pullRequestsReady: true, growthOwed: false, noCi: false, judged: true, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed" });
  const unjudged = (): ReturnType<typeof computeMergeStanding> => computeMergeStanding({ proof: NONE_OF_TWO, taskWaits: true, pullRequestsReady: true, growthOwed: false, noCi: false, judged: false, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed" });
  // `said`: what the notice says once the cap lets it go (the card's own view): Ready only where every Check is completed and green; "Checking" everywhere else.
  const reasons: Array<{ name: string; reason: string; said: "checking" | "ready"; build: () => Promise<{ world: Awaited<ReturnType<typeof worldWith>>; since: number; store?: Parameters<typeof mergeNoticeHeld>[0] }> }> = [
    { name: "no standing stored for the head", reason: "no_standing", said: "checking", build: async () => { const readyAt = "2026-11-09T10:00:00.000Z"; return { world: await worldWith(undefined, { readyAt }), since: Date.parse(readyAt) }; } },
    { name: "a Check GitHub is never confirmed to show", reason: "unconfirmed_or_checking", said: "ready", build: async () => ({ world: await worldWith(judgedProven(), { confirmed: false, at: 50_000 }), since: 50_000 }) },
    { name: "a Check still in progress (the head was never judged)", reason: "unconfirmed_or_checking", said: "checking", build: async () => ({ world: await worldWith(unjudged(), { at: 70_000, firstSeenAtMs: 70_000 }), since: 70_000 }) },
    { name: "a store that keeps failing", reason: "read_failed", said: "checking", build: async () => { const world = await worldWith(judgedProven()); return { world, since: Date.parse("2026-11-09T10:00:00.000Z"), store: wrapStore(world.store, { query: async () => { throw new Error("spent"); } }) }; } },
  ];
  for (const { name, reason, said, build } of reasons) {
    it(`${name}: held just before the cap, said at the cap, and logged with its reason`, async () => {
      const { world, since, store } = await build();
      // The failing-store case has no stamp in the failed read: the view carries when the task began to wait.
      const view = { wait: { code: "READY_TO_MERGE" as const, since: new Date(since).toISOString() } };
      const held = store ?? world.store;
      const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
      const log = (event: string, fields: Record<string, unknown>): void => { logs.push({ event, fields }); };
      expect(await mergeNoticeHeld(held, ORG, TASK_ID, view, { nowMs: since + READY_NOTICE_CONFIRM_MAX_MS - 1, log })).toBe(true);
      expect(logs).toEqual([]);
      expect(await mergeNoticeHeld(held, ORG, TASK_ID, view, { nowMs: since + READY_NOTICE_CONFIRM_MAX_MS, log })).toBe(false);
      expect(logs).toEqual([{ event: "merge_standing.notice_hold_expired", fields: { taskId: TASK_ID, reason } }]);
      // What is then said is the card's view at that moment (`personMergeView`, as the notifier reads it): never Ready while the Check is not completed and green.
      const nowMs = since + READY_NOTICE_CONFIRM_MAX_MS;
      const view_ = personMergeView(await readTaskStandings(held, ORG, TASK_ID).catch(() => undefined), { nowMs });
      expect(view_.kind).toBe(said);
      if (view_.kind !== "ready") expect(view_.ask).toMatchObject({ state: "checking", oneTap: false, primary: false });
    });
  }
  it("with neither wait.since nor a ready stamp the hold is dated by when Rovara first saw the head, and with no record at all by the last observation of the pull request: it always expires", async () => {
    const first = 90_000;
    const withRecord = await mergeWorld();
    const pr = withRecord.prs[0]!;
    await withRecord.seedTracking({ readyAt: undefined });
    await withRecord.store.put({ item: { ...summaryCheckKey(ORG, TASK_ID, pr.repositoryId, pr.number), entityType: "ROVARA_CHECK", orgId: ORG, taskId: TASK_ID, repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head, firstSeenAtMs: first, version: 1 } });
    const logs: string[] = [];
    const log = (event: string): void => { logs.push(event); };
    expect(await mergeNoticeHeld(withRecord.store, ORG, TASK_ID, READY_VIEW, { nowMs: first + READY_NOTICE_CONFIRM_MAX_MS - 1, log })).toBe(true);
    expect(await mergeNoticeHeld(withRecord.store, ORG, TASK_ID, READY_VIEW, { nowMs: first + READY_NOTICE_CONFIRM_MAX_MS, log })).toBe(false);
    expect(logs).toEqual(["merge_standing.notice_hold_expired"]);
    const bare = await mergeWorld();
    await bare.seedTracking({ readyAt: undefined });
    const observed = Date.parse("2026-11-09T10:00:00.000Z");
    expect(await mergeNoticeHeld(bare.store, ORG, TASK_ID, READY_VIEW, { nowMs: observed + READY_NOTICE_CONFIRM_MAX_MS - 1 })).toBe(true);
    expect(await mergeNoticeHeld(bare.store, ORG, TASK_ID, READY_VIEW, { nowMs: observed + READY_NOTICE_CONFIRM_MAX_MS })).toBe(false);
  });
  it("a task that does not wait to be merged is never held", async () => {
    const w = await worldWith(undefined);
    expect(await mergeNoticeHeld(w.store, ORG, TASK_ID, { wait: { code: "QUESTION" as never } }, { nowMs: 0 })).toBe(false);
  });
});

describe("a host-held card and row keep the held pull request's link, with no read", () => {
  const URL_OF = (n: number): string => `https://github.com/acme/app/pull/${String(n)}`;
  const summary = (): ProofSummary => { const proven = PROVEN; if (proven.kind !== "summary") throw new Error("fixture"); return proven.summary; };
  const holds = ["needs_review", "checks_pending", "blocked", "unknown"] as const;
  for (const hold of holds) {
    it(`${hold}: the reason names the held pull request's own address, taken from the task's pull requests`, () => {
      const stored = storedStandingsOf(summary(), { hostHold: hold });
      const pullRequests = [{ repositoryId: "app", number: 2, url: URL_OF(2) }, { repositoryId: "app", number: 1, url: URL_OF(1) }, { repositoryId: "other", number: 1, url: "https://github.com/acme/other/pull/1" }];
      const view = personMergeView(stored, { nowMs: 2, pullRequests });
      expect(view.ask.state).toBe("host_blocked");
      // The same words as the table says for this hold and this address.
      expect(view.ask.whyNot).toBe(mergeHostWordsOf(hold, URL_OF(1)).whyNot);
      const row = mergeRowOf(core(), summary(), { stored, nowMs: 2, pullRequests }).view;
      expect(row.action).toMatchObject({ allowed: false, kind: "secondary", whyNot: mergeHostWordsOf(hold, URL_OF(1)).whyNot });
      // With the record given, only the held pull request's own address: a link read elsewhere (another held pull request's) never replaces it, and is not used when the record has no address for it.
      expect(personMergeView(stored, { nowMs: 2, pullRequests, pullRequestUrl: URL_OF(9) }).ask.whyNot).toBe(mergeHostWordsOf(hold, URL_OF(1)).whyNot);
      expect(personMergeView(stored, { nowMs: 2, pullRequests: [{ repositoryId: "app", number: 7, url: URL_OF(7) }], pullRequestUrl: URL_OF(9) }).ask.whyNot).toBe(mergeHostWordsOf(hold).whyNot);
      // Without the record, the address given; no list and no address is the reason alone, never another pull request's link.
      expect(personMergeView(stored, { nowMs: 2, pullRequestUrl: URL_OF(9) }).ask.whyNot).toBe(mergeHostWordsOf(hold, URL_OF(9)).whyNot);
      expect(personMergeView(stored, { nowMs: 2 }).ask.whyNot).toBe(mergeHostWordsOf(hold).whyNot);
      expect(personMergeView(stored, { nowMs: 2, pullRequests: [{ repositoryId: "app", number: 7, url: URL_OF(7) }] }).ask.whyNot).toBe(mergeHostWordsOf(hold).whyNot);
    });
  }
});
