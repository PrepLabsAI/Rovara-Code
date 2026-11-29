// the checks a workflow task is held to (Cloud's `taskWorkflowCheckPolicy`).
//
// They are the checks of the project's Environment records (ENVREC), in the project's repository order and each record's own order, each with its kind. The project's own `readiness` list is not read. The worker's selection
// plan relies on the order: it is built only when the run's first commands are exactly the proved test environment's checks (`testEnvPlanFor`), so a record whose checks differ from the proved ones runs them in full.
import { agentXError, developerTaskPolicy, type ProjectCommand, type ProjectDefinition, type WorkflowCheckPolicy } from "@agentx/contracts";
import type { EnvironmentCheck } from "@preplabsai/rovara-code-api";

export function taskWorkflowCheckPolicy(project: ProjectDefinition, checks: ReadonlyArray<{ label: string; command: ProjectCommand; kind?: EnvironmentCheck["kind"] }>): WorkflowCheckPolicy {
  const required = checks.map((check, index) => ({ id: `required-${index + 1}`, label: check.label.slice(0, 80), command: check.command, ...(check.kind === undefined ? {} : { kind: check.kind }) }));
  const optional = developerTaskPolicy(project).optionalWorkflowChecks ?? [];
  if (required.length + optional.length > 64) throw agentXError("CONFIG_INVALID", "project workflow checks exceed the supported limit of 64");
  const ids = new Set(required.map((check) => check.id));
  if (optional.some((check) => ids.has(check.id))) throw agentXError("CONFIG_INVALID", "optional workflow check IDs cannot reuse required check IDs");
  return { required, optional, selectedOptionalIds: [], proposed: [] };
}
