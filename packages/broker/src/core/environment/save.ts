// The ONE writer of Environment rows (ENVREC, SAVE): nothing else writes `ENV#` rows, so every revision passes the same checks. Three doors reach it, and the DOOR says who saved, never the caller:
//   - a person's Save (`saveEnvironment`, the PUT): `via: person`; with a `draft` (the Get ready run whose row the lines were started from) `via: session`;
//   - Rovara's own save of a clean repository (`auto-save.ts`): `via: auto_save`, never reachable over HTTP;
//   - putting an earlier revision back (`restore.ts`): a new revision, `via: person`.
//
// What a write does, in one transaction: the new revision (`when.absent`), the pointer moved from the revision the caller opened to the new one (`when.absent` for a first save, `when.eq(revision)` otherwise: a second save
// from the same revision loses with CHANGE_STALE, and the pointer never names a missing row), a check that the project is still active (an archived or removed project takes no save), the draft row marked as saved (so a
// draft is saved once), and the audit record (names the repository, revision and digest; never a line).
//
// Who set each line is Code's word: a line equal to one in the draft keeps the draft's source (the broker wrote it from the scan), else a line equal to one in the revision the save was made from keeps that one, every
// other line is `person`.
import {
  agentXError, canonicalJson, change, projectMetaKey, shellLineOf, when,
  type AgentXError, type AuditActor, type AuditSink, type DocumentKey, type DocumentStore, type JsonObject, type OrgId, type TransactItem,
} from "@agentx/contracts";
import { ENVIRONMENT_PROJECT_LIMITS, ENVIRONMENT_WORDS, PROJECT_SECRET_WORDS, EnvironmentSaveRequestSchema, type EnvironmentCheck, type EnvironmentLine, type EnvironmentRevision, type EnvironmentSaveRequest, type EnvironmentSaved, type EnvironmentSource } from "@preplabsai/rovara-code-api";
import { lineProblem, type LineProblem } from "@agentx/environment";
import { projectIncarnationSettlement, requireProjectIncarnation } from "../project-incarnation.js";
import { environmentCurrentKey, environmentDigest, environmentRevisionKey, readEnvironment, readEnvironmentPointer, readEnvironmentRevision, type EnvironmentRepository } from "./store.js";
import { sameCheckFields } from "./session-lines.js";
import { readDraft, sourcePool, takeSource, type Draft, type DraftCheck } from "./save-draft.js";
import { refuseSecretsOnBorrowedLines } from "./secret-lines.js";

/** The most bytes of one revision (its canonical JSON): a record this large is a mistake, and the row must fit the store. */
export const ENVIRONMENT_ROW_MAX_BYTES = 128 * 1024;

export interface SaveEnvironmentDeps { store: DocumentStore; now(): number; audit?: AuditSink | undefined }
export type EnvironmentWrite = { orgId: OrgId; project: string; repository: EnvironmentRepository; /** Every repository of the project that a worker clones as code (this one included): the project-wide limits count them all. */ repositories?: readonly EnvironmentRepository[] };
export type NoTests = { at: string; looked: string[] };
export type RevisionLines = { install: EnvironmentLine[]; checks: EnvironmentCheck[]; noAutomatedTests?: NoTests | undefined; /** A Get ready run proved exactly these lines on a clean copy. */ proved?: boolean | undefined; /** Tokens and values still waiting: saved anyway. */ pending?: Draft["pending"] | undefined };

/** How one revision is written: the revision the caller made it from, the lines (given the revision that is current), and who and through which door. */
export interface RevisionPlan {
  expected: number;
  lines(parent: EnvironmentRevision | undefined, savedAt: string): RevisionLines;
  via: "person" | "session" | "auto_save";
  savedBy: { kind: "person" | "agent"; id: string };
  actor: AuditActor;
  /** Added to the audit record's details beside the repository, revision and digest (names and numbers only). */
  details?: JsonObject | undefined;
  restoredFrom?: number | undefined;
  /** The draft row this revision saves: marked in the same transaction, once. */
  draft?: { key: DocumentKey } | undefined;
}

export const invalid = (message: string): AgentXError => agentXError("CONFIG_INVALID", message);
const stale = (): AgentXError => agentXError("CHANGE_STALE", ENVIRONMENT_WORDS.stale);

/** A person's Save of one repository: the PUT. */
export async function saveEnvironment(deps: SaveEnvironmentDeps, input: EnvironmentWrite & { by: string; body: unknown }): Promise<EnvironmentSaved> {
  const request = parseSaveRequest(input.body);
  const draft = request.draft === undefined ? undefined : await readDraft(deps.store, input.orgId, input.project, input.repository.name, request.draft.taskId);
  // A draft is saved from the revision its run was made against; a revision sent with it must be that one.
  if (draft !== undefined && request.expectedRevision !== undefined && request.expectedRevision !== draft.baseRevision) throw stale();
  const expected = draft?.baseRevision ?? request.expectedRevision;
  if (expected === undefined) throw invalid("expectedRevision: the revision you opened (0 when none is saved yet)");
  return writeRevision(deps, input, {
    expected, via: draft === undefined ? "person" : "session", savedBy: { kind: "person", id: input.by }, actor: { type: "person", id: input.by },
    ...(draft === undefined ? {} : { details: { via: "session", taskId: draft.taskId }, draft: { key: draft.key } }),
    lines: (parent, savedAt) => linesOf(request, parent, input.repository, draft, savedAt),
  });
}

/** Writes one revision of one repository through the plan's door. Every other door (auto-save, restore) calls this; nothing else writes `ENV#` rows. */
export async function writeRevision(deps: SaveEnvironmentDeps, input: EnvironmentWrite, plan: RevisionPlan): Promise<EnvironmentSaved> {
  const { orgId, project, repository } = input;
  const repo = repository.name;
  const { currentNumber, parent } = await currentOf(deps, orgId, project, repo, plan.expected);
  const savedAt = new Date(deps.now()).toISOString();
  const { install, checks, noAutomatedTests, proved, pending } = plan.lines(parent, savedAt);
  await refuseOverProjectLimits(deps, input, { install, checks }, parent);
  // SECRETS (M3): the one place every door passes: a line may name a project secret only if a person wrote it (secret-lines.ts).
  await refuseSecretsOnBorrowedLines(deps.store, input, plan.via, install, parent);

  const revision = currentNumber + 1;
  const body = { repo, repoUrl: repository.url, ...(repository.githubRepositoryId === undefined ? {} : { githubRepositoryId: repository.githubRepositoryId }), install, checks };
  const digest = environmentDigest(body);
  const row = {
    ...environmentRevisionKey(orgId, project, repo, revision), entityType: "ENV_REVISION", orgId, project, ...body, revision, parent: currentNumber, digest, savedAt,
    savedBy: plan.savedBy, via: plan.via, ...(noAutomatedTests === undefined || checks.length > 0 ? {} : { noAutomatedTests }), ...(plan.restoredFrom === undefined ? {} : { restoredFrom: plan.restoredFrom }), ...(proved === true ? { proved: true } : {}), ...(pending === undefined || pending.length === 0 ? {} : { pending }),
  };
  if (Buffer.byteLength(canonicalJson(row), "utf8") > ENVIRONMENT_ROW_MAX_BYTES) throw invalid("environment: this is too large to save");

  const active = await activeCondition(deps, orgId, project);
  const pointerItem = { ...environmentCurrentKey(orgId, project, repo), entityType: "ENV_CURRENT", orgId, project, repo, revision, digest, savedAt, savedBy: row.savedBy, via: plan.via };
  const items: TransactItem[] = [
    { kind: "put", item: row, condition: when.absent() },
    { kind: "put", item: pointerItem, condition: currentNumber === 0 ? when.absent() : when.eq("revision", currentNumber) },
    { kind: "check", key: projectMetaKey(orgId, project), condition: active },
    ...(plan.draft === undefined ? [] : [{ kind: "update" as const, key: plan.draft.key, ops: [change.set("savedAs", { revision, via: plan.via, at: savedAt })], condition: when.and(when.present(), when.notExists("savedAs")) }]),
    ...(deps.audit?.stage({
      eventId: `environment.saved:${project}:${repo}:${revision}`, companyId: orgId, at: savedAt, actor: plan.actor, action: "environment.saved",
      subject: { type: "project", id: project }, details: { repo, revision, digest, ...(plan.details ?? {}) },
    }) ?? []),
  ];
  const written = await deps.store.transact(items);
  // Lost to another save (or the draft was saved first), or the project stopped being active between the read and the commit: the second is not "stale".
  if (!written.applied) { await activeCondition(deps, orgId, project); throw stale(); }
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
  if (expected !== currentNumber) throw stale();
  const parent = pointer.kind === "ok" ? await readEnvironmentRevision(deps.store, orgId, project, repo, pointer.revision, pointer.digest) : undefined;
  return { currentNumber, parent };
}

/** The checks a request that left them out means: the draft's (the thing being saved) or, with no draft, the revision it was made from. */
const keptChecks = (draft: Draft | undefined, parent: EnvironmentRevision | undefined): NonNullable<EnvironmentSaveRequest["checks"]> =>
  ((draft?.checks ?? parent?.checks ?? []) as readonly DraftCheck[]).map((check) => ({ id: check.id, label: check.label, text: check.text, ...(check.kind === undefined ? {} : { kind: check.kind }), ...(check.reportPath === undefined ? {} : { reportPath: check.reportPath }),
    ...(check.coveragePath === undefined ? {} : { coveragePath: check.coveragePath }), ...(check.sarifPath === undefined ? {} : { sarifPath: check.sarifPath }), ...(check.selectArgs === undefined ? {} : { selectArgs: check.selectArgs }), ...(check.timeoutSeconds === undefined ? {} : { timeoutSeconds: check.timeoutSeconds }) }));

/** The request's lines with the source of each: a line equal to the draft's, else to the revision it was edited from, keeps that line's source; every other line is the person's. */
function linesOf(request: EnvironmentSaveRequest, parent: EnvironmentRevision | undefined, repository: EnvironmentRepository, draft: Draft | undefined, savedAt: string): RevisionLines {
  const unused = [draft?.install, parent?.install].map((pool) => sourcePool<{ text: string; source?: unknown }>(pool));
  const install = request.install.map((line, index): EnvironmentLine => {
    const source = takeSource(unused, (candidate) => candidate.text === line.text);
    refuseLine(line.text, repository, source, `install.${index}.text`);
    // SECRETS: a secret goes only to a line a person wrote (text typed or kept as typed): Code's word on the source, never the caller's.
    if (line.secrets !== undefined && source.kind !== "person") throw invalid(`install.${index}.secrets: ${PROJECT_SECRET_WORDS.lineNotYours}`);
    return { text: line.text, source, ...(line.secrets === undefined ? {} : { secrets: [...line.secrets] }) };
  });
  const unusedChecks = [draft?.checks, parent?.checks].map((pool) => sourcePool<{ id: string; text: string; source?: unknown }>(pool));
  const ids = new Set<string>();
  const checks = (request.checks ?? keptChecks(draft, parent)).map((check, index): EnvironmentCheck => {
    if (ids.has(check.id)) throw invalid(`checks.${index}.id: this id is used twice`);
    ids.add(check.id);
    const source = takeSource(unusedChecks, (candidate) => candidate.id === check.id && candidate.text === check.text);
    refuseSelection(check, refuseLine(check.text, repository, source, `checks.${index}.text`), index);
    // A baseline is a measurement of the check as it stands: an unchanged check keeps it, an edited one starts unmeasured.
    const measured = parent?.checks.find((old) => old.id === check.id && old.text === check.text)?.baseline;
    return { ...check, source, ...(measured === undefined ? {} : { baseline: measured }) };
  });
  // "No automated tests" left out means the draft's (or the revision's) own claim, kept as it was said; one sent is dated now.
  const claim = request.noAutomatedTests !== undefined ? { at: savedAt, looked: request.noAutomatedTests.looked } : draft !== undefined ? draft.noAutomatedTests : parent?.noAutomatedTests;
  return { install, checks, noAutomatedTests: claim === undefined ? undefined : { at: claim.at, looked: [...claim.looked] }, proved: draft?.proved === true && draft.pending.length === 0 && sameTexts(draft.install, install) && sameChecks(draft.checks, checks), pending: draft?.pending };
}

/** The same lines in the same order (what a run proved is exactly its own lines: an edited line was not). */
const sameTexts = (a: ReadonlyArray<{ text: string }>, b: ReadonlyArray<{ text: string }>): boolean => a.length === b.length && a.every((line, index) => line.text === b[index]!.text);

/** The same checks: the same text AND the same fields, limit included (a check whose kind, report path, test selection or time limit a person changed was not what the run proved). */
const sameChecks = (draft: readonly DraftCheck[], now: readonly EnvironmentCheck[]): boolean =>
  draft.length === now.length && draft.every((check, index) => check.text === now[index]!.text && sameCheckFields(check, now[index]!) && (check.timeoutSeconds ?? null) === (now[index]!.timeoutSeconds ?? null));

export function refuseSelection(check: Pick<NonNullable<EnvironmentSaveRequest["checks"]>[number], "selectArgs" | "kind">, command: ReturnType<typeof refuseLine>, index: number): void {
  if (check.selectArgs === undefined) return;
  if (shellLineOf(command) !== undefined) throw invalid(`checks.${index}.selectArgs: a check written as a shell line cannot select tests`);
  if (check.kind !== "test") throw invalid(`checks.${index}.selectArgs: only a test check selects tests`);
  if (check.selectArgs.filter((arg) => arg === "{tests}").length !== 1) throw invalid(`checks.${index}.selectArgs: {tests} must appear exactly once`);
}

/** The worker and the workflow take a bounded number of setup steps and checks for the WHOLE project: a save that would take the project over (and adds to this repository's own share) is refused with the field named. */
async function refuseOverProjectLimits(
  deps: SaveEnvironmentDeps, input: EnvironmentWrite, lines: { install: readonly unknown[]; checks: readonly unknown[] }, parent: EnvironmentRevision | undefined,
): Promise<void> {
  const others = await Promise.all((input.repositories ?? []).filter((candidate) => candidate.name !== input.repository.name).map((candidate) => readEnvironment(deps.store, input.orgId, input.project, candidate)));
  const sum = (count: (read: (typeof others)[number]) => number): number => others.reduce((total, read) => total + count(read), 0);
  const over = (others_: number, own: number, before: number | undefined, limit: number): boolean => others_ + own > limit && own > (before ?? 0);
  if (over(sum((read) => read.revision?.install.length ?? 0), lines.install.length, parent?.install.length, ENVIRONMENT_PROJECT_LIMITS.install)) throw invalid(ENVIRONMENT_WORDS.tooLarge("install lines"));
  if (over(sum((read) => read.revision?.checks.length ?? 0), lines.checks.length, parent?.checks.length, ENVIRONMENT_PROJECT_LIMITS.checks)) throw invalid(ENVIRONMENT_WORDS.tooLarge("checks"));
}

/**
 * A line must read as one command, name no environment variable the system owns or that looks like a secret, and, unless a person typed it, must not fetch code and run it or hold a secret. The messages name the
 * field, never the line's text. Returns the command the line becomes.
 */
export function refuseLine(text: string, repository: EnvironmentRepository, source: EnvironmentSource, field: string) {
  const result = lineProblem(text, repository.path, source.kind === "person");
  if ("command" in result) return result.command;
  throw invalid(`${field}: ${LINE_WORDS[result.problem]}`);
}
const LINE_WORDS: Record<LineProblem, string> = {
  too_long: "too long", not_plain: "this is not one plain command line", env: "it sets an environment variable the system owns or that looks like a secret",
  secret: "it holds a secret", remote_code: "it downloads and runs code",
};
