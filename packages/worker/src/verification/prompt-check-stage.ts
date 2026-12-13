// AI behaviour checks: the stage that runs the approved cases on the old and the new code and writes `prompt-checks.json`. Everything that touches a sandbox, a gateway or a model is a PORT (`PromptCheckPorts`), so this file is the rule
// and nothing else: which runs happen, how the answers are scored, what a case's outcome is, and what a run that could not happen says. It never throws for a refusal, a missing key, a provider fault or a stop: those are fixed words
// in the artifact ("Couldn't check: <reason>"), and the task goes on to its pull request (never a block).
//
// Per case and side: ONE fresh sealed round, the runner told to run the case `runs` times (3). The answers are the model's, read at the bridge (`capturingCall`); what the runner printed is kept beside them and never judged. A case counts only
// when at least one model call of the new side carried a changed item (the coverage guard, the exec's own ledger). Exact rules are evaluated here in code; `rubric` rules go to the judge in one call per case, old and new answers together in
// a seeded order. The per-case outcome is the table of `promptCaseOutcomeOf`. A fix round (pass 2) runs only the failed cases and every guard.
import {
  PROMPT_CHECK_LIMITS, PROMPT_RUNS, answerPasses, hasRubricRule, promptCaseOutcomeOf,
  type PromptAnswer, type PromptCaseResult, type PromptCheck, type PromptChecksArtifact, type PromptJudge, type PromptNotCompared, type PromptNotRunReason, type PromptSide,
} from "@agentx/contracts";
import { judgeCase, pickJudge, type JudgedAnswer, type PromptJudgeCandidate } from "./prompt-check-judge.js";

/** What one case on one side gave, as the binding read it from the bridge: one entry per run. */
export interface PromptRunAnswer { readonly answer: string | undefined; readonly printed?: string | undefined; readonly model?: string | undefined }
export type PromptCaseRunResult =
  | { readonly ok: true; readonly runs: readonly PromptRunAnswer[]; readonly changedCalls: number; readonly calls: number; readonly costMicros?: number | undefined }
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
  /** The most judge calls a task may make (default 16). */
  readonly judgeCallsMax?: number | undefined;
}

const RUN_LEVEL: ReadonlySet<string> = new Set<PromptNotRunReason>(["no_ai_key", "budget_not_held", "provider_unavailable", "app_did_not_start", "runner_missing", "runner_wrote_nothing", "judge_unavailable", "stopped", "timed_out", "not_connected", "model_not_known", "checks_failed", "not_the_approved_checks", "no_fresh_sandbox"]);
const NOT_COMPARED: ReadonlySet<string> = new Set<PromptNotCompared>(["changed_prompt_not_used", "app_did_not_answer", "too_many_calls", "judge_unreadable", "base_not_run", "stopped", "edited_by_change", "answer_unreadable"]);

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

export async function runPromptChecks(input: PromptCheckStageInput): Promise<PromptChecksArtifact> {
  const base = { schemaVersion: 1 as const, candidateDigest: input.candidateDigest, checksDigest: input.checksDigest, pass: input.pass, ...(input.runsOn === undefined ? {} : { runsOn: input.runsOn }), ...(input.goldenFile === undefined ? {} : { goldenFile: input.goldenFile }), ...(input.changes === undefined || input.changes.length === 0 ? {} : { changes: [...input.changes] }) };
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
  const signal = stage.signal;
  const work = wanted.map((check): CaseWork => ({ check }));
  let calls = 0; let cost: number | undefined = 0; let judgeCalls = 0;
  const note = (result: PromptCaseRunResult): void => { calls += result.calls ?? 0; cost = cost === undefined || result.costMicros === undefined ? undefined : cost + result.costMicros; };
  try {
    // 1. The runs: a pool of cases, each case old then new (two fresh sealed rounds).
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next; next += 1;
        const item = work[index];
        if (item === undefined || signal.aborted) return;
        item.old = await ports.runCase({ side: "old", check: item.check, runs: PROMPT_RUNS, signal });
        note(item.old);
        if (signal.aborted) return;
        // A new side is only worth its money when the base side ran: a case that did not run on the base is not compared.
        if (item.old.ok) { item.new = await ports.runCase({ side: "new", check: item.check, runs: PROMPT_RUNS, signal }); note(item.new); }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(input.concurrency ?? 2, 4, work.length)) }, () => worker()));
  } finally { clearTimeout(timeout); input.signal.removeEventListener("abort", onStop); }
  const timedOut = stage.signal.aborted && !input.signal.aborted;
  // The hold is released and the gateway's own count replaces ours.
  const closed = await ports.close?.().catch(() => undefined);
  if (closed !== undefined) { calls = closed.calls; cost = closed.costMicros; }
  const usage = (): PromptChecksArtifact["usage"] => ({ calls, ...(cost === undefined ? {} : { costMicros: cost }), ...(judgeCalls === 0 ? {} : { judgeCalls }) });

  // 2. Which cases have both sides read; the rest say why.
  const readable: Array<{ item: CaseWork; old: Extract<PromptCaseRunResult, { ok: true }>; new: Extract<PromptCaseRunResult, { ok: true }> }> = [];
  const runLevel: PromptNotRunReason[] = [];
  const results = new Map<string, PromptCaseResult>();
  const head = (check: PromptCheck) => ({ id: check.id, role: check.role, proves: [...check.proves], source: check.source });
  for (const item of work) {
    if (item.old?.ok === true && item.new?.ok === true) { readable.push({ item, old: item.old, new: item.new }); continue; }
    const failure = item.old === undefined || (item.old.ok && item.new === undefined) ? { notCompared: "stopped" as const } : failureOf(item);
    if (failure.runLevel !== undefined) runLevel.push(failure.runLevel);
    results.set(item.check.id, { ...head(item.check), notCompared: failure.notCompared ?? "app_did_not_answer" });
  }
  // A run that none of its cases could be read for, with a run-level reason (no key, the provider down, a stop...), is a run that could not happen.
  if (readable.length === 0) return notRun(timedOut ? "timed_out" : input.signal.aborted ? "stopped" : (runLevel[0] ?? "runner_wrote_nothing"), usage());

  // 3. The judge, once for the cases with a rubric rule; the app's model is the one the new side's calls named.
  const appModel = readable.flatMap(({ new: found }) => found.runs.map((run) => run.model)).find((model) => model !== undefined);
  const picked = pickJudge(ports.judges, appModel);
  const judgeMax = input.judgeCallsMax ?? 2 * PROMPT_CHECK_LIMITS.cases;
  let judge: PromptJudge | undefined;
  for (const { item, old, new: fresh } of readable) {
    const check = item.check;
    // The coverage guard: a case counts only when a model call of the new side carried a changed item.
    if (fresh.changedCalls < 1) { results.set(check.id, { ...head(check), changedCalls: fresh.changedCalls, notCompared: "changed_prompt_not_used" }); continue; }
    const answered = [...old.runs, ...fresh.runs];
    if (old.runs.length !== PROMPT_RUNS || fresh.runs.length !== PROMPT_RUNS) { results.set(check.id, { ...head(check), changedCalls: fresh.changedCalls, notCompared: "answer_unreadable" }); continue; }
    if (answered.some((run) => run.answer === undefined)) { results.set(check.id, { ...head(check), changedCalls: fresh.changedCalls, notCompared: "answer_unreadable" }); continue; }
    let judged: JudgedAnswer[] | undefined = answered.map(() => ({ rules: [], reasons: [] }));
    if (hasRubricRule(check)) {
      if (picked === undefined || judgeCalls >= judgeMax || signal.aborted) judged = undefined;
      else {
        const made = await judgeCase({ judge: picked.candidate, check, answers: answered.map((run) => run.answer as string), seed: input.checksDigest, signal });
        judgeCalls += made.calls; judged = made.verdicts;
        if (judged !== undefined) judge = picked.judge;
      }
    }
    if (judged === undefined) { results.set(check.id, { ...head(check), changedCalls: fresh.changedCalls, notCompared: "judge_unreadable" }); continue; }
    const sideOf = (runs: readonly PromptRunAnswer[], offset: number): PromptSide => {
      const answers: PromptAnswer[] = runs.map((run, index) => {
        const verdict = judged[offset + index]!;
        const scored = answerPasses(check.rules, run.answer as string, verdict.rules) ?? { passed: false, perRule: [] };
        return { text: cut(run.answer as string, PROMPT_CHECK_LIMITS.answerChars), ...(run.printed === undefined ? {} : { printed: cut(run.printed, PROMPT_CHECK_LIMITS.shownChars) }), passed: scored.passed, rules: scored.perRule, ...(verdict.reasons.length === 0 ? {} : { reasons: verdict.reasons }) };
      });
      return { runs: runs.length, passes: answers.filter((answer) => answer.passed).length, answers };
    };
    const oldSide = sideOf(old.runs, 0); const newSide = sideOf(fresh.runs, old.runs.length);
    results.set(check.id, { ...head(check), changedCalls: fresh.changedCalls, old: oldSide, new: newSide, outcome: promptCaseOutcomeOf(check.role, oldSide.passes, newSide.passes, PROMPT_RUNS) });
  }
  const cases = input.checks.flatMap((check) => { const found = results.get(check.id); return found === undefined ? [] : [found]; });
  // Every case that needed the judge and could not be judged: the judge was unavailable, not a verdict on any answer.
  const needsJudge = readable.filter(({ item }) => hasRubricRule(item.check));
  if (needsJudge.length > 0 && needsJudge.every(({ item }) => results.get(item.check.id)?.notCompared === "judge_unreadable") && !cases.some((found) => found.outcome !== undefined)) return notRun("judge_unavailable", usage());
  return { ...base, outcome: "done", cases, ...(judge === undefined ? {} : { judge }), usage: usage() };
}
