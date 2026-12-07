// The test command Rovara detected is the last resort of a task that would otherwise be "Not verified" (G1206: a build whose plan lost its checks and whose builder's own test command was not one Rovara can replay ran
// no test at all, although the repository scan knew `pnpm test`). When the task selected no check and the plan did not say none applies, the build is sent the scan's test commands, scoped to the folders the approved plan
// changes (a package's own `cd packages/core && pnpm test` when the plan's files are in that package; else the repository's top-level test script). The worker runs them as project checks only after the builder's own replayable
// test commands are found to be none, and `recordedDetected` writes them into the task's check policy so every reader (the proof table, a retry, "already failing") sees them as the checks that ran.
import { DETECTED_CHECKS_MAX, WORKFLOW_PROPOSED_CHECK_DEFAULT_TIMEOUT_SECONDS, ProjectCommandSchema, parseCommandLine, shellLineOf, workflowSelectedChecks, type ProjectCommand, type WorkflowCheck, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { handleOfRepository, type HostedRepository } from "../environment/repository-handle.js";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import { lastGoodScanOf, scanRepositoryOf } from "../environment/scan.js";
import { environmentRepositoriesOf } from "../environment/store.js";
import { approvedPlanFiles } from "./plan-input.js";

/** The id of the n-th detected check, once it is recorded in the task's check policy. */
export const detectedCheckId = (position: number): string => `detected-${String(position)}`;
/** The id shape `detectedCheckId` makes: a proposed check with this id is one Rovara detected. */
export const DETECTED_CHECK_ID = /^detected-[1-9]\d*$/u;

/** Whether a task is one the detected command may stand in for: it selects no check, proposes none, the plan did not say none applies, and no browser round is required. */
export function wantsDetectedChecks(workflow: Pick<WorkflowSnapshot, "checkPolicy" | "e2e">): boolean {
  const policy = workflow.checkPolicy;
  return policy !== undefined && workflow.e2e?.required !== true && workflowSelectedChecks(policy).length === 0 && (policy.proposed ?? []).length === 0 && policy.noneReason === undefined;
}

const FOLDER_OF_LINE = /^cd (\S+) && /u;

/** The folder a scanned check runs in, relative to its repository ("." for the top), read from the line the scan wrote (`cd <folder> && <command>`). */
export const folderOfScannedLine = (text: string): string => FOLDER_OF_LINE.exec(text)?.[1] ?? ".";

const under = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

/**
 * The scanned test checks of one repository that suit the files the plan changes: a package's own test line when a changed file is inside that package, else the repository's top-level test line. Unknown files choose the top.
 * Never a package the plan does not touch.
 */
export function scopedTestLines(checks: ReadonlyArray<{ text: string; kind?: string | undefined }>, changed: readonly string[], repoPath: string): string[] {
  const tests = checks.filter((check) => check.kind === "test").map((check) => check.text);
  const relative = changed.map((file) => (file.startsWith(`${repoPath}/`) ? file.slice(repoPath.length + 1) : file));
  const scoped = tests.filter((text) => { const folder = folderOfScannedLine(text); return folder !== "." && relative.some((file) => under(file, folder)); });
  if (scoped.length > 0) return scoped;
  const top = tests.filter((text) => folderOfScannedLine(text) === ".");
  return top.slice(0, 1);
}

/**
 * The checks the scan found in a repository: read now when this root holds the code host, else (the dispatcher holds none) the last good scan the task's start remembered. A repository nothing was ever read of has none (undefined).
 * Never throws.
 */
async function scannedChecksOf(deps: TaskFlowDeps, project: string, repository: HostedRepository): Promise<ScanRepo["checks"] | undefined> {
  const scanDeps = { store: deps.store, orgId: deps.companyId, project, now: () => (deps.now?.() ?? new Date()).getTime() };
  try {
    const handle = handleOfRepository({ codeHosts: deps.codeHosts, companyId: deps.companyId }, repository);
    const live = handle === undefined ? undefined : await scanRepositoryOf(scanDeps, handle);
    if (live !== undefined && live.state !== "unavailable") return live.checks;
    return (await lastGoodScanOf(scanDeps, { name: repository.name, repository: { url: repository.url } }))?.scan.checks;
  } catch {
    return undefined;
  }
}

/** The scanned lines that read as commands, in a repository's folder, each with a plan check's timeout. A line that does not read as a command is not run. */
function readCommands(lines: readonly string[], path: string): ProjectCommand[] {
  const commands: ProjectCommand[] = [];
  for (const text of lines) {
    try { commands.push(ProjectCommandSchema.parse(parseCommandLine(text, path, WORKFLOW_PROPOSED_CHECK_DEFAULT_TIMEOUT_SECONDS))); } catch { /* a line that does not read as a command is not run */ }
  }
  return commands;
}

/** The commands for a task that wants them: at most three, each with a plan check's own timeout, in the project's repository order. Empty when no repository was scanned or none has a test line. Never throws. */
export async function detectedChecksFor(deps: TaskFlowDeps, task: Pick<TaskRecord, "project" | "startingRevision" | "taskId">, workflow: WorkflowSnapshot): Promise<ProjectCommand[]> {
  if (!wantsDetectedChecks(workflow)) return [];
  try {
    const project = await deps.projects.revision(task.project, task.startingRevision);
    if (project === undefined) return [];
    const changed = await approvedPlanFiles(deps, workflow);
    const paths = new Map(environmentRepositoriesOf(project.definition.repositories).map((repository) => [repository.name, repository.path]));
    const commands: ProjectCommand[] = [];
    for (const repository of project.definition.repositories as readonly HostedRepository[]) {
      const path = paths.get(repository.name);
      const checks = path === undefined ? undefined : await scannedChecksOf(deps, task.project, repository);
      if (path === undefined || checks === undefined) continue;
      for (const command of readCommands(scopedTestLines(checks, changed, path), path)) if (!commands.some((other) => JSON.stringify(other) === JSON.stringify(command))) commands.push(command);
    }
    return commands.slice(0, DETECTED_CHECKS_MAX);
  } catch {
    return [];
  }
}

/** The label a detected check shows, from its command line (the scan's own `cd folder &&` kept, as the owner reads it). */
function labelOf(command: ProjectCommand): string {
  const line = shellLineOf(command) ?? [command.executable, ...command.args].join(" ");
  return `Detected test: ${line}`.slice(0, 80);
}

/**
 * The detected checks as checks of the task (ids `detected-1`...), from the commands the build was sent: Rovara found them, so they are proposed checks of this task, never the project's own. Undefined when the build was
 * sent none or what it was sent does not read (the report is then handled as it always was).
 */
export function detectedChecksOf(payload: Record<string, unknown>): WorkflowCheck[] | undefined {
  const parsed = ProjectCommandSchema.array().min(1).max(DETECTED_CHECKS_MAX).safeParse(payload["detectedChecks"]);
  return parsed.success ? parsed.data.map((command, index) => ({ id: detectedCheckId(index + 1), label: labelOf(command), command, kind: "test" as const })) : undefined;
}

/**
 * The workflow with the detected checks recorded in its check policy, when the build ran them: the worker's report says it ran project checks (`source: "project"`) for a task that selected none, and the build was sent
 * detected commands. Otherwise the very workflow back. After this, the report's `readiness:<index>` entries are the detected checks, in order.
 */
export function withRecordedDetectedChecks(workflow: WorkflowSnapshot, payload: Record<string, unknown>, report: { source?: string | undefined; checks: ReadonlyArray<{ id: string }> }): WorkflowSnapshot {
  const policy = workflow.checkPolicy;
  if (policy === undefined || !wantsDetectedChecks(workflow) || report.source !== "project") return workflow;
  const detected = detectedChecksOf(payload);
  if (detected === undefined || report.checks.length > detected.length || report.checks.some((entry) => !/^readiness:\d+$/u.test(entry.id))) return workflow;
  return { ...workflow, checkPolicy: { ...policy, proposed: [...(policy.proposed ?? []), ...detected] } };
}

/** The payload part of a coding build: the detected test commands, only for a build that has no selected check command to run (an empty object otherwise). */
export async function detectedChecksPart(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, readiness: readonly unknown[] | undefined): Promise<{ detectedChecks?: ProjectCommand[] }> {
  const found = (readiness ?? []).length === 0 ? await detectedChecksFor(deps, task, workflow) : [];
  return found.length === 0 ? {} : { detectedChecks: found };
}

/** The workflow with the detected checks recorded, for the result of a coding build (any other step, or a report that could not be read, leaves it as it is). */
export function recordDetectedChecks(mode: string, workflow: WorkflowSnapshot, operation: { dispatch?: { payload?: Record<string, unknown> | undefined } | undefined }, checks: { success: boolean; data?: { source?: string | undefined; checks: ReadonlyArray<{ id: string }> } }): WorkflowSnapshot {
  return mode === "IMPLEMENT" && checks.success && checks.data !== undefined ? withRecordedDetectedChecks(workflow, operation.dispatch?.payload ?? {}, checks.data) : workflow;
}
