// The ONE writer of Environment rows (ENVREC): a person's Save of one repository. Nothing else writes `ENV#` rows, so every revision passes the same checks.
//
// What it does, in one transaction: the new revision (`when.absent`), the pointer moved from the revision the person opened to the new one (`when.absent` for a first save, `when.eq(revision)` otherwise: a second save
// from the same revision loses with CHANGE_STALE, and the pointer never names a missing row), a check that the project is still active (an archived or removed project takes no save), and the audit record (names
// the repository, revision and digest; never a line).
//
// Who set each line is Code's word, never the caller's: a line identical to one in the revision the save was made from keeps that line's source; every other line is `person`. The person route is the only door open now;
// auto-save and the Get ready session add theirs with their own rules (SAVE, SESSION), so `via` is `person` and nothing else is accepted here.
import {
  agentXError, canonicalJson, inlineEnvEntries, parseCommandLine, projectCommandEnvProblems, projectMetaKey, redactText, remoteCodeReason, shellLineOf, when,
  type AgentXError, type AuditSink, type DocumentStore, type OrgId, type TransactItem,
} from "@agentx/contracts";
import { ENVIRONMENT_LIMITS, ENVIRONMENT_PROJECT_LIMITS, ENVIRONMENT_WORDS, EnvironmentSaveRequestSchema, type EnvironmentCheck, type EnvironmentLine, type EnvironmentRevision, type EnvironmentSaveRequest, type EnvironmentSaved, type EnvironmentSource } from "@preplabsai/rovara-code-api";
import { projectIncarnationSettlement, requireProjectIncarnation } from "../project-incarnation.js";
import {
  ENVIRONMENT_STEP_SECONDS, environmentCurrentKey, environmentDigest, environmentRevisionKey, readEnvironment, readEnvironmentPointer, readEnvironmentRevision,
  type EnvironmentRepository,
} from "./store.js";

/** The most bytes of one revision (its canonical JSON): a record this large is a mistake, and the row must fit the store. */
export const ENVIRONMENT_ROW_MAX_BYTES = 128 * 1024;
const PERSON: EnvironmentSource = { kind: "person" };

export interface SaveEnvironmentDeps { store: DocumentStore; now(): number; audit?: AuditSink | undefined }

const invalid = (message: string): AgentXError => agentXError("CONFIG_INVALID", message);

export async function saveEnvironment(
  deps: SaveEnvironmentDeps,
  input: { orgId: OrgId; project: string; repository: EnvironmentRepository; /** Every repository of the project that a worker clones as code (this one included): the project-wide limits count them all. */ repositories?: readonly EnvironmentRepository[]; by: string; body: unknown },
): Promise<EnvironmentSaved> {
  const request = parseSaveRequest(input.body);
  const { orgId, project, repository } = input;
  const repo = repository.name;
  const { currentNumber, parent } = await currentOf(deps, orgId, project, repo, request.expectedRevision);
  const { install, checks } = linesOf(request, parent, repository);
  await refuseOverProjectLimits(deps, input, { install, checks }, parent);

  const revision = currentNumber + 1;
  const body = { repo, repoUrl: repository.url, ...(repository.githubRepositoryId === undefined ? {} : { githubRepositoryId: repository.githubRepositoryId }), install, checks };
  const digest = environmentDigest(body);
  const savedAt = new Date(deps.now()).toISOString();
  const row = {
    ...environmentRevisionKey(orgId, project, repo, revision), entityType: "ENV_REVISION", orgId, project, ...body, revision, parent: currentNumber, digest, savedAt,
    savedBy: { kind: "person", id: input.by }, via: "person", ...(request.noAutomatedTests === undefined || checks.length > 0 ? {} : { noAutomatedTests: { at: savedAt, looked: request.noAutomatedTests.looked } }),
  };
  if (Buffer.byteLength(canonicalJson(row), "utf8") > ENVIRONMENT_ROW_MAX_BYTES) throw invalid("environment: this is too large to save");

  const active = await activeCondition(deps, orgId, project);
  const pointerItem = { ...environmentCurrentKey(orgId, project, repo), entityType: "ENV_CURRENT", orgId, project, repo, revision, digest, savedAt, savedBy: row.savedBy, via: "person" };
  const items: TransactItem[] = [
    { kind: "put", item: row, condition: when.absent() },
    { kind: "put", item: pointerItem, condition: currentNumber === 0 ? when.absent() : when.eq("revision", currentNumber) },
    { kind: "check", key: projectMetaKey(orgId, project), condition: active },
    ...(deps.audit?.stage({
      eventId: `environment.saved:${project}:${repo}:${revision}`, companyId: orgId, at: savedAt, actor: { type: "person", id: input.by }, action: "environment.saved",
      subject: { type: "project", id: project }, details: { repo, revision, digest },
    }) ?? []),
  ];
  const written = await deps.store.transact(items);
  // Lost to another save, or the project stopped being active between the read and the commit: the second is not "stale".
  if (!written.applied) { await activeCondition(deps, orgId, project); throw agentXError("CHANGE_STALE", ENVIRONMENT_WORDS.stale); }
  return { repo, revision, digest };
}

function parseSaveRequest(body: unknown): EnvironmentSaveRequest {
  const parsed = EnvironmentSaveRequestSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw invalid(`${issue?.path.join(".") || "environment"}: ${issue?.message ?? "not valid"}`);
}

/** The project's META condition for a save (an archived or removed project takes no save: PROJECT_NOT_FOUND). */
async function activeCondition(deps: SaveEnvironmentDeps, orgId: OrgId, project: string) {
  const meta = await deps.store.get(projectMetaKey(orgId, project));
  try { return projectIncarnationSettlement(orgId, project, meta, requireProjectIncarnation(orgId, project, meta)); } catch { throw agentXError("PROJECT_NOT_FOUND", ENVIRONMENT_WORDS.projectGone); }
}

/** The revision the repository is at (0 when nothing is saved) and the revision it holds, refusing a save made from another one. */
async function currentOf(deps: SaveEnvironmentDeps, orgId: OrgId, project: string, repo: string, expected: number) {
  const pointer = await readEnvironmentPointer(deps.store, orgId, project, repo);
  const currentNumber = pointer.kind === "none" ? 0 : pointer.revision;
  // A pointer with no readable revision number cannot be moved safely: an operator repairs it.
  if (currentNumber === undefined) throw agentXError("ENVIRONMENT_UNREADABLE", ENVIRONMENT_WORDS.unreadable);
  if (expected !== currentNumber) throw agentXError("CHANGE_STALE", ENVIRONMENT_WORDS.stale);
  const parent = pointer.kind === "ok" ? await readEnvironmentRevision(deps.store, orgId, project, repo, pointer.revision, pointer.digest) : undefined;
  return { currentNumber, parent };
}

/** The request's lines with the source of each: a line unchanged from the revision it was edited from keeps that line's source, every other line is the person's. */
function linesOf(request: EnvironmentSaveRequest, parent: EnvironmentRevision | undefined, repository: EnvironmentRepository): { install: EnvironmentLine[]; checks: EnvironmentCheck[] } {
  const unused = [...(parent?.install ?? [])];
  const install = request.install.map((line, index): EnvironmentLine => {
    const source = inheritedSource(unused, (candidate) => candidate.text === line.text);
    refuseLine(line.text, repository, source, `install.${index}.text`);
    return { text: line.text, source };
  });
  const unusedChecks = [...(parent?.checks ?? [])];
  const ids = new Set<string>();
  const checks = request.checks.map((check, index): EnvironmentCheck => {
    if (ids.has(check.id)) throw invalid(`checks.${index}.id: this id is used twice`);
    ids.add(check.id);
    const source = inheritedSource(unusedChecks, (candidate) => candidate.id === check.id && candidate.text === check.text);
    refuseSelection(check, refuseLine(check.text, repository, source, `checks.${index}.text`), index);
    return { ...check, source };
  });
  return { install, checks };
}

function refuseSelection(check: EnvironmentSaveRequest["checks"][number], command: ReturnType<typeof refuseLine>, index: number): void {
  if (check.selectArgs === undefined) return;
  if (shellLineOf(command) !== undefined) throw invalid(`checks.${index}.selectArgs: a check written as a shell line cannot select tests`);
  if (check.kind !== "test") throw invalid(`checks.${index}.selectArgs: only a test check selects tests`);
  if (check.selectArgs.filter((arg) => arg === "{tests}").length !== 1) throw invalid(`checks.${index}.selectArgs: {tests} must appear exactly once`);
}

/** The worker and the workflow take a bounded number of setup steps and checks for the WHOLE project: a save that would take the project over (and adds to this repository's own share) is refused with the field named. */
async function refuseOverProjectLimits(
  deps: SaveEnvironmentDeps, input: { orgId: OrgId; project: string; repository: EnvironmentRepository; repositories?: readonly EnvironmentRepository[] },
  lines: { install: readonly unknown[]; checks: readonly unknown[] }, parent: EnvironmentRevision | undefined,
): Promise<void> {
  const others = await Promise.all((input.repositories ?? []).filter((candidate) => candidate.name !== input.repository.name).map((candidate) => readEnvironment(deps.store, input.orgId, input.project, candidate)));
  const sum = (count: (read: (typeof others)[number]) => number): number => others.reduce((total, read) => total + count(read), 0);
  const over = (others_: number, own: number, before: number | undefined, limit: number): boolean => others_ + own > limit && own > (before ?? 0);
  if (over(sum((read) => read.revision?.install.length ?? 0), lines.install.length, parent?.install.length, ENVIRONMENT_PROJECT_LIMITS.install)) throw invalid(ENVIRONMENT_WORDS.tooLarge("install lines"));
  if (over(sum((read) => read.revision?.checks.length ?? 0), lines.checks.length, parent?.checks.length, ENVIRONMENT_PROJECT_LIMITS.checks)) throw invalid(ENVIRONMENT_WORDS.tooLarge("checks"));
}

/** The source of the first unused earlier line the test accepts (taken, so a repeated line keeps each source once); a line with no such earlier line is the person's. */
function inheritedSource<T extends { source: EnvironmentSource }>(unused: T[], same: (candidate: T) => boolean): EnvironmentSource {
  const at = unused.findIndex(same);
  if (at < 0) return PERSON;
  return unused.splice(at, 1)[0]!.source;
}

/**
 * A line must read as one command, name no environment variable the system owns or that looks like a secret, and, unless a person typed it, must not fetch code and run it or hold a secret. The messages name the
 * field, never the line's text. Returns the command the line becomes.
 */
function refuseLine(text: string, repository: EnvironmentRepository, source: EnvironmentSource, field: string) {
  if (text.length > ENVIRONMENT_LIMITS.lineChars) throw invalid(`${field}: too long`);
  let command;
  try { command = parseCommandLine(text, repository.path, ENVIRONMENT_STEP_SECONDS); } catch { throw invalid(`${field}: this is not one plain command line`); }
  const env = Object.fromEntries(inlineEnvEntries(text).map((word) => [word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1)]));
  if (projectCommandEnvProblems(env).length > 0) throw invalid(`${field}: it sets an environment variable the system owns or that looks like a secret`);
  // A secret is refused whoever typed it (the line is stored for good, shown to every member and sent to every worker); downloading and running code only from a line that was not typed by a person.
  if (redactText(text) !== text) throw invalid(`${field}: it holds a secret`);
  if (source.kind !== "person" && remoteCodeReason(text) !== undefined) throw invalid(`${field}: it downloads and runs code`);
  return command;
}
