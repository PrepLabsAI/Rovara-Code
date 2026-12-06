/* eslint-disable @typescript-eslint/unbound-method -- the fakes are vi.fn mocks read back for their calls */
// The People confirmation in the web app (people-confirm-app-routes.ts): GET reads what the pending request would do, POST confirms it; web app only; a refusal is an error with the old page's status (what the website reads: 404, 409, 503).
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { isPeopleConfirmAppPath, peopleConfirmToken, routePeopleConfirmApp } from "../../packages/broker/src/aws/people-confirm-app-routes.js";
import type { PeopleConfirmActions } from "../../packages/broker/src/aws/people-confirm-web.js";
import type { DeveloperCaller } from "../../packages/broker/src/aws/developer-routes.js";

const taskId = randomUUID();
const requestId = randomUUID();
const token = peopleConfirmToken(taskId, requestId);
const path = `/v1/dev/me/people-confirm/${token}`;
const caller = { developerId: "d".repeat(64), sessionId: "s", name: "Maya", webApp: true } as DeveloperCaller;
const pending = { status: "PENDING" as const, requestId, confirmationUrl: "x", expiresAt: "2026-11-25T12:00:00.000Z" };
const view = { kind: "role" as const, requestId, taskId, expectedPeopleRevision: 3, personId: randomUUID(), role: "owner" as const, expiresAt: "2026-11-25T12:00:00.000Z" };

function world(over: Partial<PeopleConfirmActions> = {}) {
  const actions = {
    getRequest: vi.fn(async () => pending), getMetadata: vi.fn(async () => view), getPersonName: vi.fn(async () => "Priya <b>Rao</b>"),
    confirm: vi.fn(async () => ({ status: "COMMITTED" as const, view: {} })), ...over,
  } as unknown as PeopleConfirmActions & { confirm: ReturnType<typeof vi.fn> };
  const call = (method: string, as: DeveloperCaller = caller, p = path, body?: string, company?: string) => routePeopleConfirmApp(actions, as, { method, path: p, headers: {}, ...(body === undefined ? {} : { body }), requestId: "r" }, new URL(p, "https://api.example.test"), company === undefined ? undefined : async () => company);
  return { actions, call };
}

describe("the People confirmation in the app", () => {
  it("names its path and builds the token from the two ids", () => {
    expect(isPeopleConfirmAppPath(path)).toBe(true);
    expect(isPeopleConfirmAppPath("/v1/dev/me/people-confirm/")).toBe(false);
    expect(token).toBe(`${taskId}.${requestId}`);
  });

  it("GET says what the change would do, in words, and confirms nothing by being read", async () => {
    const w = world();
    const answer = await w.call("GET") as { status: string; effect: string; expiresAt: string; taskId: string; requestId: string };
    expect(answer).toMatchObject({ taskId, requestId, status: "pending", expiresAt: "2026-11-25T12:00:00.000Z", requestedBy: "Maya", change: { kind: "role", role: "owner", roleLabel: "Owner", personName: "Priya <b>Rao</b>" } });
    expect(await world().call("GET", caller, path, undefined)).not.toHaveProperty("companyName");
    expect(answer.effect).toContain("Priya <b>Rao</b>");
    expect(answer.effect).toContain("Owner");
    expect(w.actions.confirm).not.toHaveBeenCalled();
    expect(await w.call("GET", caller, path, undefined, "Acme Co")).toMatchObject({ companyName: "Acme Co" });
  });

  it("GET of a request that is already complete says so", async () => {
    const w = world({ getRequest: vi.fn(async () => ({ status: "COMMITTED" as const, view: {} })) as never });
    expect(await w.call("GET")).toEqual({ taskId, requestId, status: "complete" });
  });

  it("POST confirms once as the signed-in person and says COMMITTED (PENDING while it waits), the words the website's reader takes; an already committed request is not confirmed twice", async () => {
    const w = world();
    expect(await w.call("POST", caller, path, "{}")).toEqual({ taskId, requestId, status: "COMMITTED" });
    expect(w.actions.confirm).toHaveBeenCalledWith(caller, taskId, requestId);
    const done = world({ getRequest: vi.fn(async () => ({ status: "COMMITTED" as const, view: {} })) as never });
    expect(await done.call("POST")).toEqual({ taskId, requestId, status: "COMMITTED" });
    expect(done.actions.confirm).not.toHaveBeenCalled();
    const waiting = world({ confirm: vi.fn(async () => ({ status: "PENDING" as const, view: {} })) as never });
    expect(await waiting.call("POST")).toEqual({ taskId, requestId, status: "PENDING" });
  });

  it("is the same 404 `NOT_FOUND` for a request that is not yours, one that does not exist, and a token that is not two ids", async () => {
    const denied = world({ getRequest: vi.fn(async () => { throw Object.assign(new Error("denied"), { code: "TASK_NOT_FOUND" }); }) });
    await expect(denied.call("GET")).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    await expect(denied.call("POST")).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    await expect(world().call("GET", caller, "/v1/dev/me/people-confirm/not-a-token")).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    // the website tells this 404 from an unserved route by the code and message; it must never be the unserved route's
    await expect(denied.call("GET")).rejects.not.toMatchObject({ code: "ROUTE_NOT_SERVED" });
    expect(denied.actions.confirm).not.toHaveBeenCalled();
  });

  it("a request that changed or expired is a 409; anything else is a retryable 503, with fixed words and no cause", async () => {
    const changed = world({ confirm: vi.fn(async () => { throw Object.assign(new Error("stale secret detail"), { code: "IDEMPOTENCY_CONFLICT" }); }) });
    await expect(changed.call("POST")).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });
    const down = world({ getRequest: vi.fn(async () => { throw new Error("db down secret detail"); }) });
    const failure = await down.call("GET").catch((error: unknown) => error as { code: string; statusCode: number; message: string });
    expect(failure).toMatchObject({ code: "RUNTIME_UNAVAILABLE", statusCode: 503 });
    expect(JSON.stringify(failure)).not.toContain("secret detail");
  });

  it("only the web app confirms: any other client is refused, and a body is refused", async () => {
    const w = world();
    await expect(w.call("POST", { developerId: caller.developerId, sessionId: caller.sessionId, amr: "slack", name: "Maya" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(w.call("GET", { ...caller, sessionId: "" })).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    await expect(w.call("POST", caller, path, JSON.stringify({ taskId: randomUUID() }))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    expect(w.actions.confirm).not.toHaveBeenCalled();
  });
});
