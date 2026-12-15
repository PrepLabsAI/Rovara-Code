// Guided onboarding PR 20 (design section 3d step 3), rewritten for R1 + L1 6.2b: a Linear OAuth app event, already verified and routed by `linear-app-webhook.ts` to ONE company's project (by the workspace's bound
// company, then the project's picked team), RINGS A DOORBELL. The delivery's body is never believed about who did what: it names one issue by id, and the company's own token then reads THAT issue from Linear
// (its team, its labels, its assignee, and the history of who changed them), and the answer, not the body, is what the intake engine is given.
//
//   - The rule (core/intake/trigger.ts): the issue is assigned or DELEGATED to Rovara's own app user (Linear agents: assigning an issue to an agent sets its delegate and keeps the person as assignee), or carries the label `rovara`, whether
//     set at creation or added later; the issue's team, as Linear says, is the project's STORED pick.
//   - Standing: the act's author is the history entry's actor (a Linear account id; Rovara's own writes are Rovara's and start nothing). A linked member (a link made BEFORE the act) starts; anyone else waits.
//   - Freshness: an act older than the project's team pick is skipped (connecting a team does not fill the waiting list); an act older than the member's link is not their consent and waits (a late link starts nothing).
//   - Once: the history entry is the change (`eventId` `linear:<issue id>:<entry id>`): claimed once per company, and a NEW entry after the task ended starts the next generation. Comment events do not ring it: they are messages to a task that exists (below).
//   - Bounded: a person's tracker starts are capped per hour (`TRACKER_STARTS_PER_PERSON_HOUR`); the rest wait, saying why.
// Linear agent sessions (AgentSessionEvent): `created` (someone delegated an issue to Rovara or @mentioned it) rings the same doorbell for the session's issue (the session in the body is only a name; the issue is read, never
// believed), and Rovara says so in the session within Linear's 10 second window (a `thought`), then what came of it (started, or why it waits), with the task's link or the page to link a Linear account. An @mention
// asks like the label does: with no delegation, assignment or label on the issue, the session's own author (`AgentSession.creator`, the person who mentioned) is READ BACK from Linear through the company token (never taken from
// the event; the session must be this app's, on this issue), and stands as the act's author: a linked member whose link predates the mention starts, anyone else waits; the mention is claimed once (`session:<id>`). Where the issue
// already has a standing ask, that ask (and its history) decides, never the session's creator (an automation's delegation names the assignee as creator); and a mention is credited only on an issue whose history shows no
// delegation to or from the app (a session begun by a delegation that was undone is not a mention). A running task's link goes only to a linked member. `prompted` (a follow-up in the session) is answered once: follow-ups are
// read in the task thread, not here. Activities are posted with the same company token; each has an id made from the session, so a redelivery posts nothing twice. The links are made from the web origin of the app's configured
// redirect address and fixed paths only, never from a delivery.
// The issue is read, and replies are written, with the COMPANY's own OAuth access token (actor=app, `linearCompanyApiAccess`), never an API key, never another company's token. A company whose connection is not
// `connected` starts nothing and is logged with its status (the notice is Cloud's, PR 13).
// Comments (Comment events, action `create`): a person's new comment on a ticket that has a Rovara task is a message to that task, as a `prompted` follow-up is. The body is only a doorbell: the comment (its author's Linear
// account, its text, its parent) is read back from Linear with the company token; a comment written by an app or by Rovara's own account is nobody's message; a ticket with no task is left alone (no reply: most comments are
// not for Rovara). The outcome (saved, not linked, not yours, refused) is told with ONE comment under the comment, in the same plain words as a session's, its id made from the comment's id so a redelivery posts nothing twice
// and saves nothing twice. A ticket whose team NO project picked is told once (`deliverUnrouted`): an agent session in the session, a `rovara` label as one comment on the ticket, saying no project is connected to the team.
import { createHash } from "node:crypto";
import { z } from "zod";
import { AgentXError, INTAKE_WAIT_REASON_WORDS, OrgIdSchema, TrackerSearchError, TrackerWriteRefusedError, agentXError, type IntakeWaitReason, type OrgId, type Tracker } from "@agentx/contracts";
import { ingestIntake, type IntakeActor, type IntakeCandidate, type IntakePorts } from "../core/intake/engine.js";
import { ROVARA_TRIGGER_LABEL, admitTrackerStart } from "../core/intake/trigger.js";
import type { TicketPromptInput, TicketPromptOutcome } from "../core-host/ticket-messages.js";
import { CHANGES_SENT_WORDS, planNoteSavedWords } from "../core/notifier/plan-note-words.js";
import { TASK_MESSAGE_WORDS } from "../core-host/app/task-message.js";
import { STOP_NOT_YOURS } from "../core/task-flow/stop-request.js";
import { parseTicketCommand, type TicketPressOutcome } from "../core/sources/ticket-press.js";
import { createLinearApiAccess, workspaceOfIssueUrl, type LinearCommentRecord } from "../plugins/tracker/linear/api.js";
import { linearTracker, type LinearTrackerAccess } from "../plugins/tracker/linear/index.js";
import type { LinearAgentActivityInput } from "../plugins/tracker/linear/api.js";
import { renderLinearStop, typedStopOf } from "../core/notifier/index.js";
import type { LinearProjectEvent, LinearUnroutedEvent } from "./linear-app-webhook.js";
import type { LinearAppSettings, LinearConnections } from "./linear-connections.js";
import { sendLinearActivity } from "../core/notifier/sender.js";
import { rememberLinearSession } from "../core/notifier/follow.js";

/**
 * The Linear tracker's access for ONE company over its OAuth connection: every call sends that company's own access token (`Bearer`), refreshed as needed. The app acts as
 * itself (actor=app), so what it writes is Rovara's own.
 */
export function linearCompanyApiAccess(connections: Pick<LinearConnections, "accessToken">, companyId: string, fetchImpl?: typeof fetch) {
  const company = OrgIdSchema.parse(companyId);
  return createLinearApiAccess({
    apiKey: async () => `Bearer ${await connections.accessToken(company)}`, companyId: company, ownAccountIsRovara: true, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  });
}

/** Codes of a refusal that a retry of the same delivery would meet again. */
const PERMANENT_CODES: ReadonlySet<string> = new Set(["CALLBACK_FORBIDDEN", "FORBIDDEN", "CONFIG_INVALID"]);

export const LINEAR_OTHER_COMPANY = "This Linear connection belongs to another company.";

/**
 * The Linear tracker for ONE company over its OAuth connection: reads and replies with that company's own access token only. Every call names its company in its scope, and a scope of another company is refused
 * before anything is read.
 */
export function linearCompanyTracker(input: {
  connections: Pick<LinearConnections, "accessToken">; companyId: string; fetch?: typeof fetch | undefined;
  /** The connected workspace's url key: an issue read whose link is in another workspace (the token changed workspace meanwhile) is no issue. */
  workspace?: string | undefined;
}): Tracker {
  const company = OrgIdSchema.parse(input.companyId);
  const api = linearCompanyApiAccess(input.connections, company, input.fetch);
  const read = api.readIssue;
  const write = api.reply;
  const listComments = api.listComments;
  const move = api.moveIssue;
  if (read === undefined || write === undefined) throw agentXError("CONFIG_INVALID", "the Linear access is incomplete");
  const own = (orgId: string): void => { if (orgId !== company) throw agentXError("FORBIDDEN", LINEAR_OTHER_COMPANY); };
  const access: LinearTrackerAccess = {
    readIssue: async (orgId, key) => {
      own(orgId);
      const issue = await read(orgId, key);
      return issue === undefined || (input.workspace !== undefined && workspaceOfIssueUrl(issue.url) !== input.workspace.toLowerCase()) ? undefined : issue;
    },
    // L4-SRC-TK: the comments on an issue (fetch only), with the company's own token; another company's scope is refused before anything is read.
    listComments: async (orgId, key, query) => { own(orgId); return listComments?.(orgId, key, query); },
    // The company's own port, whole: a reply (in a thread, when the request names a parent) and a rewrite of a comment Rovara wrote (the ticket thread's root, edited in place). Each names its company, and another company's is refused before anything is sent.
    reply: {
      reply: async (request) => { own(request.orgId); return write.reply(request); },
      ...(write.edit === undefined ? {} : { edit: async (request: Parameters<NonNullable<typeof write.edit>>[0]) => { own(request.orgId); return write.edit!(request); } }),
    },
    // R1 + L1 6.2: the move of the ticket's status (In Progress, In Review, Done) goes through the same company token as the comments; the access names no company, so the tracker call below refuses another company's scope first.
    moveIssue: move,
  };
  const tracker = linearTracker(access);
  const setStatusByName = tracker.setStatusByName?.bind(tracker);
  if (setStatusByName !== undefined) {
    tracker.setStatusByName = async (ref, name, scope) => { own("orgId" in scope ? scope.orgId : ""); return setStatusByName(ref, name, scope); };
  }
  return tracker;
}


export interface LinearAppIntakeWiring {
  connections: Pick<LinearConnections, "connection" | "accessToken" | "teamPicks">;
  app: () => Promise<LinearAppSettings | undefined>;
  /**
   * The intake engine's ports for ONE company (`actAt`: the time of the act they are for, so a link made after it is nobody's consent for it). Absent, or undefined for a company: this install has no tracker intake there.
   */
  intakeFor?: ((companyId: OrgId, options?: { actAt?: string | undefined }) => Promise<IntakePorts | undefined>) | undefined;
  /**
   * A person's follow-up in an agent session (`prompted`): delivered to the ticket's running task as a message, or as a stop (Linear's own signal), for the account Linear says wrote it
   * (`core-host/ticket-messages.ts`: the same store, delivery and permission rule as every message). Undefined for a company with no intake here. Absent: follow-ups are told they are not read.
   */
  deliverPrompt?: ((companyId: OrgId, input: TicketPromptInput) => Promise<TicketPromptOutcome | undefined>) | undefined;
  /**
   * CONNECTORS J5: a comment that is a command (`approve`, `reject`, `changes: ...`, `answer: ...`, `merge`, `stop`) is a PRESS of the one action door, as the person the comment's account is linked to (`core/sources/ticket-press.ts`). Absent, or
   * `no_task` / `not_a_command` answered: the comment is an ordinary message to the ticket's task.
   */
  pressFromComment?: ((companyId: OrgId, input: { account: { provider: string; tenant: string; accountId: string }; ticket: { id: string; url: string; container: string }; commentId: string; text: string }) => Promise<TicketPressOutcome | { outcome: "no_task" }>) | undefined;
  /**
   * Remembers who was told a refusal on a ticket: true the FIRST time for this person on this ticket (and remembers it), false after. A teammate's comment is never answered with "only the owner can message Rovara" or "not linked" again
   * and again under every comment of a customer's ticket. Absent: no memory (a refusal to a command is said each time).
   */
  toldRefusal?: ((companyId: OrgId, issueRef: string, accountId: string) => Promise<boolean>) | undefined;
  /**
   * Whether the core root has been built yet. A delivery that arrives before it (a cold start) is answered 503 so Linear tries again; a company that has no intake once the root IS built is a quiet skip, never a 503
   * (Linear would retry it for ever). Absent: the root is taken to be built.
   */
  rootBuilt?: (() => boolean) | undefined;
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  log: (entry: Record<string, unknown>) => void;
}

const READ_TIMEOUT_MS = 15_000;
const IssueRef = z.object({ data: z.object({ id: z.string().regex(/^[A-Za-z0-9-]{1,100}$/) }).passthrough() }).passthrough();
type Ids = { companyId: OrgId; project: string; type: string; action: string };
type TeamPick = Awaited<ReturnType<LinearAppIntakeWiring["connections"]["teamPicks"]>>[number];

/** Whether the connection and the project's STORED pick still say this delivery may be heard, and the pick: the company's connection decides at the moment of intake, the pick is never the event's own word. */
async function heardBy(wiring: LinearAppIntakeWiring, ids: Ids, workspace: string): Promise<{ pick: TeamPick; connectedWorkspace: string } | { skipped: string }> {
  const connection = await wiring.connections.connection(ids.companyId);
  if (connection === undefined || connection.status !== "connected" || connection.organizationId !== workspace) {
    const reason = connection === undefined ? "not_connected" : connection.status !== "connected" ? connection.status : "other_workspace";
    wiring.log({ event: "linear.intake_skipped", ...ids, reason });
    return { skipped: reason };
  }
  const pick = (await wiring.connections.teamPicks(ids.companyId)).find((entry) => entry.project === ids.project);
  if (pick === undefined) { wiring.log({ event: "linear.intake_skipped", ...ids, reason: "no_team_pick" }); return { skipped: "no_team_pick" }; }
  return { pick, connectedWorkspace: connection.organizationId };
}

type Asked = NonNullable<Awaited<ReturnType<NonNullable<LinearTrackerAccess["askedIssue"]>>>>;
type ProvenItem = NonNullable<Asked["item"]> & { occurredAt: string; change: NonNullable<NonNullable<Asked["item"]>["change"]> };

/** The item when Linear says it asks for work now, in the project's team, by an act that is proven and made after the team was picked; else nothing, and why in the log (and, for a session, in words). */
function provenItem(wiring: LinearAppIntakeWiring, ids: Ids, asked: Asked, pick: TeamPick): { item: ProvenItem } | { skipped: Skipped } {
  const skip = (reason: string, why?: string): { skipped: Skipped } => { wiring.log({ event: "linear.intake_skipped", ...ids, reason, ...(why === undefined ? {} : { why }) }); return { skipped: { reason, ...(why === undefined ? {} : { why }) } }; };
  // The team is Linear's word, not the delivery's.
  if (asked.teamId.toLowerCase() !== pick.teamId.toLowerCase()) return skip("other_team");
  const { item } = asked;
  if (item === undefined) return { skipped: { reason: "no_ask" } };
  const at = item.occurredAt === undefined ? Number.NaN : Date.parse(item.occurredAt);
  if (item.actor === undefined || item.occurredAt === undefined || !Number.isFinite(at) || item.change === undefined) return skip("act_unproven", asked.unproven);
  // An act made before the team was picked is not a request to this project: it does not even wait.
  if (at < Date.parse(pick.setAt)) return skip("act_before_pick");
  return { item: { ...item, occurredAt: item.occurredAt, change: item.change } };
}

/** What the doorbell's one ring came to (the log's words; a Linear session is told them). `sessionId` is the ticket's running task's session, when it has one. */
type Skipped = { reason: string; why?: string | undefined };
type Ring = { kind: "skipped"; reason: string; why?: string | undefined } | { kind: "started"; sessionId?: string | undefined; queued?: true } | { kind: "waiting"; reason: IntakeWaitReason } | { kind: "duplicate"; state: string; sessionId?: string | undefined; linked: boolean } | { kind: "none"; why: NoneWhy };
/** Why a ring came to nothing: said to the session in its own words, never the generic "could not start" (ONE-PLAN 1210: "Could not start" always carries a reason and a next step). */
type NoneWhy = "not_wired" | "refused" | "caused_by_rovara" | "invalid" | "waiting_full" | "unknown_outcome";
const none = (why: NoneWhy): Ring => ({ kind: "none", why });

/**
 * One issue's ring: the issue is read from Linear by id through the company's token, and the engine is given what Linear says. A failure that may pass throws, so the webhook gives the delivery back (503) and Linear
 * retries it; the history entry's event key keeps the retry from starting a second task.
 */
async function ring(wiring: LinearAppIntakeWiring, ids: Ids, heard: { pick: TeamPick; connectedWorkspace: string }, issueId: string, session?: string): Promise<Ring> {
  const { companyId } = ids;
  // A company with no intake here spends no Linear read: asked before anything is read (the ports are rebuilt below for the act's own time).
  if (await wiring.intakeFor?.(companyId) === undefined) {
    if (wiring.rootBuilt?.() === false) throw agentXError("RUNTIME_UNAVAILABLE", "the core is not built yet");
    wiring.log({ event: "linear.intake_not_wired", ...ids });
    return none("not_wired");
  }
  const asked = await readAsk(wiring, ids, { companyId, issueId, workspace: heard.connectedWorkspace, ...(session === undefined ? {} : { session }) });
  if (asked === REFUSED_READ) return none("refused");
  if (asked === undefined) return { kind: "skipped", reason: "issue_not_found" };
  // What Linear's own data looked like for a delegation (flags only, no ids or names), so a live run shows its real shape.
  if (asked.trace !== undefined) wiring.log({ event: "linear.act_trace", ...ids, ...asked.trace });
  const proven = provenItem(wiring, ids, asked, heard.pick);
  if ("skipped" in proven) return { kind: "skipped", ...proven.skipped };
  const { item } = proven;
  const ports = await wiring.intakeFor?.(companyId, { actAt: item.occurredAt });
  if (ports === undefined) return none("not_wired");
  return ingestAsked(wiring, ports, ids, { item, issueId });
}

const Named = z.string().regex(/^[A-Za-z0-9-]{1,100}$/);
/**
 * What an AgentSessionEvent names: the session, its issue, and (for a follow-up) the prompt's id and signal. Names only: nothing here says who did what. Linear sends the fields its webhook schema declares nullable
 * (`agentActivity`, `agentSession.issueId`, `agentSession.issue`, `agentActivity.signal`) as an explicit JSON null, so these accept null as well as absent (`.nullish()`), and the readers below treat the two alike.
 */
const SessionRef = z.object({
  agentSession: z.object({ id: Named, issueId: Named.nullish(), issue: z.object({ id: Named }).passthrough().nullish(), sourceCommentId: Named.nullish(), commentId: Named.nullish() }).passthrough(),
  agentActivity: z.object({ id: Named.nullish(), signal: z.string().max(32).nullish(), sourceCommentId: Named.nullish() }).passthrough().nullish(),
}).passthrough();
/** The places a body did not fit its shape, as paths only (never a value: a body is a person's words), for the log of a skipped delivery. */
export function issuePathsOf(error: z.ZodError): string[] {
  return [...new Set(error.issues.map((issue) => `${issue.path.join(".") || "(root)"}:${issue.code}`))].slice(0, 10);
}
const ACTIVITY_TIMEOUT_MS = 5_000;

/** A UUID (version 4 in shape) made from names, so the same activity again has the same id and Linear takes it once. */
export function agentActivityIdOf(...parts: string[]): string {
  const bytes = createHash("sha256").update(["rovara-agent-activity", ...parts].join("\0"), "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** One activity into the session, best effort: a failure is logged by its code and never stops the intake (the session may show Rovara as unresponsive, the ticket is not lost). */
async function say(wiring: LinearAppIntakeWiring, ids: Ids, activity: { sessionId: string; id: string; type: "thought" | "response" | "elicitation" | "error"; body: string }): Promise<void> {
  try {
    const input: LinearAgentActivityInput = { sessionId: activity.sessionId, activityId: activity.id, type: activity.type, body: activity.body, signal: AbortSignal.timeout(ACTIVITY_TIMEOUT_MS) };
    const posted = await sendLinearActivity(linearCompanyApiAccess(wiring.connections, ids.companyId, wiring.fetch).agentActivity, input);
    wiring.log({ event: "linear.agent_activity", ...ids, activity: activity.type, posted });
  } catch (error) {
    // Never silent: the code says what failed, and `reason` says what comes of it. A delivery that fails after the ack is given back to Linear (503), which tells it again with the same activity ids; any other post is not told again (a stop of a task is the ticket handler's, which retries).
    wiring.log({ event: "linear.agent_activity_failed", ...ids, activity: activity.type, code: error instanceof AgentXError ? error.code : error instanceof TrackerWriteRefusedError ? "TRACKER_WRITE_REFUSED" : "unknown", reason: activity.type === "error" ? "retried_by_linear_redelivery" : "not_retried" });
  }
}

export const AGENT_LOOKING = "Rovara is looking at this.";
export const AGENT_QUEUED = "Rovara made a task for this issue. It waits in line for a place and starts by itself; its progress is told in the Rovara task thread on this issue.";
export const AGENT_STARTED = "Rovara started a task for this issue. Follow it, and answer its questions, in the Rovara task thread on this issue.";
export const AGENT_ALREADY = "Rovara already has a task for this issue. Follow it in the Rovara task thread on this issue.";
export const AGENT_COULD_NOT = "Rovara could not start work from this request.";
export const AGENT_NONE_WORDS: Readonly<Record<NoneWhy, string>> = {
  not_wired: "Rovara did not start work: Linear is not set up to start tasks for this company yet. Ask an admin to finish the Linear setup in Rovara, then delegate the issue again.",
  refused: "Rovara did not start work: Linear did not let Rovara read this issue (its access may have been removed). An admin can reconnect Linear in Rovara, then you can delegate the issue again.",
  caused_by_rovara: "Rovara did not start work: this change was made by Rovara itself. Delegate the issue to Rovara yourself to start.",
  invalid: "Rovara did not start work: the issue has no title. Add a title, then delegate it again.",
  waiting_full: "Rovara did not start work: too many tickets are already waiting in this project. A project admin can start or dismiss some in Rovara, then you can delegate this one again.",
  unknown_outcome: "Rovara did not start work and could not say why. Delegate the issue again; if it happens twice, ask an admin to check Rovara.",
};
export const AGENT_SKIP_NO_ISSUE = "Rovara could not tell which issue this session is on, so it did not start work. Delegate the issue to Rovara again from the issue itself.";
export const AGENT_SKIP_NO_ASK = "Rovara did not start work: this issue is not delegated or assigned to Rovara and does not carry the rovara label. Delegate it to Rovara, or add the label, then ask again.";
export const AGENT_SKIP_NO_PICK = "Rovara did not start work: no team is picked for this project in Rovara yet. Pick a team in Rovara setup, then ask again.";
export const AGENT_SKIP_OTHER_TEAM = "Rovara did not start work: this issue is in a team that is not picked for this project in Rovara. Pick that team in Rovara setup, or move the issue to the picked team.";
export const AGENT_SKIP_BEFORE_PICK = "Rovara did not start work: this request was made before the team was picked for this project in Rovara. Ask again now.";
export const AGENT_SKIP_NOT_FOUND = "Rovara could not find this issue in Linear, so it did not start work.";
export const AGENT_SKIP_UNPROVEN = "Rovara couldn't confirm who delegated this issue, so it did not start work. Delegate it to Rovara again yourself, not through an automation.";
export const AGENT_SKIP_NOT_ATTRIBUTABLE = "Rovara couldn't confirm who delegated this issue. Delegate it to Rovara yourself.";
export const AGENT_SKIP_HISTORY = "Rovara couldn't read this issue's whole history in Linear, so it couldn't confirm who delegated it and did not start work.";
export const AGENT_SKIP_ENDED = "Rovara did not start work: this issue is no longer delegated to Rovara. Delegate it to Rovara again to start.";
export const AGENT_SKIP_SESSION = "Rovara couldn't confirm in Linear who started this request, so it did not start work. Delegate the issue to Rovara yourself, or ask again.";
export const AGENT_FOLLOW_UPS = "Rovara does not read follow-up messages sent in this session. Reply in the Rovara task thread on this issue.";
export const AGENT_PROMPT_HAVE = "Rovara has this message and will read it at its next step.";
export const AGENT_SEEN = "Seen. Rovara read your message at its next step.";
export const AGENT_PROMPT_NOT_LINKED = "Rovara did not read this message: your Linear account is not linked to a Rovara member.";
export const AGENT_PROMPT_NO_TASK = "Rovara has no running task for this issue, so it did not read this message. Start one from the issue first.";
export const AGENT_PROMPT_STOPPED = "Stopped. Rovara has stopped this task and will not continue until you retry it in Rovara.";
export const AGENT_PROMPT_NOTHING_RUNNING = "Nothing was running for this task, so there is nothing to stop. It is not working now.";
/** A Linear team no project picked: said once on the ticket (or in the session) when it clearly asks Rovara. */
export const AGENT_NO_PROJECT_FOR_TEAM = "Rovara did not start work: no Rovara project is connected to this Linear team. Pick the team in a project's Settings in Rovara, then ask again.";
export const AGENT_CONNECT_TEAM = "Open your projects:";
export const AGENT_LINK_ACCOUNT = "Link your Linear account in Rovara:";
export const AGENT_OPEN_TASK = "Open the task:";
const AGENT_WAITING = "Rovara has not started work yet. ";
const AGENT_WAITING_DUPLICATE = "Rovara has not started work yet. A member of your company can press Start on this ticket in Rovara.";

/** The pages a session is pointed to, made from the web origin of the app's configured redirect address (the same web app Linear sends people back to) and fixed paths; never from a delivery. Absent when the address cannot be read. */
export interface AgentLinks { account: string; /** The app's home, which lists the projects: a Linear team is picked on a project's Settings tab (`/app/projects/:name`, Cloud), and an unrouted team names no project. */ connect: string; task(sessionId: string): string | undefined }
export function agentLinksOf(app: Pick<LinearAppSettings, "redirectUri"> | undefined): AgentLinks | undefined {
  let origin: string;
  try { origin = new URL(app?.redirectUri ?? "").origin; } catch { return undefined; }
  if (!origin.startsWith("https://") && !origin.startsWith("http://localhost")) return undefined;
  return { account: `${origin}/app/account`, connect: `${origin}/app`, task: (sessionId) => (/^[A-Za-z0-9_-]{1,100}$/.test(sessionId) ? `${origin}/s/${sessionId}` : undefined) };
}
const withLink = (words: string, label: string, url: string | undefined): string => (url === undefined ? words : `${words} ${label} ${url}`);

/** Why nothing started, in plain words for the session: what Linear's data did not show, and what a person can do. Anything else is the generic sentence. */
export function skippedWords(reason: string, why: string | undefined): string {
  switch (reason) {
    case "no_team_pick": return AGENT_SKIP_NO_PICK;
    case "no_ask": return AGENT_SKIP_NO_ASK;
    case "other_team": return AGENT_SKIP_OTHER_TEAM;
    case "act_before_pick": return AGENT_SKIP_BEFORE_PICK;
    case "issue_not_found": return AGENT_SKIP_NOT_FOUND;
    case "act_unproven": return why === "history_incomplete" ? AGENT_SKIP_HISTORY : why === "delegation_ended" ? AGENT_SKIP_ENDED : why === "session_not_confirmed" ? AGENT_SKIP_SESSION : why === "delegation_not_attributable" ? AGENT_SKIP_NOT_ATTRIBUTABLE : AGENT_SKIP_UNPROVEN;
    default: return AGENT_COULD_NOT;
  }
}

/** A started ticket's words: a task that waits in line says so, never "started". */
const startedWords = (result: { queued?: true }): string => (result.queued === true ? AGENT_QUEUED : AGENT_STARTED);

/** What to tell the session once the ring is over: a response ends the turn, an elicitation says the ticket is waiting for a person. */
function outcomeSaid(result: Ring, links: AgentLinks | undefined): { type: "response" | "elicitation"; body: string } {
  if (result.kind === "skipped") return { type: "response", body: skippedWords(result.reason, result.why) };
  const task = (sessionId: string | undefined): string | undefined => (sessionId === undefined ? undefined : links?.task(sessionId));
  if (result.kind === "started") return { type: "response", body: withLink(startedWords(result), AGENT_OPEN_TASK, task(result.sessionId)) };
  if (result.kind === "waiting") return { type: "elicitation", body: withLink(AGENT_WAITING + INTAKE_WAIT_REASON_WORDS[result.reason], AGENT_LINK_ACCOUNT, result.reason === "unlinked" ? links?.account : undefined) };
  if (result.kind === "duplicate") return result.state === "waiting" || result.state === "starting" ? { type: "elicitation", body: AGENT_WAITING_DUPLICATE } : { type: "response", body: withLink(AGENT_ALREADY, AGENT_OPEN_TASK, result.linked ? task(result.sessionId) : undefined) };
  return { type: "response", body: AGENT_NONE_WORDS[result.why] };
}

/** What a prompt that was not delivered says to the session, in Code's own plain words (never the message). `undefined`: nothing to say. */
function promptWords(outcome: TicketPromptOutcome, links: AgentLinks | undefined, stop: boolean): string | undefined {
  switch (outcome.outcome) {
    // While the plan waits the note does not change it: the same sentence Slack says, with the task's page.
    case "saved": case "repeated": return "planWaits" in outcome && outcome.planWaits !== undefined ? planNoteSavedWords(links?.task(outcome.planWaits.sessionId)) : "asksChanges" in outcome && outcome.asksChanges === true ? CHANGES_SENT_WORDS : AGENT_PROMPT_HAVE;
    case "stopped": return AGENT_PROMPT_STOPPED;
    case "nothing_running": return AGENT_PROMPT_NOTHING_RUNNING;
    case "no_task": return AGENT_PROMPT_NO_TASK;
    case "not_linked": return withLink(AGENT_PROMPT_NOT_LINKED, AGENT_LINK_ACCOUNT, links?.account);
    // A stop is the Stop's own rule and words (the task's owner or an admin); a message is the owner's alone.
    case "not_yours": return stop ? STOP_NOT_YOURS : TASK_MESSAGE_WORDS.notYours;
    case "refused": return outcome.words;
  }
}

/** One prompt as Linear holds it, read with the company's token: a permanent refusal is said once and read as nothing, a fault that may pass is thrown so Linear retries the delivery. */
async function readPrompt(wiring: LinearAppIntakeWiring, ids: Ids, activityId: string) {
  try {
    return await linearCompanyApiAccess(wiring.connections, ids.companyId, wiring.fetch).agentPrompt({ activityId, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  } catch (error) {
    const permanent = error instanceof TrackerSearchError && (error.code === "CONNECTION_MISSING" || error.code === "CONNECTION_REFUSED");
    wiring.log({ event: "linear.intake_failed", ...ids, code: error instanceof TrackerSearchError ? error.code : error instanceof AgentXError ? error.code : "unknown", retry: !permanent });
    if (permanent) return undefined;
    throw error;
  }
}

/**
 * `prompted`: a person's follow-up in the session. Its text, author and signal are read back from Linear (the body is only a name). Delivered to the ticket's task as a message, or as a stop when it is Linear's own stop signal, as
 * the person the Linear account is linked to (`wiring.deliverPrompt`); the outcome is told to the session in plain words, once (activity ids are made from the prompt's id, so a redelivery posts nothing twice and, for a message,
 * saves nothing twice). A person who is not linked, or may not message the task, is told so and nothing is delivered.
 */
/**
 * `sourceCommentId`: the comment the prompt was written as (a reply in the session's thread is ALSO a Comment event). The message is keyed by that comment's id, the key the Comment path uses, so whichever of the two arrives first saves it and the
 * other is a repeat: one message, never two. It names only a key, never who wrote what (that is read back from Linear).
 */
async function deliverPrompted(wiring: LinearAppIntakeWiring, ids: Ids, heard: { connectedWorkspace: string }, activityId: string | undefined, sessionId: string, sourceCommentId?: string): Promise<void> {
  wiring.log({ event: "linear.agent_prompted", ...ids });
  const say1 = async (type: "thought" | "response", body: string): Promise<void> => say(wiring, ids, { sessionId, id: agentActivityIdOf(sessionId, "prompted", activityId ?? "", type), type, body });
  if (wiring.deliverPrompt === undefined || activityId === undefined) { await say1("response", AGENT_FOLLOW_UPS); return; }
  const prompt = await readPrompt(wiring, ids, activityId);
  if (prompt === undefined || prompt.sessionId !== sessionId) { wiring.log({ event: "linear.intake_skipped", ...ids, reason: "prompt_unproven" }); return; }
  const outcome = await wiring.deliverPrompt(ids.companyId, {
    account: { provider: "linear", tenant: heard.connectedWorkspace, accountId: prompt.authorId }, ticket: { id: prompt.issue.ref, url: prompt.issue.url }, sessionId, activityId: prompt.stop ? activityId : sourceCommentId ?? activityId, text: prompt.body, stop: prompt.stop,
  });
  if (outcome === undefined) {
    if (wiring.rootBuilt?.() === false) throw agentXError("RUNTIME_UNAVAILABLE", "the core is not built yet");
    wiring.log({ event: "linear.intake_not_wired", ...ids });
    await say1("response", AGENT_FOLLOW_UPS);
    return;
  }
  wiring.log({ event: "linear.prompt_delivered", ...ids, outcome: outcome.outcome, stop: prompt.stop });
  const words = promptWords(outcome, agentLinksOf(await wiring.app().catch(() => undefined)), prompt.stop);
  // A message that was taken says so as progress (the session stays open); everything else ends the turn with its words.
  if (words !== undefined) await say1(outcome.outcome === "saved" || outcome.outcome === "repeated" ? "thought" : "response", words);
}

/**
 * One AgentSessionEvent for the company's project. `created`: acknowledge the session at once (Linear wants an activity within 10 seconds), ring the doorbell for the session's issue, then say what came of it. `prompted`:
 * answer once that follow-ups are read in the task thread (a stop is only logged). The body names the session and the issue and nothing more is believed from it.
 */
async function deliverSession(wiring: LinearAppIntakeWiring, ids: Ids, event: LinearProjectEvent, heard: { pick: TeamPick; connectedWorkspace: string }): Promise<void> {
  const named = SessionRef.safeParse(event.body);
  if (!named.success) { wiring.log({ event: "linear.intake_skipped", ...ids, reason: "no_session", paths: issuePathsOf(named.error) }); return; }
  const sessionId = named.data.agentSession.id;
  if (event.action === "prompted") { await deliverPrompted(wiring, ids, heard, named.data.agentActivity?.id ?? undefined, sessionId, named.data.agentActivity?.sourceCommentId ?? undefined); return; }
  // The acknowledgement goes first, before any read of the issue (a read may take longer than Linear's window).
  await say(wiring, ids, { sessionId, id: agentActivityIdOf(sessionId, "looking"), type: "thought", body: AGENT_LOOKING });
  try {
    await answerSession(wiring, ids, heard, named.data.agentSession, sessionId);
  } catch (error) {
    // A failure after the ack is a typed stop in the session (ONE-PLAN 1210): Linear shows the session as errored and any later activity recovers it. The delivery is still given back (503) so Linear retries it.
    await sayStop(wiring, ids, sessionId, error);
    throw error;
  }
}

/**
 * ONE-PLAN 1210: remembers that this Linear agent session follows the Rovara session the ring started or found, so the one notifier (`core/notifier`) tells it what the task does from then on. Best effort: the task stands without it.
 */
async function followSession(wiring: LinearAppIntakeWiring, ids: Ids, result: Ring, linearSessionId: string): Promise<void> {
  const sessionId = result.kind === "started" || result.kind === "duplicate" ? result.sessionId : undefined;
  if (sessionId === undefined) return;
  try {
    const ports = await wiring.intakeFor?.(ids.companyId);
    if (ports !== undefined) await rememberLinearSession(ports.table.store, ids.companyId, { sessionId, linearSessionId }, ports.table.now);
  } catch (error) {
    wiring.log({ event: "linear.session_not_followed", ...ids, error: error instanceof Error ? error.name : "unknown" });
  }
}

/** What the session is told once it is acknowledged: the issue is read and the doorbell rung, then what came of it. A session that names no issue is told so, never left on "looking". */
async function answerSession(wiring: LinearAppIntakeWiring, ids: Ids, heard: { pick: TeamPick; connectedWorkspace: string }, session: { issueId?: string | null | undefined; issue?: { id: string } | null | undefined; sourceCommentId?: string | null | undefined; commentId?: string | null | undefined }, sessionId: string): Promise<void> {
  const issueId = session.issueId ?? session.issue?.id;
  if (issueId === undefined) {
    wiring.log({ event: "linear.intake_skipped", ...ids, reason: "no_issue" });
    await say(wiring, ids, { sessionId, id: agentActivityIdOf(sessionId, "outcome", ids.project), type: "response", body: AGENT_SKIP_NO_ISSUE });
    return;
  }
  const result = await ring(wiring, ids, heard, issueId, sessionId);
  await followSession(wiring, ids, result, sessionId);
  const links = agentLinksOf(await wiring.app().catch(() => undefined));
  const message = result.kind === "duplicate" && result.state !== "waiting" && result.state !== "starting" ? await mentionAsMessage(wiring, ids, heard, issueId, session.sourceCommentId ?? session.commentId ?? undefined, sessionId) : undefined;
  const said = message === undefined ? outcomeSaid(result, links) : { type: "response" as const, body: promptWords(message, links, false) ?? AGENT_PROMPT_HAVE };
  await say(wiring, ids, { sessionId, id: agentActivityIdOf(sessionId, "outcome", ids.project), type: said.type, body: said.body });
}

/**
 * A mention on a ticket whose task already runs: the mention's words are a message to that task (the Comment event of the same comment is left to this path, so it is saved once). The comment is read back from Linear (author, text, issue);
 * its id is the message's key. Undefined when there is nothing to deliver (no comment named, a comment of an app or of another issue, delivery not wired): the session is then told the task already runs, as before.
 */
async function mentionAsMessage(wiring: LinearAppIntakeWiring, ids: Ids, heard: { connectedWorkspace: string }, issueId: string, commentId: string | undefined, sessionId: string): Promise<TicketPromptOutcome | undefined> {
  if (commentId === undefined || wiring.deliverPrompt === undefined) return undefined;
  const comment = await readComment(wiring, ids, commentId);
  if (comment === undefined || comment.ownOrBot || comment.authorId === undefined || comment.issue.id !== issueId) return undefined;
  const outcome = await wiring.deliverPrompt(ids.companyId, {
    account: { provider: "linear", tenant: heard.connectedWorkspace, accountId: comment.authorId }, ticket: { id: comment.issue.ref, url: comment.issue.url }, sessionId, activityId: comment.commentId, text: comment.body, stop: false,
  });
  if (outcome !== undefined) wiring.log({ event: "linear.mention_delivered", ...ids, outcome: outcome.outcome });
  return outcome === undefined || outcome.outcome === "no_task" ? undefined : outcome;
}

/** The typed stop of a failure in a session, as Linear's `error` activity: a code, a cause and the one action, with an incident ref made from the session (the same failure has the same ref in the session and in the log). */
async function sayStop(wiring: LinearAppIntakeWiring, ids: Ids, sessionId: string, error: unknown): Promise<void> {
  const stop = typedStopOf(error, { incidentSeed: `linear:${sessionId}` });
  wiring.log({ event: "linear.session_stopped", ...ids, code: stop.code, ...(stop.incidentRef === undefined ? {} : { incidentRef: stop.incidentRef }) });
  const links = agentLinksOf(await wiring.app().catch(() => undefined));
  const activity = renderLinearStop(stop, { linkUrl: stop.code === "ACCOUNT_NOT_LINKED" ? links?.account : undefined });
  await say(wiring, ids, { sessionId, id: agentActivityIdOf(sessionId, "stopped", ids.project), type: "error", body: activity.type === "error" ? activity.body : stop.cause });
}

/** A new session on a project with no team picked: told why, once (the body is read for the session's id only). */
async function sayNoPick(wiring: LinearAppIntakeWiring, ids: Ids, event: LinearProjectEvent): Promise<void> {
  const named = SessionRef.safeParse(event.body);
  if (!named.success) return;
  const sessionId = named.data.agentSession.id;
  await say(wiring, ids, { sessionId, id: agentActivityIdOf(sessionId, "outcome", ids.project), type: "response", body: AGENT_SKIP_NO_PICK });
}

/**
 * The webhook's `deliver`: one routed Issue or AgentSessionEvent event rings the bell for the company's project. A failure that may pass throws, so the webhook gives the delivery back (503) and Linear retries it; the
 * history entry's event key keeps the retry from starting a second task.
 */
export function linearAppIntakeDeliver(wiring: LinearAppIntakeWiring): (event: LinearProjectEvent) => Promise<void> {
  return async (event) => {
    const companyId = OrgIdSchema.parse(event.companyId);
    const ids: Ids = { companyId, project: event.project, type: event.type, action: event.action };
    const issueEvent = event.type === "Issue" && (event.action === "create" || event.action === "update");
    const sessionEvent = event.type === "AgentSessionEvent" && (event.action === "created" || event.action === "prompted");
    const commentEvent = event.type === "Comment" && event.action === "create";
    if (!issueEvent && !sessionEvent && !commentEvent) return;
    const heard = await heardBy(wiring, ids, event.organizationId);
    if ("skipped" in heard) {
      // A project with no team picked still has a working connection, so a person who delegated is told why nothing started; any other refusal (no connection, another workspace) has no token to say it with.
      if (sessionEvent && event.action === "created" && heard.skipped === "no_team_pick") await sayNoPick(wiring, ids, event);
      return;
    }
    if (sessionEvent) { await deliverSession(wiring, ids, event, heard); return; }
    if (commentEvent) { await deliverComment(wiring, ids, event, heard); return; }
    const named = IssueRef.safeParse(event.body);
    if (!named.success) { wiring.log({ event: "linear.intake_skipped", ...ids, reason: "no_issue", paths: issuePathsOf(named.error) }); return; }
    await ring(wiring, ids, heard, named.data.data.id);
  };
}

const CommentRef = z.object({ data: z.object({ id: Named }).passthrough() }).passthrough();

/** One comment as Linear holds it, read with the company's token: a permanent refusal is logged and read as nothing, a fault that may pass is thrown so Linear retries the delivery. */
async function readComment(wiring: LinearAppIntakeWiring, ids: Ids, commentId: string): Promise<LinearCommentRecord | undefined> {
  try {
    return await linearCompanyApiAccess(wiring.connections, ids.companyId, wiring.fetch).commentRead({ commentId, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  } catch (error) {
    const permanent = error instanceof TrackerSearchError && (error.code === "CONNECTION_MISSING" || error.code === "CONNECTION_REFUSED");
    wiring.log({ event: "linear.intake_failed", ...ids, code: error instanceof TrackerSearchError ? error.code : error instanceof AgentXError ? error.code : "unknown", retry: !permanent });
    if (permanent) return undefined;
    throw error;
  }
}

/**
 * A person's new comment on a ticket (Comment event, action `create`): delivered to the ticket's Rovara task as a message, as a `prompted` follow-up is (`wiring.deliverPrompt`, the same store, delivery and permission rule). The
 * comment (author account, text, parent, issue and its team) is read back from Linear, never believed from the body; Rovara's own comments and any app's are nobody's message; a ticket with no task is left alone. The outcome is
 * told with ONE comment under the comment (its id is made from the comment's id, so a redelivery posts nothing twice, and the message's key is the comment's id, so it saves nothing twice).
 */
async function deliverComment(wiring: LinearAppIntakeWiring, ids: Ids, event: LinearProjectEvent, heard: { pick: TeamPick; connectedWorkspace: string }): Promise<void> {
  const named = CommentRef.safeParse(event.body);
  if (!named.success) { wiring.log({ event: "linear.intake_skipped", ...ids, reason: "no_comment", paths: issuePathsOf(named.error) }); return; }
  if (wiring.deliverPrompt === undefined) { wiring.log({ event: "linear.intake_not_wired", ...ids }); return; }
  const comment = await deliverableComment(wiring, ids, named.data.data.id, heard.pick.teamId);
  if (comment === undefined) return;
  const account = { provider: "linear", tenant: heard.connectedWorkspace, accountId: comment.authorId };
  const ticket = { id: comment.issue.ref, url: comment.issue.url };
  // A command word is addressed to Rovara: it is pressed on the one action door, and the answer is said once under the comment.
  if (await pressedFromComment(wiring, ids, comment, { account, ticket, container: heard.pick.teamId })) return;
  const outcome = await wiring.deliverPrompt(ids.companyId, { account, ticket, activityId: comment.commentId, text: comment.body, stop: false });
  if (outcome === undefined) {
    if (wiring.rootBuilt?.() === false) throw agentXError("RUNTIME_UNAVAILABLE", "the core is not built yet");
    wiring.log({ event: "linear.intake_not_wired", ...ids });
    return;
  }
  wiring.log({ event: "linear.comment_delivered", ...ids, outcome: outcome.outcome });
  // A ticket with no Rovara task is not Rovara's conversation: nothing is said there.
  if (outcome.outcome === "no_task") return;
  // A comment that is not addressed to Rovara (no @mention: that is the session's path, and no command word) is never answered with a refusal: a teammate's comment on a customer's ticket is theirs to write.
  if (outcome.outcome === "not_yours" || outcome.outcome === "not_linked" || outcome.outcome === "refused") { wiring.log({ event: "linear.comment_refusal_not_said", ...ids, outcome: outcome.outcome }); return; }
  const words = promptWords(outcome, agentLinksOf(await wiring.app().catch(() => undefined)), false);
  if (words === undefined) return;
  await replyCommentOutcome(wiring, ids, comment, words);
}

/** CONNECTORS J5: a comment that is a command is a PRESS of the one action door as the person its account is linked to; true when it was one (the answer is said once, under the comment) and nothing more is done with it. */
async function pressedFromComment(wiring: LinearAppIntakeWiring, ids: Ids, comment: LinearCommentRecord & { authorId: string }, press: { account: { provider: string; tenant: string; accountId: string }; ticket: { id: string; url: string }; container: string }): Promise<boolean> {
  if (wiring.pressFromComment === undefined || parseTicketCommand(comment.body) === undefined) return false;
  const pressed = await wiring.pressFromComment(ids.companyId, { account: press.account, ticket: { ...press.ticket, container: press.container }, commentId: comment.commentId, text: comment.body });
  if (pressed.outcome === "no_task" || pressed.outcome === "not_a_command") return false;
  wiring.log({ event: "linear.comment_pressed", ...ids, outcome: pressed.outcome });
  const refusal = pressed.outcome === "refused" && (pressed.reason === "not_linked" || pressed.reason === "not_yours" || pressed.reason === "not_found");
  // One short refusal per person per ticket: a person who was told does not hear it again under their next command.
  if (refusal && wiring.toldRefusal !== undefined && !await wiring.toldRefusal(ids.companyId, comment.issue.ref, comment.authorId)) return true;
  await replyCommentOutcome(wiring, ids, comment, pressed.said);
  return true;
}

/** One reply, under the thread's top comment, with an id made from the comment: the same delivery again is the same reply. A refusal that will never pass is logged; anything else is given back. */
async function replyCommentOutcome(wiring: LinearAppIntakeWiring, ids: Ids, comment: LinearCommentRecord, words: string): Promise<void> {
  try {
    await linearCompanyApiAccess(wiring.connections, ids.companyId, wiring.fetch).reply!.reply({
      orgId: ids.companyId, issueKey: comment.issue.ref, text: words, commentKey: `comment-outcome:${comment.commentId}`, parentId: comment.parentId ?? comment.commentId,
    });
  } catch (error) {
    // A refusal that will never pass is logged; anything else may pass, so the delivery is given back and Linear tells it again (the message is saved once, the reply made once).
    const permanent = error instanceof TrackerWriteRefusedError || (error instanceof AgentXError && PERMANENT_CODES.has(error.code));
    wiring.log({ event: "linear.comment_reply_failed", ...ids, code: error instanceof AgentXError ? error.code : error instanceof TrackerWriteRefusedError ? "TRACKER_WRITE_REFUSED" : "unknown", retry: !permanent });
    if (!permanent) throw error;
  }
}

/** The comment to deliver, read back from Linear; nothing (and one logged reason) when it is unproven, Rovara's own or an app's, an agent session's (a mention), or on another team. */
async function deliverableComment(wiring: LinearAppIntakeWiring, ids: Ids, commentId: string, pickedTeamId: string): Promise<(LinearCommentRecord & { authorId: string }) | undefined> {
  const comment = await readComment(wiring, ids, commentId);
  const skip = (reason: string): undefined => { wiring.log({ event: "linear.intake_skipped", ...ids, reason }); return undefined; };
  if (comment === undefined) return skip("comment_unproven");
  if (comment.ownOrBot || comment.authorId === undefined) return skip("own_comment");
  // A comment that @mentions Rovara (or replies under one) is an agent session's: Linear starts or prompts the session for it, and that path starts the work or delivers the message. Taking it here too would save it twice, or message
  // a task the mention just started with the words that started it. One path wins: the session's.
  if (comment.mentionsApp) return skip("session_comment");
  // The team is Linear's word, not the delivery's.
  if (comment.issue.teamId === undefined || comment.issue.teamId.toLowerCase() !== pickedTeamId.toLowerCase()) return skip("other_team");
  return { ...comment, authorId: comment.authorId };
}

/**
 * The webhook's `issueTeam`: the team of an issue by id, read with the company's token (for a Comment event whose body does not name the team). A permanent refusal reads as nothing; a fault that may pass is thrown so Linear retries.
 */
export function linearAppIssueTeam(wiring: Pick<LinearAppIntakeWiring, "connections" | "fetch" | "log">): (companyId: string, issueId: string) => Promise<string | undefined> {
  return async (companyId, issueId) => {
    try {
      return await linearCompanyApiAccess(wiring.connections, OrgIdSchema.parse(companyId), wiring.fetch).issueTeam({ issueId, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    } catch (error) {
      const permanent = error instanceof TrackerSearchError && (error.code === "CONNECTION_MISSING" || error.code === "CONNECTION_REFUSED");
      wiring.log({ event: "linear.intake_failed", companyId, type: "Comment", code: error instanceof TrackerSearchError ? error.code : error instanceof AgentXError ? error.code : "unknown", retry: !permanent });
      if (permanent) return undefined;
      throw error;
    }
  };
}

/** What an Issue event's body says about an ask, as a reason to look (never as proof: Linear's own answer decides): the `rovara` label, or a change to the labels, assignee or delegate. */
const IssueAskHint = z.object({
  data: z.object({ id: Named, labels: z.array(z.object({ name: z.string().max(200).nullish() }).passthrough()).nullish(), assigneeId: Named.nullish(), delegateId: Named.nullish() }).passthrough(),
  updatedFrom: z.record(z.string(), z.unknown()).nullish(),
}).passthrough();
const mayAsk = (event: LinearUnroutedEvent, hint: z.infer<typeof IssueAskHint>): boolean => {
  if (hint.data.labels?.some((label) => label.name?.toLowerCase() === ROVARA_TRIGGER_LABEL) === true) return true;
  if (event.action === "create") return hint.data.assigneeId != null || hint.data.delegateId != null;
  const changed = hint.updatedFrom ?? {};
  return "labelIds" in changed || "assigneeId" in changed || "delegateId" in changed;
};

/** An agent session on a team no project picked is told in the session (an activity whose id is made from the session). */
async function tellUnroutedSession(wiring: LinearAppIntakeWiring, ids: Ids, event: LinearUnroutedEvent, words: string): Promise<void> {
  const named = SessionRef.safeParse(event.body);
  if (!named.success) return;
  const sessionId = named.data.agentSession.id;
  await say(wiring, ids, { sessionId, id: agentActivityIdOf(sessionId, "outcome", "unrouted"), type: "response", body: words });
}

/** An issue on a team no project picked gets one comment, but only when Linear's own read says the ask is the `rovara` label. */
async function tellUnroutedIssue(wiring: LinearAppIntakeWiring, ids: Ids, event: LinearUnroutedEvent, words: string): Promise<void> {
  const hint = IssueAskHint.safeParse(event.body);
  if (!hint.success || !mayAsk(event, hint.data)) return;
  const access = linearCompanyApiAccess(wiring.connections, ids.companyId, wiring.fetch);
  const asked = await access.askedIssue!({ issueId: hint.data.data.id, label: ROVARA_TRIGGER_LABEL, workspace: event.organizationId, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  // Linear's word decides: the team is the one nobody picked, and the ask is the label (a delegation starts an agent session, which is told in the session above).
  if (asked === undefined || asked.item === undefined || asked.teamId.toLowerCase() !== event.teamId.toLowerCase() || asked.item.change?.act.kind !== "label") return;
  await access.reply!.reply({ orgId: ids.companyId, issueKey: asked.item.ref.id, text: words, commentKey: `unrouted:${hint.data.data.id}` });
  wiring.log({ event: "linear.unrouted_told", ...ids });
}

/**
 * The webhook's `deliverUnrouted`: an Issue or AgentSessionEvent whose team no project of the company picked. An agent session is told in the session (an activity whose id is made from the session); an issue that carries the
 * `rovara` label (read from Linear, after the body's hint that it may) gets ONE comment (its id is made from the issue), both saying that no Rovara project is connected to the team and where to connect it. Never throws.
 */
export function linearAppIntakeUnrouted(wiring: LinearAppIntakeWiring): (event: LinearUnroutedEvent) => Promise<void> {
  return async (event) => {
    try {
      const companyId = OrgIdSchema.parse(event.companyId);
      const ids: Ids = { companyId, project: "", type: event.type, action: event.action };
      const links = agentLinksOf(await wiring.app().catch(() => undefined));
      const words = withLink(AGENT_NO_PROJECT_FOR_TEAM, AGENT_CONNECT_TEAM, links?.connect);
      if (event.type === "AgentSessionEvent") await tellUnroutedSession(wiring, ids, event, words);
      else await tellUnroutedIssue(wiring, ids, event, words);
    } catch (error) {
      wiring.log({ event: "linear.unrouted_failed", companyId: event.companyId, type: event.type, code: error instanceof AgentXError ? error.code : error instanceof TrackerWriteRefusedError ? "TRACKER_WRITE_REFUSED" : error instanceof TrackerSearchError ? error.code : "unknown" });
    }
  };
}

/** The act's author as the engine knows them: a person only with the account Linear named (stamped with the workspace), else just what kind of author it was. */
function actorOf(item: ProvenItem): IntakeActor {
  const { actor } = item;
  return actor === undefined ? { kind: "unknown" } : actor.account === undefined ? { kind: actor.kind } : { kind: actor.kind, account: actor.account };
}

/** A started ticket's ring: its session, and that its task waits in line when it does. */
const startedRing = (outcome: { sessionId?: string | undefined; queued?: true }): Ring => ({ kind: "started", ...(outcome.sessionId === undefined ? {} : { sessionId: outcome.sessionId }), ...(outcome.queued === true ? { queued: true as const } : {}) });

/** What the engine's answer comes to, for the log's and the session's words; a ticket whose task runs is given that task's session, so the session can be told where it is. */
async function ringOf(ports: IntakePorts, item: ProvenItem, outcome: Awaited<ReturnType<typeof ingestIntake>>, orgId: OrgId, linked: boolean): Promise<Ring> {
  if (outcome.outcome === "started") return startedRing(outcome);
  if (outcome.outcome === "waiting") return { kind: "waiting", reason: outcome.reason };
  if (outcome.outcome === "skipped") return none(outcome.reason === "waiting_full" ? "waiting_full" : outcome.reason === "invalid" ? "invalid" : "caused_by_rovara");
  if (outcome.outcome !== "duplicate") return none("unknown_outcome");
  const running = outcome.state === "started" ? await ports.sessionOfTicket(orgId, { kind: "tracker_item", system: item.ref.tracker, id: item.ref.id, url: item.ref.url ?? "" }).catch(() => undefined) : undefined;
  return { kind: "duplicate", state: outcome.state, linked, ...(running === undefined ? {} : { sessionId: running.sessionId }) };
}

/** The proven act as the engine's candidate: the history entry is the change (`eventId`), the act's author is the actor, and a person's starts per hour are bounded. */
async function ingestAsked(wiring: LinearAppIntakeWiring, ports: IntakePorts, ids: Ids, input: { item: ProvenItem; issueId: string }): Promise<Ring> {
  const { item } = input;
  const actor = actorOf(item);
  const candidate = candidateOf(ids, item, input.issueId, actor);
  // The allowance is taken only when work would start (the engine asks just before).
  const developerId = actor.account === undefined ? undefined : await ports.memberOfAccount(ids.companyId, actor.account);
  const now = wiring.now ?? Date.now;
  try {
    // The act was read from Linear's own history through the company's token, so it is the tracker's word, not a delivery's.
    const outcome = await ingestIntake(ports, candidate, {
      confirmActor: async () => "person",
      ...(developerId === undefined ? {} : { admit: () => admitTrackerStart({ store: ports.table.store, now }, ids.companyId, developerId) }),
    });
    wiring.log({ event: "linear.intake_delivered", ...ids, outcome: outcome.outcome === "waiting" || outcome.outcome === "skipped" ? `${outcome.outcome}:${outcome.reason}` : outcome.outcome });
    return await ringOf(ports, input.item, outcome, ids.companyId, developerId !== undefined);
  } catch (error) {
    return refusedIntake(wiring, ids, error);
  }
}

/** The proven act's candidate for the engine: the history entry is the change (`eventId`), the act's author is the actor. */
function candidateOf(ids: Ids, item: ProvenItem, issueId: string, actor: IntakeActor): IntakeCandidate {
  return {
    orgId: ids.companyId, project: ids.project, channel: "tracker", externalRef: { system: item.ref.tracker, id: item.ref.id, url: item.ref.url ?? "" }, title: item.title, body: item.body,
    ...(item.parent === undefined ? {} : { parent: item.parent }), ...(item.reporter === undefined ? {} : { reporter: { display: item.reporter } }),
    occurredAt: item.occurredAt, eventId: `linear:${issueId}:${item.change.id}`, act: item.change.act, trackerWord: "required", actor,
  };
}

/** A refusal that will never pass is said once and answered 200, so Linear does not retry it; anything else may pass and is thrown for a 503 and Linear's retry. The error's code only, never its words. */
function refusedIntake(wiring: LinearAppIntakeWiring, ids: Ids, error: unknown): Ring {
  const permanent = error instanceof TrackerWriteRefusedError || (error instanceof AgentXError && PERMANENT_CODES.has(error.code));
  wiring.log({ event: "linear.intake_failed", ...ids, code: error instanceof AgentXError ? error.code : error instanceof TrackerWriteRefusedError ? "TRACKER_WRITE_REFUSED" : "unknown", retry: !permanent });
  if (!permanent) throw error;
  return none("refused");
}

/** The read of an issue that Linear refused for good (the company's grant is gone): not "issue not found", which would send the person looking for the wrong fault. */
const REFUSED_READ = "refused" as const;
/** The doorbell's one read: the issue by id through the company's own token. Permanent refusals are said once and read as nothing; a fault that may pass is thrown. */
async function readAsk(wiring: LinearAppIntakeWiring, ids: Ids, input: { companyId: OrgId; issueId: string; workspace: string; session?: string }) {
  const app = await wiring.app();
  if (app === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "Linear app webhooks are not set up");
  const ask = linearCompanyApiAccess(wiring.connections, input.companyId, wiring.fetch).askedIssue!;
  try {
    const asked = await ask({ issueId: input.issueId, label: ROVARA_TRIGGER_LABEL, workspace: input.workspace, signal: AbortSignal.timeout(READ_TIMEOUT_MS), ...(input.session === undefined ? {} : { session: input.session }) });
    if (asked === undefined) wiring.log({ event: "linear.intake_skipped", ...ids, reason: "issue_not_found" });
    return asked;
  } catch (error) {
    const permanent = error instanceof TrackerSearchError && (error.code === "CONNECTION_MISSING" || error.code === "CONNECTION_REFUSED");
    wiring.log({ event: "linear.intake_failed", ...ids, code: error instanceof TrackerSearchError ? error.code : error instanceof AgentXError ? error.code : "unknown", retry: !permanent });
    if (permanent) return REFUSED_READ;
    throw error;
  }
}
