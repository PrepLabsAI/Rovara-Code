// The setup facts the plan check is given, read from the task's own records: the steps of the Environment the task pinned (the pull request's own reader, `documentedSetupOf`) with the install Rovara detected where nothing is saved, how far
// they got, what they left in the repositories, and the test commands Get ready verified (the planner's own reader, `projectTestCommands`). A record that cannot be read is left out: the check then hears nothing about it.
import { readSetupOutcomeOrUnfinished } from "@agentx/contracts";
import type { PlanCheckSetupFacts } from "../../rovara-code/setup-facts.js";
import { documentedSetupOf } from "../build-step/changed-files.js";
import { setupReachedOf } from "../proof/documented-commands.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord, WorkspaceRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import { VERIFIED_TEST_COMMAND_MAX, projectTestCommands } from "./context.js";

export async function planCheckSetupFacts(deps: TaskFlowDeps, task: TaskRecord, workspace: Pick<WorkspaceRecord, "installPending">): Promise<PlanCheckSetupFacts> {
  const saved = await documentedSetupOf(deps, task).catch((error: unknown) => {
    log(deps, { event: "plan_check.setup_unreadable", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return undefined;
  });
  // The worker is sent the saved steps, then the detected ones (`withDetectedInstall`), so a stop's step number counts through both. With the saved steps unread the numbers would be wrong: no step is said.
  const detected = saved === undefined ? [] : (task.detectedInstall ?? []).flatMap((row) => row.installed.map((text) => ({ cwd: saved.repositoryPaths[row.repo] ?? row.repo, text })));
  const outcome = readSetupOutcomeOrUnfinished(task.setupOutcome);
  return {
    steps: [...(saved?.setup.steps ?? []), ...detected],
    reached: workspace.installPending === true ? { kind: "pending" } : setupReachedOf(outcome),
    created: outcome?.installLeftOut ?? [],
    // A command as long as the reader's cut may be cut short: it is not the command that was verified, and the cut may have split a secret.
    verifiedTests: (await projectTestCommands(deps, task)).filter((test) => test.command.length < VERIFIED_TEST_COMMAND_MAX && test.path.length < VERIFIED_TEST_COMMAND_MAX),
  };
}
