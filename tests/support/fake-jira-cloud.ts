// CONNECTORS J1: a fake Jira Cloud, written from Atlassian's published REST descriptions (J0-JIRA-SPIKE-1213), never from a real site. It answers two hosts only: the site (`<name>.atlassian.net`, for `/_edge/tenant_info`) and the gateway
// (`api.atlassian.com/ex/jira/<cloud id>/rest/api/3/...`, where a scoped token must go). It records every call, so a test can say where the token went and where it did not.
export const FAKE_CLOUD_ID = "1f2e3d4c-5b6a-4789-8abc-0d1e2f3a4b5c";
export const FAKE_SITE_HOST = "acme.atlassian.net";
export const FAKE_EMAIL = "rovara@acme.example.test";
export const FAKE_TOKEN = ["ATATT", "fake", "token", "unit", "test", "only"].join("-");
export const ROVARA_ACCOUNT = "712020:rovara-service-account";
export const ADA_ACCOUNT = "712020:ada";

export interface JiraCall { host: string; path: string; method: string; authorization: string | undefined; redirect: string | undefined; body: unknown }
interface Comment { id: string; author: string; body: unknown; properties: Array<{ key: string; value: unknown }>; created: string; updated: string; /** Who last edited it (Jira's `updateAuthor`); absent: its author. */ editor?: string }
export interface FakeIssue {
  key: string; id: string; summary: string; description: string; labels: string[]; assignee?: string; status: { name: string; category: "new" | "indeterminate" | "done" };
  histories: Array<{ id: string; created: string; author: { accountId: string; accountType: string }; items: Array<Record<string, unknown>> }>;
  comments: Comment[]; remoteLinks: Array<{ globalId: string; url: string; title: string }>;
}
export interface FakeJira {
  fetch: typeof fetch; calls: JiraCall[]; issues: Map<string, FakeIssue>;
  /** Token and email Jira accepts; a call with any other is a 401. */
  accepts: { email: string; token: string };
  /** The token has no write scope: every write is a 403. */
  readOnlyToken: boolean;
  /** The next calls fail with this status (429 or 5xx), `times` times. */
  failWith?: { status: number; times: number };
  /** A transition that needs a field filled in on its screen: 400. */
  transitionNeedsField: boolean;
}

const statuses: Record<string, { name: string; category: "new" | "indeterminate" | "done" }> = {
  todo: { name: "To Do", category: "new" }, progress: { name: "In Progress", category: "indeterminate" }, review: { name: "In Review", category: "indeterminate" }, done: { name: "Done", category: "done" },
};
export const FAKE_STATUSES = statuses;

export function issue(key: string, over: Partial<FakeIssue> = {}): FakeIssue {
  return { key, id: String(10_000 + Number(key.split("-")[1])), summary: "Retry the webhook", description: "Add a retry, three times.", labels: [], status: statuses["todo"]!, histories: [], comments: [], remoteLinks: [], ...over };
}

const json = (status: number, body?: unknown): Response => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

export function fakeJiraCloud(): FakeJira {
  const world: FakeJira = { fetch: undefined as never, calls: [], issues: new Map(), accepts: { email: FAKE_EMAIL, token: FAKE_TOKEN }, readOnlyToken: false, transitionNeedsField: false };
  let nextComment = 100;
  world.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    world.calls.push({ host: url.hostname, path: `${url.pathname}${url.search}`, method, authorization: headers.get("authorization") ?? undefined, redirect: init?.redirect, body });
    if (world.failWith !== undefined && world.failWith.times > 0) { world.failWith.times -= 1; return json(world.failWith.status, {}); }
    if (url.hostname === FAKE_SITE_HOST && url.pathname === "/_edge/tenant_info") return json(200, { cloudId: FAKE_CLOUD_ID });
    if (url.hostname !== "api.atlassian.com" || !url.pathname.startsWith(`/ex/jira/${FAKE_CLOUD_ID}/`)) return json(404, {});
    const expected = `Basic ${Buffer.from(`${world.accepts.email}:${world.accepts.token}`).toString("base64")}`;
    if (headers.get("authorization") !== expected) return json(401, {});
    if (world.readOnlyToken && method !== "GET") return json(403, {});
    const path = url.pathname.slice(`/ex/jira/${FAKE_CLOUD_ID}`.length);
    if (path === "/rest/api/3/myself") return json(200, { accountId: ROVARA_ACCOUNT, displayName: "Rovara", accountType: "app" });
    const search = /^\/rest\/api\/3\/search\/jql$/u.exec(path);
    if (search !== null) {
      const jql = url.searchParams.get("jql") ?? "";
      // The comment reader's query: the issues of some projects that changed lately (every issue the fake holds counts as changed).
      const projects = /project in \(([^)]*)\)/u.exec(jql);
      if (projects !== null && /updated >= -/u.test(jql)) {
        const keys = [...projects[1]!.matchAll(/"([A-Z][A-Z0-9_]*)"/gu)].map((match) => match[1]!);
        return json(200, { issues: [...world.issues.values()].filter((entry) => keys.includes(entry.key.split("-")[0]!)).map((entry) => ({ key: entry.key, id: entry.id, fields: { summary: entry.summary } })) });
      }
      const labelMatch = /labels = "([^"]+)"/u.exec(jql);
      const mine = /assignee = currentUser\(\)/u.test(jql);
      const issues = [...world.issues.values()].filter((entry) => entry.status.category !== "done" && ((labelMatch !== null && entry.labels.includes(labelMatch[1]!)) || (mine && entry.assignee === ROVARA_ACCOUNT)));
      return json(200, { issues: issues.map((entry) => ({ key: entry.key, id: entry.id, fields: { summary: entry.summary, description: adf(entry.description), labels: entry.labels, project: { key: entry.key.split("-")[0] } }, changelog: { total: entry.histories.length, startAt: 0, histories: entry.histories } })) });
    }
    const match = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-[0-9]+)(\/[a-z/]+(?:\/[0-9]+)?)?$/u.exec(path);
    if (match === null) return json(404, {});
    const found = world.issues.get(match[1]!);
    if (found === undefined) return json(404, {});
    const rest = match[2] ?? "";
    if (rest === "" && method === "GET") return json(200, { key: found.key, id: found.id, fields: { summary: found.summary, description: adf(found.description), labels: found.labels, updated: "2026-12-13T12:00:00.000+0000", status: { name: found.status.name, statusCategory: { key: found.status.category } }, ...(found.assignee === undefined ? {} : { assignee: { accountId: found.assignee, displayName: "Someone" } }) } });
    if (rest === "/changelog") return json(200, { values: found.histories, isLast: true });
    if (rest === "/transitions" && method === "GET") return json(200, { transitions: Object.values(statuses).filter((status) => status.name !== found.status.name).map((status, index) => ({ id: String(index + 1), name: status.name, to: { name: status.name, statusCategory: { key: status.category } } })) });
    if (rest === "/transitions" && method === "POST") {
      if (world.transitionNeedsField) return json(400, { errors: { resolution: "Resolution is required." } });
      const id = Number((body as { transition: { id: string } }).transition.id);
      const target = Object.values(statuses).filter((status) => status.name !== found.status.name)[id - 1];
      if (target === undefined) return json(400, {});
      found.status = target;
      return json(204);
    }
    if (rest === "/comment" && method === "GET") {
      // Jira's order (`orderBy=created` oldest first, `-created` newest first) and its pages (`startAt`, `maxResults`).
      const ordered = url.searchParams.get("orderBy") === "-created" ? [...found.comments].reverse() : [...found.comments];
      const startAt = Number(url.searchParams.get("startAt") ?? "0"); const maxResults = Number(url.searchParams.get("maxResults") ?? "50");
      const account = (id: string) => ({ accountId: id, displayName: id === ROVARA_ACCOUNT ? "Rovara" : "Someone", accountType: id === ROVARA_ACCOUNT ? "app" : "atlassian" });
      return json(200, { comments: ordered.slice(startAt, startAt + maxResults).map((comment) => ({ id: comment.id, author: account(comment.author), updateAuthor: account(comment.editor ?? comment.author), body: comment.body, properties: comment.properties, created: comment.created, updated: comment.updated })), startAt, maxResults, total: found.comments.length });
    }
    if (rest === "/comment" && method === "POST") {
      const posted = body as { body: unknown; properties?: Array<{ key: string; value: unknown }> };
      const comment: Comment = { id: String(nextComment += 1), author: ROVARA_ACCOUNT, body: posted.body, properties: posted.properties ?? [], created: "2026-12-13T12:00:00.000+0000", updated: "2026-12-13T12:00:00.000+0000" };
      found.comments.push(comment);
      return json(201, { id: comment.id });
    }
    const one = /^\/comment\/([0-9]+)$/u.exec(rest);
    if (one !== null) {
      const comment = found.comments.find((entry) => entry.id === one[1]);
      if (comment === undefined) return json(404, {});
      if (method === "GET") return json(200, { id: comment.id, author: { accountId: comment.author }, body: comment.body, properties: comment.properties });
      if (method === "PUT") { comment.body = (body as { body: unknown }).body; return json(200, { id: comment.id }); }
    }
    if (rest === "/remotelink" && method === "POST") {
      const posted = body as { globalId: string; object: { url: string; title: string } };
      const existing = found.remoteLinks.find((entry) => entry.globalId === posted.globalId);
      if (existing !== undefined) { existing.url = posted.object.url; existing.title = posted.object.title; return json(200, {}); }
      found.remoteLinks.push({ globalId: posted.globalId, url: posted.object.url, title: posted.object.title });
      return json(201, {});
    }
    return json(404, {});
  };
  return world;
}
