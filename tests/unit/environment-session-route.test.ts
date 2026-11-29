// SESSION-1 routes: who may do what. A project member reads the run and its journal; only the people who may Save start or stop it (403 for anyone else); another company's person and a project that is not theirs
// get the same 404; a malformed task id is refused; nothing a caller sends reaches the store before the standing is known.
import { describe, expect, it, vi } from "vitest";
import { isEnvironmentSessionPath, routeHostedEnvironmentSession, type HostedSessionInput } from "../../packages/broker/src/core-host/environment-session-routes.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const standingOf = (access: "manage" | "view" | "none") => async () => (access === "manage" ? { access, basis: "project-admin" as const } : { access });
function input(access: "manage" | "view" | "none", method: string, path: string, body?: unknown, record: () => Promise<void> = async () => undefined): HostedSessionInput {
  const store = new MemoryDocumentStore();
  return {
    request: { method, path, headers: {}, body: body === undefined ? undefined : JSON.stringify(body) } as never, path: path.split("?")[0]!, principal: { personId: "p1", companyId: TEST_COMPANY } as never, companyId: TEST_COMPANY,
    flow: { store, projects: { latest: async () => ({ definition: { revision: 1, repositories: [] }, archived: false }) } } as never, wiring: { standing: standingOf(access) } as never,
    session: { repositories: async () => undefined }, audit: { stage: () => [], record }, now: () => 0,
  };
}
const run = (access: "manage" | "view" | "none", method: string, path: string, body?: unknown, record?: () => Promise<void>) => routeHostedEnvironmentSession(input(access, method, path, body, record));
const BASE = "/v1/dev/projects/shop/environment/session";

describe("the Get ready session's routes", () => {
  it("serves exactly its four routes", () => {
    expect([["GET", BASE], ["POST", BASE], ["POST", `${BASE}/stop`], ["GET", `${BASE}/journal`]].every(([method, path]) => isEnvironmentSessionPath(path!, method!))).toBe(true);
    expect([["PUT", BASE], ["GET", `${BASE}/stop`], ["POST", `${BASE}/journal`], ["GET", "/v1/dev/projects/shop/environment/api"]].some(([method, path]) => isEnvironmentSessionPath(path!, method!))).toBe(false);
  });
  it("lets a member read (no run yet) and its journal, and refuses a start and a stop with 403", async () => {
    expect(JSON.parse((await run("view", "GET", BASE)).body)).toMatchObject({ status: "none", repos: [], todos: [] });
    expect((await run("view", "GET", `${BASE}/journal`)).statusCode).toBe(200);
    expect((await run("view", "POST", BASE, { requestId: "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11" })).statusCode).toBe(403);
    expect((await run("view", "POST", `${BASE}/stop`, { requestId: "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11" })).statusCode).toBe(403);
  });
  it("answers a stranger and a missing project the same 404", async () => {
    for (const [method, path] of [["GET", BASE], ["POST", BASE], ["GET", `${BASE}/journal`]] as const) expect((await run("none", method, path, {})).statusCode).toBe(404);
  });
  it("refuses a malformed task id and a body that is not the request", async () => {
    expect((await run("view", "GET", `${BASE}?task=../x`)).statusCode).toBe(400);
    expect((await run("manage", "POST", BASE, { requestId: "not-a-uuid" })).statusCode).toBe(400);
    expect((await run("manage", "POST", BASE, { requestId: "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11", limits: { budgetCents: 9999 } })).statusCode).toBe(400);
  });
  it("audits a stop first, naming the request and the person; with the audit unwritable nothing is stopped and the answer is the fixed refusal", async () => {
    const record = vi.fn(async () => undefined);
    const stopBody = { requestId: "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11" };
    expect((await run("manage", "POST", `${BASE}/stop`, stopBody, record)).statusCode).toBe(200);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]).toMatchObject([{ action: "setup_run.stop_requested", actor: { id: "p1" }, details: { requestId: stopBody.requestId } }]);
    const failing = await run("manage", "POST", `${BASE}/stop`, stopBody, async () => { throw new Error("audit down"); });
    expect(failing.statusCode).toBe(503);
    expect(JSON.parse(failing.body)).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
  });
});
