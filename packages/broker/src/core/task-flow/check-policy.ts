// the checks a workflow task is held to (Cloud's `taskWorkflowCheckPolicy`).
//
// They are the checks of the project's Environment records (ENVREC), in the project's repository order and each record's own order, each with its kind. The project's own `readiness` list is not read. The worker's selection
// plan relies on the order: it is built only when the run's first commands are exactly the proved test environment's checks (`testEnvPlanFor`), so a record whose checks differ from the proved ones runs them in full.
import { agentXError, developerTaskPolicy, type ProjectCommand, type ProjectDefinition, type WorkflowCheckPolicy } from "@agentx/contracts";
import type { EnvironmentCheck } from "@preplabsai/rovara-code-api";

/**
 * The project's optional checks a task working in `repos` may select: a check of the whole project (no `repo`) always, a check for one repository only when the task works in it. `repos` undefined: the task's repositories are
 * not known, so none is left out. The policy a task keeps names only what a check is (`id`, `label`, `command`): where it applies was decided here.
 */
export function optionalChecksForRepos(project: ProjectDefinition, repos: readonly string[] | undefined): WorkflowCheckPolicy["optional"] {
  return (developerTaskPolicy(project).optionalWorkflowChecks ?? [])
    .filter((check) => check.repo === undefined || repos === undefined || repos.includes(check.repo))
    .map(({ id, label, command }) => ({ id, label, command }));
}

export function taskWorkflowCheckPolicy(project: ProjectDefinition, checks: ReadonlyArray<{ label: string; command: ProjectCommand; kind?: EnvironmentCheck["kind"] }>, repos?: readonly string[]): WorkflowCheckPolicy {
  const required = checks.map((check, index) => ({ id: `required-${index + 1}`, label: check.label.slice(0, 80), command: check.command, ...(check.kind === undefined ? {} : { kind: check.kind }) }));
  const optional = optionalChecksForRepos(project, repos);
  if (required.length + optional.length > 64) throw agentXError("CONFIG_INVALID", "project workflow checks exceed the supported limit of 64");
  const ids = new Set(required.map((check) => check.id));
  if (optional.some((check) => ids.has(check.id))) throw agentXError("CONFIG_INVALID", "optional workflow check IDs cannot reuse required check IDs");
  return { required, optional, selectedOptionalIds: [], proposed: [] };
}
