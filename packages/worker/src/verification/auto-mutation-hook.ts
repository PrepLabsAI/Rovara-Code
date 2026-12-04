// The "test the tests" step of a coding run's settle (owner design 2026-12-03). After the checks of a settle round found nothing to fix, this decides from the diff and the broker's facts whether to plant mistakes (contracts
// `decideMutationCheck`), runs them (auto-mutation.ts), and when some survive gives the builder ONE extra turn with them; the check then runs once more after that turn and whatever still survives is reported, never a pause.
//
// The hook never blocks and never throws: any fault is a diagnostic and "Not run" in the report. It keeps one report, bound to the candidate it was made for, which the result event carries to the broker.
import {
  MUTATION_AUTO_MIN_MS, MUTATION_WORDS, decideMutationCheck, mutationBudgetShort, mutationFeedbackText, mutationRanSentence, survivorSentence, type MutationCheckPayload, type MutationCheckReport,
  type MutationChangeFile, type MutationTrigger,
} from "@agentx/contracts";
import type { AutoMutationResult } from "./auto-mutation.js";

export interface AutoMutationHookDeps {
  payload: MutationCheckPayload;
  /** The diff's facts (auto-mutation.ts `readMutationFacts`). */
  readFacts(): Promise<readonly MutationChangeFile[]>;
  /** Plants and runs (auto-mutation.ts `runAutoMutation`, with this run's runners and repositories). `timeLeftMs` is what the round has left. */
  run(timeLeftMs: number): Promise<AutoMutationResult>;
  onDiagnostic?: (message: string) => void;
}

export interface AutoMutationHook {
  /**
   * Called when a settle round's checks passed. `candidate` is the candidate's identity as the extension read it; `timeLeftMs` what the check round has left. Returns the text of the builder's one extra turn when some planted
   * mistakes survived and that turn has not been given yet; otherwise nothing (the report is kept).
   */
  afterChecks(input: { candidate: string | undefined; timeLeftMs: number }): Promise<{ feedback: string } | undefined>;
  /** The report for the candidate whose identity is `candidate` (and the digest to bind it to), or undefined when the last run was about other code or there was none. */
  report(candidate: string | undefined, digest: string | undefined): MutationCheckReport | undefined;
}

interface Kept { candidate: string | undefined; body: Omit<MutationCheckReport, "candidateDigest"> }

export function createAutoMutationHook(deps: AutoMutationHookDeps): AutoMutationHook {
  let kept: Kept | undefined;
  let turnGiven = false;
  let triggers: MutationTrigger[] = [];
  const diagnostic = (message: string): void => { try { deps.onDiagnostic?.(message); } catch { /* a diagnostic never breaks the settle */ } };
  const skipped = (candidate: string | undefined, sentence: string): void => { kept = { candidate, body: { status: "skipped", sentence, triggers: [], caught: 0, counted: 0, survivors: [], extraTurn: turnGiven } }; };
  const sentencesOf = (result: AutoMutationResult): string[] => result.survivors.map((survivor) => survivorSentence(survivor));
  const keep = (candidate: string | undefined, result: AutoMutationResult): string[] => {
    if (!result.ran) {
      const sentence = MUTATION_WORDS[result.reason ?? "noResults"];
      kept = { candidate, body: { status: "not_run", sentence, triggers, caught: 0, counted: 0, survivors: [], extraTurn: turnGiven } };
      return [];
    }
    const survivors = sentencesOf(result);
    kept = { candidate, body: { status: "ran", sentence: mutationRanSentence(result.caught, result.counted), triggers, caught: result.caught, counted: result.counted, survivors, extraTurn: turnGiven } };
    return survivors;
  };
  /** Whether this round runs: the first time, the decision; after the extra turn, only whether time is left (the first run's result stands otherwise, with the extra turn noted). */
  const mayRun = async (candidate: string | undefined, timeLeftMs: number): Promise<boolean> => {
    if (turnGiven) {
      if (!mutationBudgetShort({ timeLeftMs })) return true;
      if (kept !== undefined) kept = { candidate, body: { ...kept.body, extraTurn: true } };
      return false;
    }
    const decision = decideMutationCheck({
      setting: deps.payload.setting, files: await deps.readFacts(), ratedHighRisk: deps.payload.ratedHighRisk === true,
      budget: { remainingUsd: deps.payload.remainingUsd, expectedExtraUsd: deps.payload.expectedExtraUsd, timeLeftMs },
    });
    if (!decision.run) { skipped(candidate, decision.sentence); return false; }
    triggers = decision.triggers;
    return true;
  };
  return {
    async afterChecks({ candidate, timeLeftMs }) {
      try {
        if (!(await mayRun(candidate, timeLeftMs))) return undefined;
        const result = await deps.run(Math.max(MUTATION_AUTO_MIN_MS, timeLeftMs));
        const survivors = keep(candidate, result);
        if (!turnGiven && survivors.length > 0) {
          turnGiven = true;
          // The report of this run is replaced by the one after the extra turn; until then it stands as it is.
          if (kept !== undefined) kept = { candidate: kept.candidate, body: { ...kept.body, extraTurn: true } };
          return { feedback: mutationFeedbackText(survivors) };
        }
        return undefined;
      } catch (error) {
        if (error instanceof Error && (error.name === "RunnerKillUnconfirmedError" || error.constructor.name === "RunnerKillUnconfirmedError")) throw error;
        diagnostic(`Rovara could not plant mistakes to test the tests: ${error instanceof Error ? error.message : String(error)}`);
        kept = { candidate, body: { status: "not_run", sentence: MUTATION_WORDS.unreadable, triggers, caught: 0, counted: 0, survivors: [], extraTurn: turnGiven } };
        return undefined;
      }
    },
    report(candidate, digest) {
      if (kept === undefined || digest === undefined || kept.candidate === undefined || kept.candidate !== candidate) return undefined;
      return { candidateDigest: digest, ...kept.body };
    },
  };
}
