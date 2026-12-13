// AI behaviour checks: the stage that runs the approved cases on the old and the new code and writes `prompt-checks.json`. Everything that touches a sandbox, a gateway or a model is a PORT (`PromptCheckPorts`), so this file is the rule
// and nothing else: which runs happen, how the answers are scored, what a case's outcome is, and what a run that could not happen says. It never throws for a refusal, a missing key, a provider fault or a stop: those are fixed words
// in the artifact ("Couldn't check: <reason>"), and the task goes on to its pull request (never a block).
//
// Per case and side: ONE fresh sealed round, the runner told to run the case `runs` times (3). The answers are the model's, read at the bridge (`capturingCall`); what the runner printed is kept beside them and never judged. A case counts only
// when at least one model call of the new side carried a changed item (the coverage guard, the exec's own ledger). Exact rules are evaluated here in code; `rubric` rules go to the judge in one call per case, old and new answers together in
// a seeded order. The per-case outcome is the table of `promptCaseOutcomeOf`. A fix round (pass 2) runs only the failed cases and every guard.
import {
  PROMPT_CHECK_LIMITS, PROMPT_JUDGE_CALLS_MAX, PROMPT_RUNS, answerPasses, hasRubricRule, promptCaseOutcomeOf,
  type PromptAnswer, type PromptCaseResult, type PromptCheck, type PromptChecksArtifact, type PromptJudge, type PromptNotCompared, type PromptNotRunReason, type PromptSide,
} from "@agentx/contracts";
import { judgeCase, pickJudge, type JudgedAnswer, type PromptJudgeCandidate } from "./prompt-check-judge.js";

/** What one case on one side gave, as the binding read it from the bridge: one entry per run. */
/** `carriesInput`: whether the call that gave the answer was asked the case's frozen input (read at the bridge). False: the answer is to another question and is never judged. Absent: not read (a test fake), counted as carried. */
export interface PromptRunAnswer { readonly answer: string | undefined; readonly printed?: string | undefined; readonly model?: string | undefined; readonly carriesInput?: boolean | undefined }
export type PromptCaseRunResult =
  | {
    readonly ok: true; readonly runs: readonly PromptRunAnswer[]; readonly changedCalls: number; readonly calls: number; readonly costMicros?: number | undefined;
    /** The digests of every request the side made (never their text). With both sides' lists the stage requires a new-side request that differs from every old-side one: the change reached the model call. Absent (a test fake): not checked. */
    readonly requests?: readonly string[] | undefined;
  }
  | { readonly ok: false; readonly reason: PromptNotRunReason | PromptNotCompared; readonly calls?: number | undefined; readonly costMicros?: number | undefined };

export interface PromptCheckPorts {
  /** Runs one case on one side in a fresh sealed round, `runs` times. Resolves only after the round has ended, also when the signal fires. Never throws for what a run does (it answers `ok: false` with a fixed reason). */
  runCase(request: { side: "old" | "new"; check: PromptCheck; runs: number; signal: AbortSignal }): Promise<PromptCaseRunResult>;
  /** The judges offered, in order of preference (empty: none). */
  judges: readonly PromptJudgeCandidate[];
  /** Ends the whole-stage hold and says what the stage really used (the gateway's own count). Called once, after every case, also when the stage was stopped. */
  close?(): Promise<{ calls: number; costMicros?: number | undefined }>;
}

export interface PromptCheckStageInput {
  readonly checks: readonly PromptCheck[];
  readonly checksDigest: string;
  readonly candidateDigest: string;
  readonly pass: 1 | 2;
  /** Pass 2: the ids of the cases to run again (a failed one, a broken guard); every guard also runs. Absent: all. */
  readonly only?: readonly string[] | undefined;
  /** The reason the run cannot happen at all (no key, not connected...), decided before the stage by the broker or the binding. */
  readonly notRun?: PromptNotRunReason | undefined;
  readonly signal: AbortSignal;
  readonly ports: PromptCheckPorts | undefined;
  readonly runsOn?: string | undefined;
  readonly goldenFile?: PromptChecksArtifact["goldenFile"] | undefined;
  readonly changes?: PromptChecksArtifact["changes"] | undefined;
  /** Cases running at once (each is a sealed round of its own). Default 2. */
  readonly concurrency?: number | undefined;
  /** The most the whole stage may take, in milliseconds. Default the design's 10 minutes. */
  readonly stageMs?: number | undefined;
  /** The most judge calls a task may make when its calls cannot be priced (default `PROMPT_JUDGE_CALLS_MAX`). */
  readonly judgeCallsMax?: number | undefined;
  /** The most the judge may cost in micro-dollars while its calls are priced (default the owner's $0.50). */
  readonly judgeCostMicrosMax?: number | undefined;
}

const RUN_LEVEL: ReadonlySet<string> = new Set<PromptNotRunReason>(["no_install_recipe", "passes_used", "no_ai_key", "budget_not_held", "provider_unavailable", "app_did_not_start", "runner_missing", "runner_wrote_nothing", "judge_unavailable", "stopped", "timed_out", "not_connected", "model_not_known", "checks_failed", "not_the_approved_checks", "no_fresh_sandbox"]);
const NOT_COMPARED: ReadonlySet<string> = new Set<PromptNotCompared>(["input_not_sent", "changed_prompt_not_used", "app_did_not_answer", "too_many_calls", "judge_unreadable", "base_not_run", "stopped", "edited_by_change", "answer_unreadable"]);

const cut = (text: string, max: number): string => (text.length <= max ? text : text.slice(0, max));

interface CaseWork { readonly check: PromptCheck; old?: PromptCaseRunResult | undefined; new?: PromptCaseRunResult | undefined; notCompared?: PromptNotCompared; runLevel?: PromptNotRunReason }

/**
 * The reason a case's sides could not both be read. A run-level reason (no key, the provider down, the app would not start...) is also what the whole run says when no case at all could be read; the case itself says "not compared" with
 * the fixed reason closest to it (a base side that did not run is "the check did not run on the unchanged code").
 */
function failureOf(work: CaseWork): { runLevel?: PromptNotRunReason; notCompared?: PromptNotCompared } {
  for (const [side, found] of [["old", work.old], ["new", work.new]] as const) {
    if (found === undefined || found.ok) continue;
    const runLevel = RUN_LEVEL.has(found.reason) ? { runLevel: found.reason as PromptNotRunReason } : {};
    if (side === "old") return { ...runLevel, notCompared: "base_not_run" };
    return { ...runLevel, notCompared: NOT_COMPARED.has(found.reason) ? (found.reason as PromptNotCompared) : found.reason === "stopped" ? "stopped" : "app_did_not_answer" };
  }
  return {};
}

type ReadCase = { item: CaseWork; old: Extract<PromptCaseRunResult, { ok: true }>; new: Extract<PromptCaseRunResult, { ok: true }> };
const headOf = (check: PromptCheck) => ({ id: check.id, role: check.role, proves: [...check.proves], source: check.source });

/** The runs: a pool of cases, each case old then new (two fresh sealed rounds). A new side is only worth its money when the base side ran. */
async function runCases(ports: PromptCheckPorts, work: CaseWork[], signal: AbortSignal, concurrency: number | undefined, note: (result: PromptCaseRunResult) => void): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const item = work[next]; next += 1;
      if (item === undefined || signal.aborted) return;
      item.old = await ports.runCase({ side: "old", check: item.check, runs: PROMPT_RUNS, signal });
      note(item.old);
      if (signal.aborted) return;
      if (item.old.ok) { item.new = await ports.runCase({ side: "new", check: item.check, runs: PROMPT_RUNS, signal }); note(item.new); }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency ?? 2, 4, work.length)) }, () => worker()));
}

/**
 * Why a case whose sides were both read is still not compared, or undefined when it can be judged. The coverage guard: a model call of the new side carried a changed item, AND (review 1213) some new-side request differs from every old-side
 * one (the classifier counts an undecidable call as changed, so on its own it rarely says no; the same frozen input through the same runner gives byte-equal requests unless the change reached the model call). Then every answer must be
 * read and come from a call that was asked the frozen input.
 */
function notComparableOf(found: ReadCase): PromptNotCompared | undefined {
  const { old, new: fresh } = found;
  const oldRequests = new Set(old.requests ?? []);
  const reached = old.requests === undefined || fresh.requests === undefined || fresh.requests.some((digest) => !oldRequests.has(digest));
  if (fresh.changedCalls < 1 || !reached) return "changed_prompt_not_used";
  if (old.runs.length !== PROMPT_RUNS || fresh.runs.length !== PROMPT_RUNS) return "answer_unreadable";
  const answered = [...old.runs, ...fresh.runs];
  if (answered.some((run) => run.carriesInput === false)) return "input_not_sent";
  return answered.some((run) => run.answer === undefined) ? "answer_unreadable" : undefined;
}

/**
 * The judge's spend for one stage. The owner's $0.50 is metered in DOLLARS while every call is priced at the gateway's stated rates (`cost`); once one is not, the stage falls back to the call cap (two calls per case and side, retries
 * included) and the artifact says the judge was metered by calls.
 */
class JudgeMeter {
  calls = 0; cost: number | undefined = 0; capReached = false;
  constructor(private readonly maxCalls: number, private readonly maxCost: number) {}
  /** The dollars a call may still use (undefined: metered by calls), or "stop" when a cap is reached. */
  room(): { remainingMicros: number | undefined } | "stop" {
    if (this.calls >= this.maxCalls) return "stop";
    if (this.cost !== undefined && this.cost >= this.maxCost) { this.capReached = true; return "stop"; }
    return { remainingMicros: this.cost === undefined ? undefined : this.maxCost - this.cost };
  }
  add(made: { calls: number; costMicros: number | undefined; overBudget?: true }): void {
    this.calls += made.calls; this.cost = this.cost === undefined || made.costMicros === undefined ? undefined : this.cost + made.costMicros;
    if (made.overBudget === true) this.capReached = true;
  }
  usage(): Partial<PromptChecksArtifact["usage"]> {
    if (this.calls === 0) return {};
    return { judgeCalls: this.calls, judgeMeteredBy: this.cost === undefined ? "calls" : "dollars", ...(this.cost === undefined ? {} : { judgeCostMicros: this.cost }), ...(this.capReached ? { judgeCapReached: true as const } : {}) };
  }
}

/** The rubric verdicts of a case: each side in its own blind call (review 1213: an answer can never steer the other side's verdicts); both must read, or the case is not judged (undefined). Exact-only cases need no call. */
async function verdictsOf(found: ReadCase, picked: ReturnType<typeof pickJudge>, meter: JudgeMeter, seed: string, signal: AbortSignal): Promise<JudgedAnswer[] | undefined> {
  const check = found.item.check;
  if (!hasRubricRule(check)) return [...found.old.runs, ...found.new.runs].map(() => ({ rules: [], reasons: [] }));
  const sides: JudgedAnswer[][] = [];
  for (const runs of [found.old.runs, found.new.runs]) {
    const room = picked === undefined || signal.aborted ? "stop" : meter.room();
    if (room === "stop") return undefined;
    const made = await judgeCase({ judge: picked!.candidate, check, answers: runs.map((run) => run.answer as string), seed, signal, budget: room });
    meter.add(made);
    if (made.verdicts === undefined) return undefined;
    sides.push(made.verdicts);
  }
  return [...sides[0]!, ...sides[1]!];
}

/** One side's answers scored: exact rules in code, the judge's verdicts for the rubric rules. */
function sideOf(check: PromptCheck, runs: readonly PromptRunAnswer[], judged: readonly JudgedAnswer[], offset: number): PromptSide {
  const answers: PromptAnswer[] = runs.map((run, index) => {
    const verdict = judged[offset + index]!;
    const scored = answerPasses(check.rules, run.answer as string, verdict.rules) ?? { passed: false, perRule: [] };
    return { text: cut(run.answer as string, PROMPT_CHECK_LIMITS.answerChars), ...(run.printed === undefined ? {} : { printed: cut(run.printed, PROMPT_CHECK_LIMITS.shownChars) }), passed: scored.passed, rules: scored.perRule, ...(verdict.reasons.length === 0 ? {} : { reasons: verdict.reasons }) };
  });
  return { runs: runs.length, passes: answers.filter((answer) => answer.passed).length, answers };
}

/** Which cases have both sides read; the rest say why (and the run-level reasons they carry). */
function splitRead(work: readonly CaseWork[], results: Map<string, PromptCaseResult>): { readable: ReadCase[]; runLevel: PromptNotRunReason[] } {
  const readable: ReadCase[] = []; const runLevel: PromptNotRunReason[] = [];
  for (const item of work) {
    if (item.old?.ok === true && item.new?.ok === true) { readable.push({ item, old: item.old, new: item.new }); continue; }
    const failure = item.old === undefined || (item.old.ok && item.new === undefined) ? { notCompared: "stopped" as const } : failureOf(item);
    if (failure.runLevel !== undefined) runLevel.push(failure.runLevel);
    results.set(item.check.id, { ...headOf(item.check), notCompared: failure.notCompared ?? "app_did_not_answer" });
  }
  return { readable, runLevel };
}

/** Judges and scores every readable case into `results`; the judge used, when any case was judged. */
async function scoreCases(readable: readonly ReadCase[], results: Map<string, PromptCaseResult>, judges: PromptCheckPorts["judges"], meter: JudgeMeter, seed: string, signal: AbortSignal): Promise<PromptJudge | undefined> {
  // The app's model is the one the new side's calls named.
  const appModel = readable.flatMap(({ new: found }) => found.runs.map((run) => run.model)).find((model) => model !== undefined);
  const picked = pickJudge(judges, appModel);
  let judge: PromptJudge | undefined;
  for (const found of readable) {
    const check = found.item.check;
    const head = { ...headOf(check), changedCalls: found.new.changedCalls };
    const notComparable = notComparableOf(found);
    if (notComparable !== undefined) { results.set(check.id, { ...head, notCompared: notComparable }); continue; }
    const judged = await verdictsOf(found, picked, meter, seed, signal);
    if (judged === undefined) { results.set(check.id, { ...head, notCompared: "judge_unreadable" }); continue; }
    if (hasRubricRule(check)) judge = picked!.judge;
    const oldSide = sideOf(check, found.old.runs, judged, 0); const newSide = sideOf(check, found.new.runs, judged, found.old.runs.length);
    results.set(check.id, { ...head, old: oldSide, new: newSide, outcome: promptCaseOutcomeOf(check.role, oldSide.passes, newSide.passes, PROMPT_RUNS) });
  }
  return judge;
}

/** The facts every artifact of the stage carries. */
function stageBaseOf(input: PromptCheckStageInput) {
  return { schemaVersion: 1 as const, candidateDigest: input.candidateDigest, checksDigest: input.checksDigest, pass: input.pass, ...(input.runsOn === undefined ? {} : { runsOn: input.runsOn }), ...(input.goldenFile === undefined ? {} : { goldenFile: input.goldenFile }), ...(input.changes === undefined || input.changes.length === 0 ? {} : { changes: [...input.changes] }) };
}

/** Why a run none of whose cases could be read could not happen: its time ran out, it was stopped, or the first run-level reason a case carried. */
function unreadableReason(timedOut: boolean, stopped: boolean, runLevel: readonly PromptNotRunReason[]): PromptNotRunReason {
  return timedOut ? "timed_out" : stopped ? "stopped" : (runLevel[0] ?? "runner_wrote_nothing");
}

/** Every case that needed the judge could not be judged, and none has an outcome: the judge was unavailable, not a verdict on any answer. */
function judgeWasUnavailable(readable: readonly ReadCase[], results: ReadonlyMap<string, PromptCaseResult>, cases: readonly PromptCaseResult[]): boolean {
  const needsJudge = readable.filter(({ item }) => hasRubricRule(item.check));
  return needsJudge.length > 0 && needsJudge.every(({ item }) => results.get(item.check.id)?.notCompared === "judge_unreadable") && !cases.some((found) => found.outcome !== undefined);
}

export async function runPromptChecks(input: PromptCheckStageInput): Promise<PromptChecksArtifact> {
  const base = stageBaseOf(input);
  const notRun = (reason: PromptNotRunReason, usage: PromptChecksArtifact["usage"] = { calls: 0, costMicros: 0 }): PromptChecksArtifact => ({ ...base, outcome: "not_run", notRunReason: reason, cases: [], usage });
  if (input.notRun !== undefined) return notRun(input.notRun);
  if (input.ports === undefined) return notRun("not_connected");
  if (input.signal.aborted) return notRun("stopped");
  const ports = input.ports;
  const wanted = input.checks.filter((check) => input.only === undefined || check.role === "guards" || input.only.includes(check.id));
  if (wanted.length === 0) return notRun("not_the_approved_checks");
  const stage = new AbortController();
  const timeout = setTimeout(() => stage.abort(new Error("timed out")), input.stageMs ?? PROMPT_CHECK_LIMITS.stageMs);
  const onStop = (): void => stage.abort(new Error("stopped"));
  input.signal.addEventListener("abort", onStop, { once: true });
  const work = wanted.map((check): CaseWork => ({ check }));
  let calls = 0; let cost: number | undefined = 0;
  const note = (result: PromptCaseRunResult): void => { calls += result.calls ?? 0; cost = cost === undefined || result.costMicros === undefined ? undefined : cost + result.costMicros; };
  try { await runCases(ports, work, stage.signal, input.concurrency, note); } finally { clearTimeout(timeout); input.signal.removeEventListener("abort", onStop); }
  const timedOut = stage.signal.aborted && !input.signal.aborted;
  // The hold is released and the gateway's own count replaces ours.
  const closed = await ports.close?.().catch(() => undefined);
  if (closed !== undefined) { calls = closed.calls; cost = closed.costMicros; }
  const meter = new JudgeMeter(input.judgeCallsMax ?? PROMPT_JUDGE_CALLS_MAX, input.judgeCostMicrosMax ?? PROMPT_CHECK_LIMITS.judgeCostMicros);
  const usage = (): PromptChecksArtifact["usage"] => ({ calls, ...(cost === undefined ? {} : { costMicros: cost }), ...meter.usage() });

  const results = new Map<string, PromptCaseResult>();
  const { readable, runLevel } = splitRead(work, results);
  // A run that none of its cases could be read for, with a run-level reason (no key, the provider down, a stop...), is a run that could not happen.
  if (readable.length === 0) return notRun(unreadableReason(timedOut, input.signal.aborted, runLevel), usage());
  const judge = await scoreCases(readable, results, ports.judges, meter, input.checksDigest, stage.signal);
  const cases = input.checks.flatMap((check) => { const found = results.get(check.id); return found === undefined ? [] : [found]; });
  // Every case that needed the judge and could not be judged: the judge was unavailable, not a verdict on any answer.
  if (judgeWasUnavailable(readable, results, cases)) return notRun("judge_unavailable", usage());
  return { ...base, outcome: "done", cases, ...(judge === undefined ? {} : { judge }), usage: usage() };
}
