// "Test the tests" in the settle (owner design 2026-12-03): what the verification extension does with a finished round's report. Kept out of the extension so its settle handler gains no branch: the extension hands over
// the report, the hook and what the round knows, and gets back either the plain "report and stop" answer or the one extra turn with the surviving planted mistakes.
import type { CheckReport } from "@agentx/contracts";
import type { BoundaryResult, CustomMessageEntryDraft, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { AutoMutationHook } from "./auto-mutation-hook.js";

/** The custom message that carries the surviving planted mistakes to the agent's one extra turn ("test the tests"). */
export const MUTATION_MESSAGE_TYPE = "agentx_mutation";

/** What a round that finished knows, for the hook: the candidate it ran on and the time it has left. Set only by a round that ran the project's checks to their end. */
export interface MutationRound { candidate: string | undefined; timeLeftMs: number }

/**
 * Only a round of project checks that passed on code that did not move, while the run goes on, may plant mistakes; every other report is the plain answer (`{}`). The extra turn is separate from the regression one. The verified
 * round was already reported by the caller, so it stands as the report if the extra turn never settles; a later settle replaces it.
 */
export async function mutationTurn(
  hook: AutoMutationHook | undefined,
  report: Pick<CheckReport, "status" | "source">,
  round: MutationRound | undefined,
  entries: readonly SessionBoundaryDraft[],
  stopped: boolean,
): Promise<BoundaryResult> {
  if (hook === undefined || round === undefined || report.status !== "verified" || report.source !== "project" || stopped) return {};
  const outcome = await hook.afterChecks(round);
  if (outcome === undefined) return {};
  const message: CustomMessageEntryDraft = { type: "custom_message", customType: MUTATION_MESSAGE_TYPE, content: outcome.feedback, display: false };
  return { entries: [...entries, message], continue: true };
}
