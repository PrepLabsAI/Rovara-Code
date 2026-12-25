// OP-HOLD 1225: the property the hold exists for, over generated orders. Whatever the reviewer does (passing and failing answers, answers that do not read, cut answers, outages, refusals of the meter, an answer that leaves a requirement
// out, a kind answer that changes a detail into behaviour), however many answers were kept before the first pass, with one or two test checks, a page check or none, a flat plan or nested parents:
//   1. once a requirement reads Proven, or the card reads Ready, for a code, no later pass for that code withdraws it because of a review;
//   2. every hold ends: with the reviewer reliable from some pass on, within a few passes; with it failing for ever, by the asks (and at the latest `TEST_REVIEW_HOLD_MS` from the verify, or from the checks recorded when it never
//      verifies, which the reader itself lets go at);
//   3. (round two) the same holds when the task starts BEFORE the files are verified or before the pull request exists (or the host never answers), when the surfaces are read in the middle of a reviewer call and across the
//      two hour end, and when a read of the store fails: a failed read is never Proven, Ready or final, and the next good read is what it was; the proof the store keeps as final is checked as well as the fresh one.
// The whole path runs (`tests/support/review-owed-world-1225.ts`): the merge job, the reviews pass, every surface. Seeds are fixed; a failing case prints its seed and its script.
import { describe, expect, it } from "vitest";
import { TierReviewAnswerCut, TierReviewCapError } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { mergeAskOf } from "@agentx/contracts";
import { TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { keyOf, kindReviewKeyFor, kindsOf, NOW, P, world, type Reply, type Shape, type World } from "../support/review-owed-world-1225.js";
import { keepTask, standing, storedProof, withFailingRead } from "../support/review-owed-stored-1225.js";

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = <T,>(r: () => number, items: readonly T[]): T => items[Math.floor(r() * items.length) % items.length]!;

type TestMove = "pass-behaviour" | "pass-detail" | "fail-detail" | "fail-behaviour" | "unreadable" | "cut" | "outage" | "boom" | "leave-out";
type KindMove = "detail" | "behaviour" | "placement" | "outage";
const TEST_MOVES: readonly TestMove[] = ["pass-behaviour", "pass-behaviour", "pass-detail", "fail-detail", "fail-behaviour", "unreadable", "cut", "cut", "outage", "outage", "boom", "leave-out"];
const KIND_MOVES: readonly KindMove[] = ["detail", "detail", "behaviour", "placement", "outage", "outage"];

/** The reviewer of one case: a move per call, in order, then (`reliable`) a good reviewer for ever. */
function reviewerOf(moves: { test: readonly TestMove[]; kind: readonly KindMove[]; reliableFrom: number }): Reply {
  return (ids, n, kind) => {
    if (kind) {
      const move = n > moves.reliableFrom ? "detail" : moves.kind[(n - 1) % moves.kind.length]!;
      if (move === "outage") throw new TierReviewCapError();
      return kindsOf(ids, move);
    }
    const move: TestMove = n > moves.reliableFrom ? "pass-behaviour" : moves.test[(n - 1) % moves.test.length]!;
    const answers = (make: (id: string) => object, left?: string) => JSON.stringify({ answers: ids.filter((id) => id !== left).map((id) => ({ id, ...make(id) })) });
    switch (move) {
      case "pass-behaviour": return answers(() => P("behaviour"));
      case "pass-detail": return answers(() => P("detail"));
      case "fail-detail": return answers((id) => (id === "1.2" ? P("detail", false) : P("behaviour")));
      case "fail-behaviour": return answers((id) => (id === "1.2" ? P("behaviour", false) : P("behaviour")));
      case "unreadable": return "I could not decide.";
      case "cut": throw new TierReviewAnswerCut("x");
      case "outage": throw new TierReviewCapError();
      case "boom": throw new Error("boom");
      case "leave-out": return answers(() => P("behaviour"), ids[ids.length - 1]);
    }
  };
}

/** A script where a move often repeats (an outage lasts for a call and its retry; a provider is down for a while). */
function sticky<T>(r: () => number, length: number, moves: readonly T[]): T[] {
  const out: T[] = [];
  while (out.length < length) { const move = pick(r, moves); out.push(move); if (r() < 0.6) out.push(move); }
  return out;
}

/** Half the scripts open the way the live failures did: a first answer that settles a detail as a detail, then a call that is cut or down (and its retry), then whatever comes; unbiased draws would meet that order too seldom. */
function openedWith<T>(r: () => number, script: T[], first: readonly T[], second: readonly T[]): T[] {
  if (r() < 0.5) return script;
  const opening: T[] = [pick(r, first), pick(r, second)];
  if (r() < 0.6) opening.push(opening[1]!);
  return [...opening, ...script];
}

interface Case { seed: number; start: "verified" | "unverified" | "nopr"; hostDown: boolean; nearEnd: boolean; failAt: number[]; shape: Shape; page: "none" | "pass" | "fail"; moves: { test: TestMove[]; kind: KindMove[]; reliableFrom: number }; refuse: number[]; kept: Array<{ key: string; id: string; outcome: object; attempts: number }>; passes: number; foreverDown: boolean }

function caseOf(seed: number): Case {
  const r = rng(seed * 7919 + 13); r(); r();
  const shape: Shape = { checks: pick(r, [1, 2, 2] as const), tree: pick(r, ["flat", "nested"] as const), tag: pick(r, ["detail", "detail", "detail", "placement", "behaviour", "file-text"] as const), page: r() < 0.25, detailTested: r() < 0.8 };
  const length = 3 + Math.floor(r() * 6);
  const checks = shape.checks === 2 ? ["proposed-1", "proposed-2"] : ["proposed-1"];
  const ids = ["1", "1.1", "1.2", ...(shape.tree === "nested" ? ["1.1.1"] : [])];
  const outcomes: object[] = [
    { ran: true, verdict: { checks: { pass: true, reason: "r" }, failsForRightReason: { pass: true, reason: "r" }, real: { pass: true, reason: "r" }, kind: "behaviour" } },
    { ran: true, verdict: { checks: { pass: false, reason: "r" }, failsForRightReason: { pass: true, reason: "r" }, real: { pass: true, reason: "r" }, kind: "detail" } },
    { ran: false, failure: "answer_cut" }, { ran: false, failure: "cap" }, { ran: false, failure: "no_meter" }, { ran: false, failure: "malformed" }, { ran: false, failure: "not_answered" }, { ran: false, failure: "answer_cut_again" },
  ];
  const kept = ids.flatMap((id) => checks.map((check) => ({ key: keyOf(id, check), id })).concat([{ key: kindReviewKeyFor(id), id }])).filter(() => r() < 0.35).map((entry) => ({ ...entry, outcome: pick(r, outcomes), attempts: 1 + Math.floor(r() * 3) }));
  const start = pick(r, ["verified", "verified", "unverified", "nopr"] as const);
  return {
    seed, start, hostDown: start !== "verified" && r() < 0.25, nearEnd: start === "verified" && r() < 0.3, failAt: Array.from({ length: 14 }, () => (r() < 0.3 ? 1 + Math.floor(r() * 9) : 0)), shape, page: shape.page ? pick(r, ["pass", "fail", "none"] as const) : "none", kept, passes: length, foreverDown: r() < 0.2,
    moves: { test: openedWith(r, sticky(r, 10, TEST_MOVES), ["fail-detail", "pass-detail", "leave-out"], ["cut", "outage", "boom", "unreadable"]), kind: openedWith(r, sticky(r, 6, KIND_MOVES), ["outage"], ["behaviour", "detail"]), reliableFrom: 3 + Math.floor(r() * 6) },
    refuse: Array.from({ length: 12 }, () => (r() < 0.2 ? 1 : 0)),
  };
}

interface Seen { results: Record<string, string | undefined>; ready: boolean | undefined; primary: boolean; held: number; owed: readonly string[] }
async function observe(w: World): Promise<Seen> {
  const s = await w.surfaces();
  return { results: s.results, ready: s.ready, primary: s.ask.primary, held: s.held, owed: s.proof?.testReviewOwed ?? [] };
}

/** Whether a stored final proof says more than the fresh read does at the same moment (a requirement Proven, or the card Ready, that a fresh read does not say). */
function storedOverstates(stored: { requirements: ReadonlyArray<{ id?: string; claimId?: string; status: string }> } | undefined, seen: Seen): string | undefined {
  if (stored === undefined) return undefined;
  if (mergeAskOf(stored as never).primary && !seen.primary) return "the stored final proof says Ready and a fresh read does not";
  for (const requirement of stored.requirements) {
    const id = requirement.id ?? requirement.claimId;
    if (requirement.status === "proven" && id !== undefined && seen.results[id] !== undefined && seen.results[id] !== "proven") return `the stored final proof says ${id} is Proven and a fresh read says ${String(seen.results[id])}`;
  }
  return undefined;
}

/** The proof's own reads (the kept reviews, the verified row, the workspace record they are found through): a failure of one of these is what the proof must not read through. */
const PROOF_READ = /proofWithKeptTestRules|lookAtVerifiedRow|verifiedRowOf|readKeptRow/u;

/** Runs one case; returns the first violation of the properties, or undefined. */
async function run(c: Case): Promise<string | undefined> {
  let tick = 0;
  const reliable = c.foreverDown ? undefined : c.moves.reliableFrom;
  const reply = c.foreverDown
    ? ((ids, n, kind) => { if (kind) return kindsOf(ids, "detail"); throw n % 2 === 0 ? new TierReviewCapError() : new TierReviewAnswerCut("x"); }) as Reply
    : reviewerOf({ ...c.moves, reliableFrom: reliable! });
  const shown = new Set<string>();
  let readyShown = false;
  let problem: string | undefined;
  // Assigned once the world exists; the reader in the middle of a call (given to the world) needs the name before.
  // eslint-disable-next-line prefer-const
  let w: World | undefined;
  const check = (seen: Seen, label: string): string | undefined => {
    for (const id of shown) if (seen.results[id] !== "proven") return `${label}: ${id} was Proven and is ${String(seen.results[id])} now`;
    if (readyShown && seen.ready !== true) return `${label}: the card was Ready and is not now`;
    for (const [id, result] of Object.entries(seen.results)) if (result === "proven") shown.add(id);
    if (seen.ready === true) readyShown = true;
    return undefined;
  };
  /** A good read of everything: the fresh surfaces and the stored final proof beside them. */
  const look = async (label: string): Promise<Seen> => {
    const seen = await observe(w!);
    problem ??= check(seen, label);
    await standing(w!);
    problem ??= storedOverstates((await storedProof(w!)), seen)?.replace(/^/u, `${label}: `);
    return seen;
  };
  const nearEndMs = c.nearEnd ? TEST_REVIEW_GIVE_UP_MS - 90_000 : 0;
  w = await world(reply, {
    shape: c.shape, page: c.page, meter: async () => { tick += 1; return c.refuse[(tick - 1) % c.refuse.length] !== 1 || c.foreverDown; },
    ...(c.start === "verified" ? {} : { noVerifiedRow: true }), ...(c.nearEnd ? { verifiedAt: new Date(Date.parse(NOW) - nearEndMs).toISOString() } : {}),
    // A read in the middle of a call; near the end, the call lasts past the two hour end.
    duringCall: async () => { await look("during a call"); if (c.nearEnd) w!.advance(3 * 60_000); await look("during a call, later"); },
  });
  const pullRequests = w.task.workflow.pullRequests;
  if (c.start === "nopr") (w.task.workflow as { pullRequests: unknown[] }).pullRequests = [];
  w.host.broken = c.hostDown;
  await keepTask(w);
  const publishAt = 2;
  let seen = await look("before any pass");
  for (const entry of c.kept) await w.keep(entry.key, entry.id, entry.outcome as never, entry.attempts);
  for (let pass = 1; pass <= c.passes && problem === undefined; pass += 1) {
    if (c.start === "nopr" && pass === publishAt) { (w.task.workflow as { pullRequests: unknown }).pullRequests = pullRequests; await keepTask(w); }
    await w.minute();
    seen = await look(`after pass ${String(pass)}`);
    // A read that fails: whatever of the proof it is, the surfaces read nothing Proven, Ready or final through it, and nothing is stored from it.
    const n = c.failAt[(pass - 1) % c.failAt.length]!;
    if (n > 0 && problem === undefined) {
      const stored = JSON.stringify(await storedProof(w));
      const failing = await withFailingRead(w, n, () => w.surfaces().catch(() => undefined));
      if (PROOF_READ.test(failing.stack)) {
        if (failing.result !== undefined && (failing.result.ready === true || failing.result.final || failing.result.ask.primary)) problem = `after pass ${String(pass)}: read ${String(n)} failed (${failing.failedAt ?? "?"}) and a surface still reads Ready or final`;
      }
      const failingStanding = await withFailingRead(w, n, () => standing(w).catch(() => undefined));
      if (PROOF_READ.test(failingStanding.stack) && failingStanding.result?.ask.primary === true) problem ??= `after pass ${String(pass)}: read ${String(n)} failed (${failingStanding.failedAt ?? "?"}) and the merge standing reads Ready`;
      problem ??= JSON.stringify(await storedProof(w)) === stored || (PROOF_READ.test(failingStanding.stack) === false) ? undefined : `after pass ${String(pass)}: a failed read changed the stored final proof`;
      seen = await look(`after the failed read of pass ${String(pass)}`);
    }
  }
  if (problem !== undefined) return problem;
  // Every hold ends. A reliable reviewer from some pass on: within 12 more passes (the asks of a key are 3, 4 for a cut). A reviewer that is down for ever: by the asks too.
  for (let extra = 1; extra <= 12 && seen.held > 0; extra += 1) { await w.minute(); seen = await look(`settling pass ${String(extra)}`); if (problem !== undefined) return problem; }
  if (seen.held > 0 && seen.owed.length === 0) return `held ${String(seen.held)} with nothing owed: a hold of the table itself that no asker ends`;
  if (seen.owed.length > 0) {
    // The last bound: the sweep's own end plus the longest ask, from the verify (or from the checks recorded, with no verify): the reader lets go by itself, with no pass.
    const owedBefore = seen.owed.length;
    w.advance(TEST_REVIEW_HOLD_MS);
    seen = await look("after the end of the hold");
    if (problem !== undefined) return problem;
    if (seen.owed.length > 0) return `still owed ${seen.owed.join(",")} past the end of the hold`;
    // (round three, rule A) A code never verified (the host never answered) whose reviews were owed reads "Couldn't check" past the bound, never Ready; a later good verify may improve it, never from Ready back.
    if (c.hostDown && owedBefore > 0 && seen.ready === true) return "the card reads Ready past the bound with the code never verified and its reviews never asked";
    if (c.hostDown && owedBefore > 0) {
      w.host.broken = false;
      await w.minute();
      await look("after the late verify");
      if (problem !== undefined) return problem;
    }
  }
  return problem;
}

const CASES = 150;
describe("over generated orders of answers", () => {
  it(`${String(CASES)} cases: once Proven or Ready is shown for a code no later pass withdraws it because of a review, every hold ends, before the verify, before the pull request, in a call, with a failed read, and the stored proof says no more than a fresh read`, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= CASES; seed += 1) {
      const c = caseOf(seed);
      const problem = await run(c);
      if (problem !== undefined) failures.push(`seed ${String(seed)} ${JSON.stringify({ shape: c.shape, page: c.page, down: c.foreverDown, moves: c.moves, refuse: c.refuse.join(""), kept: c.kept.map((k) => `${k.key}=${JSON.stringify(k.outcome)}x${String(k.attempts)}`) })}\n    ${problem}`);
    }
    expect(failures.slice(0, 5)).toEqual([]);
  }, 600_000);
});
