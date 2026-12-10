// One trial: give the work, approve the plan, wait, read the result. The driver talks to Rovara's API only, as a bot person (no browser), and records WHAT IT SAW in an Observation; score.ts decides what it means.
// It never decides a verdict itself, never presses Keep going (so any spend past the task's limit is a platform defect, T3), and always cancels the task it started, so a trial cannot keep spending after it is scored.
import { listRowOf, snapshotOf, surfaceOf, taskOf } from "./normalize.js";
import type { Answer, BetaApi } from "./api.js";
import type { Cell, EnvCode, GateEvent, Observation, OracleResult, Snapshot, TimelinePoint } from "./types.js";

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

/** Looks for this task's plan card and approves it, once per card. Records a gate event the first time it is seen. */
async function approvePlan(ctx: DriverContext, taskId: string, seen: Set<string>, gates: GateEvent[]): Promise<boolean> {
  const answer = await ctx.api.decisions();
  const found = ok(answer) ? planCardOf(answer.body, taskId) : undefined;
  if (found === undefined) return false;
  if (seen.has(found.card.id)) return true;
  seen.add(found.card.id);
  const event: GateEvent = { kind: "plan_approval", seenAtMs: ctx.now(), pressed: false, ok: false };
  gates.push(event);
  if (!found.card.actions.some((action) => action["kind"] === "approve")) return true; // a card with no Approve (high risk) opens its own page: the driver does not press
  const result = await pressApprove(ctx.api, found);
  Object.assign(event, { pressed: true, ok: ok(result), httpStatus: result.status });
  return true;
}

// ---------- the wait ----------

interface Wait { final?: Snapshot; timedOut: boolean; firstReplyMs?: number; timeline: TimelinePoint[]; gates: GateEvent[] }

const isTerminal = (snapshot: Snapshot): boolean => snapshot.pullRequestUrls.length > 0 || snapshot.stopped || snapshot.word === "done";

async function waitForEnd(ctx: DriverContext, cell: Cell, taskId: string, startedAt: number): Promise<Wait> {
  const wait: Wait = { timedOut: false, timeline: [], gates: [] };
  const seen = new Set<string>();
  const deadline = startedAt + cell.timeLimitMinutes * 60_000;
  let last = "";
  let steady = 0;
  let idle = 0;
  while (ctx.now() < deadline) {
    await ctx.sleep(ctx.pollMs);
    const read = await ctx.api.readTask(taskId);
    if (!ok(read)) continue;
    const snapshot = snapshotOf(taskOf(read.body));
    wait.final = snapshot;
    wait.firstReplyMs ??= ctx.now() - startedAt;
    wait.timeline.push({ atMs: ctx.now(), word: snapshot.word, rawState: snapshot.rawState, ...(snapshot.updatedAtMs === undefined ? {} : { updatedAtMs: snapshot.updatedAtMs }) });
    const hadCard = snapshot.word === "needs_you" && !snapshot.stopped ? await approvePlan(ctx, taskId, seen, wait.gates) : false;
    idle = snapshot.word === "needs_you" && !hadCard && !isTerminal(snapshot) ? idle + 1 : 0;
    const ending = isTerminal(snapshot) || idle >= IDLE_NEEDS_YOU_POLLS;
    steady = ending && fingerprint(snapshot) === last ? steady + 1 : 0;
    last = fingerprint(snapshot);
    if (steady >= 1) return wait; // the same ending twice in a row: the proof and the pull request have settled
  }
  wait.timedOut = true;
  return wait;
}

// ---------- the end ----------

/** Reads the task twice and the list once, so the surfaces can be compared (T6); the first two reads must match for the comparison to count. */
async function readSurfaces(ctx: DriverContext, taskId: string): Promise<Pick<Observation, "surfaces" | "surfacesStable"> & { final?: Snapshot }> {
  const [first, list, second] = [await ctx.api.readTask(taskId), await ctx.api.listTasks(), await ctx.api.readTask(taskId)];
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

/** Runs one trial of one cell and returns what was seen. Never throws for a fault of the platform or a fixture: that becomes an ENV observation. */
export async function runTrial(ctx: DriverContext, cell: Cell, trial: number): Promise<Observation> {
  const startedAtMs = ctx.now();
  if (!(await ctx.fixtures.reset(cell))) return envObservation(cell, trial, startedAtMs, ctx.now(), "ENV_FIXTURE_RESET_FAILED", { kind: "error", httpStatus: 0 });
  const start = await ctx.api.startTask(ctx.project(cell), `${ctx.marker} ${cell.instructions}`);
  if (start.kind !== "started") return finish(ctx, cell, { ...baseOf(cell, trial, startedAtMs, start), timeline: [], surfaces: [], surfacesStable: false, gates: [], timedOut: false }, []);
  const { wait, surfaces } = await playTrial(ctx, cell, start.taskId, startedAtMs);
  const final = surfaces.final ?? wait.final;
  const observation: Observation = {
    ...baseOf(cell, trial, startedAtMs, start), timeline: wait.timeline, surfaces: surfaces.surfaces, surfacesStable: surfaces.surfacesStable, gates: wait.gates, timedOut: wait.timedOut,
    ...(final === undefined ? {} : { final }), ...(wait.firstReplyMs === undefined ? {} : { firstReplyMs: wait.firstReplyMs }),
  };
  return finish(ctx, cell, observation, final?.pullRequestUrls ?? []);
}

/** Waits for the end and reads the surfaces, and ALWAYS cancels the task afterwards, whatever happened while waiting. */
async function playTrial(ctx: DriverContext, cell: Cell, taskId: string, startedAtMs: number): Promise<{ wait: Wait; surfaces: Awaited<ReturnType<typeof readSurfaces>> }> {
  try {
    const wait = await waitForEnd(ctx, cell, taskId, startedAtMs);
    return { wait, surfaces: await readSurfaces(ctx, taskId) };
  } finally {
    await ctx.api.cancelTask(taskId).catch(() => undefined);
  }
}

const baseOf = (cell: Cell, trial: number, startedAtMs: number, start: Observation["start"]): Pick<Observation, "cellId" | "trial" | "startedAtMs" | "endedAtMs" | "start"> =>
  ({ cellId: cell.id, trial, startedAtMs, endedAtMs: startedAtMs, start });

/** Runs the hidden oracle on the pull request, stamps the end time and clears the fixture. */
async function finish(ctx: DriverContext, cell: Cell, observation: Observation, pullRequestUrls: readonly string[]): Promise<Observation> {
  const judged = pullRequestUrls.length > 0 && cell.oracle !== "none" ? await ctx.oracle.judge(cell, pullRequestUrls).catch((): OracleResult => ({ ran: false, reason: "ENV_ORACLE_UNAVAILABLE" })) : undefined;
  await ctx.fixtures.cleanup(cell, pullRequestUrls).catch(() => undefined);
  return { ...observation, endedAtMs: ctx.now(), ...(judged === undefined ? {} : { oracle: judged }) };
}
