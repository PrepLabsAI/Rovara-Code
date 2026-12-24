// F3 cut 1: the route table moved to packages/code-api/src/routes.ts, rows and order unchanged. The broker still serves exactly these rows (devRouteOf/appRouteOf select over them), no second list
// exists, and the digests below are the digests of the rows as they stood in dev-route-scopes.ts the day they moved. The text-scraping conformance test (named-scopes.test.ts) and the ownership test
// (core-parity-route-ownership.test.ts) keep running over the same rows.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { APP_ROUTES, CLIENT_SCOPES, DEV_ROUTES, ROUTES, ROUTE_NOT_SERVED_MESSAGE, routeIdOf } from "@preplabsai/rovara-code-api";
import * as broker from "../../packages/broker/src/aws/dev-route-scopes.js";

const keyOf = (route: { method: string; path: string; requires: string }) => `${route.method} ${route.path} ${route.requires}`;
const digest = (rows: readonly string[]) => createHash("sha256").update(rows.join("\n")).digest("hex");

describe("the one route table", () => {
  it("holds the rows it held in dev-route-scopes.ts, in the same order", () => {
    // R1 + L1 6.2b (Code API 1.3): the three waiting-ticket rows moved from /v1/dev/projects/{project}/intake* to /v1/app/projects/{project}/intake* (179/108 became 176/111).
    // RD-2.0 (Code API 1.5): four rows for the task page's new reads (spec, checks, changes, timeline) after the proof index (176 became 180).
    // D1-2 (owner DEC 254zzz519): the unconnected `POST /v1/dev/tasks/{taskId}/merge` row is deleted (180 became 179). No other row moved; the digest below is the one of this table without that row.
    // RD-2d: one app row for the file behind a link of the checks read, GET /v1/app/tasks/{taskId}/evidence/{sha}, after the merge rows (111 became 112). It carries only its scope: no schema, no version bump.
    // #1589: one app row for the task's agent activity, GET /v1/app/sessions/{sessionId}/activity, after the session log's row (112 became 113). Only its scope, as RD-2d's.
    // #1613: two developer rows for the caller's own company, GET and PUT /v1/dev/company/details, after the learning model's rows (179 became 181).
    // #1647: one developer row for the company's invites, GET /v1/dev/company/preapprovals, after the invite POST row (181 became 182).
    // #1649: one developer row for `rovara project add`'s own registration, POST /v1/dev/projects, after the client create's row (182 became 183). Only its scope, projects:create.
    // #1649: one developer row for `rovara channel add`'s bind, PUT /v1/dev/company/slack/projects/{project}/bindings/{team}/{channel}, after the channel check's row (183 became 184).
    // #1673: one developer row for `rovara admin task share-mode` as the signed-in person, POST /v1/dev/tasks/{taskId}/share-mode, after the task readers' rows (184 became 185).
    // SCAN: one developer row for a repository's free scan, GET /v1/dev/projects/{project}/environment/scan (187 became 188).
    // SESSION-1: four developer rows for the Get ready session (start, read, stop, journal) under .../environment/session, after the scan row (192 after 188).
    // COMPANY-MOVE part A: eight app rows for the company's own limits, rules, AI choice and lessons switch (GET and PUT each), before the package registries' rows (113 became 121).
    // SAVE: four developer rows after the save row (revisions, restore, builds read and start): 192 became 196.
    // ENVREC: two developer rows for a repository's saved Environment, GET /v1/dev/projects/{project}/environment and PUT .../environment/{repo}, after the project settings' rows (185 became 187).
    // NETWORK-B: three developer rows for a project's allowed addresses (read, add, remove) under /v1/dev/projects/{project}/addresses, after the Environment save row (192 became 195).
    // PACKAGE-KEY-WIRING: one developer row for "Skip for now", POST /v1/dev/projects/{project}/environment/session/skip, after the session stop row (195 became 196 with NETWORK-B merged first).
    // SAVE: four developer rows (a repository's revisions and restore, the project's builds read and Rebuild now), after the addresses rows (196 became 200).
    // SECRETS: three developer rows for a project's secrets, GET /v1/dev/projects/{project}/secrets and PUT/DELETE .../secrets/{name}, after SAVE's rows (200 became 203).
    // PR-SYNC-2: one app row for "Update now", POST /v1/app/tasks/{taskId}/merge/update, after the merge press row (103 became 104). Only its scope: no schema, no version bump.
    // SETUP-AGENT-REMOVAL: one developer row (PUT .../setup-status/eval-none) and nineteen app rows (the old setup agent: start, view, stop, confirm, discard, decide, updates x3, limits x2, the setup-check rows x3 and the eval card, approve, wrapper, decide and health rows) are deleted, and one app row is added: POST .../ci-eval-check/approve, after the eval check's PUT (203/121 became 202/103 on top of the batch's rows). The address list's two rows stay: GET .../setup-agent/journal and POST .../setup-agent/host-decide (NETWORK-B Allow, live on prod)..
    // What Rovara may do: two app rows for the company's maximum autonomy, GET and PUT /v1/app/org/agent-guardrails, before the package registries' rows (104 became 106). Only their scope: no schema, no version bump.
    // PER-REPO-RULES: two app rows (GET and PUT /v1/app/projects/{project}/rules), after the Slack channel rows (106 became 108).
    // G1204-168: one app row for "Mark ready for review", POST /v1/app/tasks/{taskId}/merge/ready, after the Update now row (108 became 109). Only its scope: no schema, no version bump.
    // DOC-COMMENTS (Code API 1.27): one developer row for resolving a comment, POST /v1/dev/tasks/{taskId}/comments/{commentId}/resolve, after the comment POST row (202 became 203). The two comment writes now name themselves and carry schemas.
    // INBOX-HIDE (Code API 1.28): two app rows, POST /v1/app/inbox/hide and /v1/app/inbox/unhide, a full sign-in only, after the inbox read row (109 became 111).
    // SLACK-LINK (Code API 1.31): eight developer rows, web app only: the person's Slack links (list, pending read, confirm, unlink), the company's (list, remove one person) and the People confirmation (read, confirm) (203 became 211).
    // MODEL-POLICY (model system slice 3): three developer rows, GET /v1/dev/company/model-policy (the record now), GET .../model-policy/preview and PUT /v1/dev/company/model-policy, full access only, after the engine-model rows (211 became 214). Only their scope: no schema, no version bump.
    // TEST-MODEL (model system slice 6): one developer row, POST /v1/dev/company/test-model, full access only, after the engine-model rows (214 became 215). Only its scope: no schema, no version bump.
    // BV9 calibration (12-23): one developer row, POST /v1/dev/company/vision-cal/token, full access only (the web app's own client is checked in the handler), after the test-model row (249 became 250). Only its scope: no schema, no `webAppOnly`, no version bump.
    // MODEL-CHANGE (model system slice 4): one developer row, POST /v1/dev/tasks/{taskId}/model-change (a person's change of the models for one task), task-act scope, after the cancel row (215 became 216). Only its scope: no schema, no version bump.
    // IDENTITY-LINKING (design 1207, C2): two app rows for the company's "Recognise people by their work email" switch, GET and PUT /v1/app/org/identity-linking, after the agent-guardrails rows (111 became 113). Only their scope: no schema, no version bump.
    // DECISIONS-INDEX: one app row for one decision card, GET /v1/app/decisions/{kind}/{subject} (the page's read before a press), after the decisions list row (113 became 114). Only its scope: no schema, no version bump.
    // JOIN-REQUESTS (Code API 1.41, auth redesign 1209 item 23): eight developer rows, web app only: the person's found, ask, own requests and cancel, and the company's join policy, policy save, approve and decline (216 became 224).
    // AUTH-SESSIONS: seven developer rows, the person's own sessions and sign-in alerts (web app only in practice, full access in the table), after the members sign-ins rows (224 became 231). Only their scope: no schema, no version bump.
    // IDENTITY-LINK (AUTH-IDENTITY #21): four more developer rows, GET /v1/dev/me/identity-link and POST .../start, .../finish and .../decline, full access only (231 became 235). No schema, no version bump.
    // DESIGN-REVIEW-COMPANY (owner 2026-12-11): two app rows for the company's design review setting, GET and POST /v1/app/org/design-review, after the identity-linking rows (117 became 119). Only their scope: no schema, no version bump.
    // TE-H1 BROWSER-EVIDENCE (Code API 1.43): three app rows, GET, PUT and DELETE /v1/app/projects/{project}/browser-evidence (a project's browser-evidence recipe; company owner or admin only), after the per-repo rules rows (114 became 117). The PUT and DELETE rows carry schemas, so the version moves (1.42 became 1.43).
    // Batch WIKI-AUTO-SWITCH (12-13): three more app rows, POST /v1/app/projects/{project}/wiki-build/auto (a project's automatic build switch) and GET and PUT /v1/app/company/wiki-auto (the company's default for new projects), 126 became 129. Only their scope: no schema change beyond the new bodies.
    // ONE-PLAN 1210 (M3): one more developer row, GET /v1/dev/tasks/{taskId}/view (the task view alone, with an ETag), 235 became 236; Code API 1.44.
    // SPEND-SPLIT (Code API 1.47): one more app row, GET /v1/app/org/report/spend (the month by AI source and by step, and the tasks started per project; company owner or admin only), 117 became 118.
    // ONE-PLAN 1210 (action door): one more developer row, POST /v1/dev/tasks/{taskId}/actions/{actionId} (the task view's one action door; tasks:act, with a request and a response schema), 236 became 237; Code API 1.46.
    // Row 141 (Code API 1.47, unreleased): one developer row, GET /v1/dev/projects/{project}/profile (the project's saved profile), after the Environment read row (237 became 238). Only its scope: no schema, no version bump.
    // OP-LATER-DELETE (12-11): the app row GET /v1/app/tasks/{taskId}/feature-choices is deleted (nothing calls it since the plan card lost its feature line), 117 became 116. A plain `full` row: no schema, the 1.47 digest is untouched.
    // Batch WIKI-CODE (12-13, Code API 1.48) adds four app rows (/wiki/tree, /wiki/history, /wiki/settings, /wiki/answers) to CONNECTORS' three (119 + 4 + 3 = 126).
    // CONNECTORS: eleven /v1/dev/company/sources rows (the cards, the Jira connect, disconnect, a project's Jira source, the Jira people, the member's own link and its confirm) and three /v1/app/company/connections rows (the Connections card): plain `full` rows with no schema, so no digest line (238 became 249, 119 became 122).
    // HOSTED ASK (12-14): two app rows, POST /v1/app/sessions/{sessionId}/ask and GET /v1/app/sessions/{sessionId}/asks/{askId} (a full sign-in; Ask about this task answered by AI from the task's own data), 129 became 131. Plain `full` rows: no schema, the 1.48 digest is untouched.
    expect([DEV_ROUTES.length, APP_ROUTES.length]).toEqual([250, 131]);
    expect(digest(DEV_ROUTES.map(keyOf))).toBe("3d1284cce7084c5d9a7e065d69507f917bbada87b8b7cf720cbb350eb9dc4db2");
    expect(digest(APP_ROUTES.map(keyOf))).toBe("753a363b7e0df6e93313c5d547dac868bd49e123aaad7015e8543480b5bd2eb2");
  });

  it("is the developer rows then the app rows, each row once, and only the rows that carry a schema carry more than method, path and scope (F2-B: `tasks.read`; RD-2.0: the ten task reads; M1 STATUS: `tasks.list`; ENVREC: the two Environment rows)", () => {
    expect(ROUTES).toEqual([...DEV_ROUTES, ...APP_ROUTES]);
    expect(DEV_ROUTES.every((route) => route.path.startsWith("/v1/dev/"))).toBe(true);
    expect(APP_ROUTES.every((route) => route.path.startsWith("/v1/app/"))).toBe(true);
    expect(new Set(ROUTES.map((route) => `${route.method} ${route.path}`)).size).toBe(ROUTES.length);
    // A row with a schema names itself and may add its refusals and one example; any other row is method, path and scope.
    for (const route of ROUTES) {
      const keys = Object.keys(route).sort();
      // SLACK-LINK (Code API 1.31): a row with no schema may also carry the web-app-only mark (the Slack link and People confirmation routes).
      if (route.response === undefined) expect(keys, keyOf(route)).toEqual(route.webAppOnly === true ? ["method", "path", "requires", "webAppOnly"] : ["method", "path", "requires"]);
      else expect(["id", "method", "path", "requires", "response"].every((key) => keys.includes(key)) && keys.every((key) => ["id", "method", "path", "requires", "webAppOnly", "request", "response", "errors", "example"].includes(key)), keyOf(route)).toBe(true);
    }
    expect(ROUTES.filter((route) => route.response !== undefined).map(routeIdOf)).toEqual([
      "environment.read", "environment.scan", "environment.session.start", "environment.session.read", "environment.session.stop", "environment.session.skip", "environment.session.journal", "environment.save", "addresses.read", "addresses.add", "addresses.remove", "environment.revisions", "environment.restore", "environment.builds.read", "environment.builds.start", "secrets.read", "secrets.save", "secrets.delete", "tasks.list", "tasks.read", "tasks.view", "tasks.action", "tasks.events", "tasks.plan", "tasks.people", "tasks.diff", "tasks.comments", "tasks.evidence.list", "tasks.spec", "tasks.checks", "tasks.changes", "tasks.timeline", "tasks.comments.create", "tasks.comments.resolve",
      "company.github.read", "company.slack.read", "slack.channels.list", "slack.channel.read", "company.linear.read",
      "project.rules.read", "project.rules.save",
      "project.browserEvidence.read", "project.browserEvidence.save", "project.browserEvidence.delete",
      "report.spend.read",
      "company.limits.read", "company.limits.save", "company.rules.read", "company.rules.save", "company.ai_source.read", "company.ai_source.save", "company.learning_switch.read", "company.learning_switch.save",
    ]);
  });

  it("pins the ten task page reads: each a GET under the task read's scope, with a tolerant response schema and an example that parses with it; the four new reads list the not-served refusal and carry it as their example refusal", () => {
    const paths: Record<string, string> = {
      "tasks.events": "events", "tasks.plan": "plan", "tasks.people": "people", "tasks.diff": "diff", "tasks.comments": "comments", "tasks.evidence.list": "evidence",
      "tasks.spec": "spec", "tasks.checks": "checks", "tasks.changes": "changes", "tasks.timeline": "timeline",
    };
    for (const [id, tail] of Object.entries(paths)) {
      const row = ROUTES.find((route) => routeIdOf(route) === id)!;
      expect([row.method, row.path, row.requires], id).toEqual(["GET", `/v1/dev/tasks/{taskId}/${tail}`, "tasks:read"]);
      expect(z.toJSONSchema(row.response!), id).toBeDefined();
      expect(row.example?.response, id).toBeDefined();
      expect(row.response!.safeParse(row.example!.response).success, id).toBe(true);
      // Tolerant: an empty answer and an answer with an unknown member both read (every member optional, unknown ones pass through).
      expect(row.response!.safeParse({}).success, `${id} empty`).toBe(true);
      expect(row.response!.safeParse({ ...(row.example!.response as object), aNewerMember: { x: 1 } }).success, `${id} unknown member`).toBe(true);
    }
    // The four new shapes also read a member served as null (a lane's "none") as absent: with every scalar of the example set to null (lists and objects kept, so the null is inside list entries too; a list of plain values stays as it is), and with every list set to null, the answer still parses.
    const scalarsNull = (value: unknown): unknown => Array.isArray(value) ? (value as unknown[]).map((entry) => (entry !== null && typeof entry === "object" ? scalarsNull(entry) : entry)) : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, member]) => [key, scalarsNull(member)])) : null;
    const listsNull = (value: unknown): unknown => Array.isArray(value) ? null : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, member]) => [key, listsNull(member)])) : value;
    for (const id of ["tasks.spec", "tasks.checks", "tasks.changes", "tasks.timeline"]) {
      const row = ROUTES.find((route) => routeIdOf(route) === id)!;
      expect(row.response!.safeParse(scalarsNull(row.example!.response)).success, `${id} null scalars`).toBe(true);
      expect(row.response!.safeParse(listsNull(row.example!.response)).success, `${id} null lists`).toBe(true);
    }
    for (const id of ["tasks.spec", "tasks.checks", "tasks.changes", "tasks.timeline"]) {
      const row = ROUTES.find((route) => routeIdOf(route) === id)!;
      // The read rule: a task shared for its summary is told the plan, the checks and the code changes are not shown (403), the timeline is shown.
      expect(row.errors, id).toEqual([{ code: "TASK_NOT_FOUND", status: 404 }, { code: "ROUTE_NOT_SERVED", status: 404 }, ...(id === "tasks.timeline" ? [] : [{ code: "TASK_PART_NOT_SHOWN", status: 403 }])]);
      expect(row.example?.refusal, id).toEqual({ error: { code: "ROUTE_NOT_SERVED", message: ROUTE_NOT_SERVED_MESSAGE } });
    }
  });

  it("names each row `METHOD path` until a row names itself, and every id is unique", () => {
    expect(routeIdOf({ method: "GET", path: "/v1/dev/tasks/{taskId}" })).toBe("GET /v1/dev/tasks/{taskId}");
    expect(routeIdOf({ id: "tasks.read", method: "GET", path: "/v1/dev/tasks/{taskId}" })).toBe("tasks.read");
    expect(new Set(ROUTES.map(routeIdOf)).size).toBe(ROUTES.length);
  });

  it("gives every row a scope the table knows", () => {
    const allowed = new Set<string>([...CLIENT_SCOPES, "full", "none"]);
    expect(ROUTES.filter((route) => !allowed.has(route.requires))).toEqual([]);
  });

  it("is the table the broker serves: the selectors return the package's own row objects, and re-export the same arrays", () => {
    expect(broker.DEV_ROUTES).toBe(DEV_ROUTES);
    expect(broker.APP_ROUTES).toBe(APP_ROUTES);
    const concrete = (path: string) => path.replace(/\{[A-Za-z]+\}/g, "x1");
    for (const route of DEV_ROUTES) expect(DEV_ROUTES, keyOf(route)).toContain(broker.devRouteOf(route.method, concrete(route.path)));
    for (const route of APP_ROUTES) expect(APP_ROUTES, keyOf(route)).toContain(broker.appRouteOf(route.method, concrete(route.path)));
    expect(broker.devRouteOf("GET", "/v1/dev/tasks/t1")).toMatchObject({ method: "GET", path: "/v1/dev/tasks/{taskId}", requires: "tasks:read" });
    expect(broker.devRouteOf("GET", "/v1/dev/not-a-route")).toBeUndefined();
    expect(broker.appRouteOf("GET", "/v1/app/decisions")).toEqual({ method: "GET", path: "/v1/app/decisions", requires: "decisions:decide" });
  });
});
