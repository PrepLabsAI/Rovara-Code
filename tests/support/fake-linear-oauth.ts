// A fake Linear for the OAuth app (guided onboarding PR 7): the consent page's approval, the token endpoint (authorization_code with PKCE S256, refresh_token with ROTATION and
// the 30-minute retry window of the previous refresh token), revoke, and the GraphQL reads Rovara makes (the workspace, the teams). No real Linear address is ever called:
// everything goes through the `fetch` seam. Tokens and secrets are built at run time (public push protection refuses key-shaped literals).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { vi } from "vitest";
import type { LinearSealer } from "../../packages/broker/src/aws/linear-connections.js";

export const LINEAR_CLIENT_ID = "lin_client_0123456789";
export const LINEAR_CLIENT_SECRET = ["lin", "client", "secret", "canary"].join("-");
export const LINEAR_WEBHOOK_SECRET = ["lin", "webhook", "secret", "canary"].join("-");
export const LINEAR_REDIRECT = "https://app.rovara.example/api/connect/linear/callback";
export const LINEAR_APP = { clientId: LINEAR_CLIENT_ID, clientSecret: LINEAR_CLIENT_SECRET, webhookSecret: LINEAR_WEBHOOK_SECRET, redirectUri: LINEAR_REDIRECT };

export interface FakeWorkspace { id: string; name: string; urlKey: string; teams: Array<{ id: string; key: string; name: string }> }
export const WORKSPACE_A: FakeWorkspace = { id: "aaaa1111-0000-4000-8000-00000000000a", name: "Acme Linear", urlKey: "acme", teams: [{ id: "team-a-eng", key: "ENG", name: "Engineering" }, { id: "team-a-ops", key: "OPS", name: "Ops" }] };
export const WORKSPACE_B: FakeWorkspace = { id: "bbbb2222-0000-4000-8000-00000000000b", name: "Beta Linear", urlKey: "beta", teams: [{ id: "team-b-web", key: "WEB", name: "Web" }] };
export const WORKSPACE_C: FakeWorkspace = { id: "cccc3333-0000-4000-8000-00000000000c", name: "Gamma Linear", urlKey: "gamma", teams: [{ id: "team-c-x", key: "GX", name: "Gamma" }] };

const WINDOW_MS = 30 * 60_000;

export type FakeLinearHistoryEntry = { id: string; createdAt: string; actorId?: string; botId?: string; addedLabelIds?: string[]; removedLabelIds?: string[]; toAssigneeId?: string; fromAssigneeId?: string; toDelegateId?: string; fromDelegateId?: string };
export interface FakeLinearUser { id: string; name: string }
interface Grant { workspace: FakeWorkspace; user: FakeLinearUser; current: string; previous?: { token: string; until: number }; access: Set<string>; revoked: boolean }

export function fakeLinear(now: () => number) {
  let counter = 0;
  const mint = (kind: string) => [kind, "tok", String(++counter).padStart(4, "0"), randomBytes(6).toString("hex")].join("_");
  const approvals = new Map<string, { workspace: FakeWorkspace; user: FakeLinearUser; challenge: string; used: boolean }>();
  const grants: Grant[] = [];
  const accessOf = new Map<string, Grant>();
  const revoked: string[] = [];
  /** Every revoke call as sent: the token and its token_type_hint, in order. */
  const revokeCalls: Array<{ token: string; hint: string | null }> = [];
  /** What the revoke endpoint answers next: a status, or "down" (the call throws). */
  let revokeAnswer: number | "down" = 200;
  const requests: Array<{ url: string; body: string; authorization: string }> = [];
  let refreshCalls = 0;
  const apiKeys = new Map<string, FakeWorkspace>();
  /** One change in an issue's history, as Linear's `IssueHistory` has it (R1 + L1 6.2b: who changed the labels or the assignee, and when). */
  interface FakeHistoryEntry { id: string; createdAt: string; actorId?: string; botId?: string; addedLabelIds?: string[]; removedLabelIds?: string[]; toAssigneeId?: string; fromAssigneeId?: string; toDelegateId?: string; fromDelegateId?: string }
  const issues = new Map<string, { id: string; identifier: string; title: string; description: string; labels: string[]; teamId?: string; assigneeId?: string; delegateId?: string; creatorId?: string; history?: FakeHistoryEntry[]; historyMore?: boolean }>();
  const askedReads: string[] = [];
  const comments: Array<{ workspace: string; authorization: string; id: string; issueId: string; body: string; parentId?: string }> = [];
  /** Linear agent sessions: every `agentActivityCreate` as sent (a repeat of an activity id is refused, as Linear does), and what the next ones answer. */
  const agentActivities: Array<{ workspace: string; authorization: string; id: string; sessionId: string; type: string; body: string; content?: Record<string, unknown> }> = [];
  /** ONE-PLAN 1210: `down` makes the doorbell's read of an issue fail as Linear being unavailable (a fault that may pass), to see what a session is told after its acknowledgement. */
  const readFault: { next: "none" | "down" } = { next: "none" };
  const agentAnswer: { next: "ok" | "error" | "forbidden" } = { next: "ok" };
  /** Linear's own record of each agent session (the `agentSession(id)` read): whose agent, which issue (by id), who is responsible, and when it began. */
  const agentSessions = new Map<string, { appUserId: string; issueId: string; creatorId?: string; createdAt: string }>();
  /** Linear's own record of each prompt activity (the `agentActivity(id)` read): the session, whose app, who wrote it, its text and signal, and the issue by identifier. */
  const agentPrompts = new Map<string, { sessionId: string; appUserId?: string; authorId: string; body: string; signal?: string; issueId: string; identifier: string }>();
  /** Linear's own record of each comment (the `comment(id)` read): a person's (`addComment`) and the app's own (`commentCreate` writes one with the token's account as its user). */
  const commentRecords = new Map<string, { id: string; workspace: string; issueId: string; identifier: string; authorId?: string; botId?: string; body: string; parentId?: string }>();
  let refreshGate: Promise<void> | undefined;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const issue = (grant: Grant) => {
    const access = mint("access"); grant.access.add(access); accessOf.set(access, grant);
    return { access_token: access, refresh_token: grant.current, token_type: "Bearer", expires_in: 86_400, scope: "read,write,comments:create,issues:create,app:assignable,app:mentionable" };
  };
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === "string" ? init.body : "";
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    requests.push({ url, body, authorization });
    if (init?.redirect !== "error") return json({ error: "redirects must be refused" }, 500);
    if (url === "https://api.linear.app/oauth/token") {
      const form = new URLSearchParams(body);
      if (form.get("client_id") !== LINEAR_CLIENT_ID || form.get("client_secret") !== LINEAR_CLIENT_SECRET) return json({ error: "invalid_client" }, 401);
      if (form.get("grant_type") === "authorization_code") {
        const approval = approvals.get(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        if (approval === undefined || approval.used || form.get("redirect_uri") !== LINEAR_REDIRECT || createHash("sha256").update(verifier).digest("base64url") !== approval.challenge) return json({ error: "invalid_grant" }, 400);
        approval.used = true;
        const grant: Grant = { workspace: approval.workspace, user: approval.user, current: mint("refresh"), access: new Set(), revoked: false };
        grants.push(grant);
        return json(issue(grant));
      }
      if (form.get("grant_type") === "refresh_token") {
        refreshCalls++;
        const token = form.get("refresh_token") ?? "";
        const grant = grants.find((g) => !g.revoked && (g.current === token || (g.previous?.token === token && now() < g.previous.until)));
        // Linear rotates when the request ARRIVES; a held answer (holdRefreshes) only reaches the caller late, as a slow network would deliver it.
        const gate = refreshGate; refreshGate = undefined;
        if (grant === undefined) { if (gate !== undefined) await gate; return json({ error: "invalid_grant" }, 400); }
        grant.previous = { token, until: now() + WINDOW_MS };
        grant.current = mint("refresh");
        const answer = issue(grant);
        if (gate !== undefined) await gate;
        return json(answer);
      }
      return json({ error: "unsupported_grant_type" }, 400);
    }
    if (url === "https://api.linear.app/oauth/revoke") {
      const form = new URLSearchParams(body);
      const token = form.get("token") ?? "";
      revokeCalls.push({ token, hint: form.get("token_type_hint") });
      if (revokeAnswer === "down") throw new Error("down");
      if (revokeAnswer !== 200) return new Response("", { status: revokeAnswer });
      revoked.push(token);
      const grant = accessOf.get(token) ?? grants.find((g) => g.current === token);
      if (grant !== undefined) grant.revoked = true;
      return new Response("", { status: 200 });
    }
    if (url === "https://api.linear.app/graphql") {
      // An OAuth access token is sent as `Bearer <token>`; a per-project API key (PR 20's golden path) as the bare key.
      const keyWorkspace = apiKeys.get(authorization);
      const token = authorization.replace(/^Bearer /, "");
      const grant = authorization.startsWith("Bearer ") ? accessOf.get(token) : undefined;
      if (keyWorkspace === undefined && (grant === undefined || grant.revoked)) return json({ errors: [{ message: "Authentication required" }] }, 401);
      const workspace = keyWorkspace ?? grant!.workspace;
      const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, unknown> };
      // Linear agents: one activity in an agent session, posted by the app's own token (a personal key is refused, as Linear does).
      if (query.includes("agentActivityCreate")) {
        if (keyWorkspace !== undefined || agentAnswer.next === "forbidden") return json({ errors: [{ message: "forbidden", extensions: { code: "FORBIDDEN" } }] });
        const input = variables["input"] as { id: string; agentSessionId: string; content: { type: string; body: string } & Record<string, unknown> };
        if (agentAnswer.next === "error" || agentActivities.some((entry) => entry.id === input.id)) return json({ errors: [{ message: "Invalid input" }] });
        agentActivities.push({ workspace: workspace.id, authorization, id: input.id, sessionId: input.agentSessionId, type: input.content.type, body: input.content.body, content: input.content });
        return json({ data: { agentActivityCreate: { success: true } } });
      }
      if (query.includes("agentActivity(id: $id)")) {
        const found = agentPrompts.get(String(variables["id"]));
        if (found === undefined) return json({ errors: [{ message: "Entity not found: AgentActivity", extensions: { code: "NOT_FOUND" } }] });
        const viewerId = grant?.user.id ?? "api-key-user";
        return json({ data: { viewer: { id: viewerId }, agentActivity: { id: String(variables["id"]), signal: found.signal ?? null, content: { body: found.body }, promptAuthor: { id: found.authorId }, user: { id: found.authorId },
          agentSession: { id: found.sessionId, appUser: { id: found.appUserId ?? viewerId }, issue: { id: found.issueId, identifier: found.identifier, url: `https://linear.app/${workspace.urlKey}/issue/${found.identifier}/x` } } } } });
      }
      if (query.includes("agentSession(id: $id)")) {
        const found = agentSessions.get(String(variables["id"]));
        if (found === undefined) return json({ errors: [{ message: "Entity not found: AgentSession", extensions: { code: "NOT_FOUND" } }] });
        return json({ data: { agentSession: { id: String(variables["id"]), createdAt: found.createdAt, creator: found.creatorId === undefined ? null : { id: found.creatorId }, appUser: { id: found.appUserId }, issue: { id: found.issueId } } } });
      }
      // A further page of an issue's history: this fake has none to give (an issue marked `historyMore` cannot be read to its end).
      if (query.includes("issue(id: $id)") && query.includes("history(first: 100")) return json({ errors: [{ message: "history page unavailable" }] });
      // R1 + L1 6.2b: the doorbell's one read: the issue by id with its team, labels, assignee and the history of who changed them (the viewer is the token's own account).
      if (query.includes("issue(id: $id)") && query.includes("history(first: 25)")) {
        if (readFault.next === "down") return json({ errors: [{ message: "Service unavailable" }] }, 503);
        const found = issues.get(`${workspace.id}:${String(variables["id"])}`);
        askedReads.push(String(variables["id"]));
        const viewerId = grant?.user.id ?? "api-key-user";
        if (found === undefined) return json({ errors: [{ message: "Entity not found: Issue", extensions: { code: "NOT_FOUND" } }] });
        return json({ data: { viewer: { id: viewerId }, issue: { id: found.id, identifier: found.identifier, title: found.title, description: found.description, url: `https://linear.app/${workspace.urlKey}/issue/${found.identifier}/x`,
          team: { id: found.teamId ?? "team-a-eng" }, project: null, parent: null, creator: found.creatorId === undefined ? { displayName: "Dana" } : { id: found.creatorId, displayName: "Dana" }, assignee: found.assigneeId === undefined ? null : { id: found.assigneeId }, delegate: found.delegateId === undefined ? null : { id: found.delegateId },
          labels: { nodes: found.labels.map((name) => ({ id: `lbl-${name}`, name })) },
          history: { pageInfo: { hasNextPage: found.historyMore === true, endCursor: found.historyMore === true ? "cursor-1" : null }, nodes: (found.history ?? []).map((entry) => ({ id: entry.id, createdAt: entry.createdAt, actor: entry.actorId === undefined ? null : { id: entry.actorId }, botActor: entry.botId === undefined ? null : { id: entry.botId },
            addedLabelIds: entry.addedLabelIds ?? [], removedLabelIds: entry.removedLabelIds ?? [], toAssigneeId: entry.toAssigneeId ?? null, fromAssigneeId: entry.fromAssigneeId ?? null,
            toDelegate: entry.toDelegateId === undefined ? null : { id: entry.toDelegateId }, fromDelegate: entry.fromDelegateId === undefined ? null : { id: entry.fromDelegateId } })) } } } });
      }
      // PR 20: the tracker's reads and comment writes, each only within the caller's own workspace.
      if (query.includes("issue(id: $id)")) {
        const found = issues.get(`${workspace.id}:${String(variables["id"])}`);
        if (found === undefined) return json({ errors: [{ message: "Entity not found: Issue", extensions: { code: "NOT_FOUND" } }] });
        return json({ data: { issue: { id: found.id, identifier: found.identifier, title: found.title, description: found.description, url: `https://linear.app/${workspace.urlKey}/issue/${found.identifier}/x`,
          updatedAt: "2026-11-17T10:00:00.000Z", state: { type: "unstarted", name: "Todo" }, labels: { nodes: found.labels.map((name) => ({ name })) }, team: { id: found.teamId ?? "team-a-eng", states: { nodes: [] } } } } });
      }
      // A comment by id: who wrote it, its parent and the issue it is on (a comment of another workspace is not found).
      if (query.includes("comment(id: $id)")) {
        const found = commentRecords.get(String(variables["id"]));
        if (found === undefined || found.workspace !== workspace.id) return json({ errors: [{ message: "Entity not found: Comment", extensions: { code: "NOT_FOUND" } }] });
        const issueRecord = issues.get(`${workspace.id}:${found.issueId}`);
        const parent = found.parentId === undefined ? undefined : commentRecords.get(found.parentId);
        // The viewer is the token's account; for the app its handle is `rovara` and its profile address is Linear's profile page.
        return json({ data: { viewer: { id: grant?.user.id ?? "api-key-user", displayName: "rovara", url: `https://linear.app/${workspace.urlKey}/profiles/rovara` }, comment: { id: found.id, body: found.body, user: found.authorId === undefined ? null : { id: found.authorId }, botActor: found.botId === undefined ? null : { id: found.botId }, parent: found.parentId === undefined ? null : { id: found.parentId, body: parent?.body ?? "" },
          issue: { id: found.issueId, identifier: found.identifier, url: `https://linear.app/${workspace.urlKey}/issue/${found.identifier}/x`, team: { id: issueRecord?.teamId ?? "team-a-eng" } } } } });
      }
      if (query.includes("commentCreate")) {
        const input = variables["input"] as { id: string; issueId: string; body: string; parentId?: string };
        // Linear refuses a comment whose id is already used (the same post again is the same comment).
        if (commentRecords.has(input.id)) return json({ errors: [{ message: "Invalid input" }] });
        comments.push({ workspace: workspace.id, authorization, ...input });
        const issueRecord = issues.get(`${workspace.id}:${input.issueId}`);
        if (issueRecord !== undefined) commentRecords.set(input.id, { id: input.id, workspace: workspace.id, issueId: issueRecord.id, identifier: issueRecord.identifier, authorId: grant?.user.id ?? "api-key-user", body: input.body, ...(input.parentId === undefined ? {} : { parentId: input.parentId }) });
        return json({ data: { commentCreate: { success: true } } });
      }
      if (keyWorkspace !== undefined) return json({ errors: [{ message: "unknown query" }] });
      // R1 + L1: who the person behind a user token is, and the workspace they signed in to.
      if (query.includes("viewer { id name organization")) return json({ data: { viewer: { id: grant!.user.id, name: grant!.user.name, organization: { id: grant!.workspace.id } } } });
      if (query.includes("viewer { organization")) return json({ data: { viewer: { organization: { id: grant!.workspace.id, name: grant!.workspace.name, urlKey: grant!.workspace.urlKey } } } });
      if (query.includes("teams(")) return json({ data: { teams: { nodes: grant!.workspace.teams, pageInfo: { hasNextPage: false } } } });
      return json({ errors: [{ message: "unknown query" }] });
    }
    return json({ error: "not linear" }, 404);
  });
  return {
    fetch, requests, revoked, revokeCalls, grants, comments, askedReads, agentActivities, agentAnswer, readFault, agentSessions, agentPrompts,
    /** The issue as stored (a test changes its labels, assignee or history as a person in Linear would). */
    issueOf(workspace: FakeWorkspace, id: string) { return issues.get(`${workspace.id}:${id}`); },
    answerRevokeWith(value: number | "down") { revokeAnswer = value; },
    /** A per-project Linear API key for `workspace` (the path PR 20's goldens compare with). */
    apiKeyFor(workspace: FakeWorkspace): string { const key = ["lin", "api", String(++counter), randomBytes(6).toString("hex")].join("_"); apiKeys.set(key, workspace); return key; },
    /** An issue in `workspace`, readable by its key (`ENG-1`) or its id. */
    addIssue(workspace: FakeWorkspace, issue: { id: string; identifier: string; title: string; description?: string; labels?: string[]; teamId?: string; assigneeId?: string; delegateId?: string; creatorId?: string; history?: FakeHistoryEntry[]; historyMore?: boolean }) {
      const full = { description: "", labels: [], ...issue };
      issues.set(`${workspace.id}:${issue.identifier}`, full); issues.set(`${workspace.id}:${issue.id}`, full);
    },
    /** A comment on an issue as Linear holds it, written by a person (`authorId`) or by an app (`botId`); `parentId` makes it a reply. */
    addComment(workspace: FakeWorkspace, comment: { id: string; issueId: string; authorId?: string; botId?: string; body: string; parentId?: string }) {
      const record = issues.get(`${workspace.id}:${comment.issueId}`);
      commentRecords.set(comment.id, { workspace: workspace.id, identifier: record?.identifier ?? comment.issueId, ...comment });
    },
    /** The person approves on Linear's consent page for `workspace`: the code Linear would send back, bound to the authorize address's PKCE challenge. */
    approve(authorizeUrl: string, workspace: FakeWorkspace, user: FakeLinearUser = { id: "00000000-0000-4000-8000-000000000000", name: "Linear Person" }): string {
      const challenge = new URL(authorizeUrl).searchParams.get("code_challenge") ?? "";
      const code = `code${String(++counter)}${randomBytes(4).toString("hex")}`;
      approvals.set(code, { workspace, user, challenge, used: false });
      return code;
    },
    get refreshCalls() { return refreshCalls; },
    /** The NEXT refresh's answer is held until the returned function is called (the rotation itself happens at once). */
    holdNextRefresh() { let release!: () => void; refreshGate = new Promise((resolve) => { release = resolve; }); return () => release(); },
    /** Whether Linear would accept `refresh` for a refresh after the retry window (the one long-lived refresh token of a grant). */
    isCurrentRefresh(refresh: string) { return grants.some((g) => !g.revoked && g.current === refresh); },
    validAccess(access: string) { const g = accessOf.get(access); return g !== undefined && !g.revoked; },
    revokeGrantOf(workspace: FakeWorkspace) { for (const g of grants) if (g.workspace === workspace) g.revoked = true; },
  };
}

/** A real AES-GCM sealer with the encryption context as additional data: a value sealed for one company, workspace or field does not open for another. */
export function testSealer(): LinearSealer & { opened: Array<Record<string, string>> } {
  const key = randomBytes(32);
  const aad = (context: Record<string, string>) => Buffer.from(JSON.stringify(Object.entries(context).sort(([a], [b]) => a.localeCompare(b))));
  const opened: Array<Record<string, string>> = [];
  return {
    opened,
    async seal(plain, context) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv); cipher.setAAD(aad(context));
      const sealed = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64");
    },
    async open(sealed, context) {
      opened.push(context);
      const raw = Buffer.from(sealed, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12)); decipher.setAAD(aad(context)); decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}

/**
 * A second delivery for another agent session on the same issue: the same body with the session's id and the delivery id changed.
 * Kept here, with the shared Linear fake, so a test that needs several sessions builds them from ONE modelled body (and not one copy per test).
 */
export function reSession<T extends { agentSession: Record<string, unknown> }>(body: T, sessionId: string, webhookId: string): T & { webhookId: string } {
  return { ...body, webhookId, agentSession: { ...body.agentSession, id: sessionId } };
}

/**
 * A session event as Linear sends it when it sets EVERY nullable field to an explicit null (the read of the issue carries nulls for its delegate and assignee too): the shape that dropped real events when a reader
 * only tolerated absent keys. Kept here, with the shared Linear fake, so the test names what it proves and not the envelope.
 */
export function sessionWithNulls(event: { workspaceId: string; appUserId: string; sessionId: string; webhookId: string; webhookTimestamp: number; createdAt: string; issue: { id: string; identifier: string; teamId: string; teamKey: string }; creatorId: string }): Record<string, unknown> {
  return {
    type: "AgentSessionEvent", action: "created", organizationId: event.workspaceId, webhookTimestamp: event.webhookTimestamp, webhookId: event.webhookId, appUserId: event.appUserId, oauthClientId: null, createdAt: event.createdAt,
    agentActivity: null, guidance: null, previousComments: null, promptContext: null,
    agentSession: { id: event.sessionId, appUserId: event.appUserId, status: "pending", archivedAt: null, endedAt: null, startedAt: null, url: null, summary: null, sourceMetadata: null, commentId: null, comment: null, sourceCommentId: null,
      creatorId: null, creator: { id: event.creatorId, name: null }, issueId: null,
      issue: { id: event.issue.id, identifier: event.issue.identifier, teamId: null, team: { id: event.issue.teamId, key: event.issue.teamKey, name: null }, title: null, url: null, description: null } },
  };
}

/** What the Linear webhook handler passes to the intake deliverer for an agent session created in a workspace: the routing fields of the company's project and the delivery body. */
export function linearSessionEvent(event: { companyId: string; project: string; teamId: string; organizationId: string; body: Record<string, unknown> }) {
  return { ...event, type: "AgentSessionEvent" as const, action: "created" };
}
