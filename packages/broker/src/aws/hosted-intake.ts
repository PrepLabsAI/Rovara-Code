// Lead 2 L2-4 (DEC 254o c): the tracker intake on a hosted install, so the Linear app's routed events (guided onboarding PR 20, linear-app-intake.ts) start work on hosted Code.
//
// Per company, from that company's core runtime only (never the install's or another company's):
//   - the engine's ports (`intakePortsOf`): the company's store, its task access (`hostedTaskAccess.checkStart`: live membership and the project grant), its task flow's `start` as
//     the member, and the install's ticket fence key (derived from the callback signing key, so a ticket's author cannot guess the fence);
//   - who a Linear account is: the company's own account links (linear-account-links.ts), counted only while the company is connected to that Linear workspace, then the person read
//     live; any other account is nobody, so the ticket waits;
//   - the waiting list and "Start" / "Not this one" for the routes (core-host/intake-routes.ts, which decide WHO may); "Start" runs as the member who pressed it, through the same engine
//     path the laptop uses (`startWaitingIntake`), so the member's own right to start work on the project is checked again by the start;
//   - the ticket write-back's tracker: the company's OWN Linear connection (`linearCompanyTracker(companyId)`); no install-wide tracker is ever used for a company's tickets. What is written is the one notifier's (`aws/hosted-notifier.ts`).
// A company whose new tasks do not start on the core has no intake here (`intakeFor` is undefined, so the webhook logs `linear.intake_not_wired` and nothing starts).
import { createHash, createHmac } from "node:crypto";
import {
  OrgIdSchema, companyLog, type AuditSink, type DocumentStore, type IdentityProvider, type IntakeWaitingList, type OrgId, type OrgRole, type Principal, type Tracker,
} from "@agentx/contracts";
import { dismissIntakeItem, intakePortsOf, listWaitingIntakeItems, readIntakeItem, startWaitingIntake, type IntakePorts } from "../core/intake/index.js";
import { HOSTED_SEED_TICKET_UPDATES, seedTicketUpdatesIfUnset, ticketStartedShared } from "../core/ticket-updates/index.js";
import { taskLogMilestoneHandler, type TaskLogMilestoneDeps } from "../core/task-log/milestones.js";
import type { TaskLogHooks } from "../core/task-log/hooks.js";
import { taskSharedOf } from "../core/task-log/task-shared.js";
import { taskKey } from "../core/task-flow/keys.js";
import type { CodeMilestoneHandler } from "../core/milestones/milestones.js";
import { developerIdOf } from "../core/sessions/create.js";
import type { SessionMembers } from "../core/sessions/access.js";
import { HOSTED_IDENTITY_PROVIDER } from "../core-host/hosted-modules.js";
import type { StartExtras, StartExtrasInput, TaskAccess } from "../core/task-flow/deps.js";
import type { TaskFlow } from "../core/task-flow/flow.js";
import { waitingViewOf } from "../core-host/app/intake.js";
import { deliverTicketPrompt, type TicketPromptInput, type TicketPromptOutcome } from "../core-host/ticket-messages.js";
import { createSessionStartExtras } from "../core-host/app/session-start.js";
import { isSystemPrincipal } from "../core/system-runs/access.js";
import { linearLinkResolver } from "./linear-account-links.js";
import type { CoreTaskEntry } from "./engine-boundary.js";
import { accountLinkOf, linkMayDecide } from "../core/people/account-links.js";
import { NOT_CONFIRMED_WORDS } from "../core/sources/ticket-press.js";
import { pressFromTicketComment, type TicketCommentAnswer } from "../core/sources/ticket-press.js";
import { sessionForSurface } from "../core/sessions/bindings.js";
import { linearCompanyTracker } from "./linear-app-intake.js";
import type { LinearConnections } from "./linear-connections.js";

/** The pieces of one company's core runtime the intake uses. */
export interface HostedIntakeCompany {
  store: DocumentStore;
  access: Pick<TaskAccess, "checkStart">;
  flow: Pick<TaskFlow, "start" | "deps">;
  /** The hosted identity point: a member of THIS company, read live (membership and the sign-in record). */
  identity: Pick<IdentityProvider, "getPrincipal">;
  audit: Pick<AuditSink, "record">;
  /** The person's membership, read live: its role is what lets a company owner or admin stop a ticket's task from Linear, as on the website. Absent: no company role. */
  membershipOf?: ((personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined>) | undefined;
  /** Tells the company's one notifier that a task started from a ticket (it then writes the ticket's first comment). Best effort. Absent: the next change of the task tells it. */
  told?: ((taskId: string) => Promise<void>) | undefined;
}

export interface HostedIntakeDeps {
  /** The company's runtime pieces, or undefined when its new tasks do not start on the core. A runtime that cannot be built throws (a retry may pass). */
  companyFor(companyId: OrgId): Promise<HostedIntakeCompany | undefined>;
  connections: Pick<LinearConnections, "connection">;
  /** CONNECTORS J5: the task action door (the core entry's `taskActions` and `taskAction`), asked late (the root is built after the intake). Absent: a comment that is a command is an ordinary message. */
  door?: (() => Pick<CoreTaskEntry, "taskActions" | "taskAction"> | undefined) | undefined;
  /** CONNECTORS J5: the member a ticket account of another source is (Jira's: `core/sources/jira-identity.ts`), by connector. Linear's is read here. */
  accountResolvers?: Readonly<Record<string, (companyId: string, account: { provider: string; tenant: string; accountId: string }, principalOf: (orgId: string, personId: string) => Promise<Principal | undefined>, store: Pick<DocumentStore, "get">, options?: { actAt?: string | undefined }) => Promise<Principal | undefined>>> | undefined;
  /** `intakeFenceKeyOf(callback signing key)`. */
  fenceKey: Uint8Array;
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
}

export type HostedIntakeStart =
  | { outcome: "started"; taskId: string; sessionId?: string | undefined }
  | { outcome: "waiting"; reason: string }
  | { outcome: "duplicate"; state: string }
  | { outcome: "not_found" }
  | { outcome: "forbidden" };

/** What the routes call, for a company and project they have already checked the caller against. */
export interface HostedIntake {
  /**
   * The engine's ports for one company's deliveries (no presser), or undefined: no intake for that company here. `actAt` (R1 + L1 6.2b): the time of the act the ports are for; a Linear account linked AFTER it is not the
   * member's consent for that act, so it resolves to nobody (the ticket waits as unlinked).
   */
  intakeFor(companyId: OrgId, options?: { actAt?: string | undefined }): Promise<IntakePorts | undefined>;
  /**
   * A person's follow-up in a ticket's agent session (a message to the ticket's running task, or Linear's stop signal), as the account Linear names. Undefined: no intake for this company here. The words of an outcome are
   * the caller's to say; none carries the message.
   */
  deliverPrompt(companyId: OrgId, input: TicketPromptInput): Promise<TicketPromptOutcome | undefined>;
  /**
   * CONNECTORS J5: a comment on a ticket, read as a command: pressed on the one action door as the member the account is linked to. `no_task`: the ticket has no running Rovara task (nothing is said). Undefined: no door or no intake for this
   * company here (the comment is then an ordinary message).
   */
  pressFromComment(companyId: OrgId, input: { connector: string; tenant: string; accountId: string; ticket: { id: string; url: string; container: string }; commentId: string; text: string }): Promise<TicketCommentAnswer | undefined>;
  /** CONNECTORS J5: whether a ticket has a running Rovara task (the comment reader reads only such tickets' comments). */
  hasTaskForTicket(companyId: OrgId, input: { system: string; id: string; url: string }): Promise<boolean>;
  /** Whether this member, read live, may start work on the project (the engine's `mayStart`): what makes Start available to them. */
  mayStart(companyId: OrgId, project: string, personId: string): Promise<boolean>;
  /** The project's waiting tickets (the laptop's list shape; a hosted project has no polled sources). */
  waiting(companyId: OrgId, project: string): Promise<IntakeWaitingList>;
  /** "Start" by this member: the work is theirs. */
  start(companyId: OrgId, project: string, itemId: string, personId: string): Promise<HostedIntakeStart>;
  /**
   * A project that just got its first tracker team (the one place a hosted project first gets tracker intake): when it has NO ticket-updates settings saved, saves the new-hosted-project default (`HOSTED_SEED_TICKET_UPDATES`,
   * level "full", the ticket's status moved as the work goes), once, conditionally, so a saved choice (even a saved status_only) is never overwritten and two adds at once save once. "no_intake": this company's tasks do not start on the core, so nothing is saved.
   */
  seedTicketUpdates(companyId: OrgId, project: string, personId: string): Promise<"seeded" | "kept" | "no_intake">;
  /** "Not this one" by this member. `false`: no such waiting ticket. */
  dismiss(companyId: OrgId, project: string, itemId: string, personId: string): Promise<boolean>;
}

/**
 * The hosted flow's `startExtras`: every person's start (the web app, Slack, the API, or intake) writes the task's session in the start's own transaction, exactly as the laptop does
 * (`createSessionStartExtras`), so the session controls (retry, close, the log) reach every hosted core task. A start that carries a ticket (only intake sets one) also writes its ticket
 * binding there, so the engine's one-session-per-ticket rule and the write-back find the ticket. A start by a system owner (Rovara's own unattended runs) gets nothing added: it has no
 * person to own a session. `_options` is accepted (and no longer needed) so a caller that still says where chat threads are served compiles unchanged.
 */
export function ticketSessionStartExtras(companyId: OrgId, _options: { chatThreads?: boolean } = {}): (input: StartExtrasInput) => StartExtras {
  void _options;
  const session = createSessionStartExtras(OrgIdSchema.parse(companyId));
  return (input) => (isSystemPrincipal(input.principal) ? { items: [] } : session(input));
}

/** The ticket fence key of a hosted install: derived from its callback signing key under its own label, so it is the install's own and never the key itself. */
export function intakeFenceKeyOf(callbackSigningKey: string): Uint8Array {
  return createHmac("sha256", callbackSigningKey).update("agentx:intake-ticket-fence:v1").digest();
}

const ITEM_ID = /^[a-f0-9]{32}$/u;
/** An audit event id that names one act for good (the same act recorded twice is recorded once). */
const auditId = (kind: string, ...parts: string[]): string => `evt_intake_${kind}_${createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 40)}`;

export function createHostedIntake(deps: HostedIntakeDeps): HostedIntake {
  const portsOf = (companyId: OrgId, company: HostedIntakeCompany, presser?: Principal, actAt?: string): IntakePorts => {
    const log = companyLog(companyId, deps.log);
    const principalOf = (orgId: OrgId, personId: string) => company.identity.getPrincipal(orgId, personId);
    const linked = linearLinkResolver({ store: company.store, connections: deps.connections, principalOf });
    // An act older than the member's link is not their consent (a late link must not start a ticket that was already waiting): the resolver answers such an account as nobody for this act.
    const resolveExternalAccount = async (orgId: string, account: Parameters<typeof linked>[1]) => {
      // CONNECTORS J2: another source's accounts (Jira's) are read by that source's own resolver (its connection, its links); Linear's by Linear's.
      const own = deps.accountResolvers?.[account.provider];
      if (own !== undefined) return own(orgId, account, principalOf, company.store, actAt === undefined ? {} : { actAt });
      return (await linked(orgId, account, actAt === undefined ? {} : { actAt }))?.principal;
    };
    return intakePortsOf({
      store: company.store, companyId, now: deps.now,
      log: (event, fields) => { log({ component: "intake", event, ...fields }); },
      identity: { getPrincipal: principalOf, resolveExternalAccount },
      access: company.access, flow: company.flow, fenceKey: deps.fenceKey,
      ...(presser === undefined ? {} : { owner: presser }),
      ...(company.told === undefined ? {} : { told: company.told }),
      // A flood of tickets nobody can start is not stored past the limit: said once in the company's log; the list says how many wait.
      notifyWaitingFull: async (_org, project) => { log({ component: "intake", event: "waiting_full", project }); },
    });
  };
  const companyOf = async (companyId: OrgId): Promise<HostedIntakeCompany | undefined> => deps.companyFor(OrgIdSchema.parse(companyId));
  return {
    async intakeFor(companyId, options = {}) {
      const company = await companyOf(companyId);
      return company === undefined ? undefined : portsOf(companyId, company, undefined, options.actAt);
    },
    async deliverPrompt(companyId, input) {
      const company = await companyOf(companyId);
      if (company === undefined) return undefined;
      const principalOf = (orgId: string, personId: string) => company.identity.getPrincipal(orgId, personId);
      const linked = linearLinkResolver({ store: company.store, connections: deps.connections, principalOf });
      // Another source's accounts (Jira's) are read by that source's own resolver; Linear's by Linear's.
      const personOf = async (account: Parameters<typeof linked>[1]) => {
        const own = deps.accountResolvers?.[account.provider];
        return own !== undefined ? await own(companyId, account, principalOf, company.store) : (await linked(companyId, account))?.principal;
      };
      // A Jira account an admin linked and the member has not confirmed serves intake and attribution, never a message to a task: the PR-feedback round can read a plain comment as asking for changes, which is a decision (the same `linkMayDecide` gate as a press).
      if (input.account.provider === "jira" && await unconfirmedLink(company.store, companyId, input.account)) return { outcome: "refused", words: NOT_CONFIRMED_WORDS };
      return await deliverTicketPrompt({ flow: company.flow.deps, store: company.store, personOf, membershipOf: company.membershipOf }, input);
    },
    async pressFromComment(companyId, input) {
      const company = await companyOf(companyId);
      const door = deps.door?.();
      if (company === undefined || door?.taskActions === undefined || door.taskAction === undefined) return undefined;
      const session = await sessionForSurface(company.store, companyId, { kind: "tracker_item", system: input.connector, id: input.ticket.id, url: input.ticket.url });
      if (session === undefined || session.endedAt !== undefined || session.subject.kind !== "task") return { outcome: "no_task" };
      const principalOf = (orgId: string, personId: string) => company.identity.getPrincipal(orgId, personId);
      const account = { provider: input.connector, tenant: input.tenant, accountId: input.accountId };
      const resolver = deps.accountResolvers?.[input.connector];
      const linked = linearLinkResolver({ store: company.store, connections: deps.connections, principalOf });
      const person = resolver !== undefined ? await resolver(companyId, account, principalOf, company.store) : input.connector === "linear" ? (await linked(companyId, account))?.principal : undefined;
      const member = person === undefined || person.companyId !== companyId ? undefined : person;
      // A DECISION is pressed only for a link the member made or confirmed: an admin's link serves intake and attribution (the resolver above), never an approval. A link that cannot be read is not confirmed.
      const link = member === undefined ? undefined : await accountLinkOf(company.store, companyId, account).catch(() => undefined);
      const decides = link !== undefined && linkMayDecide(link);
      // The door resolves the caller by the person's own id (the live membership is keyed by it, as Slack's `companySlackCaller` gives it); `developerIdOf` is the session's hashed name for a person and names nobody to the membership read.
      const caller = member === undefined || !decides ? undefined : { developerId: member.personId, sessionId: `ticket-${input.connector}`, name: member.displayName.trim().slice(0, 200) || "Rovara member" };
      const entry = door;
      return await pressFromTicketComment({ taskActions: (c, taskId, place) => entry.taskActions!(c, taskId, place as never), taskAction: (c, press) => entry.taskAction!(c, press as never) }, { connector: input.connector, tenant: input.tenant, accountId: input.accountId, commentId: input.commentId, text: input.text, ticket: { key: input.ticket.id, container: input.ticket.container }, taskId: session.subject.taskId, caller, unconfirmed: member !== undefined && !decides });
    },
    async hasTaskForTicket(companyId, input) {
      const company = await companyOf(companyId);
      if (company === undefined) return false;
      const session = await sessionForSurface(company.store, companyId, { kind: "tracker_item", system: input.system, id: input.id, url: input.url });
      return session !== undefined && session.endedAt === undefined && session.subject.kind === "task";
    },
    async mayStart(companyId, project, personId) {
      const company = await companyOf(companyId);
      if (company === undefined) return false;
      const presser = await company.identity.getPrincipal(companyId, personId);
      if (presser === undefined || presser.companyId !== companyId || presser.personId !== personId) return false;
      return await portsOf(companyId, company, presser).mayStart(companyId, developerIdOf(presser), project);
    },
    async waiting(companyId, project) {
      const company = await companyOf(companyId);
      if (company === undefined) return { items: [], sources: [] };
      const items = await listWaitingIntakeItems({ store: company.store, now: deps.now }, companyId, project);
      return { items: items.map(waitingViewOf), sources: [] };
    },
    async start(companyId, project, itemId, personId) {
      if (!ITEM_ID.test(itemId)) return { outcome: "not_found" };
      const company = await companyOf(companyId);
      if (company === undefined) return { outcome: "not_found" };
      // The presser read live in THIS company (never the caller's word): the engine's `mayStart` and the start itself are theirs.
      const presser = await company.identity.getPrincipal(companyId, personId);
      if (presser === undefined || presser.companyId !== companyId || presser.personId !== personId) return { outcome: "forbidden" };
      const outcome = await startWaitingIntake(portsOf(companyId, company, presser), { orgId: companyId, project, itemId, approver: developerIdOf(presser) });
      if (outcome.outcome === "started") {
        // The task names its person; this records the press itself (best effort: the task stands without it).
        await company.audit.record({
          eventId: auditId("started", companyId, project, itemId, outcome.taskId), companyId, at: new Date(deps.now()).toISOString(), actor: { type: "person", id: personId },
          action: "intake.ticket_started", subject: { type: "intake_item", id: itemId }, details: { project, taskId: outcome.taskId },
        }).catch(() => { companyLog(companyId, deps.log)({ component: "intake", event: "audit_failed", action: "intake.ticket_started" }); });
        return { outcome: "started", taskId: outcome.taskId, ...(outcome.sessionId === undefined ? {} : { sessionId: outcome.sessionId }) };
      }
      if (outcome.outcome === "waiting") return { outcome: "waiting", reason: outcome.reason };
      if (outcome.outcome === "duplicate") return { outcome: "duplicate", state: outcome.state };
      if (outcome.outcome === "skipped") return { outcome: "duplicate", state: "waiting" };
      return outcome;
    },
    async seedTicketUpdates(companyId, project, personId) {
      const company = await companyOf(companyId);
      if (company === undefined) return "no_intake";
      return seedTicketUpdatesIfUnset({ store: company.store, now: deps.now }, { orgId: OrgIdSchema.parse(companyId), project, settings: HOSTED_SEED_TICKET_UPDATES, by: personId });
    },
    async dismiss(companyId, project, itemId, personId) {
      if (!ITEM_ID.test(itemId)) return false;
      const company = await companyOf(companyId);
      if (company === undefined) return false;
      const presser = await company.identity.getPrincipal(companyId, personId);
      if (presser === undefined || presser.companyId !== companyId || presser.personId !== personId) return false;
      const table = { store: company.store, now: deps.now };
      const dismissed = await dismissIntakeItem(table, companyId, project, itemId, developerIdOf(presser))
        // A repeat after it was dismissed answers the same (and records the same act again, once).
        || (await readIntakeItem(table, companyId, project, itemId))?.state === "dismissed";
      if (!dismissed) return false;
      // Recorded after the change; a failure is the request's (503), and the repeat records the same event id once.
      await company.audit.record({
        eventId: auditId("dismissed", companyId, project, itemId), companyId, at: new Date(deps.now()).toISOString(), actor: { type: "person", id: personId },
        action: "intake.ticket_dismissed", subject: { type: "intake_item", id: itemId }, details: { project },
      });
      return true;
    },
  };
}

/** Whether the account has a link nobody confirmed: one an admin made that the member has not confirmed (`linkMayDecide` is false). A link that cannot be read counts as unconfirmed; no link at all is another answer (not linked). */
export async function unconfirmedLink(store: DocumentStore, companyId: OrgId, account: { provider: string; tenant: string; accountId: string }): Promise<boolean> {
  try {
    const link = await accountLinkOf(store, companyId, account);
    return link !== undefined && !linkMayDecide(link);
  } catch {
    return true;
  }
}

/** What the hosted task log is made of for ONE company: what it listens to, and who is told when an answer, a decision or a question lands in it. */
export interface HostedTaskLogInput {
  companyId: OrgId; store: DocumentStore; now: () => number; log: (entry: Record<string, unknown>) => void;
  /** The summary of the plan waiting for review for the task log's `plan_summary` (`core/task-log/plan-summary-source.ts`, over the company's own decision gate). Absent: no plan summary is logged, so none is written to a ticket. */
  planSummaryOf?: TaskLogMilestoneDeps["planSummaryOf"];
  /** The task log's hook (`core/task-log/hooks.ts`): the one notifier is told when an answer, a decision or a question is committed, so the ticket's thread is brought up to date. Absent: only a change of the task tells it. */
  taskLog?: Pick<TaskLogHooks, "subscribe"> | undefined;
  /** Tells the company's one notifier of a task (it never throws). */
  notify: (taskId: string) => Promise<void>;
}

/**
 * Whether a task counts as shared for this company's ticket thread: started from a ticket (the ticket rule), else the company's own session and People records (`taskSharedOf`), where a web People entry counts only while that
 * person's project grant is live now (`members`, the session levels' reader; absent: web entries do not count).
 */
export function hostedTaskShared(input: { store: DocumentStore; now: () => number; companyId: OrgId; members?: SessionMembers | undefined }): (orgId: OrgId, taskId: string) => Promise<boolean> {
  const companyId = OrgIdSchema.parse(input.companyId);
  return ticketStartedShared({ store: input.store, now: input.now, scope: { orgId: companyId } }, taskSharedOf({
    store: input.store, webPeople: input.members === undefined ? undefined : { members: input.members, provider: HOSTED_IDENTITY_PROVIDER },
  }));
}

/**
 * The hosted task log for ONE company, on the company's milestones: it records the milestones' entries (its entries are then there when a ticket's thread is drawn), and tells the one notifier when an answer, a decision or a question is
 * committed. What a ticket is told is the one notifier's (`core/notifier`, the Linear sink's comment mode, made by `aws/hosted-notifier.ts`), not this file's.
 */
export function hostedTaskLog(input: HostedTaskLogInput): CodeMilestoneHandler[] {
  const companyId = OrgIdSchema.parse(input.companyId);
  const log = companyLog(companyId, input.log);
  const emit = (event: string, fields: Record<string, unknown>): void => { log({ component: "intake", event, ...fields }); };
  input.taskLog?.subscribe(async (taskId) => {
    // The hook is this company's own flow, but a task id is not company-scoped: a task of another company is not told from here.
    const task = await input.store.get(taskKey(taskId));
    if ((task?.["orgId"] ?? task?.["companyId"]) !== companyId) return;
    await input.notify(taskId);
  });
  return [taskLogMilestoneHandler({ store: input.store, companyId, ...(input.planSummaryOf === undefined ? {} : { planSummaryOf: input.planSummaryOf }), log: emit })];
}

/** The trackers a company's tickets are written with: Linear through the company's own connection, and the other sources' (`others`: Jira's, over its own connection); nothing else. */
export function hostedTrackerFor(companyId: OrgId, connections: Pick<LinearConnections, "accessToken">, fetchImpl?: typeof fetch, others?: ((system: string) => Tracker | undefined)  ): (system: string) => Tracker | undefined {
  const company = OrgIdSchema.parse(companyId);
  return (system) => (system === "linear" ? linearCompanyTracker({ connections, companyId: company, fetch: fetchImpl }) : others?.(system));
}
