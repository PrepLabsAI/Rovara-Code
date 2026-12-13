// CONNECTORS J5 (owner decision 2026-12-13: approve and answer from the ticket like Slack): the hosted Jira COMMENT reader. A Jira ticket sends no reliable "comment" event Rovara can trust, so the tick reads: for each company with a working Jira
// connection, the issues of its mapped Jira projects that changed lately, and for those with a running Rovara task, the new comments by people. A comment that is a command (`approve`, `reject`, `changes: ...`, `answer: ...`, `merge`, `stop`) is a PRESS of
// the one action door as the member the Jira account is linked to; any other comment is a message to the task (the owner's rule, the one path every channel uses). Each comment is taken once (a claim by its id); a comment of Rovara's own account or of
// an automation is nobody's. The answer is said as ONE comment on the ticket, and a refusal to a person is said once per person per ticket.
import { when, type DocumentStore, type OrgId } from "@agentx/contracts";
import { INDEX_EXPIRY_ATTRIBUTE } from "@agentx/contracts";
import { parseTicketCommand, type TicketCommentAnswer } from "./ticket-press.js";
import { intakeSystemOf } from "@agentx/contracts";
import { listAllIntakeSources } from "../intake/sources.js";
import type { IntakeTable } from "../intake/store.js";
import { JIRA_KEY, type JiraTracker } from "../../plugins/tracker/jira/index.js";
import { jiraScopeOf } from "./jira-source.js";
import { sendTicketComment } from "../notifier/sender.js";

const KEEP_SECONDS = 14 * 86_400;
/** Comment pages read for one ticket in one tick (100 a page). */
const COMMENT_PAGES_MAX = 10;
/** How long one tick of the comment reader may take (the scheduled call shares the broker's 30 seconds with the source poll's 15). */
export const JIRA_COMMENTS_TICK_BUDGET_MS = 10_000;
const part = /^[A-Za-z0-9._:-]{1,100}$/u;

/** Whether this is the FIRST refusal said to this person on this ticket (remembered 30 days, ids only): true once, false after. A fault is the caller's. */
export async function takeRefusalNotice(store: Pick<DocumentStore, "put">, now: () => number, companyId: string, connector: string, ticket: string, accountId: string): Promise<boolean> {
  if (!part.test(ticket) || !part.test(accountId)) return true;
  const result = await store.put({ item: { pk: `REFUSAL_TOLD#${companyId}#${connector}`, sk: `${ticket}#${accountId}`, entityType: "SOURCE_REFUSAL_TOLD", told: new Date(now()).toISOString(), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(now() / 1000) + 30 * 86_400 }, condition: when.absent() });
  return result.applied;
}

export interface JiraCommentsDeps {
  table: IntakeTable;
  /** One company's Jira tracker (over its connection), or undefined when it has none that works. */
  trackerFor(companyId: OrgId): Promise<JiraTracker | undefined>;
  /** The company's site (the account tenant), or undefined. */
  tenantOf(companyId: OrgId): Promise<string | undefined>;
  /** Whether the ticket has a running Rovara task, and the host's two moves for a comment. */
  hasTask(companyId: OrgId, ticket: { id: string; url: string }): Promise<boolean>;
  press(companyId: OrgId, input: { connector: string; tenant: string; accountId: string; ticket: { id: string; url: string; container: string }; commentId: string; text: string }): Promise<TicketCommentAnswer | undefined>;
  message(companyId: OrgId, input: { account: { provider: string; tenant: string; accountId: string }; ticket: { id: string; url: string }; activityId: string; text: string; system: "jira"; stop: false }): Promise<{ outcome: string; words?: string } | undefined>;
  log(event: string, fields: Record<string, unknown>): void;
}

export interface JiraCommentsReport { companies: number; issues: number; comments: number; pressed: number; messaged: number; skipped: number }

const REFUSALS: ReadonlySet<string> = new Set(["not_linked", "not_confirmed", "not_yours", "not_found"]);

/**
 * The Jira project keys each company reads, company by company. The tick is bounded, so past its budget the rest wait for the next minute: the order turns each minute, so a slow company never keeps the same others waiting for ever.
 */
async function jiraProjectsByCompany(table: IntakeTable): Promise<Array<[OrgId, Set<string>]>> {
  const keysOf = new Map<OrgId, Set<string>>();
  for (const record of await listAllIntakeSources(table)) {
    if (intakeSystemOf(record.ref) !== "jira" || record.ref.connection === undefined) continue;
    const keys = keysOf.get(record.orgId) ?? new Set<string>();
    keys.add(record.ref.connection);
    keysOf.set(record.orgId, keys);
  }
  const companies = [...keysOf.entries()];
  const turn = companies.length === 0 ? 0 : Math.floor(table.now() / 60_000) % companies.length;
  return [...companies.slice(turn), ...companies.slice(0, turn)];
}

/** One tick of the comment reader, over every company that has a Jira source. Never throws for one company's fault: it is counted and logged by name, and the next tick reads again. */
export async function runJiraCommentsTick(deps: JiraCommentsDeps, options: { sinceMinutes?: number; issuesPerCompany?: number; budgetMs?: number } = {}): Promise<JiraCommentsReport> {
  const deadline = deps.table.now() + (options.budgetMs ?? JIRA_COMMENTS_TICK_BUDGET_MS);
  const report: JiraCommentsReport = { companies: 0, issues: 0, comments: 0, pressed: 0, messaged: 0, skipped: 0 };
  for (const [companyId, projects] of await jiraProjectsByCompany(deps.table)) {
    if (deps.table.now() >= deadline) { report.skipped += 1; continue; }
    try {
      const tracker = await deps.trackerFor(companyId);
      const tenant = await deps.tenantOf(companyId);
      if (tracker === undefined || tenant === undefined) { report.skipped += 1; continue; }
      report.companies += 1;
      await readCompany(deps, report, { companyId, tracker, tenant, projects: [...projects], sinceMinutes: options.sinceMinutes ?? 10, limit: options.issuesPerCompany ?? 30, deadline });
    } catch { report.skipped += 1; deps.log("jira_comments.company_failed", { companyId }); }
  }
  return report;
}

async function readCompany(deps: JiraCommentsDeps, report: JiraCommentsReport, input: { companyId: OrgId; tracker: JiraTracker; tenant: string; projects: string[]; sinceMinutes: number; limit: number; deadline: number }): Promise<void> {
  const scope = jiraScopeOf(input.companyId);
  const keys = await input.tracker.updatedKeys({ projects: input.projects, sinceMinutes: input.sinceMinutes, limit: input.limit }, scope);
  const since = new Date(deps.table.now() - (input.sinceMinutes + 1) * 60_000).toISOString();
  for (const key of keys) {
    if (!JIRA_KEY.test(key) || deps.table.now() >= input.deadline) continue;
    const ticket = { id: key, url: `https://${input.tenant}/browse/${key}` };
    if (!await deps.hasTask(input.companyId, ticket)) continue;
    report.issues += 1;
    // Jira answers comments oldest first, 100 a page: a long ticket's new comments are on its last pages, so every page is read (to a cap), never only the first.
    for (let page: number | undefined = 1, read = 0; page !== undefined && read < COMMENT_PAGES_MAX; read += 1) {
      const answer = await input.tracker.comments!({ tracker: "jira", id: key, url: ticket.url }, { since, page }, scope);
      for (const comment of answer.comments) await readComment(deps, report, { ...input, ticket, key, scope }, comment);
      page = answer.nextPage;
    }
  }
}

/** One comment by a person: taken once, handled, and given back when handling fails. */
async function readComment(deps: JiraCommentsDeps, report: JiraCommentsReport, input: Parameters<typeof handleComment>[2] & { companyId: OrgId }, comment: Parameters<typeof handleComment>[3] & { author: { isBot: boolean } }): Promise<void> {
  if (comment.author.isBot || comment.author.hostUserId === undefined) return;
  report.comments += 1;
  const claim = await takeComment(deps, input.companyId, comment.id);
  if (claim === undefined) return;
  try {
    await handleComment(deps, report, input, comment);
  } catch (error) {
    // Given back: the next tick reads the comment again (a message is saved once by its id, a press once by its comment).
    await deps.table.store.delete({ key: claim }).catch(() => undefined);
    throw error;
  }
}

/** Takes a comment once (a claim by its id, kept 14 days): the claim's key, or undefined when it was already taken. */
async function takeComment(deps: JiraCommentsDeps, companyId: string, commentId: string): Promise<{ pk: string; sk: string } | undefined> {
  const claim = { pk: `JIRA_COMMENT#${companyId}`, sk: commentId };
  const taken = await deps.table.store.put({ item: { ...claim, entityType: "JIRA_COMMENT_TAKEN", at: new Date(deps.table.now()).toISOString(), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(deps.table.now() / 1000) + KEEP_SECONDS }, condition: when.absent() });
  return taken.applied ? claim : undefined;
}

async function handleComment(deps: JiraCommentsDeps, report: JiraCommentsReport, input: { companyId: OrgId; tracker: JiraTracker; tenant: string; ticket: { id: string; url: string }; key: string; scope: ReturnType<typeof jiraScopeOf> }, comment: { id: string; author: { hostUserId?: string | undefined }; body: string }): Promise<void> {
  const accountId = comment.author.hostUserId!;
  const say = async (words: string): Promise<void> => { await sendTicketComment(input.tracker, { tracker: "jira", id: input.key, url: input.ticket.url }, words, input.scope, { key: `comment-outcome:${comment.id}` }); };
  if (parseTicketCommand(comment.body) !== undefined) {
    const pressed = await deps.press(input.companyId, { connector: "jira", tenant: input.tenant, accountId, ticket: { ...input.ticket, container: input.key.split("-")[0]! }, commentId: comment.id, text: comment.body.trim() });
    if (pressed !== undefined && pressed.outcome !== "no_task" && pressed.outcome !== "not_a_command") {
      report.pressed += 1;
      if (pressed.outcome === "refused" && REFUSALS.has(pressed.reason) && !await takeRefusalNotice(deps.table.store, deps.table.now, input.companyId, "jira", input.key, accountId)) return;
      await say(pressed.said);
      return;
    }
  }
  // Not a command: an ordinary message to the task (the owner's rule decides; a refusal is never said to a comment that is not addressed to Rovara).
  const outcome = await deps.message(input.companyId, { account: { provider: "jira", tenant: input.tenant, accountId }, ticket: input.ticket, activityId: comment.id, text: comment.body.trim(), system: "jira", stop: false });
  // An account an admin linked and the member has not confirmed is not delivered as a message (it could read as asking for changes): it is told so ONCE per ticket and person, the same words as a refused press.
  if (outcome?.outcome === "refused" && outcome.words !== undefined) {
    if (await takeRefusalNotice(deps.table.store, deps.table.now, input.companyId, "jira", input.key, accountId)) await say(outcome.words);
    return;
  }
  if (outcome !== undefined) report.messaged += 1;
}
