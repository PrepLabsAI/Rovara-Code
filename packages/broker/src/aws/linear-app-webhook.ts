// Guided onboarding PR 7 (design section 3d step 3): the Linear OAuth app's webhooks, one route for every workspace that authorized the app (POST /v1/linear/webhooks).
//
// In order, and nothing is read before the step before it holds:
//   1. the raw body (at most 1 MB) must carry a `Linear-Signature` that is the hex HMAC-SHA256 of exactly those bytes under the app's signing secret (by reference: read from
//      the app's secret, never a variable or a log), compared in constant time (plugins/tracker/linear/webhook.ts `verifyLinearSignature`, the per-project hook's own check);
//   2. its `webhookTimestamp` (ms) must be within 60 seconds of now (Linear's guidance), in either direction;
//   3. the same body is taken once (a replay inside the window is a no-op);
//   4. `organizationId` is routed to the company it is bound to (LINEAR_WORKSPACE#<id>); an unknown workspace is a 200 no-op with the SAME answer as a delivered one (no oracle);
//   5. "OAuthApp revoked": the company's connection is marked disconnected and its tokens dropped;
//   6. Issue events (created and updated), AgentSessionEvent events (Linear agents: `created` when someone delegates an issue to Rovara or @mentions it, `prompted` for a follow-up in the session) and Comment events
//      (action `create` only: a person's new comment on a ticket reaches the ticket's Rovara task as a message, the way a `prompted` follow-up does): only then routed to the company's projects whose picked team is the
//      event's team, each handed to `deliver` (company, project, team, type, action, the parsed body). A Comment payload names its issue (and usually the issue's team) under `data`; when the body does not say the team, the
//      issue's team is read from Linear (`issueTeam`), and only when the company has picked some team at all, so a comment on a team nobody picked costs nothing beyond the pick lookup. Nothing in the body names a company
//      or a project; only the binding and the company's own picks do. The body is only a doorbell: `deliver` (linear-app-intake.ts) reads the one issue (or comment) it names from Linear and decides from that answer.
//      An Issue or AgentSessionEvent whose team NO project picked is not dropped silently: it is handed once to `deliverUnrouted`, which says on the ticket (or in the session) that no Rovara project is connected to the team
//      when the event clearly asks Rovara. A company that is not connected gets a log line and nothing else. Every other type is logged by name (type and action only, never a body) and is a 200.
// The per-project hook secret path (an API-key project's own Linear webhook, `linearTracker({ hook })`) is untouched: it verifies with the same function and its own secret.
import { createHash } from "node:crypto";
import { z } from "zod";
import { verifyLinearSignature } from "../plugins/tracker/linear/webhook.js";
import type { LinearAppSettings, LinearConnections } from "./linear-connections.js";
import { errorBody, LINEAR_MANIFEST, type ErrorEnvelope } from "@agentx/contracts";
import type { InboundContext, InboundFace, SourceConnector, SourceIntent } from "../core/sources/connector.js";
import { createSourceIngress, type IngressStore } from "../core/sources/ingress.js";

export const LINEAR_WEBHOOK_PATH = "/v1/linear/webhooks";
/** How far `webhookTimestamp` may be from now. */
export const LINEAR_WEBHOOK_WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 1_048_576;

/** One event Linear sent for one of the company's projects (by the project's picked team). */
export interface LinearProjectEvent {
  companyId: string;
  project: string;
  teamId: string;
  type: "Issue" | "AgentSessionEvent" | "Comment";
  action: string;
  body: unknown;
  /** The Linear workspace the delivery is from (the company's bound one). */
  organizationId: string;
}

/** An Issue or agent session event whose team no project of the company picked (a Comment on such a team is not answered: it is not an ask). */
export interface LinearUnroutedEvent { companyId: string; teamId: string; type: "Issue" | "AgentSessionEvent"; action: string; body: unknown; organizationId: string }

export interface LinearWebhookWiring {
  connections: Pick<LinearConnections, "companyOfWorkspace" | "connection" | "teamPicks" | "markRevoked" | "takeDelivery" | "releaseDelivery">;
  app: () => Promise<LinearAppSettings | undefined>;
  now: () => number;
  /** Hands one event to the project's tracker work. Absent: the routing is logged (event names and ids only) and nothing else happens. */
  deliver?: (event: LinearProjectEvent) => Promise<void>;
  /** The team of an issue by id, read from Linear with the company's token (for a Comment event whose body does not name the team). Absent: such a comment is dropped with a log line. */
  issueTeam?: (companyId: string, issueId: string) => Promise<string | undefined>;
  /** An Issue or AgentSessionEvent whose team no project picked: says so once on the ticket when it clearly asks Rovara. Must not throw; a throw here is logged and changes nothing. Absent: logged only. */
  deliverUnrouted?: (event: LinearUnroutedEvent) => Promise<void>;
  log: (entry: Record<string, unknown>) => void;
}

export type LinearWebhookAnswer = { status: 200; body: { ok: true } } | { status: 401 | 503; body: ErrorEnvelope };

export const WEBHOOK_REFUSED = "the delivery is not a valid Linear app delivery";
export const WEBHOOK_NOT_SET_UP = "Linear app webhooks are not set up";
const OK: LinearWebhookAnswer = { status: 200, body: { ok: true } };
const refused = (): LinearWebhookAnswer => ({ status: 401, body: errorBody({ code: "CALLBACK_FORBIDDEN", message: WEBHOOK_REFUSED }) });
const unavailable = (): LinearWebhookAnswer => ({ status: 503, body: errorBody({ code: "RUNTIME_UNAVAILABLE", message: WEBHOOK_NOT_SET_UP }) });

const Id = z.string().regex(/^[A-Za-z0-9-]{1,100}$/);
const Envelope = z.object({ type: z.string().max(64), action: z.string().max(64), organizationId: Id, webhookTimestamp: z.number().int().positive() }).passthrough();
// Linear's webhook schema declares `IssueWebhookPayload.team` and `AgentSessionWebhookPayload.issue` nullable, and sends them as an explicit JSON null: `.nullish()` so a null reads as absent.
const IssueTeam = z.object({ data: z.object({ teamId: Id.nullish(), team: z.object({ id: Id.nullish() }).passthrough().nullish() }).passthrough() }).passthrough();
/** An AgentSessionEvent names its issue inside `agentSession` (Linear's `AgentSessionEventWebhookPayload`), not under `data`. */
const SessionTeam = z.object({ agentSession: z.object({ issue: z.object({ teamId: Id.nullish(), team: z.object({ id: Id.nullish() }).passthrough().nullish() }).passthrough().nullish() }).passthrough() }).passthrough();
const SessionClient = z.object({ oauthClientId: z.string().max(128).nullish() }).passthrough();
const Revoked = z.object({ oauthClientId: z.string().max(128).nullish() }).passthrough();

/** A Comment payload names its issue under `data` (`issueId`, and usually `issue` with its team). */
const CommentIssue = z.object({ data: z.object({ issueId: Id.nullish(), issue: z.object({ id: Id.nullish(), teamId: Id.nullish(), team: z.object({ id: Id.nullish() }).passthrough().nullish() }).passthrough().nullish() }).passthrough() }).passthrough();

/** An issue created or updated, an agent session started or prompted, or a comment created: the only events that ring the doorbell. */
const isBell = (type: string, action: string): type is LinearProjectEvent["type"] =>
  (type === "Issue" && (action === "create" || action === "update")) || (type === "AgentSessionEvent" && (action === "created" || action === "prompted")) || (type === "Comment" && action === "create");

function teamOf(body: unknown, type: LinearProjectEvent["type"]): string | undefined {
  if (type === "AgentSessionEvent") {
    const session = SessionTeam.safeParse(body);
    return session.success ? session.data.agentSession.issue?.teamId ?? session.data.agentSession.issue?.team?.id ?? undefined : undefined;
  }
  if (type === "Comment") {
    const comment = CommentIssue.safeParse(body);
    return comment.success ? comment.data.data.issue?.teamId ?? comment.data.data.issue?.team?.id ?? undefined : undefined;
  }
  const parsed = IssueTeam.safeParse(body);
  return parsed.success ? parsed.data.data.teamId ?? parsed.data.data.team?.id ?? undefined : undefined;
}

/** The issue a Comment event names (an id, as the body says; only used to ask Linear which team it is in). */
function commentIssueOf(body: unknown): string | undefined {
  const comment = CommentIssue.safeParse(body);
  return comment.success ? comment.data.data.issueId ?? comment.data.data.issue?.id ?? undefined : undefined;
}

/** A webhook type or action is logged only when it has the shape of a name (the body is signed, but nothing else from it should reach a log). */
const NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const named = (value: string): string => (NAME.test(value) ? value : "other");

/**
 * The type of a delivery that rings the doorbell, or undefined (logged by name so ops can see what Linear delivers: a category enabled by mistake, or a new one; never a body). An agent event for another app's OAuth
 * client (one workspace can have several agents) is not Rovara's.
 */
function ringingType(wiring: LinearWebhookWiring, input: { companyId: string; type: string; action: string; body: unknown; clientId: string }): LinearProjectEvent["type"] | undefined {
  const { companyId, type, action } = input;
  if (!isBell(type, action)) {
    wiring.log({ companyId, event: "linear.webhook_ignored", type: named(type), action: named(action) });
    return undefined;
  }
  const client = type === "AgentSessionEvent" ? SessionClient.safeParse(input.body) : undefined;
  if (client?.success === true && client.data.oauthClientId != null && client.data.oauthClientId !== input.clientId) {
    wiring.log({ companyId, event: "linear.webhook_ignored", type, action, reason: "other_app" });
    return undefined;
  }
  return type;
}

/**
 * One fixed line when a signature fails, naming the workspace the (unverified) body claims, so a per-workspace signing secret would show up quickly: Rovara assumes ONE app-wide
 * secret. The workspace id is read only when it has the shape of an id (so nothing else from the body can reach the log); the secret and the signature are never logged.
 */
function signatureFailed(wiring: LinearWebhookWiring, rawBody: string): void {
  let organizationId: string | undefined;
  try {
    const claimed = z.object({ organizationId: Id }).passthrough().safeParse(JSON.parse(rawBody));
    organizationId = claimed.success ? claimed.data.organizationId : undefined;
  } catch { organizationId = undefined; }
  try { wiring.log({ event: "linear.webhook_signature_failed", ...(organizationId === undefined ? {} : { organizationId }) }); } catch { /* a log that fails changes nothing */ }
}

/**
 * CONNECTORS F1: Linear as a source connector. `verify` is steps 1 and 2 above (the signature over the raw bytes, then the window), `normalise` is steps 5 and 6 (the revoke, the connection check, the team and the company's
 * projects), and the pipeline (`core/sources/ingress.ts`) does the rest the same way for every source: the claim, the company of the workspace, the handlers, the release on failure. The words and the logs are unchanged.
 */
export function linearSourceConnector(wiring: LinearWebhookWiring): SourceConnector {
  const inbound: InboundFace = {
    words: { refused: WEBHOOK_REFUSED, notSetUp: WEBHOOK_NOT_SET_UP },
    async verify(delivery, now) {
      let app: LinearAppSettings | undefined;
      try { app = await wiring.app(); } catch { app = undefined; }
      if (app === undefined) return { ok: false, reason: "not_set_up" };
      if (delivery.rawBody === undefined) return { ok: false, reason: "refused" };
      const raw = Buffer.from(delivery.rawBody, "utf8");
      if (raw.byteLength > MAX_BODY_BYTES) return { ok: false, reason: "refused" };
      // 1. The signature, over the raw bytes, before anything is parsed.
      if (!verifyLinearSignature(raw, delivery.headers, app.webhookSecret)) {
        signatureFailed(wiring, delivery.rawBody);
        return { ok: false, reason: "refused" };
      }
      let parsedBody: unknown;
      try { parsedBody = JSON.parse(delivery.rawBody); } catch { return { ok: false, reason: "refused" }; }
      const envelope = Envelope.safeParse(parsedBody);
      if (!envelope.success) return { ok: false, reason: "refused" };
      // 2. Fresh: within the window either way (a future stamp is no more trusted than an old one).
      if (Math.abs(now - envelope.data.webhookTimestamp) > LINEAR_WEBHOOK_WINDOW_MS) return { ok: false, reason: "refused" };
      return { ok: true, delivery: { id: createHash("sha256").update(delivery.rawBody).digest("hex"), tenant: envelope.data.organizationId, parsed: parsedBody, raw: delivery.rawBody } };
    },
    async normalise(delivery, context) {
      const parsedBody = delivery.parsed;
      const { type, action } = Envelope.parse(parsedBody);
      const organizationId = delivery.tenant;
      const { companyId } = context;
      let app: LinearAppSettings | undefined;
      try { app = await wiring.app(); } catch { app = undefined; }
      if (app === undefined) throw new Error("not set up");
      // 5. The app was revoked in that workspace.
      if (type === "OAuthApp" && action === "revoked") {
        const revoked = Revoked.safeParse(parsedBody);
        // A revoke naming another app's client is not this app's.
        if (revoked.success && revoked.data.oauthClientId != null && revoked.data.oauthClientId !== app.clientId) return [];
        return [{ type: "lifecycle", event: "revoked" }];
      }
      const ringing = ringingType(wiring, { companyId, type, action, body: parsedBody, clientId: app.clientId });
      if (ringing === undefined) return [];
      // 6. Only a connected company's projects, and only those whose picked team is the event's.
      const connection = await wiring.connections.connection(companyId);
      if (connection === undefined || connection.status !== "connected" || connection.organizationId !== organizationId) {
        // PR 20: no intake for a company whose connection needs reconnecting or is gone; said once per event, ids only (Cloud shows the notice, PR 13).
        wiring.log({ companyId, event: "linear.webhook_not_connected", reason: connection === undefined ? "not_connected" : connection.status !== "connected" ? connection.status : "other_workspace", type: ringing, action });
        return [];
      }
      const picks = await wiring.connections.teamPicks(companyId);
      let teamId = teamOf(parsedBody, ringing);
      // A comment whose body does not say its issue's team: the team is read from Linear, but only when some team is picked at all (nothing is spent for a company that listens to no team).
      if (teamId === undefined && ringing === "Comment" && picks.length > 0 && wiring.issueTeam !== undefined) {
        const issueId = commentIssueOf(parsedBody);
        if (issueId !== undefined) teamId = await wiring.issueTeam(companyId, issueId);
      }
      if (teamId === undefined) {
        wiring.log({ companyId, event: "linear.webhook_ignored", type: ringing, action: named(action), reason: "no_team" });
        return [];
      }
      const team = teamId;
      const projects = picks.filter((pick) => pick.teamId.toLowerCase() === team.toLowerCase()).map((pick) => pick.project);
      const event = { kind: ringing, action, body: parsedBody };
      const intents: SourceIntent[] = [];
      if (projects.length === 0 && ringing !== "Comment") {
        // A ticket (or session) in a team nobody picked is not dropped without a word: the intake says once that no project is connected, when the event clearly asks Rovara.
        wiring.log({ companyId, event: "linear.webhook_unrouted", type: ringing, action: named(action) });
        intents.push({ type: "unrouted", container: team, event });
      }
      // The ticket's words and its actor are re-read from Linear by `deliver`: the delivery only says "look at this".
      for (const project of projects) intents.push(ringing === "Comment" ? { type: "message", container: team, project, actor: { kind: "unknown" }, event } : { type: "start", container: team, project, attribution: "reread_required", event });
      return intents;
    },
  };
  return { manifest: LINEAR_MANIFEST, inbound };
}

/** What the pipeline needs of Linear's rows: the delivery claim (by the exact body, as ever), the workspace's company. */
export function linearIngressStore(connections: Pick<LinearConnections, "companyOfWorkspace" | "takeDelivery" | "releaseDelivery">): IngressStore {
  return { claim: (_connector, delivery) => connections.takeDelivery(delivery.raw), release: (_connector, delivery) => connections.releaseDelivery(delivery.raw), companyOfTenant: (_connector, tenant) => connections.companyOfWorkspace(tenant) };
}

/** One delivery, end to end, through the pipeline. Never throws to the caller: every answer is one of three fixed ones (no echo of the body, the cause or a company). */
export async function handleLinearAppWebhook(wiring: LinearWebhookWiring, input: { rawBody: string | undefined; headers: Readonly<Record<string, string | undefined>> }): Promise<LinearWebhookAnswer> {
  const toEvent = (context: InboundContext, tenant: string, intent: { container: string; project?: string; event: { kind: string; action: string; body: unknown } }): LinearProjectEvent =>
    ({ companyId: context.companyId, project: intent.project ?? "", teamId: intent.container, type: intent.event.kind as LinearProjectEvent["type"], action: intent.event.action, body: intent.event.body, organizationId: tenant });
  const route = async (context: InboundContext, intent: { container: string; project: string; event: { kind: string; action: string; body: unknown } }): Promise<void> => {
    if (wiring.deliver === undefined) wiring.log({ companyId: context.companyId, event: "linear.webhook_routed", project: intent.project, type: intent.event.kind, action: intent.event.action });
    else await wiring.deliver(toEvent(context, context.tenant, intent));
  };
  const ingress = createSourceIngress({
    connectors: [linearSourceConnector(wiring)], store: linearIngressStore(wiring.connections), now: wiring.now, log: wiring.log,
    handlers: {
      lifecycle: async ({ context }) => { await wiring.connections.markRevoked(context.tenant); },
      start: ({ context, intent }) => route(context, intent),
      message: ({ context, intent }) => route(context, intent),
      unrouted: async ({ context, intent }) => {
        if (wiring.deliverUnrouted === undefined) return;
        try { await wiring.deliverUnrouted({ companyId: context.companyId, teamId: intent.container, type: intent.event.kind as LinearUnroutedEvent["type"], action: intent.event.action, body: intent.event.body, organizationId: context.tenant }); } catch { wiring.log({ companyId: context.companyId, event: "linear.unrouted_failed", type: intent.event.kind }); }
      },
    },
  });
  const answer = await ingress.handle("linear", { rawBody: input.rawBody, headers: input.headers });
  return answer as LinearWebhookAnswer;
}

/** The HTTP answer, as the broker's handler sends it. */
export function linearWebhookResponse(answer: LinearWebhookAnswer, requestId: string) {
  return { statusCode: answer.status, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify({ ...answer.body, requestId }) };
}
