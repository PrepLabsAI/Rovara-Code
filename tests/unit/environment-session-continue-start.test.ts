// SESSION-2 (S2-1) through the real route and the real task flow: a person presses Get ready, the run is stopped after one repository, and Continue (with a note) keeps what was proved, runs the rest, and leaves the
// person's note in the session. This is the journey the unit tests cannot show: the kept row and the note commit in the SAME transaction as the start (so nothing is kept for a start that does not commit), the
// worker is sent only the repositories it runs, and a person who may not Save cannot Continue.
import { describe, expect, it } from "vitest";
import { RUN_MESSAGE_WORDS, agentSessionKey } from "@agentx/contracts";
import { createSessionStartExtras } from "../../packages/broker/src/core-host/app/session-start.js";
import { createSessionRoutes } from "../../packages/broker/src/core-host/app/session-routes.js";
import { taskSessionId } from "../../packages/broker/src/core/sessions/index.js";
import { routeHostedEnvironmentSession, type HostedSessionInput } from "../../packages/broker/src/core-host/environment-session-routes.js";
import { recordRepoResult } from "../../packages/broker/src/core/environment/session.js";
import { recordRunImage } from "../../packages/broker/src/core/environment/session-carry.js";
import { environmentRepoRowKey } from "../../packages/broker/src/core/setup-agent/keys.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { COMPANY, createHarness, definition, newRequestId, type Harness } from "../support/task-flow-harness.js";

interface Body { taskId: string; sessionId?: string; delivery?: { state: string; reason?: string }; session?: { sessionId: string }; repos: Array<{ repo: string; startedFrom?: string; readiness?: { key: string } }>; carried?: unknown }
const BASE = "/v1/dev/projects/payments/environment/session";
const HEADS: Record<string, string> = { demo: "a".repeat(40), other: "b".repeat(40) };
const IMAGE = `registry.test/worker@sha256:${"3".repeat(64)}`;

async function world() {
  const h = createHarness();
  await h.registerProject({ ...definition, repositories: [...definition.repositories, { name: "other", url: "https://examplehost/example/other.git", path: "repo/other", defaultBranch: "main", credentialRef: "host-app" }] });
  // The real session items, written in the start's own transaction as the core host does.
  h.deps.startExtras = createSessionStartExtras(COMPANY);
  return h;
}
function call(h: Harness, access: "manage" | "view", method: string, path: string, body?: unknown) {
  const input: HostedSessionInput = {
    request: { method, path, headers: {}, body: body === undefined ? undefined : JSON.stringify(body) } as never, path: path.split("?")[0]!, principal: h.owner.principal, companyId: COMPANY, flow: h.deps,
    wiring: { standing: async () => (access === "manage" ? { access, basis: "project-admin" as const } : { access }), displayName: async () => "Pat" } as never,
    session: {
      image: () => IMAGE,
      repositories: async () => ({ names: Object.keys(HEADS), handles: Object.entries(HEADS).map(([name, head]) => ({ name, defaultBranch: "main", repository: { url: `https://examplehost/example/${name}.git` }, scope: { orgId: COMPANY }, host: { baseBranchHead: async () => head } })) as never }),
    },
    audit: h.deps.audit, now: () => h.clock.now,
  };
  return routeHostedEnvironmentSession(input).then((response) => ({ status: response.statusCode, body: JSON.parse(response.body) as Body }));
}
const rowOf = (repo: string, extra: Record<string, unknown> = {}) => ({
  kind: "repo_result", repo, commit: HEADS[repo]!, startedFrom: "scan", outcome: "ok", install: [{ text: "npm ci" }], checks: [], verified: true, asks: [], aiCents: 0, notes: [], ...extra,
});
const endRun = async (h: Harness, taskId: string) => {
  const task = (await h.store.get(taskKey(taskId)))!;
  await h.store.put({ item: { ...task, closedAt: new Date(h.clock.now).toISOString(), environmentRunEnd: { status: "stopped", at: new Date(h.clock.now).toISOString() } } });
};

describe("Continue through the real start", () => {
  it("keeps the proved repository in the start's own transaction, leaves the person's note in the session, and sends the worker only the repository it runs", async () => {
    const h = await world();
    const first = await call(h, "manage", "POST", BASE, { requestId: newRequestId() });
    expect(first.status).toBe(202);
    expect(first.body.repos).toEqual([{ repo: "demo", startedFrom: "scan" }, { repo: "other", startedFrom: "scan" }]);
    const store = h.store;
    // The worker names the image of its machine at the start of its run, and the row copies it.
    await recordRunImage({ store }, { orgId: COMPANY, project: "payments", taskId: first.body.taskId }, { kind: "image", image: IMAGE });
    await recordRepoResult({ store, now: () => h.clock.now }, { orgId: COMPANY, project: "payments", taskId: first.body.taskId }, rowOf("demo"));
    await endRun(h, first.body.taskId);

    const second = await call(h, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: first.body.taskId, note: "use pnpm for other" });
    expect(second.status).toBe(202);
    expect([second.body.repos, second.body.carried]).toEqual([[{ repo: "other", startedFrom: "scan" }], [{ repo: "demo" }]]);
    const kept = await store.get(environmentRepoRowKey({ orgId: COMPANY, project: "payments", taskId: second.body.taskId }, "demo"));
    expect(kept?.["row"]).toMatchObject({ repo: "demo", outcome: "ok", verified: true, carriedFrom: first.body.taskId, image: IMAGE });
    // The note is the person's message in the run's session, delivered with the first prompt, and the descriptor holds it framed with the person's fixed label.
    const task = await store.get(taskKey(second.body.taskId));
    const environmentRun = task?.["environmentRun"] as { continueOf: string; note: { text: string; sender: string } };
    expect([environmentRun.continueOf, environmentRun.note.text]).toEqual([first.body.taskId, "use pnpm for other"]);
    expect(environmentRun.note.sender).toMatch(/^person p_[0-9a-f]{6}$/u);
    const messages = (await store.query({ pk: agentSessionKey(COMPANY, taskSessionId(second.body.taskId), "META").pk, sk: { op: "beginsWith", prefix: "MESSAGE#msg_" } })).items;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ kind: "steer", text: "use pnpm for other", delivery: { state: "delivered", reason: RUN_MESSAGE_WORDS.withFirstPrompt } });

    const view = await call(h, "view", "GET", BASE);
    expect(view.body.repos.map((repo) => [repo.repo, repo.readiness?.key])).toEqual([["demo", "ready"], ["other", "getting_ready"]]);
  });

  it("refuses a person who may not Save, and a start whose request is not the strict one, before anything is written", async () => {
    const h = await world();
    expect((await call(h, "view", "POST", BASE, { requestId: newRequestId(), continueOf: "x" })).status).toBe(403);
    const unknown = await call(h, "manage", "POST", BASE, { requestId: newRequestId(), keepAll: true });
    expect(unknown.status).toBe(400);
    expect((await call(h, "manage", "POST", BASE, { requestId: newRequestId(), continueOf: "not-the-last-run" })).status).toBe(400);
  });
});

describe("the session door of a Get ready run (SESSION-2)", () => {
  const sessionsOf = (h: Harness) => createSessionRoutes({ flow: h.flow, blobs: {} as never, companyId: COMPANY, origin: () => "https://rovara.test" });
  const ask = async (h: Harness, method: string, path: string, body?: unknown) => {
    const response = (await sessionsOf(h)({ method, path, headers: {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, h.owner))!;
    return { status: response.statusCode, body: JSON.parse(response.body) as Body };
  };

  it("opens the run's session by the id the start answers with, and takes a message to it, so the message box has a door", async () => {
    const h = await world();
    const started = await call(h, "manage", "POST", BASE, { requestId: newRequestId() });
    expect(started.body.sessionId).toBe(taskSessionId(started.body.taskId));
    const read = await ask(h, "GET", `/v1/app/sessions/${started.body.sessionId}`);
    expect(read.status).toBe(200);
    expect(read.body.session?.sessionId ?? read.body.sessionId).toBe(started.body.sessionId);
    // The run has only just been made (its machine is still being prepared), so the message is answered in fixed words: the door works, and says why nothing was given yet.
    const told = await ask(h, "POST", `/v1/app/sessions/${started.body.sessionId}/messages`, { kind: "steer", requestId: newRequestId(), text: "use pnpm" });
    expect(told.status).toBe(200);
    expect(told.body.delivery).toMatchObject({ state: "not_delivered", reason: RUN_MESSAGE_WORDS.preparing });
  });
});
