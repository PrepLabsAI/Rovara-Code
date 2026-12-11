// One trial: give the work, approve the plan, wait, read the result. The driver talks to Rovara's API only, as a bot person (no browser), and records WHAT IT SAW in an Observation; score.ts decides what it means.
// It never decides a verdict itself, never presses Keep going (so any spend past the task's limit is a platform defect, T3), and always cancels the task it started, so a trial cannot keep spending after it is scored.
import { randomUUID } from "node:crypto";
import { listRowOf, snapshotOf, surfaceOf, taskOf } from "./normalize.js";
import type { Answer, BetaApi } from "./api.js";
import type { Cell, EnvCode, FollowUpRecord, GateEvent, Observation, OracleResult, Snapshot, StopPress, TimelinePoint } from "./types.js";

/** Puts a fixture repo back at its base before a trial and clears what the trial left (task branches, pull requests). */
export interface Fixtures {
  reset(cell: Cell): Promise<boolean>;
  cleanup(cell: Cell, pullRequestUrls: readonly string[]): Promise<void>;
}
/** The hidden oracle: judges the pull request with tests the agent never saw. Codes and counts out. */
export interface Oracle { judge(cell: Cell, pullRequestUrls: readonly string[]): Promise<OracleResult> }

export interface DriverContext {
  api: BetaApi;
  fixtures: Fixtures;
  oracle: Oracle;
  /** The beta project's name for a cell's repo key. */
  project: (cell: Cell) => string;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  pollMs: number;
  /** A tag put in front of the task's words so a leftover task can be found and closed. */
  marker: string;
}

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : undefined);
const ok = (answer: Answer): boolean => answer.status >= 200 && answer.status < 300;
const fingerprint = (snapshot: Snapshot): string => `${snapshot.rawState}|${snapshot.proof}|${snapshot.pullRequestUrls.length}`;

const PLAN_KINDS = new Set(["approve_plan", "approve_requirements", "approve_design"]);
const IDLE_NEEDS_YOU_POLLS = 3;

// ---------- the plan gate ----------

interface Card { id: string; kind: string; taskId?: string; status?: string; actions: Rec[]; friction?: Rec; runLimit?: Rec; notInPlan?: unknown }

function cardOf(raw: unknown): Card | undefined {
  const card = rec(raw);
  if (card === undefined || typeof card["id"] !== "string" || typeof card["kind"] !== "string") return undefined;
  return {
    id: card["id"], kind: card["kind"], actions: Array.isArray(card["actions"]) ? card["actions"].map((action) => rec(action) ?? {}) : [],
    ...(typeof card["taskId"] === "string" ? { taskId: card["taskId"] } : {}), ...(typeof card["status"] === "string" ? { status: card["status"] } : {}),
    ...(rec(card["friction"]) === undefined ? {} : { friction: rec(card["friction"])! }), ...(rec(card["runLimit"]) === undefined ? {} : { runLimit: rec(card["runLimit"])! }),
    ...(card["notInPlan"] === undefined ? {} : { notInPlan: card["notInPlan"] }),
  };
}

/** The pending plan card of this task and the digest the server is showing for it, or undefined. */
export function planCardOf(view: unknown, taskId: string): { card: Card; digest: string; tabs: string[] } | undefined {
  const body = rec(view);
  const cards = Array.isArray(body?.["cards"]) ? body["cards"].map(cardOf) : [];
  const card = cards.find((one): one is Card => one !== undefined && one.taskId === taskId && PLAN_KINDS.has(one.kind) && one.status === "pending");
  const digest = card === undefined ? undefined : rec(body?.["digests"])?.[card.id];
  if (card === undefined || typeof digest !== "string") return undefined;
  const tabs = Array.isArray(rec(body?.["tabs"])?.[card.id]) ? (rec(body?.["tabs"])![card.id] as unknown[]).map(rec).filter((tab) => tab?.["approved"] !== true).map((tab) => String(tab?.["id"])) : [];
  return { card, digest, tabs };
}

/** The body an approval carries: the digest shown, and the two acknowledgements the card asks for (a raised run limit, parts left out of the plan). */
export function approveBody(found: { card: Card; digest: string }, tab?: string): Record<string, unknown> {
  const proposed = found.card.runLimit?.["proposedUsd"];
  return {
    shownDigest: found.digest, ...(tab === undefined ? {} : { tab }),
    ...(typeof proposed === "number" ? { acknowledgedRunLimitUsd: proposed } : {}), ...(found.card.notInPlan === undefined ? {} : { acknowledgedNotInPlan: true }),
  };
}

async function pressApprove(api: BetaApi, found: { card: Card; digest: string; tabs: string[] }): Promise<Answer> {
  if (found.card.friction?.["expandEvidenceFirst"] === true) await api.evidenceOpened(found.card.id, found.digest);
  let last: Answer = { status: 0, body: undefined };
  for (const tab of found.tabs.length === 0 ? [undefined] : found.tabs) {
    last = await api.approve(found.card.id, approveBody(found, tab));
    if (!ok(last)) return last;
  }
  return last;
}

/** Which plan cards the driver has dealt with: one gate event per card, how many presses it took, and the cards that are finished (approved, refused for good, or not the driver's to press). */
interface GateState { events: Map<string, GateEvent>; tries: Map<string, number>; done: Set<string> }
const newGateState = (): GateState => ({ events: new Map(), tries: new Map(), done: new Set() });
const MAX_PRESSES = 5;
/** An answer worth pressing again: no answer at all, a gateway or server fault, or a rate limit. A 4xx is the platform's real refusal and is kept as it is. */
const transient = (answer: Answer): boolean => answer.status === 0 || answer.status === 429 || answer.status >= 500;

/** Looks for this task's plan card and approves it. A press that got no answer, or a server fault, is pressed again on the next poll (up to five times); a refusal is recorded once. */
async function approvePlan(ctx: DriverContext, taskId: string, state: GateState, gates: GateEvent[]): Promise<boolean> {
  const answer = await ctx.api.decisions();
  const found = ok(answer) ? planCardOf(answer.body, taskId) : undefined;
  if (found === undefined) return false;
  const id = found.card.id;
  if (state.done.has(id)) return true;
  let event = state.events.get(id);
  if (event === undefined) {
    event = { kind: "plan_approval", seenAtMs: ctx.now(), pressed: false, ok: false };
    state.events.set(id, event);
    gates.push(event);
  }
  if (!found.card.actions.some((action) => action["kind"] === "approve")) { state.done.add(id); return true; } // a card with no Approve (high risk) opens its own page: the driver does not press
  const tries = (state.tries.get(id) ?? 0) + 1;
  state.tries.set(id, tries);
  const result = await pressApprove(ctx.api, found);
  Object.assign(event, { pressed: true, ok: ok(result), httpStatus: result.status });
  if (!transient(result) || tries >= MAX_PRESSES) state.done.add(id);
  return true;
}

// ---------- the wait ----------

interface Wait { final?: Snapshot; timedOut: boolean; firstReplyMs?: number; timeline: TimelinePoint[]; gates: GateEvent[] }

/** A task has ended for the matrix when it is at rest (not queued, not working) and has a pull request, a stop or a Done. A pull request that exists while the task is still working is not an ending: the proof and the final state are still to come. */
const isTerminal = (snapshot: Snapshot): boolean => snapshot.word !== "working" && snapshot.word !== "queued" && (snapshot.pullRequestUrls.length > 0 || snapshot.stopped || snapshot.word === "done");
/** Until the task first shows a status the driver reads every second, so the first-reply time has that resolution. */
const FIRST_REPLY_POLL_MS = 1000;

interface Loop { last: string; steady: number; idle: number }

/** Moves the ending detector one read on; true when the same ending has now been read twice in a row (the proof and the pull request have settled). */
function settled(loop: Loop, snapshot: Snapshot, hadCard: boolean): boolean {
  loop.idle = snapshot.word === "needs_you" && !hadCard && !isTerminal(snapshot) ? loop.idle + 1 : 0;
  const ending = isTerminal(snapshot) || loop.idle >= IDLE_NEEDS_YOU_POLLS;
  loop.steady = ending && fingerprint(snapshot) === loop.last ? loop.steady + 1 : 0;
  loop.last = fingerprint(snapshot);
  return loop.steady >= 1;
}

/** One successful read: records it, answers a plan card if one is up, and says whether the task has settled at its ending. */
async function takeRead(ctx: DriverContext, taskId: string, read: Answer, requestedAtMs: number, wait: Wait, state: GateState, loop: Loop): Promise<boolean> {
  const snapshot = snapshotOf(taskOf(read.body));
  wait.final = snapshot;
  if (snapshot.word !== "unknown") wait.firstReplyMs ??= ctx.now() - requestedAtMs;
  wait.timeline.push({ atMs: ctx.now(), word: snapshot.word, rawState: snapshot.rawState, ...(snapshot.updatedAtMs === undefined ? {} : { updatedAtMs: snapshot.updatedAtMs }) });
  const hadCard = snapshot.word === "needs_you" && !snapshot.stopped ? await approvePlan(ctx, taskId, state, wait.gates) : false;
  return settled(loop, snapshot, hadCard);
}

/** Polls until the task ends or the cell's time is up. A read that fails (a dropped connection, a server fault) is read again after the pause, never the end of the trial. `requestedAtMs` is when the start request went out: the first reply is timed from there. */
async function waitForEnd(ctx: DriverContext, cell: Cell, taskId: string, requestedAtMs: number): Promise<Wait> {
  const wait: Wait = { timedOut: false, timeline: [], gates: [] };
  const state = newGateState();
  const loop: Loop = { last: "", steady: 0, idle: 0 };
  const deadline = requestedAtMs + cell.timeLimitMinutes * 60_000;
  while (ctx.now() < deadline) {
    const read = await ctx.api.readTask(taskId);
    if (ok(read) && (await takeRead(ctx, taskId, read, requestedAtMs, wait, state, loop))) return wait;
    await ctx.sleep(wait.firstReplyMs === undefined ? Math.min(ctx.pollMs, FIRST_REPLY_POLL_MS) : ctx.pollMs);
  }
  wait.timedOut = true;
  return wait;
}

// ---------- the follow-up ----------

/** A follow-up is sent again, after a pause, while the product says it is still busy with the round that just ended (the workspace is released a moment after the task reads as ended). */
const FOLLOW_UP_ATTEMPTS = 6;
/** How long after the follow-up was accepted the task may still read as the same ending before the driver stops expecting it to start. */
const RESTART_GRACE_MS = 3 * 60_000;

const busy = (answer: Answer): boolean => answer.status === 409 && /TASK_BUSY|WORKSPACE_BUSY/u.test(JSON.stringify(answer.body ?? ""));

/** Sends the cell's second request on the task that has its first pull request open. One request id for every attempt, so a send whose answer was lost cannot start two rounds. */
async function sendFollowUp(ctx: DriverContext, taskId: string, text: string): Promise<Answer> {
  const requestId = randomUUID();
  let answer = await ctx.api.continueTask(taskId, text, requestId);
  for (let attempt = 1; attempt < FOLLOW_UP_ATTEMPTS && (transient(answer) || busy(answer)); attempt += 1) {
    await ctx.sleep(ctx.pollMs);
    answer = await ctx.api.continueTask(taskId, text, requestId);
  }
  return answer;
}

/** Reads until the task is not at the ending it had (working again, or any change in its state, proof or pull requests), or the grace is up. Without this the second wait would read the FIRST ending again and call it the second. */
async function waitForRestart(ctx: DriverContext, taskId: string, stale: string, deadline: number, wait: Wait): Promise<boolean> {
  const until = Math.min(ctx.now() + RESTART_GRACE_MS, deadline);
  while (ctx.now() < until) {
    const read = await ctx.api.readTask(taskId);
    if (ok(read)) {
      const snapshot = snapshotOf(taskOf(read.body));
      wait.timeline.push({ atMs: ctx.now(), word: snapshot.word, rawState: snapshot.rawState, ...(snapshot.updatedAtMs === undefined ? {} : { updatedAtMs: snapshot.updatedAtMs }) });
      if (!isTerminal(snapshot) || fingerprint(snapshot) !== stale) return true;
    }
    await ctx.sleep(ctx.pollMs);
  }
  return false;
}

/**
 * The cell's second request (W9): once the first ending has a pull request, send `followUp`, wait for the task to start on it, then wait for the second ending. The cell's time limit covers both rounds. The result is the first wait
 * and the second joined: one timeline, every gate, the first reply of the first, the final state and the time-out of the second. A follow-up the product refused is recorded as it was answered and the first ending stands: the
 * pull request is judged as it is, never as the second ending the driver did not get.
 */
async function followedUp(ctx: DriverContext, cell: Cell, taskId: string, requestedAtMs: number, first: Wait): Promise<{ wait: Wait; followUp: FollowUpRecord }> {
  const sentAtMs = ctx.now();
  const answer = await sendFollowUp(ctx, taskId, cell.followUp ?? "");
  const followUp: FollowUpRecord = { sentAtMs, httpStatus: answer.status, accepted: ok(answer), restarted: false };
  if (!followUp.accepted) return { wait: first, followUp };
  const between: Wait = { timedOut: false, timeline: [], gates: [] };
  followUp.restarted = await waitForRestart(ctx, taskId, (first.final === undefined ? "" : fingerprint(first.final)), requestedAtMs + cell.timeLimitMinutes * 60_000, between);
  const second = await waitForEnd(ctx, cell, taskId, requestedAtMs);
  const joined: Wait = { ...second, timeline: [...first.timeline, ...between.timeline, ...second.timeline], gates: [...first.gates, ...second.gates] };
  if (first.firstReplyMs !== undefined) joined.firstReplyMs = first.firstReplyMs;
  return { wait: joined, followUp };
}

// ---------- the stop's action ----------

/** The press is asked again, after a pause, with the same request id, while the answer is a blip or the task still busy. */
const PRESS_ATTEMPTS = 4;

/**
 * T1, on a cell that expects a stop (`pressStopAction`): once the task ends stopped, press the action the stop offers, once, and wait for the task to move on. The first stop is kept in a StopPress (what it said, what the
 * press did); the ending that follows is the one judged. A stop whose action is a link, or is turned off, has nothing to press: the record says so (`actionId` absent) and the scorer does not ask for a press.
 * The driver presses nothing else: never Keep going, never a merge.
 */
async function pressedStop(ctx: DriverContext, cell: Cell, taskId: string, requestedAtMs: number, first: Wait): Promise<{ wait: Wait; stopPress: StopPress }> {
  const stop = first.final!;
  const base: StopPress = { hadReason: stop.hasReason, hadAction: stop.hasAction, pressed: false, ok: false, restarted: false, ...(stop.stopCode === undefined ? {} : { stopCode: stop.stopCode }), ...(stop.actionId === undefined ? {} : { actionId: stop.actionId }) };
  if (stop.actionId === undefined) return { wait: first, stopPress: base };
  const requestId = randomUUID();
  let answer = await ctx.api.pressAction(taskId, stop.actionId, requestId);
  for (let attempt = 1; attempt < PRESS_ATTEMPTS && (transient(answer) || busy(answer)); attempt += 1) {
    await ctx.sleep(ctx.pollMs);
    answer = await ctx.api.pressAction(taskId, stop.actionId, requestId);
  }
  const stopPress: StopPress = { ...base, pressed: true, ok: ok(answer), httpStatus: answer.status };
  if (!stopPress.ok) return { wait: first, stopPress };
  const between: Wait = { timedOut: false, timeline: [], gates: [] };
  stopPress.restarted = await waitForRestart(ctx, taskId, fingerprint(stop), requestedAtMs + cell.timeLimitMinutes * 60_000, between);
  const second = await waitForEnd(ctx, cell, taskId, requestedAtMs);
  const joined: Wait = { ...second, timeline: [...first.timeline, ...between.timeline, ...second.timeline], gates: [...first.gates, ...second.gates] };
  if (first.firstReplyMs !== undefined) joined.firstReplyMs = first.firstReplyMs;
  return { wait: joined, stopPress };
}

// ---------- the end ----------

const READ_ATTEMPTS = 4;
/** One read, asked again (after a pause) while the answer is a blip: no answer, a server fault or a rate limit. */
async function readAgain(ctx: DriverContext, call: () => Promise<Answer>): Promise<Answer> {
  let answer = await call();
  for (let attempt = 1; attempt < READ_ATTEMPTS && transient(answer); attempt += 1) {
    await ctx.sleep(ctx.pollMs);
    answer = await call();
  }
  return answer;
}

/** Reads the task twice and the list once, so the surfaces can be compared (T6); the first two reads must match for the comparison to count. */
async function readSurfaces(ctx: DriverContext, taskId: string): Promise<Pick<Observation, "surfaces" | "surfacesStable"> & { final?: Snapshot }> {
  const [first, list, second] = [await readAgain(ctx, () => ctx.api.readTask(taskId)), await readAgain(ctx, () => ctx.api.listTasks()), await readAgain(ctx, () => ctx.api.readTask(taskId))];
  if (!ok(first) || !ok(second)) return { surfaces: [], surfacesStable: false };
  const a = snapshotOf(taskOf(first.body));
  const b = snapshotOf(taskOf(second.body));
  const row = ok(list) ? listRowOf(list.body, taskId) : undefined;
  const surfaces = [surfaceOf("task", taskOf(second.body)), ...(row === undefined ? [] : [surfaceOf("list", row)])];
  return { surfaces, surfacesStable: fingerprint(a) === fingerprint(b), final: b };
}

/** An observation for a trial the product could not be judged on: the driver or a fixture broke before the task was given, or while it ran. */
export const envObservation = (cell: Cell, trial: number, startedAtMs: number, now: number, env: EnvCode, start: Observation["start"]): Observation =>
  ({ cellId: cell.id, trial, startedAtMs, endedAtMs: now, start, timeline: [], surfaces: [], surfacesStable: false, gates: [], timedOut: false, env });

/** Runs one trial of one cell and returns what was seen. Never throws for a fault of the platform or a fixture: that becomes an ENV observation. The fixture is ALWAYS cleaned up afterwards, and the task ALWAYS cancelled. */
export async function runTrial(ctx: DriverContext, cell: Cell, trial: number): Promise<Observation> {
  const startedAtMs = ctx.now();
  if (!(await ctx.fixtures.reset(cell).catch(() => false))) return envObservation(cell, trial, startedAtMs, ctx.now(), "ENV_FIXTURE_RESET_FAILED", { kind: "error", httpStatus: 0 });
  const pullRequestUrls: string[] = [];
  try {
    return await playCell(ctx, cell, trial, startedAtMs, pullRequestUrls);
  } finally {
    await ctx.fixtures.cleanup(cell, pullRequestUrls).catch(() => undefined);
  }
}

async function playCell(ctx: DriverContext, cell: Cell, trial: number, startedAtMs: number, pullRequestUrls: string[]): Promise<Observation> {
  const requestedAtMs = ctx.now();
  const start = await ctx.api.startTask(ctx.project(cell), `${ctx.marker} ${cell.instructions}`);
  if (start.kind !== "started") return { ...baseOf(cell, trial, startedAtMs, start), endedAtMs: ctx.now(), timeline: [], surfaces: [], surfacesStable: false, gates: [], timedOut: false };
  const { wait, surfaces, followUp, stopPress } = await playTrial(ctx, cell, start.taskId, requestedAtMs);
  const final = surfaces.final ?? wait.final;
  // Not one read ever got an answer: the platform could not be reached for the whole trial, which says nothing about the product.
  if (final === undefined) return envObservation(cell, trial, startedAtMs, ctx.now(), "ENV_PLATFORM_5XX", start);
  pullRequestUrls.push(...final.pullRequestUrls);
  const observation: Observation = {
    ...baseOf(cell, trial, startedAtMs, start), timeline: wait.timeline, surfaces: surfaces.surfaces, surfacesStable: surfaces.surfacesStable, gates: wait.gates, timedOut: wait.timedOut,
    final, ...(wait.firstReplyMs === undefined ? {} : { firstReplyMs: wait.firstReplyMs }), ...(followUp === undefined ? {} : { followUp }),
    ...(stopPress === undefined ? {} : { stopPress }), ...(final.models === undefined ? {} : { models: final.models }),
  };
  return judged(ctx, cell, observation, pullRequestUrls);
}

/** Waits for the end and reads the surfaces, and ALWAYS cancels the task afterwards, whatever happened while waiting. */
async function playTrial(ctx: DriverContext, cell: Cell, taskId: string, requestedAtMs: number): Promise<{ wait: Wait; surfaces: Awaited<ReturnType<typeof readSurfaces>>; followUp?: FollowUpRecord; stopPress?: StopPress }> {
  try {
    const opening = await waitForEnd(ctx, cell, taskId, requestedAtMs);
    // A cell that expects a stop has the stop's action pressed once, so T1 can say that the action works, not only that it is shown.
    const pressed = cell.pressStopAction === true && !opening.timedOut && opening.final?.stopped === true ? await pressedStop(ctx, cell, taskId, requestedAtMs, opening) : undefined;
    const first = pressed?.wait ?? opening;
    // A cell with a second request sends it only when the first round ended in time with a pull request open; otherwise there is nothing to ask changes of, and the first ending is what is judged.
    const second = cell.followUp !== undefined && !first.timedOut && (first.final?.pullRequestUrls.length ?? 0) > 0 ? await followedUp(ctx, cell, taskId, requestedAtMs, first) : { wait: first };
    return { wait: second.wait, surfaces: await readSurfaces(ctx, taskId), ...("followUp" in second ? { followUp: second.followUp } : {}), ...(pressed === undefined ? {} : { stopPress: pressed.stopPress }) };
  } finally {
    await ctx.api.cancelTask(taskId).catch(() => undefined);
  }
}

const baseOf = (cell: Cell, trial: number, startedAtMs: number, start: Observation["start"]): Pick<Observation, "cellId" | "trial" | "startedAtMs" | "endedAtMs" | "start"> =>
  ({ cellId: cell.id, trial, startedAtMs, endedAtMs: startedAtMs, start });

/** Runs the hidden oracle on the pull request and stamps the end time. An oracle that threw could not judge: that is ENV. */
async function judged(ctx: DriverContext, cell: Cell, observation: Observation, pullRequestUrls: readonly string[]): Promise<Observation> {
  const result = pullRequestUrls.length > 0 && cell.oracle !== "none" ? await ctx.oracle.judge(cell, pullRequestUrls).catch((): OracleResult => ({ ran: false, reason: "ENV_ORACLE_UNAVAILABLE" })) : undefined;
  return { ...observation, endedAtMs: ctx.now(), ...(result === undefined ? {} : { oracle: result }) };
}
