// Webhook lane W0: the core branch of the GitHub webhook receiver. A VERIFIED delivery (the route has already checked its HMAC over the raw body) for a task the core owns does only this: find the task
// by what GitHub signed, and make that task's tracking row due sooner. It never calls GitHub, never believes a payload and stores no body, author or state: the sweep reads GitHub and decides.
//
// Order of work (nothing earlier may be skipped; a contract test pins it): parse and shape, the cheap action filter, the per-installation limit (memory), the mapping (READS only: installation -> company ->
// pull request / head -> link row -> task -> pinned repository -> tracking row), the durable per-installation limit, and only then the delivery reservation and the wake. A signed delivery that maps to nothing
// is answered 202 IGNORED with ZERO writes. A task that is not the core's (an old workflow engine task: D1 removed that engine) is ignored too, with the reason `not_core_task`.
//
// A person's explicit request in a comment (a mention of Rovara) is handed on even when the delivery is throttled, but never for free: the rescue has its own small per-installation limit (memory, then table) and its own
// reservation (delivery id, body, comment id), all taken BEFORE any mapping read, permission read or reply, so a redelivered or repeated mention costs one write and no read, and is answered at most once.
//
// Fairness: one installation's flood cannot starve the others. (1) Everything before the mapping is cheap and reads nothing. (2) A per-installation fixed window in this container's memory refuses its
// excess before any read. (3) After the mapping, a durable per-installation window (all containers) refuses the excess before any write. (4) A delivery costs a fixed handful of DynamoDB operations and no
// GitHub request, so no tenant's volume reaches GitHub quota or the sweep's allowance. (5) The route's own throttle is global (infra, lane W3), so a flood beyond it degrades every tenant to the slow poll.
import { createHash } from "node:crypto";
import { DeleteCommand, GetCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { INDEX_EXPIRY_ATTRIBUTE, OrgIdSchema, prHeadKey, projectRevisionKey, type StoredDocument } from "@agentx/contracts";
import { reviewCommentIdOf, type ReviewCommentEvent, type ReviewRequestResult } from "../core/sources/github-review-request.js";
import { findLinkedChangeRequest } from "../core/proof/revert/linked-change-requests.js";
import { codeHostRepositoryKey } from "../core/proof/revert/repository-key.js";
import { recoveryRowKey, taskRecordKey } from "../core/merge/store.js";
import { MERGE_DUE_ENTITY, isWokenBand, mergeDueEntryOf, mergeDuePk, mergeDueSk } from "../core/merge/merge-due.js";
import { TRACKING_FAILURE_MAX_MS, TRACKING_POLL_MS } from "../services/merge-tracking.js";
import { isCoreTask } from "./engine-boundary.js";
import { isConditional } from "./broker-shared.js";
import { recordInCompany } from "./company-check.js";
import { GithubWebhookRefusal } from "./github-webhooks.js";
import type { GithubInstallationBindings } from "./github-credentials.js";

/** Delivery and replay rows live this long (GitHub lets an operator redeliver for 3 days). */
export const GITHUB_DELIVERY_TTL_SECONDS = 7 * 86_400;
/** Per installation and minute: more accepted deliveries than this are answered THROTTLED with no effect. */
export const GITHUB_WEBHOOK_PER_MINUTE = 600;
/** Per installation and minute: how many throttled deliveries that carry a mention are still handed on (each costs one write and, after that, the usual reads). */
export const GITHUB_RESCUE_PER_MINUTE = 30;
const COUNTER_TTL_SECONDS = 600;
const HINT_ATTEMPTS = 5;

export const GITHUB_CORE_EVENTS = ["pull_request", "pull_request_review", "pull_request_review_comment", "pull_request_review_thread", "issue_comment", "check_suite", "check_run", "status"] as const;
export type GithubCoreEvent = typeof GITHUB_CORE_EVENTS[number];
export const isGithubCoreEvent = (name: string): name is GithubCoreEvent => (GITHUB_CORE_EVENTS as readonly string[]).includes(name);

/** Why a signed delivery did nothing (fixed words; the answer to GitHub carries none of them, only the metric does). */
export type GithubIgnoredReason = "malformed" | "unsupported_action" | "own_check" | "own_edit" | "unknown_installation" | "installation_inactive" | "no_link" | "no_head" | "company_mismatch" | "task_ended"
  | "workflow_mismatch" | "repository_mismatch" | "no_row" | "not_core_task" | "installation_unbound";

export type GithubCoreOutcome =
  | { kind: "ignored"; reason: GithubIgnoredReason }
  | { kind: "throttled" }
  | { kind: "accepted"; deliveryId: string; wake: "woken" | "coalesced" | "no_row" }
  | { kind: "duplicate"; deliveryId: string };

type Client = { send(command: unknown): Promise<unknown> };
type Item = Record<string, unknown>;
type HintKind = "pull_request" | "review" | "comment" | "checks";
type DueField = "feedbackDueAt" | "checksDueAt";

export interface GithubCoreWebhookInput {
  documentClient: Client;
  tableName: string;
  bindings: Pick<GithubInstallationBindings, "ownerAndState">;
  rawBody: string;
  eventName: GithubCoreEvent;
  deliveryId: string;
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
  perMinute?: number;
  /**
   * ONE-PLAN 1210 (lane sources): a review comment by a person on a Rovara pull request is a request on the task, answered in the thread (`core/sources/github-review-request.ts`). Called after the wake, for an inline review
   * comment or a submitted review that has words, with what the delivery names; the company's own runtime judges who wrote it from live reads. Absent: the comment is only collected by the sweep, as before. A throw is logged, never the delivery's failure.
   */
  onReviewRequest?: ((companyId: string, event: ReviewCommentEvent) => Promise<ReviewRequestResult | undefined>) | undefined;
  /**
   * The names a comment mentions to speak to Rovara; default `ROVARA_MENTION_NAMES`. A function is read only when a delivery carries a comment that could be a request (see `liveMentionNames`, which derives them from
   * the live App slug); one that throws falls back to the defaults.
   */
  mentionNames?: readonly string[] | (() => Promise<readonly string[]>) | undefined;
  /** Per installation and minute: more throttled-but-requesting deliveries than this are dropped before any read or reply; default `GITHUB_RESCUE_PER_MINUTE`. */
  rescuePerMinute?: number;
  /**
   * The id of the GitHub App this delivery was sent to (the route reads it from `X-GitHub-Hook-Installation-Target-ID` when the target type is `integration`). A check run or suite of THIS App is Rovara's own "Rovara" Check:
   * its completion is Rovara's own write, never news for the sweep, and is ignored with no read or write (web 2026-12-14: each of those woke the pull request it was just written for, and the extra read took a fresh
   * slot of a pass that reads two rows). Absent: every completed check wakes, as before.
   */
  ownAppId?: number | undefined;
  /**
   * Batch GH (E2E-C r7: 59 `pull_request edited` deliveries woke rows in 30 minutes, most of them Rovara's own writes of the pull request's description): the login of Rovara's App bot (`<slug>[bot]`, see `liveBotLogin`). An
   * `edited` delivery whose sender is that bot (GitHub's `sender`, type `Bot`) is Rovara's own write, never news for the sweep, and is ignored with no read or write. Who sent it decides, never what the description says.
   * Absent, or a lookup that gives nothing: every `edited` delivery wakes, as before.
   */
  ownBotLogin?: (() => Promise<string | undefined>) | undefined;
}

const Positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Sha = z.string().regex(/^[a-f0-9]{40}$/);
const Payload = z.object({
  action: z.string().max(80).optional(),
  installation: z.object({ id: Positive }).passthrough(),
  repository: z.object({ id: Positive, full_name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(300) }).passthrough(),
  pull_request: z.object({ number: Positive }).passthrough().optional(),
  issue: z.object({ number: Positive, pull_request: z.object({}).passthrough().optional() }).passthrough().optional(),
  check_suite: z.object({ head_sha: Sha }).passthrough().optional(),
  check_run: z.object({ head_sha: Sha }).passthrough().optional(),
  sha: Sha.optional(),
  state: z.string().max(40).optional(),
  // PR-SYNC-1: who did it. Only the kind is read: a user is a person's touch, a bot or an app is not.
  sender: z.unknown().optional(),
  // ONE-PLAN 1210: a review comment, or a review with words. Read TOLERANTLY (GitHub sends `body: null` for an approval with no text and other explicit nulls): a shape this does not fit reads as absent and the delivery still wakes the sweep.
  comment: z.object({ id: Positive, body: z.string().nullish(), user: z.unknown().optional(), path: z.string().nullish(), line: z.number().int().nullish() }).passthrough().nullish().catch(undefined),
  review: z.object({ id: Positive, body: z.string().nullish(), state: z.string().nullish(), user: z.unknown().optional() }).passthrough().nullish().catch(undefined),
}).passthrough();
type ParsedPayload = z.infer<typeof Payload>;

const PULL_REQUEST_ACTIONS = new Set(["opened", "reopened", "edited", "closed", "synchronize", "ready_for_review", "converted_to_draft"]);
const REVIEW_ACTIONS = new Set(["submitted", "edited", "dismissed"]);
const COMMENT_ACTIONS = new Set(["created", "edited", "deleted"]);
const THREAD_ACTIONS = new Set(["resolved", "unresolved"]);

/** What a delivery says: which pull request or head to look at, what kind of hint it is, and which due field it raises. */
interface Hit { number?: number; sha?: string; kind: HintKind; due: DueField[] }

type Rule = (payload: ParsedPayload) => Hit | "malformed" | undefined;

/** A pull request event whose action is in `actions`: it names the pull request by number. */
const onPullRequest = (actions: Set<string>, kind: HintKind, due: (action: string) => DueField[]): Rule => (payload) => {
  if (payload.pull_request === undefined) return "malformed";
  const action = payload.action;
  return action !== undefined && actions.has(action) ? { number: payload.pull_request.number, kind, due: due(action) } : undefined;
};

/** A check suite or run that completed: it names a commit, which the company's head index maps to a pull request. */
const onCheck = (pick: (payload: ParsedPayload) => { head_sha: string } | undefined): Rule => (payload) => {
  const run = pick(payload);
  if (run === undefined) return "malformed";
  return payload.action === "completed" ? { sha: run.head_sha, kind: "checks", due: ["checksDueAt"] } : undefined;
};

const onIssueComment: Rule = (payload) => {
  if (payload.issue === undefined) return "malformed";
  const action = payload.action;
  return action !== undefined && COMMENT_ACTIONS.has(action) && payload.issue.pull_request !== undefined ? { number: payload.issue.number, kind: "comment", due: ["feedbackDueAt"] } : undefined;
};

const onStatus: Rule = (payload) => {
  if (payload.sha === undefined || payload.state === undefined) return "malformed";
  return payload.state === "pending" ? undefined : { sha: payload.sha, kind: "checks", due: ["checksDueAt"] };
};

/** The cheap action filter: only deliveries that can change what the sweep reads are kept. Undefined: nothing to do. */
const RULES: Record<GithubCoreEvent, Rule> = {
  pull_request: onPullRequest(PULL_REQUEST_ACTIONS, "pull_request", (action) => action === "synchronize" ? ["checksDueAt"] : []),
  pull_request_review: onPullRequest(REVIEW_ACTIONS, "review", () => ["feedbackDueAt"]),
  pull_request_review_comment: onPullRequest(COMMENT_ACTIONS, "comment", () => ["feedbackDueAt"]),
  // A thread resolved or reopened changes which comments still need an answer.
  pull_request_review_thread: onPullRequest(THREAD_ACTIONS, "comment", () => ["feedbackDueAt"]),
  issue_comment: onIssueComment,
  check_suite: onCheck((payload) => payload.check_suite),
  check_run: onCheck((payload) => payload.check_run),
  status: onStatus,
};
const hitOf = (event: GithubCoreEvent, payload: ParsedPayload): Hit | "malformed" | undefined => RULES[event](payload);

/** A check run or suite whose App is the one the delivery was sent to: Rovara's own Check (`ownAppId`). */
function ownCheck(input: Pick<GithubCoreWebhookInput, "eventName" | "ownAppId">, payload: ParsedPayload): boolean {
  if (input.ownAppId === undefined || (input.eventName !== "check_run" && input.eventName !== "check_suite")) return false;
  const run = (input.eventName === "check_run" ? payload.check_run : payload.check_suite) as { app?: { id?: unknown } | null } | undefined;
  return run?.app?.id === input.ownAppId;
}

/** Batch GH: a pull request `edited` delivery sent by Rovara's own App bot (`ownBotLogin`): Rovara wrote the description or title itself. Never throws (a failed lookup wakes as before). */
async function ownEdit(input: Pick<GithubCoreWebhookInput, "eventName" | "ownBotLogin">, payload: ParsedPayload): Promise<boolean> {
  if (input.ownBotLogin === undefined || input.eventName !== "pull_request" || payload.action !== "edited") return false;
  const sender = Author.safeParse(payload.sender);
  if (!sender.success || sender.data.type !== "Bot") return false;
  const own = await input.ownBotLogin().catch(() => undefined);
  return own !== undefined && own !== "" && sender.data.login.toLowerCase() === own.toLowerCase();
}

/** Rovara's own write, never news for the sweep: its own Check completing (`own_check`) or its own edit of the pull request (`own_edit`). */
async function ownWrite(input: Pick<GithubCoreWebhookInput, "eventName" | "ownAppId" | "ownBotLogin">, payload: ParsedPayload): Promise<"own_check" | "own_edit" | undefined> {
  if (ownCheck(input, payload)) return "own_check";
  return await ownEdit(input, payload) ? "own_edit" : undefined;
}

/**
 * The login of the App's bot (`<slug>[bot]`) from the LIVE App slug, remembered for ten minutes (a failure for one), so a flood of deliveries asks GitHub at most that often. Undefined while the slug cannot be read. Never throws.
 */
export function liveBotLogin(appSlug: () => Promise<string>, now: () => number = Date.now): () => Promise<string | undefined> {
  let cached: { login: string | undefined; until: number } | undefined;
  return async () => {
    const at = now();
    if (cached !== undefined && cached.until > at) return cached.login;
    let login: string | undefined;
    try {
      const slug = (await appSlug()).trim().toLowerCase();
      if (/^[a-z0-9][a-z0-9-]{0,99}$/u.test(slug)) login = `${slug}[bot]`;
    } catch { /* unknown: every edit wakes */ }
    cached = { login, until: at + (login === undefined ? 60_000 : 600_000) };
    return login;
  };
}

/** PR-SYNC-1: whether a person (a GitHub user, never a bot or an app) did it. Checks and statuses are machines' events; every other delivery counts when a user sent it. */
const byPerson = (event: GithubCoreEvent, payload: ParsedPayload): boolean => event !== "check_suite" && event !== "check_run" && event !== "status" && (payload.sender as { type?: unknown } | null | undefined)?.type === "User";

// ---- fairness (memory): one installation's excess is refused before any read

type Windows = Map<number, { minute: number; count: number }>;
const windows: Windows = new Map();
const rescueWindows: Windows = new Map();
const MAX_WINDOWS = 2_000;
/** True when this installation has used its minute in this container. Counts every verified delivery that gets this far. */
function overMemoryLimit(installationId: number, nowMs: number, limit: number, store: Windows = windows): boolean {
  const minute = Math.floor(nowMs / 60_000);
  if (store.size >= MAX_WINDOWS) for (const [id, window] of store) if (window.minute !== minute) store.delete(id);
  const window = store.get(installationId);
  if (window === undefined || window.minute !== minute) { store.set(installationId, { minute, count: 1 }); return false; }
  window.count += 1;
  return window.count > limit;
}

/** Forgets every installation's minute (tests; a new container starts with none). */
export function resetGithubWebhookWindows(): void { windows.clear(); rescueWindows.clear(); }

// ---- the mapping (reads only)

const get = async (input: Pick<GithubCoreWebhookInput, "documentClient" | "tableName">, key: { pk: string; sk: string }): Promise<Item | undefined> =>
  ((await input.documentClient.send(new GetCommand({ TableName: input.tableName, Key: key, ConsistentRead: true }))) as { Item?: Item }).Item;

/** Adapts the table to the one read the link reader asks for. */
const linkStore = (input: Pick<GithubCoreWebhookInput, "documentClient" | "tableName">) => ({ get: async (key: { pk: string; sk: string }) => (await get(input, key)) as StoredDocument | undefined });

interface Mapped { taskId: string; companyId: string; installationId: number; repositoryId: number }

async function pinnedRepositoryKey(input: GithubCoreWebhookInput, companyId: string, task: Item, repositoryId: string): Promise<string | undefined> {
  if (typeof task["project"] !== "string" || typeof task["startingRevision"] !== "number") return undefined;
  const org = OrgIdSchema.safeParse(companyId);
  if (!org.success) return undefined;
  const revision = await get(input, projectRevisionKey(org.data, task["project"], task["startingRevision"]));
  const repositories = (revision?.["definition"] as { repositories?: unknown } | undefined)?.repositories;
  if (!Array.isArray(repositories)) return undefined;
  const pinned = repositories.find((entry: unknown) => (entry as { name?: unknown } | null)?.name === repositoryId) as { url?: unknown } | undefined;
  return typeof pinned?.url === "string" ? codeHostRepositoryKey("github", pinned.url) : undefined;
}

/** The linked pull request of a task is one the task's own workflow holds, with the same repository, number, address and checked code. */
function workflowHolds(task: Item, link: { repositoryId: string; number: number; url: string; candidateDigest: string }): boolean {
  const workflow = task["workflow"] as { stage?: unknown; pullRequests?: unknown } | undefined;
  return Array.isArray(workflow?.pullRequests) && (workflow.pullRequests as Array<Record<string, unknown>>).some((entry) =>
    entry["repositoryId"] === link.repositoryId && entry["number"] === link.number && entry["url"] === link.url && entry["candidateDigest"] === link.candidateDigest);
}

const taskEnded = (task: Item): boolean => task["closedAt"] !== undefined || task["releasedAt"] !== undefined || (task["workflow"] as { stage?: unknown } | undefined)?.stage === "CLOSED";

/** The pull request number a hit names: its own, or (a check or status event, which carries only a commit) the one the company's head index says. */
async function pullRequestOf(input: GithubCoreWebhookInput, companyId: string, repositoryKey: string, hit: Hit): Promise<{ number: number; taskId?: string } | GithubIgnoredReason> {
  if (hit.number !== undefined) return { number: hit.number };
  const org = OrgIdSchema.safeParse(companyId);
  if (!org.success || hit.sha === undefined) return "no_head";
  const head = await get(input, prHeadKey(org.data, repositoryKey, hit.sha));
  if (head === undefined || head["entityType"] !== "PR_HEAD" || head["orgId"] !== companyId || typeof head["taskId"] !== "string" || typeof head["number"] !== "number") return "no_head";
  return { number: head["number"], taskId: head["taskId"] };
}

/** The linked task, for this company: its record, its engine, its state, its workflow, its pinned repository and its tracking row. `not_core_task`: the task is not the core's (D1: the old engine's, which nothing serves now). */
async function mapTask(input: GithubCoreWebhookInput, companyId: string, repositoryKey: string, link: { taskId: string; repositoryId: string; number: number; url: string; candidateDigest: string }): Promise<GithubIgnoredReason | "ok"> {
  const task = await get(input, taskRecordKey(link.taskId));
  const legacyOwned = !await isCoreTask(input, link.taskId);
  if (task === undefined || !recordInCompany(task, companyId)) return "company_mismatch";
  if (legacyOwned) return "not_core_task";
  // A core task's company is stamped and must be exactly the installation's (no implicit fallback).
  if (task["companyId"] !== companyId) return "company_mismatch";
  if (taskEnded(task)) return "task_ended";
  if (!workflowHolds(task, link)) return "workflow_mismatch";
  if (await pinnedRepositoryKey(input, companyId, task, link.repositoryId) !== repositoryKey) return "repository_mismatch";
  const row = await get(input, recoveryRowKey(link.taskId));
  return row === undefined || row["kind"] !== "tracking" ? "no_row" : "ok";
}

/** installation -> company -> pull request -> link -> task, every step a read and every failure a reason. */
async function map(input: GithubCoreWebhookInput, payload: ParsedPayload, hit: Hit): Promise<Mapped | GithubIgnoredReason> {
  const installation = await input.bindings.ownerAndState(payload.installation.id);
  // No binding row after the backfill marker: nobody owns it, so the core makes no wake on a guess.
  if (installation.owner === undefined) return "unknown_installation";
  // The install's old single company has no binding row: no core wake is made on a guess of who owns what.
  if (!installation.bound) return "installation_unbound";
  if (installation.state !== "active") return "installation_inactive";
  const companyId = installation.owner;
  const repositoryKey = codeHostRepositoryKey("github", `https://github.com/${payload.repository.full_name}`);
  if (repositoryKey === undefined) return "malformed";
  const found = await pullRequestOf(input, companyId, repositoryKey, hit);
  if (typeof found === "string") return found;
  const link = await findLinkedChangeRequest(linkStore(input), { hostKind: "github", repositoryAddress: `https://github.com/${payload.repository.full_name}`, id: String(found.number) });
  if (link === undefined) return "no_link";
  // A check or status event found its task by head; the pull request's link must name the same task.
  if (found.taskId !== undefined && found.taskId !== link.taskId) return "no_head";
  const verdict = await mapTask(input, companyId, repositoryKey, link);
  return verdict === "ok" ? { taskId: link.taskId, companyId, installationId: payload.installation.id, repositoryId: payload.repository.id } : verdict;
}

// ---- the writes (only after the mapping)

/** The durable per-installation window: counts one accepted delivery; true when the installation has already used its minute (the count never grows past the limit, the condition refuses it). */
async function overDurableLimit(input: GithubCoreWebhookInput, installationId: number, limit: number, counter: "deliveries" | "rescue" = "deliveries"): Promise<boolean> {
  const minute = Math.floor(input.now() / 60_000);
  try {
    await input.documentClient.send(new UpdateCommand({
      TableName: input.tableName, Key: counter === "rescue" ? { pk: `GITHUB_RL_RESCUE#${installationId}#${minute}`, sk: "COUNT" } : { pk: `GITHUB_RL#${installationId}#${minute}`, sk: "COUNT" },
      UpdateExpression: "ADD deliveries :one SET entityType = :entity, #ttl = :expires", ConditionExpression: "attribute_not_exists(deliveries) OR deliveries < :limit",
      ExpressionAttributeNames: { "#ttl": INDEX_EXPIRY_ATTRIBUTE },
      ExpressionAttributeValues: { ":one": 1, ":entity": "GITHUB_WEBHOOK_RATE", ":expires": (minute + 1) * 60 + COUNTER_TTL_SECONDS, ":limit": limit },
    }));
    return false;
  } catch (error) {
    if (isConditional(error)) return true;
    throw error;
  }
}

/** The delivery row and the body row in ONE transaction: the delivery id and the body (under any other id) are each seen once. The delivery row is COMPLETED at once and never enters the legacy recovery index. */
async function reserve(input: GithubCoreWebhookInput, mapped: Mapped, eventHash: string): Promise<"reserved" | "duplicate"> {
  const nowMs = input.now();
  const expires = Math.floor(nowMs / 1000) + GITHUB_DELIVERY_TTL_SECONDS;
  const at = new Date(nowMs).toISOString();
  const delivery = { pk: `GITHUB_DELIVERY#${input.deliveryId}`, sk: "META", entityType: "GITHUB_WEBHOOK_DELIVERY", companyId: mapped.companyId, deliveryId: input.deliveryId,
    installationId: mapped.installationId, repositoryId: mapped.repositoryId, eventHash, status: "COMPLETED", receivedAt: at, completedAt: at, core: true, [INDEX_EXPIRY_ATTRIBUTE]: expires };
  const body = { pk: `GITHUB_BODY#${eventHash}`, sk: "META", entityType: "GITHUB_WEBHOOK_BODY", companyId: mapped.companyId, installationId: mapped.installationId, receivedAt: at, [INDEX_EXPIRY_ATTRIBUTE]: expires };
  try {
    await input.documentClient.send(new TransactWriteCommand({ TransactItems: [
      { Put: { TableName: input.tableName, Item: delivery, ConditionExpression: "attribute_not_exists(pk)" } },
      { Put: { TableName: input.tableName, Item: body, ConditionExpression: "attribute_not_exists(pk)" } },
    ] }));
    return "reserved";
  } catch (error) {
    if (!isConditional(error)) throw error;
  }
  const stored = await get(input, { pk: `GITHUB_DELIVERY#${input.deliveryId}`, sk: "META" });
  // The same id with other content is a refusal (as on the legacy path); the same body under a fresh id, or the same delivery again, is a duplicate.
  if (stored !== undefined && (stored["eventHash"] !== eventHash || stored["installationId"] !== mapped.installationId || !recordInCompany(stored, mapped.companyId))) {
    throw new GithubWebhookRefusal("GitHub delivery ID was reused with different content", { kind: "conflict", reason: "delivery_id_reused" });
  }
  return "duplicate";
}

/** Undoes a reservation whose wake failed, so GitHub's redelivery is not taken for a duplicate. Best effort: the slow poll covers what it cannot. */
async function release(input: GithubCoreWebhookInput, eventHash: string): Promise<void> {
  await input.documentClient.send(new DeleteCommand({ TableName: input.tableName, Key: { pk: `GITHUB_DELIVERY#${input.deliveryId}`, sk: "META" } })).catch(() => undefined);
  await input.documentClient.send(new DeleteCommand({ TableName: input.tableName, Key: { pk: `GITHUB_BODY#${eventHash}`, sk: "META" } })).catch(() => undefined);
}

const numeric = (row: Item, name: string, fallback = 0): number => typeof row[name] === "number" ? row[name] : fallback;

/** The update one hint makes to the row as read: its values, its set clauses, and the condition that the row's `lastHintAt` is still what was read. */
function hintUpdate(row: Item, now: number, hint: { kind: HintKind; due: readonly DueField[]; pollMs?: number; human?: boolean }): { values: Record<string, unknown>; sets: string[]; condition: string } {
  const attempts = numeric(row, "attempts");
  const lastAttemptAt = numeric(row, "lastAttemptAt", typeof row["updatedAt"] === "string" ? Date.parse(row["updatedAt"]) || 0 : 0);
  const failureWait = attempts > 0 ? lastAttemptAt + Math.min((hint.pollMs ?? TRACKING_POLL_MS) * attempts, TRACKING_FAILURE_MAX_MS) : 0;
  const values: Record<string, unknown> = { ":next": Math.min(numeric(row, "nextAttemptAt", Number.MAX_SAFE_INTEGER), Math.max(now, failureWait)), ":zero": 0,
    ":hint": Math.max(numeric(row, "lastHintAt") + 1, now), ":kind": hint.kind, ":tracking": "tracking" };
  const sets = ["nextAttemptAt = :next", "quiet = :zero", "lastHintAt = :hint", "lastHintKind = :kind"];
  for (const field of hint.due) { values[`:${field}`] = Math.max(numeric(row, field), now); sets.push(`${field} = :${field}`); }
  // PR-SYNC-1: a person's delivery is a touch (only grows), which ends the 3-day idle pause.
  // PR-SYNC-3: it is an active touch (a comment, review or push by a person), so it also starts the count of "the same files conflict again" afresh (`activeAt`).
  if (hint.human === true) { values[":humanAt"] = Math.max(numeric(row, "humanAt"), now); sets.push("humanAt = :humanAt"); values[":activeAt"] = Math.max(numeric(row, "activeAt"), now); sets.push("activeAt = :activeAt"); }
  const prior = row["lastHintAt"];
  if (typeof prior === "number") values[":prior"] = prior;
  return { values, sets, condition: `attribute_exists(pk) AND #kind = :tracking AND ${typeof prior === "number" ? "lastHintAt = :prior" : "attribute_not_exists(lastHintAt)"}` };
}

/**
 * The hint: makes the task's tracking row due sooner, and nothing else. Monotonic (`lastHintAt` and the due fields only grow, each hint at least 1 ms after the last, so a pass that read the row earlier
 * keeps the hint); coalescing (no per-task cap that skips a write: a compare-and-set on `lastHintAt`, retried, so two hints at once both land); a failing row is not made due before its failure wait is over.
 *
 * Batch C lane C2: with the company (`companyId`, from the mapping), the row's entry of the company's due index moves to the woken band, due then, in the SAME transaction as the row's update (`core/merge/merge-due.ts`): the
 * next pass of the company's job runner runs it among the first. An entry already woken and due sooner stays where it is (a hint never makes a row due later).
 */
export async function hintTrackingRow(input: Pick<GithubCoreWebhookInput, "documentClient" | "tableName">, taskId: string, now: number, hint: { kind: HintKind; due: readonly DueField[]; pollMs?: number; human?: boolean; companyId?: string }): Promise<"woken" | "coalesced" | "no_row"> {
  const key = recoveryRowKey(taskId);
  for (let attempt = 0; attempt < HINT_ATTEMPTS; attempt += 1) {
    const row = await get(input, key);
    if (row === undefined || row["kind"] !== "tracking") return "no_row";
    try {
      await writeHint(input, { key, taskId, row, update: hintUpdate(row, now, hint), mappedCompany: hint.companyId });
      return "woken";
    } catch (error) {
      if (!isConditional(error)) throw error;
    }
  }
  // Another hint won every round: it lowered `nextAttemptAt` and moved `lastHintAt` the same way, so the row is awake.
  return "coalesced";
}

type HintWrite = { key: { pk: string; sk: string }; taskId: string; row: Item; update: ReturnType<typeof hintUpdate>; mappedCompany: string | undefined };

/**
 * One conditional write of a hint to the row as read. The company is the row's own, else the mapping's. Without a company, or when the row's due entry is already woken and due no later, only the row is updated; otherwise the
 * row's update and the move of its due entry to the woken band are one transaction. A condition that failed (another writer moved the row) throws, for the caller to read the row again.
 */
async function writeHint(input: Pick<GithubCoreWebhookInput, "documentClient" | "tableName">, write: HintWrite): Promise<void> {
  const { key, row, update } = write;
  const companyId = typeof row["companyId"] === "string" ? row["companyId"] : write.mappedCompany;
  const fromSk = typeof row["dueSk"] === "string" ? row["dueSk"] : undefined;
  const from = mergeDueEntryOf(fromSk);
  const dueAt = update.values[":next"] as number;
  if (companyId === undefined || (isWokenBand(from?.band) && from!.atMs <= dueAt)) {
    await input.documentClient.send(new UpdateCommand({ TableName: input.tableName, Key: key, UpdateExpression: `SET ${update.sets.join(", ")}`, ConditionExpression: update.condition,
      ExpressionAttributeNames: { "#kind": "kind" }, ExpressionAttributeValues: update.values }));
    return;
  }
  await input.documentClient.send(new TransactWriteCommand({ TransactItems: dueMoveItems(input.tableName, write, { companyId, fromSk, dueAt }) }));
}

/**
 * The transaction that wakes a row and moves its due entry (if any) to the woken band, due at `dueAt`, conditional on the row still naming the entry it was read with. Batch GH: a row no job has read yet (no `lastAttemptAt`)
 * goes to the first-read band instead, so its first job is not hidden behind the older woken rows (`merge-due.ts`).
 */
function dueMoveItems(tableName: string, write: HintWrite, move: { companyId: string; fromSk: string | undefined; dueAt: number }) {
  const { key, taskId, update, row } = write;
  const { companyId, fromSk, dueAt } = move;
  const band = typeof row["lastAttemptAt"] === "number" ? "W" : "F";
  const toSk = mergeDueSk(band, dueAt, taskId);
  const names = fromSk === undefined ? "attribute_not_exists(dueSk)" : "dueSk = :fromSk";
  return [
    { Update: { TableName: tableName, Key: key, UpdateExpression: `SET ${[...update.sets, "dueSk = :toSk", "companyId = :company"].join(", ")}`, ConditionExpression: `${update.condition} AND ${names}`,
      ExpressionAttributeNames: { "#kind": "kind" }, ExpressionAttributeValues: { ...update.values, ":toSk": toSk, ":company": companyId, ...(fromSk === undefined ? {} : { ":fromSk": fromSk }) } } },
    ...(fromSk === undefined ? [] : [{ Delete: { TableName: tableName, Key: { pk: mergeDuePk(companyId), sk: fromSk } } }]),
    { Put: { TableName: tableName, Item: { pk: mergeDuePk(companyId), sk: toSk, entityType: MERGE_DUE_ENTITY, companyId, taskId, band, atMs: dueAt, ...(band === "F" ? { firstRead: true } : {}) } } },
  ];
}

// ---- a review comment as a request (ONE-PLAN 1210)

const Author = z.object({ login: z.string().min(1).max(100), id: Positive, type: z.string().max(40) }).passthrough();
/** The names a person writes to speak to Rovara (`@rovara`, and the beta app's own, `@rovara-beta`): a comment is a request only when it mentions one, or is a review that asks for changes (PLAN C.7). */
export const ROVARA_MENTION_NAMES: readonly string[] = ["rovara", "rovara-beta"];
/**
 * What a person wrote in their own words: quoted lines (`> ...`, a reply that quotes Rovara's own earlier comment), fenced code blocks (``` or ~~~, an unclosed one runs to the end, as GitHub shows it), indented code blocks and inline code
 * are cut out, because a name inside them is shown, not spoken to. Pure.
 */
export function proseOf(body: string): string {
  const state: ProseState = { fence: undefined, afterBlank: true, inCode: false, inList: false };
  const kept = body.split(/\r?\n/u).filter((line) => !dropsLine(line, state));
  return kept.join("\n").replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu, " ");
}

/** Where the reader is in the comment: inside a fence, inside an indented code block, just after a blank line, under a list item. */
interface ProseState { fence: { char: string; size: number } | undefined; afterBlank: boolean; inCode: boolean; inList: boolean }
const isBlank = (line: string): boolean => line.trim() === "";
const isIndented = (line: string): boolean => /^(?: {4}|\t)/u.test(line);
const fenceOpening = (line: string): { char: string; size: number } | undefined => {
  const open = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/u.exec(line)?.[1];
  return open === undefined ? undefined : { char: open.slice(0, 1), size: open.length };
};
const closesFence = (line: string, fence: { char: string; size: number }): boolean => {
  const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line)?.[1];
  return close !== undefined && close.startsWith(fence.char) && close.length >= fence.size;
};

/** An indented code block (4 spaces or a tab) starts after a blank line or at the top, never inside a paragraph, and not under a list item (there the indent only continues the item). */
function dropsIndentedCode(line: string, state: ProseState): boolean {
  const blank = isBlank(line);
  const indented = isIndented(line);
  if (state.inCode && (blank || indented)) { state.afterBlank = blank; return true; }
  state.inCode = false;
  if (!indented || blank || !state.afterBlank || state.inList) return false;
  state.inCode = true;
  state.afterBlank = false;
  return true;
}

/** Whether one line is not the person's own words (code or a quotation); moves the reader along. */
function dropsLine(line: string, state: ProseState): boolean {
  if (state.fence !== undefined) {
    if (closesFence(line, state.fence)) state.fence = undefined;
    return true;
  }
  if (dropsIndentedCode(line, state)) return true;
  const opening = fenceOpening(line);
  if (opening !== undefined || /^ {0,3}>/u.test(line)) {
    state.fence = opening;
    state.afterBlank = false;
    return true;
  }
  const blank = isBlank(line);
  if (/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/u.test(line)) state.inList = true;
  else if (state.afterBlank && !blank && !isIndented(line)) state.inList = false;
  state.afterBlank = blank;
  return false;
}
/** A name is written as the App's slug or as its bot login (`slug[bot]`); both are matched as `@slug`, with an optional `[bot]`. */
const nameOf = (name: string): string => name.replace(/\[bot\]$/iu, "").replace(/[^A-Za-z0-9-]/gu, "");
const mentionsRovara = (body: string, names: readonly string[]): boolean => {
  const prose = proseOf(body);
  return names.some((name) => nameOf(name) !== "" && new RegExp(`(?:^|[^A-Za-z0-9_\\-])@${nameOf(name)}(?:\\[bot\\])?(?![A-Za-z0-9_-])`, "iu").test(prose));
};

/**
 * The names a mention is matched against, from the LIVE App slug: the slug, its bot login (`<slug>[bot]`) and the defaults (so a slug that differs from the product's name still answers to it, and a lookup that fails
 * leaves the defaults). Remembered for ten minutes, a failure for one, so a flood of deliveries asks GitHub at most that often. Never throws.
 */
export function liveMentionNames(appSlug: () => Promise<string>, now: () => number = Date.now): () => Promise<readonly string[]> {
  let cached: { names: readonly string[]; until: number } | undefined;
  return async () => {
    const at = now();
    if (cached !== undefined && cached.until > at) return cached.names;
    let names = ROVARA_MENTION_NAMES;
    let ttl = 60_000;
    try {
      const slug = (await appSlug()).trim().toLowerCase();
      if (slug !== "") { names = [...new Set([slug, `${slug}[bot]`, ...ROVARA_MENTION_NAMES])]; ttl = 600_000; }
    } catch { /* the defaults stand */ }
    cached = { names, until: at + ttl };
    return names;
  };
}
/** At most this many characters of a comment are handed on (the message path refuses a longer one in plain words; a comment longer than that is cut, never refused here). */
const REVIEW_TEXT_MAX = 4_000;

/**
 * The comment a delivery names, when it is a person's explicit request: a new inline review comment or a submitted review that MENTIONS Rovara, or a submitted review that asks for changes. Chatter between people (an
 * unmentioned comment, a thread reply that does not mention Rovara, a plain review comment) is not a request and is not answered; the sweep still collects it as feedback. Pure.
 */
export function reviewCommentOf(event: GithubCoreEvent, payload: ParsedPayload, taskId: string, names: readonly string[] = ROVARA_MENTION_NAMES): ReviewCommentEvent | undefined {
  const number = payload.pull_request?.number;
  const named = namedComment(event, payload);
  if (number === undefined || named === undefined) return undefined;
  const author = Author.safeParse(named.comment.user);
  const body = named.comment.body;
  if (!author.success || typeof body !== "string" || body.trim() === "") return undefined;
  const asksForChanges = !named.inline && String(payload.review?.state ?? "").toLowerCase() === "changes_requested";
  if (!asksForChanges && !mentionsRovara(body, names)) return undefined;
  return {
    taskId, repositoryUrl: `https://github.com/${payload.repository.full_name}`, number, kind: named.inline ? "review_comment" : "review", commentId: reviewCommentIdOf(named.comment.id), body: body.slice(0, REVIEW_TEXT_MAX),
    author: { login: author.data.login, id: String(author.data.id), type: author.data.type }, ...placeOf(named.comment),
  };
}

/** The comment or review text a delivery names: a NEW inline review comment, or a SUBMITTED review. Anything else (an edit, a delete, another event) names none. */
function namedComment(event: GithubCoreEvent, payload: ParsedPayload): { comment: NonNullable<ParsedPayload["comment"]> | NonNullable<ParsedPayload["review"]>; inline: boolean } | undefined {
  if (payload.action === "created" && event === "pull_request_review_comment" && payload.comment != null) return { comment: payload.comment, inline: true };
  if (payload.action === "submitted" && event === "pull_request_review" && payload.review != null) return { comment: payload.review, inline: false };
  return undefined;
}

/** Where an inline comment sits (the file and line), when it says; absent keys, never nulls. */
function placeOf(comment: Readonly<Record<string, unknown>>): { path?: string; line?: number } {
  return { ...(typeof comment.path === "string" ? { path: comment.path.slice(0, 300) } : {}), ...(typeof comment.line === "number" ? { line: comment.line } : {}) };
}

const eventHashOf = (input: GithubCoreWebhookInput): string => createHash("sha256").update(input.eventName, "utf8").update("\0").update(input.rawBody, "utf8").digest("hex");

/** The names to match: the input's list, or what its reader says (read only for a comment that could be a request); a reader that fails leaves the defaults. */
async function namesOf(input: GithubCoreWebhookInput): Promise<readonly string[]> {
  const names = input.mentionNames;
  if (typeof names !== "function") return names ?? ROVARA_MENTION_NAMES;
  try { return await names(); } catch { return ROVARA_MENTION_NAMES; }
}

/** The reservation rows of one request: written once each (a conditional put), so a repeat finds them and does nothing. All expire with the delivery rows. */
async function reserveOnce(input: GithubCoreWebhookInput, installationId: number, keys: readonly RequestKey[]): Promise<boolean> {
  const nowMs = input.now();
  const expires = Math.floor(nowMs / 1000) + GITHUB_DELIVERY_TTL_SECONDS;
  const at = new Date(nowMs).toISOString();
  try {
    await input.documentClient.send(new TransactWriteCommand({ TransactItems: keys.map((key) => ({ Put: { TableName: input.tableName,
      Item: { ...key, entityType: "GITHUB_WEBHOOK_REQUEST", installationId, receivedAt: at, [INDEX_EXPIRY_ATTRIBUTE]: expires }, ConditionExpression: "attribute_not_exists(pk)" } })) }));
    return true;
  } catch (error) {
    if (isConditional(error)) return false;
    throw error;
  }
}

/** Takes the reservations back (a request that could not be handled is not taken for a repeat); best effort. */
async function unreserve(input: GithubCoreWebhookInput, keys: readonly RequestKey[]): Promise<void> {
  for (const key of keys) await input.documentClient.send(new DeleteCommand({ TableName: input.tableName, Key: key })).catch(() => undefined);
}

/** One comment is answered at most once, whatever delivery id carries it. */
const commentRequestKey = (installationId: number, repositoryId: number, event: ReviewCommentEvent): RequestKey => ({ pk: `GITHUB_REQUEST#${installationId}#${repositoryId}#${event.kind}:${event.commentId}`, sk: "META" });
type RequestKey = { pk: string; sk: "META" };

/** Hands the comment to the company's runtime as a request. Everything that can go wrong is a log line with fixed words (never the comment): the wake already happened and the sweep still collects the comment. */
async function tellReviewRequest(input: GithubCoreWebhookInput, mapped: Mapped, payload: ParsedPayload): Promise<void> {
  if (input.onReviewRequest === undefined || namedComment(input.eventName, payload) === undefined) return;
  try {
    const event = reviewCommentOf(input.eventName, payload, mapped.taskId, await namesOf(input));
    if (event === undefined) return;
    // The comment id is reserved BEFORE the permission and identity reads and the reply, so a body redelivered under a fresh id, or a mention edited into the same comment, is not read for or answered twice.
    const keys = [commentRequestKey(mapped.installationId, mapped.repositoryId, event)];
    if (!await reserveOnce(input, mapped.installationId, keys)) { input.log({ event: "github_webhook.review_request_repeated" }); return; }
    await handOn(input, mapped, event, keys);
  } catch (error) {
    input.log({ event: "github_webhook.review_request_failed", error: error instanceof Error ? error.name : "unknown" });
  }
}

/** The one call to the company's runtime. A throw takes the reservations back (and is the caller's to log), so the operator's redelivery is tried again. */
async function handOn(input: GithubCoreWebhookInput, mapped: Mapped, event: ReviewCommentEvent, keys: readonly RequestKey[]): Promise<void> {
  try {
    const result = await input.onReviewRequest!(mapped.companyId, event);
    input.log({ event: "github_webhook.review_request", outcome: result?.outcome ?? "not_served", kind: event.kind });
  } catch (error) {
    await unreserve(input, keys);
    throw error;
  }
}

/**
 * A throttled delivery is answered THROTTLED and GitHub does not send it again, so a person's explicit request in it (a mention, or a review that asks for changes) is still handed on, and answered in the thread; only the
 * wake is dropped (the sweep reads the pull request anyway). It is never free: in this order, before any mapping read, permission read or reply, (1) the rescue's own per-installation limit in memory, (2) the same in the
 * table, (3) the reservation of the delivery id, the body and the comment id, so a repeated, redelivered or fresh-id copy of the same mention stops at one write. Only then is the task mapped (when the throttle came
 * before the mapping) and the request handed on.
 */
async function rescueRequest(input: GithubCoreWebhookInput, payload: ParsedPayload, hit: Hit, known?: Mapped): Promise<void> {
  if (input.onReviewRequest === undefined || namedComment(input.eventName, payload) === undefined) return;
  try {
    const found = reviewCommentOf(input.eventName, payload, "-", await namesOf(input));
    if (found === undefined) return;
    const installationId = payload.installation.id;
    const limit = input.rescuePerMinute ?? GITHUB_RESCUE_PER_MINUTE;
    if (overMemoryLimit(installationId, input.now(), limit, rescueWindows)) { input.log({ event: "github_webhook.rate_limited", where: "rescue_memory" }); return; }
    if (await overDurableLimit(input, installationId, limit, "rescue")) { input.log({ event: "github_webhook.rate_limited", where: "rescue_table" }); return; }
    const keys: RequestKey[] = [{ pk: `GITHUB_RESCUE#${input.deliveryId}`, sk: "META" }, { pk: `GITHUB_RESCUE_BODY#${eventHashOf(input)}`, sk: "META" }, commentRequestKey(installationId, payload.repository.id, found)];
    if (!await reserveOnce(input, installationId, keys)) { input.log({ event: "github_webhook.review_request_repeated" }); return; }
    try {
      const mapped = known ?? await map(input, payload, hit);
      if (typeof mapped !== "string") await handOn(input, mapped, { ...found, taskId: mapped.taskId }, keys);
    } catch (error) {
      await unreserve(input, keys);
      throw error;
    }
  } catch (error) {
    input.log({ event: "github_webhook.review_request_failed", error: error instanceof Error ? error.name : "unknown" });
  }
}

// ---- the entry point

const refuse = (log: GithubCoreWebhookInput["log"], reason: GithubIgnoredReason, event: GithubCoreEvent, ids?: { installationId: number; deliveryId: string }): GithubCoreOutcome => {
  log({ event: "github_webhook.ignored", reason, hook: event, ...(ids === undefined ? {} : ids) });
  return { kind: "ignored", reason };
};

/** The reasons whose log line also names the installation (an integer from the signed payload) and GitHub's delivery id (shape-checked by the route), so an operator can tell whose deliveries are dropped. Never a name or a word. */
const IDENTIFIED_REASONS: ReadonlySet<GithubIgnoredReason> = new Set<GithubIgnoredReason>(["unknown_installation", "installation_unbound", "installation_inactive", "no_link"]);

/** One verified delivery of a pull request, review, comment, check or status event. */
export async function receiveCoreGithubWebhook(input: GithubCoreWebhookInput): Promise<GithubCoreOutcome> {
  let raw: unknown;
  try { raw = JSON.parse(input.rawBody); } catch { return refuse(input.log, "malformed", input.eventName); }
  const parsed = Payload.safeParse(raw);
  if (!parsed.success) return refuse(input.log, "malformed", input.eventName);
  const hit = hitOf(input.eventName, parsed.data);
  if (hit === "malformed") return refuse(input.log, "malformed", input.eventName);
  if (hit === undefined) return refuse(input.log, "unsupported_action", input.eventName);
  const own = await ownWrite(input, parsed.data);
  if (own !== undefined) return refuse(input.log, own, input.eventName);
  const limit = input.perMinute ?? GITHUB_WEBHOOK_PER_MINUTE;
  if (overMemoryLimit(parsed.data.installation.id, input.now(), limit)) { input.log({ event: "github_webhook.rate_limited", where: "memory" }); await rescueRequest(input, parsed.data, hit); return { kind: "throttled" }; }
  const mapped = await map(input, parsed.data, hit);
  if (typeof mapped === "string") return refuse(input.log, mapped, input.eventName, IDENTIFIED_REASONS.has(mapped) ? { installationId: parsed.data.installation.id, deliveryId: input.deliveryId } : undefined);
  if (await overDurableLimit(input, mapped.installationId, limit)) { input.log({ event: "github_webhook.rate_limited", where: "table" }); await rescueRequest(input, parsed.data, hit, mapped); return { kind: "throttled" }; }
  // GitHub signs the body, not X-GitHub-Event: the event name is bound into the replay identity, so a body signed for one event cannot be replayed as another.
  const eventHash = eventHashOf(input);
  if (await reserve(input, mapped, eventHash) === "duplicate") {
    input.log({ event: "github_webhook.duplicate", hook: input.eventName });
    return { kind: "duplicate", deliveryId: input.deliveryId };
  }
  let wake: "woken" | "coalesced" | "no_row";
  try {
    wake = await hintTrackingRow(input, mapped.taskId, input.now(), { kind: hit.kind, due: hit.due, companyId: mapped.companyId, ...(byPerson(input.eventName, parsed.data) ? { human: true } : {}) });
  } catch (error) {
    await release(input, eventHash);
    throw error;
  }
  input.log({ event: "github_webhook.accepted", deliveryId: input.deliveryId, hook: input.eventName, ...(parsed.data.action === undefined ? {} : { action: parsed.data.action }), wake });
  await tellReviewRequest(input, mapped, parsed.data);
  return { kind: "accepted", deliveryId: input.deliveryId, wake };
}
