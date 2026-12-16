// Batch A L1 (DEEP-CHECK-1215 cluster A): ONE stored merge standing per pull request head; the card, the "Rovara" Check, the notice and the merge-ready stamp read it.
//
// General tests, not the matrix's named cells:
//   1. the pure invariant over EVERY combination of the standing's facts: Ready is the Check's green, the card's one-press Merge, and nothing else; a proof that cannot be read is no answer;
//   2. generated event sequences (proof done, CI states, the code host's hold, close and reopen, a follow-up head, a grown change, budget cuts, refused writes, a hand edit on GitHub) run through the real
//      `syncSummaryCheck` over the in-memory store and the fake code host. At every step a notice is never let through unless GitHub shows the stored standing; after the faults stop, the card, the Check,
//      the notice and readyAt agree with the standing the facts give within CONVERGE_PASSES passes.
import { describe, expect, it } from "vitest";
import {
  EMPTY_PROOF, mergeAskOf, mergeAskOfStanding, rovaraCheckOf, type CodeHost, type TaskViewCore, type ProofCheck, type ProofRequirement, type ProofSummary,
} from "../../packages/contracts/src/index.js";
import {
  READY_NOTICE_CONFIRM_MAX_MS, checkInputOf, computeMergeStanding, demotedStanding, personMergeView, taskStandingOf, mergeNoticeHeld, observedOwnCheck, readTaskStandings, summaryCheckKey, summaryCheckRecordOf, syncSummaryCheck,
  type MergeStandingFacts, type MergeStandingProof,
} from "../../packages/broker/src/core/merge/index.js";
import { mergeRowOf } from "../../packages/broker/src/core/task-view/view-more.js";
import { FAKE_ROVARA_SOURCE } from "../../packages/broker/src/plugins/fake/model.js";
import { changeRequestRef } from "../../packages/broker/src/core/merge/host-port.js";
import { ORG, TASK_ID, mergeWorld, wrapStore } from "../support/merge-world.js";

const requirement = (id: string, state: "proven" | "not_proven" | "could_not_check" | "failed"): ProofRequirement => ({
  id, text: `Requirement ${id}`, status: state === "proven" ? "proven" : "not_proven", state,
  evidence: state === "proven" ? [{ kind: "check", label: "unit test", link: "" }] : [], ...(state === "proven" ? { provenBy: "test" as const } : {}),
});
const proofOf = (requirements: ProofRequirement[], checks: ProofCheck[] = []): ProofSummary => ({ ...EMPTY_PROOF, level: requirements.every((entry) => entry.status === "proven") ? "proven" : "not_proven", requirements, checks });
const PROOFS: Record<string, MergeStandingProof> = {
  proven: { kind: "summary", summary: proofOf([requirement("1", "proven"), requirement("2", "proven")]) },
  partly: { kind: "summary", summary: proofOf([requirement("1", "proven"), requirement("2", "not_proven")]) },
  failed: { kind: "summary", summary: proofOf([requirement("1", "proven"), requirement("2", "failed")]) },
  couldNot: { kind: "summary", summary: proofOf([requirement("1", "proven"), requirement("2", "could_not_check")]) },
  noResult: { kind: "summary", summary: proofOf([requirement("1", "proven")], [{ name: "lint", result: "could_not_run", link: "", coversNoRequirement: true }]) },
  none: { kind: "summary", summary: proofOf([]) },
  noRecord: { kind: "no_record" },
  countHeld: { kind: "count_held" },
  unread: { kind: "unread" },
};
const CI = ["passing", "none", "pending", "failing", "unreadable", "required_missing"] as const;
const FULL_SUITE = ["not_needed", "pending", "passed", "failed", "not_run"] as const;

/** Every combination of the facts (about 74k), in a fixed order. */
function* everyFacts(): Generator<MergeStandingFacts> {
  for (const proof of Object.values(PROOFS)) for (const taskWaits of [true, false]) for (const pullRequestsReady of [true, false]) for (const growthOwed of [false, true]) for (const noCi of [false, true])
    for (const hostHold of [undefined, "needs_review"] as const) for (const judged of [true, false]) for (const ci of CI) for (const fullSuite of FULL_SUITE) for (const problem of [undefined, "rovara_problem", "not_run"] as const)
      for (const agentRerun of [undefined, "failed"] as const) {
        yield { proof, taskWaits, pullRequestsReady, growthOwed, noCi, hostHold, judged, ci, ciMode: "their_ci_fix", fullSuite, problem, agentRerun };
      }
}

describe("the one computation", () => {
  it("over every combination of its facts: Ready is the Check's green and the card's one-press Merge, and only a fully proven head of a waiting, ready, held-by-nothing task is ever Ready", () => {
    let count = 0;
    let readyCount = 0;
    for (const facts of everyFacts()) {
      count += 1;
      const standing = computeMergeStanding(facts);
      if (facts.proof.kind === "unread" || facts.proof.kind === "count_held") { expect(standing).toBeUndefined(); continue; }
      expect(standing).toBeDefined();
      const s = standing!;
      // The Check is a projection: its colour IS Ready (at any clock: the clocks only decide when an unfinished Check gives up).
      const check = rovaraCheckOf(checkInputOf(s, { firstSeenAtMs: 1_000, nowMs: 2_000 }));
      expect(check.conclusion === "success").toBe(s.ready);
      // The card read from the standing: one press and the primary look exactly where Ready.
      const card = mergeAskOfStanding(s.proof, { ready: s.ready, hostHold: s.hostHold });
      expect(card.oneTap).toBe(s.ready);
      expect(card.primary).toBe(s.ready);
      // False Ready stays at 0: Ready needs every one of these.
      if (s.ready) {
        readyCount += 1;
        expect([PROOFS["proven"]]).toContain(facts.proof);
        expect(facts.taskWaits && facts.pullRequestsReady && !facts.growthOwed && facts.hostHold === undefined && facts.judged && facts.problem === undefined && facts.agentRerun === undefined).toBe(true);
        expect(["passing", "none"]).toContain(facts.ci);
        expect(["not_needed", "passed"]).toContain(facts.fullSuite);
      }
      // The digest names the standing: two standings with one digest are the same standing.
      expect(computeMergeStanding(facts)!.digest).toBe(s.digest);
    }
    expect(count).toBeGreaterThan(70_000);
    expect(readyCount).toBeGreaterThan(0);
  });
});

// ---- generated sequences through the real sync, store and fake host

/** A small seeded generator, so a failing sequence can be run again from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
}

type Fault = "record_refused" | "github_refused" | "budget_cut" | "unread";
type Event =
  | { kind: "proof"; proof: keyof typeof PROOFS } | { kind: "ci"; ci: (typeof CI)[number] } | { kind: "host_hold"; on: boolean } | { kind: "close" } | { kind: "reopen" } | { kind: "follow_up_head" }
  | { kind: "growth"; on: boolean } | { kind: "pr_ready"; on: boolean } | { kind: "fault"; fault: Fault } | { kind: "hand_edit" };
const EVENT_KINDS = ["proof", "ci", "host_hold", "close", "reopen", "follow_up_head", "growth", "pr_ready", "fault", "fault", "hand_edit"] as const;
function eventOf(next: () => number): Event {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  switch (pick(EVENT_KINDS)) {
    case "proof": return { kind: "proof", proof: pick(Object.keys(PROOFS)) };
    case "ci": return { kind: "ci", ci: pick(CI) };
    case "host_hold": return { kind: "host_hold", on: next() < 0.3 };
    case "close": return { kind: "close" };
    case "reopen": return { kind: "reopen" };
    case "follow_up_head": return { kind: "follow_up_head" };
    case "growth": return { kind: "growth", on: next() < 0.3 };
    case "pr_ready": return { kind: "pr_ready", on: next() < 0.8 };
    case "fault": return { kind: "fault", fault: pick(["record_refused", "github_refused", "budget_cut", "unread"] as const) };
    case "hand_edit": return { kind: "hand_edit" };
  }
}

/** Passes after the faults stop by which everything agrees (the first pass repairs; the second confirms a write whose read-back the first could not make). */
const CONVERGE_PASSES = 2;
const READY_VIEW = { wait: { code: "READY_TO_MERGE" as const } };

async function simulation() {
  const w = await mergeWorld();
  const pr = w.prs[0]!;
  const home = (await w.host.repository("web", 1, "app", ORG))!;
  const task = { ...(await w.task()), orgId: ORG };
  const faults = new Set<Fault>();
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  // The record store: a refused write is a throw from the store (a spent allowance), never a quiet drop.
  const store = wrapStore(w.store, {
    put: async (request: Parameters<typeof w.store.put>[0]) => {
      if ((faults.has("record_refused") || faults.has("budget_cut")) && String(request.item["pk"]).endsWith("ROVARA_CHECK")) { const error = new Error("spent"); error.name = "PassBudgetExhausted"; throw error; }
      return await w.store.put(request);
    },
  });
  // The code host: a refused write throws; a budget cut lets the write land and then cuts the read-back (NC2: GitHub got the write, Rovara's record did not).
  let reads = 0;
  const codeHost: CodeHost = wrapStore(home.codeHost, {
    upsertSummaryCheck: async (...args: Parameters<NonNullable<CodeHost["upsertSummaryCheck"]>>) => {
      if (faults.has("github_refused")) throw new Error("GitHub said 502");
      return await home.codeHost.upsertSummaryCheck!(...args);
    },
    changeRequestStatus: async (...args: Parameters<CodeHost["changeRequestStatus"]>) => {
      reads += 1;
      if (faults.has("budget_cut")) { const error = new Error("spent"); error.name = "GithubBudgetExhaustedError"; throw error; }
      return await home.codeHost.changeRequestStatus(...args);
    },
  });
  const state = { proof: "proven" as keyof typeof PROOFS, ci: "passing" as (typeof CI)[number], hostHold: false, waits: true, growth: false, prReady: true, head: pr.head };
  const factsNow = (): MergeStandingFacts => ({
    proof: faults.has("unread") ? PROOFS["unread"]! : PROOFS[state.proof]!, taskWaits: state.waits, pullRequestsReady: state.prReady, growthOwed: state.growth, noCi: state.ci === "none",
    ...(state.hostHold ? { hostHold: "needs_review" as const } : {}), judged: state.prReady, ci: state.ci, ciMode: "their_ci_fix", fullSuite: "not_needed",
  });
  const seed = async () => { await w.seedTracking({ headSha: state.head }); };
  const api = { logs, factsNow, apply: async (event: Event) => { await applyEvent(event); }, pass: async () => { await passOnce(); }, readers: async () => await readersNow(), faults, state, store: w.store, reads: () => reads };
  await seed();
  const observed = async () => observedOwnCheck(await home.codeHost.changeRequestStatus(changeRequestRef(home.url, pr.number), { orgId: ORG }), FAKE_ROVARA_SOURCE);
  const passOnce = async () => {
    // What GitHub shows at the start of the pass (the sweep's own status read); a budget cut may stop even that.
    const seen = faults.has("budget_cut") ? undefined : await observed();
    const facts = api.factsNow();
    const { proof: _proof, noCi: _noCi, ...rest } = facts;
    void _proof; void _noCi;
    await syncSummaryCheck({ store, now: () => w.now.value, source: { enabled: () => true }, stillWaits: async () => state.waits, log: (event, fields) => { logs.push({ event, fields }); } }, {
      task, pullRequest: pr, codeHost, repositoryUrl: home.url, scope: { orgId: ORG }, status: { headRevision: state.head, draft: false, state: "open" }, standing: computeMergeStanding(facts),
      demote: (prior) => demotedStanding(prior, { ...rest, taskFactsRead: true }), observed: seen,
    });
    w.now.value += 60_000;
  };
  /** What each reader says now. */
  const readersNow = async () => {
    const read = await readTaskStandings(w.store, ORG, TASK_ID);
    const card = personMergeView(read, { nowMs: w.now.value }).ask;
    const github = (await observed()) ?? undefined;
    const held = await mergeNoticeHeld(w.store, ORG, TASK_ID, READY_VIEW, { nowMs: w.now.value });
    const record = summaryCheckRecordOf(await w.store.get(summaryCheckKey(ORG, TASK_ID, pr.repositoryId, pr.number)), ORG, TASK_ID);
    const stored = record?.headSha === state.head ? record.standing : undefined;
    return { card, github, held, stored };
  };
  const applyEvent = async (event: Event) => {
    switch (event.kind) {
      case "proof": state.proof = event.proof; break;
      case "ci": state.ci = event.ci; break;
      case "host_hold": state.hostHold = event.on; break;
      case "close": state.waits = false; break;
      case "reopen": state.waits = true; break;
      case "growth": state.growth = event.on; break;
      case "pr_ready": state.prReady = event.on; break;
      case "follow_up_head": {
        const branch = pr.model.getChangeRequest(String(pr.number)).sourceBranch;
        state.head = pr.model.commit(branch, { [`src/f${String(w.now.value)}.ts`]: "export const f = 1;\n" });
        await seed();
        break;
      }
      case "hand_edit": {
        // A person (or a lost write) leaves GitHub showing something else on the head: the next pass must repair it.
        const shown = await observed();
        if (shown !== null && shown !== undefined) await home.codeHost.upsertSummaryCheck!({ url: home.url }, { headRevision: state.head, payload: { status: "completed", conclusion: shown.conclusion === "success" ? "neutral" : "success", title: "edited", summary: "edited", text: "edited" } }, { orgId: ORG });
        break;
      }
      case "fault": faults.add(event.fault); break;
    }
  };
  return api;
}

describe("generated sequences: the card, the Check, the notice and readyAt agree", () => {
  const SEQUENCES = 120;
  const STEPS = 10;
  for (let seed = 1; seed <= SEQUENCES; seed += 1) {
    it(`sequence ${String(seed)}: never a notice ahead of GitHub; converged within ${String(CONVERGE_PASSES)} passes after the faults stop`, async () => {
      const next = rng(seed);
      const sim = await simulation();
      for (let step = 0; step < STEPS; step += 1) {
        const event = eventOf(next);
        await sim.apply(event);
        // A pass whose record write was refused (or cut) keeps the record as it was: the next pass stores it.
        const faultedPass = sim.faults.has("record_refused") || sim.faults.has("budget_cut");
        await sim.pass();
        if (process.env["SEQ_DEBUG"] === String(seed)) console.log(JSON.stringify({ step, event, readers: await sim.readers(), facts: { ...sim.factsNow(), proof: sim.state.proof } }));
        // A fault lasts one pass.
        sim.faults.clear();
        // SAFETY, at every step, faults or not: a notice let through means GitHub shows the stored standing's colour, and the card is Ready only where the stored standing is.
        const now = await sim.readers();
        if (!now.held && now.stored !== undefined) {
          const shown = rovaraCheckOf(checkInputOf(now.stored, { firstSeenAtMs: 0, nowMs: 0 }));
          expect(now.github).toEqual({ status: shown.status, ...(shown.conclusion === undefined ? {} : { conclusion: shown.conclusion }) });
          expect(now.github?.conclusion === "success").toBe(now.stored.ready);
        }
        if (now.card?.oneTap === true) expect(now.stored?.ready).toBe(true);
        // A stored Ready never outlives a fact the pass read that withdraws it, even while the proof cannot be read (review of #2237).
        if (now.stored?.ready === true && !faultedPass) expect(sim.state.waits && sim.state.prReady && !sim.state.growth && !sim.state.hostHold && (sim.state.ci === "passing" || sim.state.ci === "none")).toBe(true);
      }
      for (let n = 0; n < CONVERGE_PASSES; n += 1) await sim.pass();
      const expected = computeMergeStanding(sim.factsNow());
      const at = await sim.readers();
      if (expected === undefined) return;
      // At rest: the stored standing is the one the facts give, and every reader says it.
      expect(at.stored?.digest).toBe(expected.digest);
      expect(at.card?.oneTap === true).toBe(expected.ready);
      expect(at.github?.conclusion === "success").toBe(expected.ready);
      // The notice is owed only while the Check is still in progress (Rovara has not judged the head): never a final word before it.
      expect(at.held).toBe(rovaraCheckOf(checkInputOf(expected, { firstSeenAtMs: 0, nowMs: 0 })).status === "in_progress");
      expect(at.stored?.readyAt !== undefined).toBe(expected.ready);
    });
  }
});

describe("fault injection, named", () => {
  it("NC2 (Batch C): the record write is cut: nothing is written to GitHub from a standing that was not stored (no mixed state), it is logged, and the next pass stores it and writes the Check", async () => {
    const sim = await simulation();
    sim.faults.add("budget_cut");
    await sim.pass();
    sim.faults.clear();
    const cut = await sim.readers();
    // Nothing stored and nothing on GitHub, so nothing is said and the card is not Ready.
    expect(cut.stored).toBeUndefined();
    expect(cut.github).toBeUndefined();
    expect(cut.held).toBe(true);
    expect(cut.card?.oneTap === true).toBe(false);
    expect(sim.logs.filter((line) => line.event === "summary_check.failed").map((line) => line.fields["error"])).toEqual(["standing_not_stored"]);
    await sim.pass();
    await sim.pass();
    const after = await sim.readers();
    expect(after).toMatchObject({ held: false, card: { oneTap: true }, github: { conclusion: "success" } });
  });
  it("a refused standing write (a store error) never writes the Check, for any fault on the head's record,", async () => {
    for (const fault of ["record_refused", "budget_cut"] as const) {
      const sim = await simulation();
      await sim.pass();
      await sim.apply({ kind: "ci", ci: "failing" });
      sim.faults.add(fault);
      const before = (await sim.readers()).github;
      await sim.pass();
      sim.faults.clear();
      // The Check on GitHub is what it was: the refused standing was not shown.
      expect((await sim.readers()).github).toEqual(before);
    }
  });
  it("owner decision 3: a proof that cannot be read leaves the Check as it was, and a head with none yet says Rovara is checking (never a finished 'has not finished reading the proof')", async () => {
    const sim = await simulation();
    sim.faults.add("unread");
    await sim.pass();
    expect((await sim.readers()).github).toEqual({ status: "in_progress" });
    sim.faults.clear();
    await sim.pass();
    expect((await sim.readers()).github).toEqual({ status: "completed", conclusion: "success" });
    sim.faults.add("unread");
    await sim.apply({ kind: "proof", proof: "partly" });
    await sim.pass();
    // Unread: the green Check stays green (it is the last standing that was read), and the notice still says the stored one.
    expect((await sim.readers()).github).toEqual({ status: "completed", conclusion: "success" });
  });
  it("review of #2237: an unread proof never keeps a Ready that CI, the pull request's readiness or the task withdraw; it never turns one Ready", async () => {
    for (const change of [{ kind: "ci", ci: "failing" }, { kind: "pr_ready", on: false }, { kind: "close" }, { kind: "host_hold", on: true }, { kind: "growth", on: true }] as const) {
      const sim = await simulation();
      await sim.pass();
      await sim.pass();
      expect((await sim.readers())).toMatchObject({ held: false, card: { oneTap: true }, github: { conclusion: "success" } });
      sim.faults.add("unread");
      await sim.apply(change);
      await sim.pass();
      await sim.pass();
      const after = await sim.readers();
      expect(after.stored?.ready, change.kind).toBe(false);
      expect(after.card?.oneTap === true, change.kind).toBe(false);
      expect(after.github?.conclusion === "success", change.kind).toBe(false);
    }
    // Back to passing with the proof still unread: the stored standing stays withdrawn (only a proof that was read makes it Ready again).
    const sim = await simulation();
    await sim.pass();
    sim.faults.add("unread");
    await sim.apply({ kind: "ci", ci: "failing" });
    await sim.pass();
    await sim.apply({ kind: "ci", ci: "passing" });
    await sim.pass();
    expect((await sim.readers()).stored?.ready).toBe(false);
    sim.faults.clear();
    await sim.pass();
    await sim.pass();
    expect((await sim.readers()).stored?.ready).toBe(true);
  });
  it("review of #2237: a Check GitHub can never be confirmed to show holds the notice at most READY_NOTICE_CONFIRM_MAX_MS after the standing was stored", async () => {
    const sim = await simulation();
    sim.faults.add("github_refused");
    await sim.pass();
    const stored = (await sim.readers()).stored!;
    expect(stored.ready).toBe(true);
    expect(await mergeNoticeHeld(sim.store, ORG, TASK_ID, READY_VIEW, { nowMs: stored.at + READY_NOTICE_CONFIRM_MAX_MS - 1 })).toBe(true);
    const lines: string[] = [];
    expect(await mergeNoticeHeld(sim.store, ORG, TASK_ID, READY_VIEW, { nowMs: stored.at + READY_NOTICE_CONFIRM_MAX_MS, log: (event) => { lines.push(event); } })).toBe(false);
    expect(lines).toEqual(["merge_standing.notice_hold_expired"]);
  });
  it("checks GitHub could not list are not known: never read as 'no Rovara Check on the head'", () => {
    expect(observedOwnCheck({ checks: [], checksUnavailable: true }, FAKE_ROVARA_SOURCE)).toBeUndefined();
    expect(observedOwnCheck({ checks: [] }, FAKE_ROVARA_SOURCE)).toBeNull();
  });
  it("a hand edit on GitHub is repaired by the next pass, from what GitHub showed, not from Rovara's own record", async () => {
    const sim = await simulation();
    await sim.pass();
    await sim.pass();
    await sim.apply({ kind: "hand_edit" });
    expect((await sim.readers()).github?.conclusion).toBe("neutral");
    await sim.pass();
    expect((await sim.readers()).github?.conclusion).toBe("success");
  });
  it("a task closed between the read and the store is never stored Ready", async () => {
    const sim = await simulation();
    sim.state.waits = false;
    // The facts the pass computed from said it waited; the fresh read before the store says it does not.
    const before = sim.factsNow;
    sim.factsNow = () => ({ ...before(), taskWaits: true });
    await sim.pass();
    expect((await sim.readers()).stored?.ready).toBe(false);
  });
});

// Batch A L1 (follow-up): the Home and list rows read the stored standing exactly as the task card does. For the same task, at every step of generated sequences (faults included), the row's merge ask and its
// one-press Merge equal the card's, and neither is Ready unless the stored standing is (even where the live proof alone would read proven).
/** The live proof each surface would otherwise work out on its own: fully proven. */
const provenSummary = (): ProofSummary => { const proven = PROOFS["proven"]!; if (proven.kind !== "summary") throw new Error("the proven fixture is a summary"); return proven.summary; };
describe("Home and the card agree for the same task", () => {
  const core = (): TaskViewCore => ({
    stage: "pull_request", status: "needs_you", headline: "Ready to merge: review the pull request and merge it.", move: { who: "you" },
    action: { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 7, digest: "a".repeat(16) } },
    secondary: [{ id: "task.close", label: "Close the task", allowed: true }], wait: { code: "READY_TO_MERGE", role: "task owner" } as never, firstStepStarted: true,
  });
  for (let seed = 1; seed <= 40; seed += 1) {
    it(`sequence ${String(seed)}: the row's ask is the card's at every step`, async () => {
      const next = rng(1_000 + seed);
      const sim = await simulation();
      for (let step = 0; step < 8; step += 1) {
        await sim.apply(eventOf(next));
        await sim.pass();
        sim.faults.clear();
        const stored = await readTaskStandings(sim.store, ORG, TASK_ID);
        // A proven live proof, to show it never decides.
        const live = provenSummary();
        const card = personMergeView(stored).ask;
        const row = mergeRowOf(core(), live, { stored }).view.mergeAsk;
        expect(row).toEqual({ state: card.state, ask: card.ask, oneTap: card.oneTap, openLabel: card.openLabel });
        expect(row?.oneTap === true).toBe(taskStandingOf(stored)?.ready === true);
        // The Merge button itself follows the same ask on both (primary only where Ready).
        // Every card draws the Merge (quiet while Rovara is still checking, primary only where Ready), except one that waits on a test review.
        expect(mergeRowOf(core(), live, { stored }).view.action?.kind).toBe(card.keepMerge !== true && card.state === "checking" ? undefined : card.primary ? "primary" : "secondary");
      }
    });
  }
  it("before any standing is stored, neither says Ready, however proven the live proof reads", async () => {
    const sim = await simulation();
    const stored = await readTaskStandings(sim.store, ORG, TASK_ID);
    const live = provenSummary();
    expect(mergeAskOf(live).oneTap).toBe(true);
    expect(personMergeView(stored).ask.oneTap).toBe(false);
    expect(mergeRowOf(core(), live, { stored }).view.mergeAsk?.oneTap).toBe(false);
  });
});
