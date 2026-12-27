// Owner DEC 254zzz94 (and 254zzz104): the in-Rovara Merge button for a finished core task's pull requests on the hosted install, served AS the signed-in person:
//
//   GET  /v1/app/tasks/{taskId}/merge   { mayMerge, ready, message?, reason?, risk?, heads?, pullRequests }: whether this person may press Merge, and whether it would merge now (the merge core's view, from what
//                                        tracking last read), with the heads and the risk level a press would merge at
//   POST /v1/app/tasks/{taskId}/merge   { requestId, expectedHeads, risk }: merges the task's pull requests through the merge core; what the person was shown (heads, risk, both required) must still be what merges
//   PR-SYNC-2: the GET also carries `branch: [{ repositoryId, number, kind, text, updateNow }]` (the one status line of each open pull request and whether "Update now" is offered), and
//   POST /v1/app/tasks/{taskId}/merge/update   { expectedHeads }: "Update now" (same WHERE and WHO as a press): asks Rovara to bring the branch up to date at once, at any autonomy
//   G1204-168: the GET also carries `draft: [{ repositoryId, number, headSha, code, words, canMarkReady, whyNot? }]` (optional; an older client ignores it): why each open draft pull request is still a draft, in plain words,
//   and whether "Mark ready for review" is offered, and
//   POST /v1/app/tasks/{taskId}/merge/ready    { expectedHeads }: "Mark ready for review" (same WHERE and WHO as a press): takes the named draft pull requests out of draft, at any autonomy. It NEVER merges.
//   G1205-242: when the merge waits for another approver, the GET also carries the optional `approvers: [{ name, role }]` (the display names of the company's owners, admins and the project's administrators who can approve, the
//   task's requester left out; only for the task's requester, who needs to know whom to ask, a person who may see the company's member list, or the project's administrator: never an email or an id); additive, an older client ignores it.
//   SOLO-OWNER-MERGE (owner 2026-12-05): when the company's only person is its owner, the second approval Rovara's own rule asks for is waived (`core/merge/solo-owner.ts`); the GET then also carries the optional
//   `approval: "sole_owner"` and `approvalNote` (Code's sentence), and the press writes the audit fact `task.merge_approval_waived` with its claim, the task's Activity line, and `approvalWaived` on its `task.merge_result`. GitHub's own rules are never waived.
//
// What this file decides, and nothing else (every merge rule is the merge core's, core/merge/merge.ts `pressMergeAsPerson`, which runs every gate of the merge, with no approver proof):
//   - WHERE: a press comes only from the Rovara website's own sign-in client (`webApp`, set by the broker's sign-in from the client's registration, never from a request; DEC 254zzz91). The CLI's token or an
//     AI tool's is refused with ON_THE_WEBSITE_MESSAGE before anything is read. A script token never reaches these paths (the dev routes refuse it first). Reading readiness is allowed anywhere.
//   - WHO (replaces the approver proof, DEC 254zzz104): the task's owner or a People co-owner (the flow's own `canAct`, as every owner move), a live owner or admin of the task's company (membership's role,
//     read for this request; kept by the owner), or an administrator (maintainer) of the task's project (the broker's project grant, read through the root's grant reader). Someone who may read the task but is
//     none of these gets fixed words; anyone else, another company's task and a task that does not exist all read "no such task", before anything else is read about the task.
//   - ONE MERGE AT A TIME, ONE ANSWER PER REQUEST: a press takes the task's merge lock (a conditional write in the company's own partition, held long enough for the longest merge) and writes its result under
//     its request id; the same request id answers the stored result again without asking GitHub, and a request id another person used is refused. The core also claims each pull request on its tracking item.
//   - AUDIT: `task.merge_pressed` is recorded BEFORE the merge core runs (no record, no merge), and `task.merge_result` after; each attempt has its own event id. The core stages `pull_request.merge_requested` with
//     each claim. After a merge the task's tracking row is made due now, so the next sweep records the merge in the workflow.
//   - Refusals are the merge core's fixed words or this file's; nothing a caller sent and no token is echoed. The core's "didn't merge" words may carry GitHub's own reason, cleaned and cut by the
//     GitHub client (`githubReasonOf`), shown only to someone who may merge this task.
import type { CodeAuditAction } from "@preplabsai/rovara-code-api";
import { orIfNotMembershipFailure } from "../core/membership-read.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MERGE_FAILED_REASON_MAX, mergePendingWordsOf, tickBasisOf, uncheckedCount, type MergeProofStanding } from "@agentx/contracts";
import { routeNotServed, errorBody,
  AgentXError, MERGE_NOT_READY_MESSAGES as M, ON_THE_WEBSITE_MESSAGE, agentXError, companyScoped, notAllowedWords, when,
  type AuditEvent, type AuditSink, type DocumentKey, type OrgId, type OrgRole, type Principal,
} from "@agentx/contracts";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import { readTask } from "../core/task-flow/reads.js";
import { repairWrongRelease } from "../core/task-flow/wrong-release-repair.js";
import { decideTaskRead } from "../core/task-flow/read-rule.js";
import { taskNotFound } from "../core/task-flow/access.js";
import { SCOPE_HELD, mergeStateOf, pressMergeAsPerson, requiredPullRequests, type MergeDependencies, type ReadinessCode } from "../core/merge/merge.js";
import { readMergeTracking, recoveryRowKey } from "../core/merge/store.js";
import { branchStatusOf, type BranchStatus } from "../core/branch-sync/branch-status.js";
import { noteOf, readBranchNotes } from "../core/branch-sync/branch-note.js";
import { askForSync } from "../core/branch-sync/human-activity.js";
import { goAheadOnBranchSync } from "../core/task-flow/retry.js";
import { scopeHoldOf } from "../core/build-step/scope-question.js";
import { draftStateOf } from "../core/merge/draft-reason.js";
import { markReadyAsPerson } from "../core/merge/mark-ready.js";
import { SOLO_OWNER_WORDS, waiverFact, type SOLO_OWNER_BASIS } from "../core/merge/solo-owner.js";
import { mergeTaskOf, wakeMergeTrackingForPerson } from "../services/merge-tracking.js";
import { grantMay, roleMay } from "../developer/role-may.js";

/** `/v1/app/tasks/<uuid>/merge`. */
const HOSTED_MERGE_PATH = /^\/v1\/app\/tasks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/merge$/u;

/** PR-SYNC-2: `/v1/app/tasks/<uuid>/merge/update`, the "Update now" press. */
const HOSTED_UPDATE_PATH = /^\/v1\/app\/tasks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/merge\/update$/u;

/** G1204-168: `/v1/app/tasks/<uuid>/merge/ready`, the "Mark ready for review" press. */
const HOSTED_READY_PATH = /^\/v1\/app\/tasks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/merge\/ready$/u;

/** Whether this method and path is the hosted Merge button's (or the "Update now" or "Mark ready for review" press beside it). */
export function isHostedMergePath(path: string, method: string): boolean {
  return (HOSTED_MERGE_PATH.test(path) && (method === "GET" || method === "POST")) || ((HOSTED_UPDATE_PATH.test(path) || HOSTED_READY_PATH.test(path)) && method === "POST");
}

/** The audit actions this route writes. */
export const MERGE_PRESSED_AUDIT = "task.merge_pressed";
export const MERGE_RESULT_AUDIT = "task.merge_result";
/**
 * G1205-249: what `task.merge_result` says of the pull requests that merged, in facts the event log carries (`events/legacy-event.ts` keeps plain values only and used to drop a list of objects under `merged`, logging `audit.detail_dropped`):
 * `merged` is true, and `pullRequests` lists them as `<repository id>#<number>` text. Repository ids and numbers only; nothing secret.
 */
export const mergedFacts = (merged: ReadonlyArray<{ repositoryId: string; number: number }>): { merged: true; pullRequests: string[] } => ({ merged: true, pullRequests: merged.map((entry) => `${entry.repositoryId}#${String(entry.number)}`) });
/** PR-SYNC-2: a person pressed "Update now" on a pull request's status line. */
export const MERGE_UPDATE_PRESSED_AUDIT = "task.merge_update_pressed";
/** G1204-168: a person pressed "Mark ready for review" on a draft pull request. */
export const MARK_READY_PRESSED_AUDIT = "task.mark_ready_pressed";
/** The most pull requests one press merges (the workflow's own limit). */
const MAX_PULL_REQUESTS = 32;
/** How long a press holds the task's merge lock before another press may take it (a press that died mid-way): every pull request's merge (15 s each at most) plus the reads around them, with room to spare. */
export const MERGE_LOCK_MS = 15 * 60_000;

/** The fixed words of this route. */
export const HOSTED_MERGE_WORDS = {
  notAllowed: notAllowedWords("task.merge"),
  notSetUp: "Merging from Rovara is not set up on this install yet; merge the pull request on GitHub.",
  body: "send a requestId (a UUID), the heads and the risk level you were shown, and nothing else",
  inProgress: "A merge of this task is already being made. Reload the page in a moment.",
  requestReused: "That request was already used by someone else. Reload the page and press Merge again.",
  unavailable: "Rovara couldn't reach GitHub just now, so nothing was merged. Try again in a minute.",
  notRecorded: "Rovara couldn't record the merge just now, so nothing was merged. Try again in a minute.",
  /** PR-SYNC-2: the "Update now" press names heads that are no longer the pull requests' heads. */
  updateMoved: "This pull request changed since you looked. Reload the page and try again.",
  /** PR-SYNC-2: no line offering Update now stands for the pull requests the press named. */
  nothingToUpdate: "Rovara has nothing to update on this pull request right now.",
  /** PR-SYNC-2: the ask could not be stored, so nothing was asked and nothing is said to have been. */
  updateNotRecorded: "Rovara couldn't record that, so nothing was asked. Try again in a minute.",
  updateBody: "send the heads you were shown (expectedHeads), and nothing else",
  /** G1204-168: the "Mark ready for review" press has no draft to mark (it is already ready, or nothing offers it). */
  nothingToMarkReady: "Rovara has no draft pull request to mark ready here.",
  readyBody: "send the heads you were shown (expectedHeads), and nothing else",
  /** The core ended in a way that does not say what GitHub did (a lost answer, a fault): neutral words, and tracking reads GitHub again. */
  outcomeUnknown: "We couldn't confirm the result yet; checking GitHub. Reload this page in a moment.",
} as const;

/** What the deployment wires for one company (the hosted root). Absent: both paths say merging from Rovara is not set up. */
export interface HostedMergeWiring {
  /**
   * The person's grant on a project IN THIS COMPANY, through the root's company-layout grant reader (DEC 254zzz98: grants follow the named company; never raw keys here). `companyId` is the membership's company,
   * already checked against the task's. `administrator` is a project admin (maintainer). A read that throws is "no grant".
   */
  projectGrantRole(personId: string, project: string, companyId: OrgId): Promise<"developer" | "administrator" | undefined>;
  /** The merge core's dependencies for this company (every gate's seam; `requirePassingCi` on), with this request's audit sink. Throws when the install cannot build them (the route then says not set up). */
  merge(audit: AuditSink): MergeDependencies;
  /** Makes the task's tracking row due now (`wakeMergeTracking`), after a merge. Best effort. */
  afterMerge(taskId: string): Promise<void>;
  /** PR-SYNC-1: a person opened the task page (the readiness read): a touch that ends the 3-day idle pause of its pull requests. Best effort; absent: nothing is recorded. */
  touch?(taskId: string): Promise<void>;
  /**
   * G1205-242: the people of THIS company whose role lets them approve a merge of a task of this project (company owners and admins, and the project's administrators), live members only, with the name the company knows
   * each by. Read when a merge waits for another approver. A read that throws or is absent: the answer carries no `approvers`.
   */
  approvers?(project: string): Promise<ReadonlyArray<{ personId: string; name: string; role: string }>>;
}

export interface HostedMergeInput {
  request: BrokerRequest;
  path: string;
  principal: Principal;
  /** The caller's company and live role, from membership (the dev routes' `companyOf`), never a request. */
  companyId: OrgId;
  role: OrgRole;
  flow: TaskFlowDeps;
  wiring: HostedMergeWiring | undefined;
  audit: AuditSink;
  now: () => number;
  /** Owner DEC 254zzz91: the caller is the Rovara website's own client (set by the broker's sign-in, never from a request). */
  webApp?: boolean | undefined;
  log?: (entry: Record<string, unknown>) => void;
}

const HeadSchema = z.object({ repositoryId: z.string().min(1).max(200), number: z.number().int().positive(), headSha: z.string().regex(/^[a-f0-9]{40}$/u) }).strict();
/** DEC 254zzz104: a press names what the person was shown (the heads and the risk level the readiness read gave); without them nothing is merged. */
const MergeBodySchema = z.object({
  requestId: z.string().uuid(), expectedHeads: z.array(HeadSchema).min(1).max(MAX_PULL_REQUESTS), risk: z.enum(["low", "medium", "high"]),
  /** The count of requirements that "Couldn't check" the person saw and accepts (required while the proof has any). */
  acceptUnchecked: z.number().int().min(0).max(100_000).optional(),
  /** Why it is OK to merge with a failed requirement (required, at least `MERGE_FAILED_REASON_MIN` characters, while the proof has one that failed). */
  failedReason: z.string().max(MERGE_FAILED_REASON_MAX).optional(),
  /** What the tick was for (`tickBasisOf`, the `tickBasis` the readiness answer and the task view gave): sent beside the count by a client that knows it. Absent: the count alone (an older client). */
  acceptedBasis: z.string().min(1).max(64).optional(),
}).strict();

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const wordsOf = (error: AgentXError): string => error.message.slice(error.code.length + 2);
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", HOSTED_MERGE_WORDS.body); }
}

export type Basis = "task-owner" | "company-admin" | "project-admin";

/**
 * Who the caller is to the task: `may` (with the basis), or a reader who may not merge (`may` undefined); anyone else reads "no such task". The task must be of the caller's OWN company (membership's), checked
 * before any rule is asked. Each live read that throws counts as "no".
 */
async function standingOf(input: HostedMergeInput, wiring: HostedMergeWiring, taskId: string): Promise<{ task: TaskRecord; may: Basis | undefined }> {
  const { flow, companyId, principal } = input;
  if (principal.companyId !== companyId || flow.companyId !== companyId) throw taskNotFound();
  const read = await readTask(flow, taskId);
  if (read === undefined || read.companyId !== companyId) throw taskNotFound();
  // A task a failed preparation made again once marked ended by mistake (OP-FIX 1227) is put back before the merge reads it.
  const task = await repairWrongRelease(flow, read);
  if (await flow.access.canAct(principal, task).catch(() => false)) return { task, may: "task-owner" };
  if (roleMay(input.role, "task.merge")) return { task, may: "company-admin" };
  const grant = await wiring.projectGrantRole(principal.personId, task.project, companyId).catch(orIfNotMembershipFailure(undefined));
  if (grantMay(undefined, "task.merge", { name: task.project, role: grant })) return { task, may: "project-admin" };
  // Not one of them: a reader of the task is told so; anyone else reads exactly as for a missing task.
  await decideTaskRead(flow, { caller: { principal }, task, read: "merge" });
  return { task, may: undefined };
}

/** The task's required pull requests not merged in Rovara's record, as the answers list them. */
function openPullRequestsOf(task: TaskRecord): Array<{ repositoryId: string; number: number; url: string }> {
  if (task.workflow === undefined) return [];
  return requiredPullRequests(task.workflow).filter((entry) => entry.state !== "MERGED").slice(0, MAX_PULL_REQUESTS).map((entry) => ({ repositoryId: entry.repositoryId, number: entry.number, url: entry.url }));
}

function depsOf(wiring: HostedMergeWiring, audit: AuditSink): MergeDependencies {
  try { return wiring.merge(audit); } catch { throw agentXError("NOT_FOUND", HOSTED_MERGE_WORDS.notSetUp); }
}

/** The merge core's view for this person, from what tracking last read (nothing is read from GitHub here), with the scope hold the press also checks. */
type Readiness = { ready: boolean; message?: string; reason?: ReadinessCode; approval?: typeof SOLO_OWNER_BASIS; approvalNote?: string; risk?: "low" | "medium" | "high"; heads?: Array<{ repositoryId: string; number: number; headSha: string }>; /** ONE-PLAN 1210 merge rules: how many requirements read "Couldn't check", "Not proven" and "Failed" now (additive; absent where the install reads no proof). */ proof?: MergeProofStanding; /** OP-TICK 1225: what the tick is for (`tickBasisOf`), present only while the proof asks a tick: a client sends it back as `acceptedBasis` beside the count. */ tickBasis?: string };
async function readinessView(input: HostedMergeInput, deps: MergeDependencies, record: TaskRecord): Promise<Readiness> {
  const task = mergeTaskOf(record, input.companyId);
  if (task === undefined || task.workflow === undefined) return { ready: false, message: M.changing };
  if (task.closedAt !== undefined || task.releasedAt !== undefined) return { ready: false, message: M.taskClosed };
  if (await scopeHoldOf({ store: deps.store }, task)) return { ready: false, message: SCOPE_HELD };
  const items = await readMergeTracking(deps.store, task.taskId, input.companyId);
  const state = await mergeStateOf(deps, task, items, input.principal.personId);
  if (state === undefined) return { ready: false, message: M.notTrackedYet };
  const { view, approvalWaived } = state;
  // What a press would merge at: the heads tracking holds for the pull requests not merged yet, and the risk level. The page sends them back with the press.
  const heads = items.filter((item) => item.state !== "merged").slice(0, MAX_PULL_REQUESTS).map((item) => ({ repositoryId: item.repositoryId, number: item.number, headSha: item.headSha }));
  const shown = { ...(view.risk === undefined ? {} : { risk: view.risk.level }), heads };
  // `reason` (optional; an older client ignores it): the one refusal a missing Checks permission explains, so the page shows that help only there.
  // `approval` and `approvalNote` (optional; an older client ignores them): the pull request is ready only because the company's one person, its owner, needs no second approval (additive, no version bump: this row carries no schema).
  // The proof's standing is read fresh, here and at the press; a read that fails leaves it out of the answer, and the press then refuses (fail closed).
  const proof = view.ready ? await deps.proofStanding?.(task).catch(() => undefined) : undefined;
  return readinessAnswerOf({ view, code: state.code, approvalWaived, shown, proof });
}

/**
 * The answer: ready (with the proof's standing), or not ready with the core's words. Owner 2026-12-13 (the merge gate): while a test review is still being asked the merge is not ready, in the words the press itself refuses with (the door and the page read
 * this; the core refuses the press on every route whatever they read).
 */
function readinessAnswerOf(input: { view: { ready: boolean; message?: string | undefined }; code: ReadinessCode | undefined; approvalWaived: typeof SOLO_OWNER_BASIS | undefined; shown: Pick<Readiness, "risk" | "heads">; proof: MergeProofStanding | undefined }): Readiness {
  const { view, code, approvalWaived, shown, proof } = input;
  if ((proof?.reviewPending ?? 0) > 0) return { ready: false, message: mergePendingWordsOf(proof!), ...shown };
  return view.ready ? { ready: true, ...approvalOf(approvalWaived), ...shown, ...(proof === undefined ? {} : { proof }), ...(proof === undefined || uncheckedCount(proof) === 0 ? {} : { tickBasis: tickBasisOf(proof) }) } : { ready: false, ...(view.message === undefined ? {} : { message: view.message }), ...(code === undefined ? {} : { reason: code }), ...shown };
}

/** `approval` and `approvalNote` of a ready answer: only when the second approval was waived. */
const approvalOf = (approvalWaived: typeof SOLO_OWNER_BASIS | undefined): Pick<Readiness, "approval" | "approvalNote"> => (approvalWaived === undefined ? {} : { approval: approvalWaived, approvalNote: SOLO_OWNER_WORDS.note });

/** Whether a refusal is the core's half merge (some pull request merged, another did not). */
const HALF_MERGED = M.halfMerged("\u0000", "\u0001", "\u0002").split("\u0000")[1]!.split("\u0001")[0]!;
const halfMerged = (error: AgentXError): boolean => error.code === "MERGE_NOT_READY" && wordsOf(error).includes(HALF_MERGED);

const lockKey = (companyId: OrgId, taskId: string): DocumentKey => ({ pk: companyScoped(companyId, "HOSTED_MERGE"), sk: `${taskId}#LOCK` });
const resultKey = (companyId: OrgId, taskId: string, requestId: string): DocumentKey => ({ pk: companyScoped(companyId, "HOSTED_MERGE"), sk: `${taskId}#REQUEST#${requestId}` });

const DoneSchema = z.object({ personId: z.string(), status: z.literal("MERGED"), pullRequests: z.array(z.object({ repositoryId: z.string(), number: z.number().int() }).strict()).max(MAX_PULL_REQUESTS) });

async function press(input: HostedMergeInput, wiring: HostedMergeWiring, taskId: string, basis: Basis, body: unknown = bodyOf(input.request)): Promise<BrokerResponse> {
  const parsed = MergeBodySchema.safeParse(body);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", HOSTED_MERGE_WORDS.body);
  const { requestId, expectedHeads, risk, acceptUnchecked, failedReason, acceptedBasis } = parsed.data;
  const { companyId, principal, flow } = input;
  const personId = principal.personId;
  // The same request again: the stored answer, without asking GitHub. Another person's request id: refused.
  const stored = await flow.store.get(resultKey(companyId, taskId, requestId));
  if (stored !== undefined) {
    const done = DoneSchema.safeParse(stored);
    if (!done.success || done.data.personId !== personId) throw agentXError("IDEMPOTENCY_CONFLICT", HOSTED_MERGE_WORDS.requestReused);
    return json(200, { status: "MERGED", pullRequests: done.data.pullRequests });
  }
  const deps = depsOf(wiring, input.audit);
  const now = input.now();
  const lock = await flow.store.put({
    item: { ...lockKey(companyId, taskId), entityType: "HOSTED_MERGE_LOCK", companyId, taskId, requestId, personId, until: now + MERGE_LOCK_MS },
    condition: when.or(when.absent(), when.lt("until", now)),
  });
  if (!lock.applied) throw agentXError("MERGE_NOT_READY", HOSTED_MERGE_WORDS.inProgress);
  const release = async (): Promise<void> => { await flow.store.delete({ key: lockKey(companyId, taskId), condition: when.eq("requestId", requestId) }).catch(() => undefined); };
  // Each attempt has its own event id (a refused press may be sent again with the same request id).
  const attempt = randomUUID();
  const event = (action: CodeAuditAction, details: Record<string, string | number | boolean | null | string[] | Array<Record<string, string | number>>>): AuditEvent => ({
    eventId: `${action}:${companyId}:${taskId}:${requestId}:${attempt}`, companyId, at: new Date(input.now()).toISOString(),
    actor: { type: "person", id: personId }, action, subject: { type: "task", id: taskId }, details: { basis, requestId, ...details },
  });
  try {
    await input.audit.record(event(MERGE_PRESSED_AUDIT, {}));
  } catch {
    await release();
    throw agentXError("RUNTIME_UNAVAILABLE", HOSTED_MERGE_WORDS.notRecorded);
  }
  let merged: Array<{ repositoryId: string; number: number }>;
  let waived: typeof SOLO_OWNER_BASIS | undefined;
  try {
    // The task is read again inside the core, after the lock: every gate runs on the task as it is now.
    const pressed = await pressMergeAsPerson(deps, { taskId, requestId, presserPersonId: personId, presser: principal, expectedHeads, risk, acceptUnchecked, failedReason, acceptBasis: acceptedBasis });
    merged = pressed.pullRequests;
    waived = pressed.approvalWaived;
  } catch (error) {
    await input.audit.record(event(MERGE_RESULT_AUDIT, { outcome: error instanceof AgentXError ? error.code : "failed" })).catch(() => input.log?.({ event: "hosted_merge.audit_result_failed", companyId, taskId }));
    await release();
    // An end that does not say what GitHub did (anything but the core's own refusal: a lost answer, a fault, a host that could not be read) may have merged: neutral words, and tracking reads GitHub again.
    const unknown = !(error instanceof AgentXError) || error.code === "RUNTIME_UNAVAILABLE";
    // After a half merge (some pull request merged), or an unknown end, tracking finds out what GitHub holds now; a plain refusal changed nothing, so nothing is woken.
    if (unknown || halfMerged(error)) await wiring.afterMerge(taskId).catch(() => undefined);
    if (unknown) {
      input.log?.({ event: "hosted_merge.outcome_unknown", error: error instanceof AgentXError ? error.code : error instanceof Error ? error.name : "unknown" });
      throw agentXError("RUNTIME_UNAVAILABLE", HOSTED_MERGE_WORDS.outcomeUnknown);
    }
    throw (error).code === "NOT_FOUND" ? taskNotFound() : error;
  }
  await input.audit.record(event(MERGE_RESULT_AUDIT, { outcome: "merged", ...mergedFacts(merged), ...waiverFact(waived !== undefined) })).catch(() => input.log?.({ event: "hosted_merge.audit_result_failed", companyId, taskId }));
  await wiring.afterMerge(taskId).catch(() => undefined);
  // The answer is kept under the request id (once), and the lock is given back in the same write.
  await flow.store.transact([
    { kind: "put", item: { ...resultKey(companyId, taskId, requestId), entityType: "HOSTED_MERGE_RESULT", companyId, taskId, personId, status: "MERGED", pullRequests: merged, at: new Date(input.now()).toISOString() }, condition: when.absent() },
    { kind: "delete", key: lockKey(companyId, taskId), condition: when.eq("requestId", requestId) },
  ]).catch(async () => { input.log?.({ event: "hosted_merge.result_not_kept", companyId, taskId }); await release(); });
  return json(200, { status: "MERGED", pullRequests: merged });
}

/** PR-SYNC-2: the one status line of each open pull request of the task (branch-status.ts), from what tracking last read and the notes beside it. Nothing is read from GitHub. A read that fails says nothing. */
async function branchStatusesOf(input: HostedMergeInput, task: TaskRecord): Promise<Array<{ repositoryId: string; number: number; headSha: string; status: BranchStatus }>> {
  try {
    const items = await readMergeTracking(input.flow.store, task.taskId, input.companyId);
    const notes = await readBranchNotes(input.flow.store, task.taskId);
    // A task-wide stop names no pull request: a pull request is "alone" when no other open one needs an update.
    const needing = items.filter((item) => item.state === "open" && (item.branch === "behind" || item.branch === "conflicted")).length;
    return items.slice(0, MAX_PULL_REQUESTS).flatMap((item) => {
      const status = branchStatusOf({ item, workflow: task.workflow, note: noteOf(notes, item.repositoryId, item.number, item.headSha), alone: needing <= 1 });
      return status === undefined ? [] : [{ repositoryId: item.repositoryId, number: item.number, headSha: item.headSha, status }];
    });
  } catch {
    return [];
  }
}

/** What the readiness answer says of each pull request's branch: the line, the head it was read for (the page sends it back with the press), and whether "Update now" is offered (only to someone who may merge, and only while the task itself allows an update). */
const branchLinesOf = (found: Awaited<ReturnType<typeof branchStatusesOf>>, mayPress: boolean): Array<{ repositoryId: string; number: number; headSha: string; kind: string; text: string; updateNow: boolean }> =>
  found.map(({ repositoryId, number, headSha, status }) => ({ repositoryId, number, headSha, kind: status.kind, text: status.text, updateNow: mayPress && status.updateNow }));

/**
 * PR-SYNC-2: the gates the Merge press applies to the TASK, applied to "Update now" too (the words are the readiness view's): a closed or released task, and a task held on an open scope question, are not updated by Rovara.
 * Undefined when the task allows it.
 */
async function updateGateOf(input: HostedMergeInput, deps: MergeDependencies, record: TaskRecord): Promise<string | undefined> {
  const task = mergeTaskOf(record, input.companyId);
  if (task === undefined || task.workflow === undefined) return M.changing;
  if (task.closedAt !== undefined || task.releasedAt !== undefined) return M.taskClosed;
  return (await scopeHoldOf({ store: deps.store }, task)) ? SCOPE_HELD : undefined;
}

/** Whether a person asked for an update of this task less than a minute ago (a second press, or two at once, is the same ask). */
const REPLAY_WINDOW_MS = 60_000;
async function recentlyAsked(store: Pick<TaskFlowDeps["store"], "get">, taskId: string, now: number): Promise<boolean> {
  try {
    const asked = (await store.get(recoveryRowKey(taskId)))?.["syncAskedAt"];
    return typeof asked === "number" && now - asked >= 0 && now - asked < REPLAY_WINDOW_MS;
  } catch {
    return false;
  }
}

const UpdateBodySchema = z.object({ expectedHeads: z.array(HeadSchema).min(1).max(MAX_PULL_REQUESTS) }).strict();

/**
 * PR-SYNC-2: "Update now". A person (who may merge this task, on the website's own client) asks Rovara to bring the branch up to date at once, whatever the autonomy and whatever automatic wait or pause holds it. It names the heads it
 * was shown; a head that moved refuses it. Only a line that offers it counts. There is NO second way to update: a task blocked at the merge wait because Rovara asked first (or gave up) is let go on by the Retry of that block
 * (`goAheadOnBranchSync`); any other task records the ask on its tracking row (`askForSync`, the same ask the Merge press makes) and the tracking pass is woken, so the existing deciders do the update with every rule they have
 * (the head Rovara recorded, a person's push wins, the day backstop, a base whose required checks fail). The ask is audited before anything is changed.
 */
async function pressUpdate(input: HostedMergeInput, wiring: HostedMergeWiring, task: TaskRecord, basis: Basis): Promise<BrokerResponse> {
  const parsed = UpdateBodySchema.safeParse(bodyOf(input.request));
  if (!parsed.success) throw agentXError("CONFIG_INVALID", HOSTED_MERGE_WORDS.updateBody);
  const gate = await updateGateOf(input, depsOf(wiring, input.audit), task).catch((error: unknown) => (error instanceof AgentXError ? error.message.slice(error.code.length + 2) : HOSTED_MERGE_WORDS.unavailable));
  if (gate !== undefined) throw agentXError("MERGE_NOT_READY", gate);
  const found = await branchStatusesOf(input, task);
  const named = parsed.data.expectedHeads.map((head) => found.find((entry) => entry.repositoryId === head.repositoryId && entry.number === head.number && entry.headSha === head.headSha));
  if (named.some((entry) => entry === undefined)) throw agentXError("MERGE_NOT_READY", HOSTED_MERGE_WORDS.updateMoved);
  if (!named.some((entry) => entry?.status.updateNow === true)) throw agentXError("MERGE_NOT_READY", HOSTED_MERGE_WORDS.nothingToUpdate);
  const { companyId, principal, flow } = input;
  const now = input.now();
  // Only a line about a blocked task's own pull request starts the Retry of that block (a conflict the person is asked about, a merge that gave up); a line for any other pull request is only ever the plain ask.
  const pullRequests = named.map((entry) => ({ repositoryId: entry!.repositoryId, number: entry!.number }));
  const goesAhead = named.some((entry) => entry?.status.kind === "conflict_go_ahead" || entry?.status.kind === "gave_up");
  // The same ask again within a minute is the same ask: nothing more is recorded or audited.
  if (!goesAhead && (await recentlyAsked(flow.store, task.taskId, now))) return json(200, { status: "UPDATE_REQUESTED", pullRequests });
  try {
    await input.audit.record({
      eventId: `${MERGE_UPDATE_PRESSED_AUDIT}:${companyId}:${task.taskId}:${randomUUID()}`, companyId, at: new Date(now).toISOString(),
      actor: { type: "person", id: principal.personId }, action: MERGE_UPDATE_PRESSED_AUDIT, subject: { type: "task", id: task.taskId },
      details: { basis, pullRequests: named.map((entry) => ({ repository: entry!.repositoryId, number: entry!.number })) },
    });
  } catch {
    throw agentXError("RUNTIME_UNAVAILABLE", HOSTED_MERGE_WORDS.notRecorded);
  }
  if (goesAhead) {
    // The Retry of a block is for the pull request the block is about: only a line of that kind starts it. Someone else got there first: nothing is left to do, and nothing is asked in its place.
    if (!(await goAheadOnBranchSync(flow, task.taskId))) throw agentXError("MERGE_NOT_READY", HOSTED_MERGE_WORDS.updateMoved);
  } else {
    // The ask is only said to have been made when it is on the row; a failed wake leaves it to the next sweep (the ask stands).
    if (!(await askForSync(flow.store, task.taskId, now))) throw agentXError("RUNTIME_UNAVAILABLE", HOSTED_MERGE_WORDS.updateNotRecorded);
    await wakeMergeTrackingForPerson(flow.store, task.taskId, now).catch(() => undefined);
  }
  return json(200, { status: "UPDATE_REQUESTED", pullRequests });
}

/**
 * G1204-168: why each open draft pull request of the task is a draft (`draftStateOf`, from what tracking last read), the head the reason was read for (the page sends it back with the press), and
 * whether "Mark ready for review" is offered: only to someone who may merge, and only while the task itself allows it (`gate`: not closed, not held on a scope question) and the reason allows it. A read that fails says nothing (the merge card's own words stand).
 */
type DraftLine = { repositoryId: string; number: number; headSha: string; code: string; words: string; canMarkReady: boolean; whyNot?: string };

/** One draft's line: the reason, and whether the press is offered to this person now (and when not, the next step: the task's own hold first, then the reason's). */
function draftLineOf(item: { repositoryId: string; number: number; headSha: string }, state: NonNullable<ReturnType<typeof draftStateOf>>, mayPress: boolean, gate: string | undefined): DraftLine {
  const canMarkReady = mayPress && gate === undefined && state.markReady.offered;
  const whyNot = !mayPress || canMarkReady ? undefined : gate ?? (state.markReady.offered ? undefined : state.markReady.why);
  return { repositoryId: item.repositoryId, number: item.number, headSha: item.headSha, code: state.code, words: state.words, canMarkReady, ...(whyNot === undefined ? {} : { whyNot }) };
}

async function draftLinesOf(input: HostedMergeInput, deps: MergeDependencies, record: TaskRecord, mayPress: boolean, gate: string | undefined): Promise<DraftLine[]> {
  try {
    const task = mergeTaskOf(record, input.companyId);
    if (task === undefined || task.orgId === undefined) return [];
    const lines: DraftLine[] = [];
    for (const item of (await readMergeTracking(deps.store, task.taskId, input.companyId)).slice(0, MAX_PULL_REQUESTS)) {
      if (item.state !== "open" || !item.draft) continue;
      const state = draftStateOf(item);
      if (state !== undefined) lines.push(draftLineOf(item, state, mayPress, gate));
    }
    return lines;
  } catch {
    return [];
  }
}

/** The two refusals that say a merge waits for someone else's approval, as the head and tail of their words around the one name they carry. */
const WAITING_FOR_APPROVER = [M.needsOtherApproval, M.needsWriteApproval].map((words) => words("\u0000").split("\u0000") as [string, string]);
const waitsForApprover = (message: string | undefined): boolean => message !== undefined && WAITING_FOR_APPROVER.some(([head, tail]) => message.includes(head) && message.includes(tail));
/** Most people named in one answer. */
const APPROVERS_MAX = 10;
/** A name that is an email address (or holds one) is never shown in place of a name. */
const EMAIL_SHAPED = /[^\s@]+@[^\s@]+\.[^\s@]+/u;

/**
 * G1205-242: who could approve, for a merge that waits for another approver: the display names (and roles) of the company's members whose role lets them approve, the task's own requester left out (their approval does
 * not count). Additive (an older client ignores `approvers`). Empty, and never an error, when the merge waits for nothing of the kind, the install cannot say, or the read fails.
 */
async function approversOf(input: HostedMergeInput, wiring: HostedMergeWiring, task: TaskRecord, view: Readiness, may: Basis): Promise<Array<{ name: string; role: string }>> {
  if (view.ready || !waitsForApprover(view.message) || wiring.approvers === undefined) return [];
  // The names come from the company's member list, so they go only to the task's requester (even a plain member: they need to know whom to ask), to a person who may see that list (the row `company.people.list`: company owners
  // and admins) or to the project's administrator. Any other viewer who may merge (a co-owner who is a plain member) is told the merge waits, not by whom.
  const requester = input.principal.personId === task.developerId;
  if (!requester && may !== "project-admin" && !roleMay(input.role, "company.people.list")) return [];
  try {
    const found = await wiring.approvers(task.project);
    // Only names and roles leave: never an id, and never a name that is an email address (a profile with no name can carry one).
    return found.filter((person) => person.personId !== task.developerId && person.name.trim() !== "" && !EMAIL_SHAPED.test(person.name)).slice(0, APPROVERS_MAX).map((person) => ({ name: person.name, role: person.role }));
  } catch {
    input.log?.({ event: "hosted_merge.approvers_unreadable" });
    return [];
  }
}

/** The readiness answer (a page open is a touch): whether this person may merge, whether it would merge now, the status line of each pull request, and why each draft is a draft. */
async function readAnswer(input: HostedMergeInput, wiring: HostedMergeWiring, task: TaskRecord, may: Basis | undefined): Promise<BrokerResponse> {
  await wiring.touch?.(task.taskId).catch(() => undefined);
  const pullRequests = openPullRequestsOf(task);
  if (may === undefined) return json(200, { mayMerge: false, ready: false, pullRequests, branch: branchLinesOf(await branchStatusesOf(input, task), false) });
  const deps = depsOf(wiring, input.audit);
  const gate = await updateGateOf(input, deps, task).catch(() => HOSTED_MERGE_WORDS.unavailable);
  const branch = branchLinesOf(await branchStatusesOf(input, task), gate === undefined);
  const view = await readinessView(input, deps, task);
  const draft = await draftLinesOf(input, deps, task, true, gate);
  const approvers = await approversOf(input, wiring, task, view, may);
  return json(200, { mayMerge: true, ...view, ...(approvers.length === 0 ? {} : { approvers }), pullRequests, branch, ...(draft.length === 0 ? {} : { draft }) });
}

const ReadyBodySchema = z.object({ expectedHeads: z.array(HeadSchema).min(1).max(MAX_PULL_REQUESTS) }).strict();

/**
 * G1204-168: "Mark ready for review". A person who may merge this task (the website's own client, the same WHERE and WHO as a press) takes the draft pull requests they were shown out of draft, whatever the autonomy: it is the
 * person's own act, as "Update now" is. It names the heads it was shown (a head that moved refuses it, in `markReadyAsPerson`) and only a draft that was offered counts. The press is audited BEFORE anything is written; it never
 * merges, and every merge rule still applies to the next press of Merge. Tracking is woken so the task page reads the pull request as ready at once.
 */
async function pressReady(input: HostedMergeInput, wiring: HostedMergeWiring, record: TaskRecord, basis: Basis): Promise<BrokerResponse> {
  const parsed = ReadyBodySchema.safeParse(bodyOf(input.request));
  if (!parsed.success) throw agentXError("CONFIG_INVALID", HOSTED_MERGE_WORDS.readyBody);
  const deps = depsOf(wiring, input.audit);
  const gate = await updateGateOf(input, deps, record).catch((error: unknown) => (error instanceof AgentXError ? wordsOf(error) : HOSTED_MERGE_WORDS.unavailable));
  if (gate !== undefined) throw agentXError("MERGE_NOT_READY", gate);
  const offered = await draftLinesOf(input, deps, record, true, undefined);
  const named = parsed.data.expectedHeads.map((head) => offered.find((line) => line.repositoryId === head.repositoryId && line.number === head.number && line.headSha === head.headSha));
  // A pull request that is no longer a draft (a second press, or Rovara got there first) is not in the list: the answer the person wanted already stands.
  if (named.some((line) => line === undefined)) throw agentXError("MERGE_NOT_READY", HOSTED_MERGE_WORDS.updateMoved);
  const refused = named.find((line) => line !== undefined && !line.canMarkReady);
  if (refused !== undefined) throw agentXError("MERGE_NOT_READY", refused.whyNot ?? HOSTED_MERGE_WORDS.nothingToMarkReady);
  const { companyId, principal } = input;
  const now = input.now();
  try {
    await input.audit.record({
      eventId: `${MARK_READY_PRESSED_AUDIT}:${companyId}:${record.taskId}:${randomUUID()}`, companyId, at: new Date(now).toISOString(),
      actor: { type: "person", id: principal.personId }, action: MARK_READY_PRESSED_AUDIT, subject: { type: "task", id: record.taskId },
      details: { basis, pullRequests: named.map((line) => ({ repository: line!.repositoryId, number: line!.number, why: line!.code })) },
    });
  } catch {
    throw agentXError("RUNTIME_UNAVAILABLE", HOSTED_MERGE_WORDS.notRecorded);
  }
  const task = mergeTaskOf(record, companyId);
  if (task === undefined || task.orgId === undefined || task.workflow === undefined) throw agentXError("MERGE_NOT_READY", M.changing);
  const marked = await markReadyAsPerson(deps, task as typeof task & { orgId: OrgId; workflow: NonNullable<typeof task.workflow> }, parsed.data.expectedHeads);
  await wiring.afterMerge(record.taskId).catch(() => undefined);
  return json(200, { status: "MARKED_READY", pullRequests: marked.map((entry) => ({ repositoryId: entry.repositoryId, number: entry.number })) });
}

/** Which route this is, and that the caller may use it: a press (a POST, which includes "Update now") comes only from the Rovara website; anything else is refused before anything is read. */
function routeOf(input: HostedMergeInput): { taskId: string; updating: boolean; marking: boolean; pressing: boolean } {
  const updating = HOSTED_UPDATE_PATH.exec(input.path);
  const marking = HOSTED_READY_PATH.exec(input.path);
  const match = updating ?? marking ?? HOSTED_MERGE_PATH.exec(input.path);
  const pressing = input.request.method === "POST";
  if (match === null || (!pressing && input.request.method !== "GET") || ((updating !== null || marking !== null) && !pressing)) throw routeNotServed();
  if (pressing && input.webApp !== true) throw agentXError("FORBIDDEN", ON_THE_WEBSITE_MESSAGE);
  return { taskId: match[1]!, updating: updating !== null, marking: marking !== null, pressing };
}

/** One request on the hosted Merge path (`isHostedMergePath`), after the dev routes checked the company from membership. Always answers. */
export async function routeHostedMerge(input: HostedMergeInput): Promise<BrokerResponse> {
  try {
    const { taskId, updating, marking, pressing } = routeOf(input);
    const wiring = input.wiring;
    if (wiring === undefined) throw agentXError("NOT_FOUND", HOSTED_MERGE_WORDS.notSetUp);
    const { task, may } = await standingOf(input, wiring, taskId);
    if (!pressing) return await readAnswer(input, wiring, task, may);
    if (may === undefined) throw agentXError("FORBIDDEN", HOSTED_MERGE_WORDS.notAllowed);
    if (marking) return await pressReady(input, wiring, task, may);
    return updating ? await pressUpdate(input, wiring, task, may) : await press(input, wiring, taskId, may);
  } catch (error) {
    if (error instanceof AgentXError) return errorAnswer(error);
    input.log?.({ event: "hosted_merge.failed", error: error instanceof Error ? error.name : "unknown" });
    return errorAnswer(agentXError("RUNTIME_UNAVAILABLE", HOSTED_MERGE_WORDS.unavailable));
  }
}

/**
 * S1 (owner DEC 254zzz477): the same merge, pressed by a person in Slack with a confirm dialog (the registry's `task.merge`, judged and bound to the heads and risk the confirm showed). The WHERE rule above (the website's own client) is
 * the web route's; here the surface is bound by the registry's entry point and the confirm digest, and everything else (WHO, the lock, one answer per request id, the audit before the merge, the merge core's gates) is this file's, unchanged.
 */
export const hostedMergeStanding = standingOf;
export const hostedMergeReadiness = readinessView;
export { openPullRequestsOf as hostedMergeOpenPullRequests };
export async function hostedMergePressAsPerson(input: HostedMergeInput, wiring: HostedMergeWiring, taskId: string, basis: Basis, body: { requestId: string; expectedHeads: Array<{ repositoryId: string; number: number; headSha: string }>; risk: "low" | "medium" | "high"; acceptUnchecked?: number | undefined; failedReason?: string | undefined; acceptedBasis?: string | undefined }): Promise<void> {
  const answer = await press(input, wiring, taskId, basis, body);
  void answer;
}
