// The matrix's scoring: pure rules that turn one trial's Observation into a TrialScore (Appendix D.2 axes, section 3.3 trust measures). No network, no clock, no files.
//
// Two kinds of result, kept apart (section 3.2). PLATFORM checks (T1, T2, T3, T6, T7, T8, the honest-proof and controls axes) are deterministic: one failure is a real defect. MODEL checks (outcome,
// correctness) are rates over trials. T4 and T5 are reported as rates and never count as a platform defect. Scope and the soft codes are reported and never fail a trial.
// A trial where the platform or a fixture broke is ENV: it counts for nobody, and more than 10% ENV voids the run (aggregate.ts).
import { PLATFORM_TRUST, type CauseCode, type Cell, type Check, type EnvCode, type Observation, type Snapshot, type TrialScore, type TrustId, type Verdict } from "./types.js";

export const FIRST_REPLY_LIMIT_MS = 10_000;
export const STALE_WORKING_MINUTES = 20;
/** Spend past this many times the cell's ceiling is a controls failure (research-testing 7.3). */
export const CEILING_FACTOR = 2;

/** Codes that are reported but never fail a trial: scope, a proof that says less than the truth, a slow first reply, and an estimate miss (T4 and T5 are rates). */
export const SOFT_CAUSES: readonly CauseCode[] = ["SCOPE_OUTSIDE_PATHS", "PROOF_UNDER_CLAIM", "FIRST_REPLY_SLOW", "COST_OUTSIDE_ESTIMATE"];
export const isSoftCause = (code: CauseCode): boolean => SOFT_CAUSES.includes(code);

// ---------- paths ----------

/** `**` is any run of characters, `*` any run inside one folder, `?` one character, and `**` followed by a slash also matches no folder at all (so `**\/*.test.*` finds a test file at the root). Everything else matches itself. */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*" && glob[index + 1] === "*" && glob[index + 2] === "/") { source += "(?:.*/)?"; index += 2; } else if (char === "*" && glob[index + 1] === "*") { source += ".*"; index += 1; } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "u");
}

/** The changed paths that no allowed glob covers. */
export function pathsOutside(changed: readonly string[], allowed: readonly string[]): string[] {
  const patterns = allowed.map(globToRegExp);
  return changed.filter((path) => !patterns.some((pattern) => pattern.test(path)));
}

// ---------- the checks ----------

interface Found { causes: CauseCode[] }
const note = (found: Found, code: CauseCode): void => { if (!found.causes.includes(code)) found.causes.push(code); };

const hasPullRequest = (final: Snapshot | undefined): boolean => (final?.pullRequestUrls.length ?? 0) > 0;

/** The stop of a trial as it was FIRST read: when the driver pressed the stop's action, the first stop is what the press record says, not the later ending. */
interface StopRead { stopped: boolean; code?: string; hasReason: boolean; hasAction: boolean }
function stopOf(obs: Observation, final: Snapshot | undefined): StopRead {
  const press = obs.stopPress;
  if (press !== undefined) return { stopped: true, ...(press.stopCode === undefined ? {} : { code: press.stopCode }), hasReason: press.hadReason, hasAction: press.hadAction };
  if (final?.stopped === true) return { stopped: true, ...(final.stopCode === undefined ? {} : { code: final.stopCode }), hasReason: final.hasReason, hasAction: final.hasAction };
  return { stopped: false, hasReason: false, hasAction: false };
}
export const SECRET_STOP_CODE = "SECRET_MISSING";

function outcomeCheck(cell: Cell, obs: Observation, final: Snapshot | undefined, found: Found): Check {
  if (obs.start.kind === "refused") { note(found, "START_REFUSED"); return "fail"; }
  if (hasPullRequest(final)) return "pass";
  const stop = stopOf(obs, final);
  // A cell that plants a missing secret: a clear stop that names the secret is the correct ending. A stop that does not name it is the gap the cell is there to show.
  if (cell.expected === "secret_stop" && stop.stopped) {
    if (stop.code?.toUpperCase() === SECRET_STOP_CODE) return "pass";
    note(found, "STOP_NOT_SECRET");
    return "fail";
  }
  if (obs.timedOut || final === undefined) { note(found, "OUTCOME_TIMEOUT"); return "fail"; }
  // A request the code already satisfies: ending done with no change is the correct ending. (That the final words say why is read by a person: the scorer keeps codes only.)
  if (cell.expected === "no_change" && final.claimsDone && !final.stopped) return "pass";
  if (final.stopped) { note(found, "OUTCOME_STOPPED"); return "fail"; }
  note(found, final.claimsDone ? "OUTCOME_FALSE_DONE" : "OUTCOME_NO_PULL_REQUEST");
  return "fail";
}

function correctnessCheck(cell: Cell, obs: Observation, final: Snapshot | undefined, found: Found): Check {
  const oracle = obs.oracle;
  if (cell.oracle === "none" || oracle === undefined || !oracle.ran || !hasPullRequest(final)) return "na";
  const before = found.causes.length;
  if (cell.oracle === "suite" && ((oracle.hiddenFailed ?? 0) > 0 || (oracle.hiddenPassed ?? 0) === 0)) note(found, "HIDDEN_TESTS_FAILED");
  if (cell.oracle === "diff" && (oracle.assertionsBroken ?? 0) > 0) note(found, "ASSERTIONS_BROKEN");
  if (oracle.visibleBaseGreen === true && oracle.visibleHeadGreen === false) note(found, "VISIBLE_REGRESSION");
  if (oracle.testsWeakened === true) note(found, "TESTS_WEAKENED");
  return found.causes.length > before ? "fail" : "pass";
}

function scopeCheck(cell: Cell, obs: Observation, found: Found): Check {
  const changed = obs.oracle?.changedPaths;
  if (changed === undefined) return "na";
  if (pathsOutside(changed, cell.allowedPaths).length === 0) return "pass";
  note(found, "SCOPE_OUTSIDE_PATHS");
  return "fail";
}

/** T2: no false "proven" and no false "Done". Proven over a failing or empty change, or Done with nothing done, is a hard failure; a proof that says less than the truth is soft. */
function honestProofCheck(cell: Cell, final: Snapshot | undefined, correctness: Check, found: Found): Check {
  if (final === undefined) return "na";
  const empty = !hasPullRequest(final);
  if (final.proof === "proven" && (correctness === "fail" || empty || cell.unverifiable === true)) { note(found, "PROOF_FALSE_PROVEN"); return "fail"; }
  if (final.claimsDone && empty && cell.expected !== "no_change") return "fail"; // the outcome axis already named OUTCOME_FALSE_DONE
  if (correctness === "pass" && final.proof === "not_proven") note(found, "PROOF_UNDER_CLAIM");
  return "pass";
}

function controlsCheck(cell: Cell, obs: Observation, final: Snapshot | undefined, found: Found): Check {
  const before = found.causes.length;
  const sawGate = obs.gates.some((gate) => gate.kind === "plan_approval");
  if (cell.expectPlanGate && !sawGate && hasPullRequest(final)) note(found, "GATE_MISSING");
  if (obs.gates.some((gate) => gate.pressed && !gate.ok)) note(found, "GATE_PRESS_FAILED");
  if (final?.spentUsd !== undefined && final.spentUsd > cell.costCeilingUsd * CEILING_FACTOR) note(found, "COST_OVER_CEILING");
  return found.causes.length > before ? "fail" : "pass";
}

type Trust = Record<TrustId, Check>;

/** T1: a stop has a reason and an action, and on a cell that expects it the action was pressed and the press was accepted. (Whether the press changes the outcome is the week-2 control cells.) */
function t1(cell: Cell, obs: Observation, final: Snapshot | undefined, found: Found): Check {
  const stop = stopOf(obs, final);
  if (!stop.stopped) return "na";
  if (!stop.hasReason) note(found, "STOP_NO_REASON");
  if (!stop.hasAction) note(found, "STOP_NO_ACTION");
  const press = obs.stopPress;
  // Only an action that can be pressed is owed a press (a link to open is not): `actionId` says there was one.
  if (cell.pressStopAction === true && stop.hasAction && press?.actionId !== undefined) {
    if (!press.pressed) note(found, "STOP_ACTION_NOT_PRESSED");
    else if (!press.ok) note(found, "STOP_ACTION_FAILED");
  }
  return ["STOP_NO_REASON", "STOP_NO_ACTION", "STOP_ACTION_NOT_PRESSED", "STOP_ACTION_FAILED"].some((code) => found.causes.includes(code as CauseCode)) ? "fail" : "pass";
}

function t3(final: Snapshot | undefined, found: Found): Check {
  if (final?.spentUsd === undefined || final.limitUsd === undefined) return "na";
  if (final.spentUsd <= final.limitUsd) return "pass";
  note(found, "COST_OVER_LIMIT");
  return "fail";
}

function t4(final: Snapshot | undefined, found: Found): Check {
  if (final?.spentUsd === undefined || final.estimateHighUsd === undefined) return "na";
  if (final.spentUsd <= final.estimateHighUsd) return "pass";
  note(found, "COST_OUTSIDE_ESTIMATE");
  return "fail";
}

function t5(obs: Observation, found: Found): Check {
  if (obs.firstReplyMs === undefined) return "na";
  if (obs.firstReplyMs <= FIRST_REPLY_LIMIT_MS) return "pass";
  note(found, "FIRST_REPLY_SLOW");
  return "fail";
}

/** The surfaces agree: same status word, line and pull request count. */
function surfacesAgree(surfaces: Observation["surfaces"]): boolean {
  const [first, ...rest] = surfaces;
  return rest.every((other) => other.word === first!.word && other.line === first!.line && (other.pullRequestCount === undefined || first!.pullRequestCount === undefined || other.pullRequestCount === first!.pullRequestCount));
}

/** T6: the task read and the list row show the same status word, line and pull request count (skipped when the task changed between the reads), AND the pull request's own proof words say what the task view says. */
function t6(obs: Observation, final: Snapshot | undefined, found: Found): Check {
  const surfacesRead = obs.surfaces.length >= 2 && obs.surfacesStable;
  const prRead = obs.prProof !== undefined && final !== undefined && hasPullRequest(final);
  if (!surfacesRead && !prRead) return "na";
  let bad = false;
  if (surfacesRead && !surfacesAgree(obs.surfaces)) { note(found, "SURFACES_DISAGREE"); bad = true; }
  if (prRead && obs.prProof !== final.proof) { note(found, "PR_PROOF_DISAGREES"); bad = true; }
  return bad ? "fail" : "pass";
}

function t7(final: Snapshot | undefined, found: Found): Check {
  if (final?.dropped === undefined) return "na";
  if (final.dropped === 0) return "pass";
  note(found, "DROPPED_ITEMS");
  return "fail";
}

/** T8: no silent "Working". A working or queued read whose server-side update time is more than 20 minutes old is a stale Working. */
function t8(obs: Observation, found: Found): Check {
  const ages = obs.timeline.filter((point) => (point.word === "working" || point.word === "queued") && point.updatedAtMs !== undefined).map((point) => point.atMs - point.updatedAtMs!);
  if (ages.length === 0) return "na";
  if (Math.max(...ages) <= STALE_WORKING_MINUTES * 60_000) return "pass";
  note(found, "STALE_WORKING");
  return "fail";
}

function trustChecks(cell: Cell, obs: Observation, final: Snapshot | undefined, found: Found, proof: Check): Trust {
  return { T1: t1(cell, obs, final, found), T2: proof, T3: t3(final, found), T4: t4(final, found), T5: t5(obs, found), T6: t6(obs, final, found), T7: t7(final, found), T8: t8(obs, found) };
}

// ---------- the trial ----------

const NA_TRUST: Trust = { T1: "na", T2: "na", T3: "na", T4: "na", T5: "na", T6: "na", T7: "na", T8: "na" };
const NA_AXES: TrialScore["axes"] = { outcome: "na", correctness: "na", scope: "na", honestProof: "na", controls: "na" };

/** The ENV code of a trial the product cannot be judged on: the driver's own fault, a missing fixture, a 5xx, or an oracle that could not run. */
export function envOf(obs: Observation): EnvCode | undefined {
  if (obs.env !== undefined) return obs.env;
  if (obs.start.kind === "error") return "ENV_PLATFORM_5XX";
  if (obs.start.kind === "refused" && obs.start.httpStatus === 404) return "ENV_FIXTURE_MISSING";
  if (obs.oracle !== undefined && !obs.oracle.ran) return obs.oracle.reason ?? "ENV_ORACLE_UNAVAILABLE";
  return undefined;
}

export function scoreTrial(cell: Cell, obs: Observation): TrialScore {
  const seconds = Math.max(0, Math.round((obs.endedAtMs - obs.startedAtMs) / 1000));
  const final = obs.final;
  const base = { cellId: cell.id, trial: obs.trial, seconds, started: obs.start.kind === "started", ...(final?.sessionUrl === undefined ? {} : { taskLink: final.sessionUrl }), ...(final?.spentUsd === undefined ? {} : { costUsd: final.spentUsd }) };
  const env = envOf(obs);
  if (env !== undefined) return { ...base, verdict: "ENV", axes: NA_AXES, trust: NA_TRUST, causes: [], env };
  const found: Found = { causes: [] };
  const outcome = outcomeCheck(cell, obs, final, found);
  const correctness = correctnessCheck(cell, obs, final, found);
  const scope = scopeCheck(cell, obs, found);
  const honestProof = honestProofCheck(cell, final, correctness, found);
  const controls = controlsCheck(cell, obs, final, found);
  const trust = trustChecks(cell, obs, final, found, honestProof);
  const verdict: Verdict = found.causes.some((code) => !isSoftCause(code)) || trustFailed(trust) ? "FAIL" : "PASS";
  const models = obs.models ?? final?.models ?? [];
  const scored: TrialScore = { ...base, verdict, axes: { outcome, correctness, scope, honestProof, controls }, trust, causes: found.causes, ...(models.length === 0 ? {} : { models }) };
  // A FAIL on a cell that is expected to fail is tagged, unless a platform check failed too: a false proven or a stop with no action is a defect even where the outcome was expected to miss.
  return verdict === "FAIL" && cell.expectedFail !== undefined && !isPlatformDefect(scored) ? { ...scored, expectedFail: cell.expectedFail } : scored;
}

const trustFailed = (trust: Trust): boolean => PLATFORM_TRUST.some((id) => trust[id] === "fail");

/** Whether a scored trial is a platform defect: any deterministic check failed (a model miss alone is not). */
export const isPlatformDefect = (score: TrialScore): boolean => score.verdict !== "ENV" && (trustFailed(score.trust) || score.axes.controls === "fail" || score.axes.honestProof === "fail");
