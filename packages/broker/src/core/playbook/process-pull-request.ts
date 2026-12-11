// "How we work": instructions written on the pull request stage are used nowhere (the pull request description never read them, and the feedback review drops a process layer's), so a project's
// process layer can't add or change them yet. Removing what is there stays allowed. Refused where the playbook file is written. Ordinary agents may still set them.
import { HOW_WE_WORK_UNUSED_STAGE_NOTE, agentXError, type RecipeOverlay } from "@agentx/contracts";

export const PROCESS_PULL_REQUEST_MESSAGE = HOW_WE_WORK_UNUSED_STAGE_NOTE;

const pullRequestText = (overlay: Pick<RecipeOverlay, "steps"> | undefined): string => overlay?.steps?.pull_request?.instructions ?? "";

/** Refuses (CONFIG_INVALID, 400) an overlay whose pull request stage instructions are not what `previous` had (or are any, with no `previous`), when the agent is a process layer. */
export function requireNoNewPullRequestInstructionsForProcess(agent: { purpose?: string | undefined }, overlay: Pick<RecipeOverlay, "steps">, previous?: Pick<RecipeOverlay, "steps">): void {
  const text = pullRequestText(overlay);
  if (agent.purpose === "process" && text !== "" && text !== pullRequestText(previous)) throw agentXError("CONFIG_INVALID", PROCESS_PULL_REQUEST_MESSAGE);
}
