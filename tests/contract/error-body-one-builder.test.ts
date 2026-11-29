// M1 ERRORS: no HTTP serializer builds its own refusal body. Every `{ error: { code, message } }` answer of the broker is made by errorBody() in the Code API package (packages/code-api/src/errors.ts),
// so a `reason` a throw site set can never be left out by a serializer that copied only code and message. A grep-style guard like the repo's other guard tests.
// The files below build a body that is NOT a Code refusal answer; the list may only shrink (each entry must still contain the pattern, or this test says to delete it).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../..");
const SRC = join(ROOT, "packages/broker/src");
const BODY = /\berror:\s*\{[^}]*\bcode\b\s*[:,}]/u;

const NOT_A_REFUSAL_BODY: Readonly<Record<string, string>> = {
  "aws/admin-changes.ts": "the stored failure record of an admin change, not an HTTP body",
  "aws/slack-adapter.ts": "the Slack service's own command answer ({ ok: false, error })",
  "context-sources/mcp-endpoint.ts": "a JSON-RPC error object (numeric code)",
  "developer/task-records.ts": "a stored task record's error field",
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}
const sources = files(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, "utf8") }));

describe("one errorBody() for every HTTP refusal", () => {
  it("no broker file builds its own { error: { code ... } } body", () => {
    const offenders = sources.filter(({ path, text }) => BODY.test(text) && NOT_A_REFUSAL_BODY[path] === undefined).map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  it("nothing is passed to errorBody through a cast (an un-narrowed catch value would show its own message)", () => {
    const offenders = sources.filter(({ text }) => /\berrorBody\(\s*[^)]*\bas\s/u.test(text)).map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  it("every exception still needs its exception", () => {
    for (const path of Object.keys(NOT_A_REFUSAL_BODY)) {
      const found = sources.find((source) => source.path === path);
      expect(found, `${path} no longer exists: delete it from the list`).toBeDefined();
      expect(BODY.test(found!.text), `${path} no longer builds such a body: delete it from the list`).toBe(true);
    }
  });

  it("no route says 'route not found' in words of its own: the unmatched route is routeNotServed()", () => {
    const offenders = sources.filter(({ text }) => /[=(,]\s*["']route not found["']/u.test(text)).map(({ path }) => path);
    expect(offenders).toEqual([]);
  });
});

describe("a task action's refusal keeps reading only the task actions' reasons", () => {
  it("a general reason on an error that passes through a task action does not become the action's reason; a task action's own reason does", async () => {
    const { agentXError } = await import("@agentx/contracts");
    const { refusalOfError } = await import("../../packages/broker/src/core/task-actions/judge.js");
    expect(refusalOfError(agentXError("FORBIDDEN", "No.", { reason: "security_accept_on_page" })).reason).toBe(refusalOfError(agentXError("FORBIDDEN", "No.")).reason);
    expect(refusalOfError(agentXError("TASK_ACTION_STALE", "Old.", { reason: "stale", writes: "none" }))).toMatchObject({ code: "TASK_ACTION_STALE", reason: "stale", writes: "none" });
  });
});

describe("the legacy workspace handler keeps its message text", () => {
  it("sends `message` with its `CODE: ` prefix exactly as before", async () => {
    const { createBrokerHandler } = await import("../../packages/broker/src/handler.js");
    const handler = createBrokerHandler({ authenticator: { authenticate: async () => { throw new Error("unused"); } }, memberships: [], registry: {} as never, operations: {} as never });
    const answer = await handler({ method: "POST", path: "/v1/internal/workspaces/11111111-1111-4111-8111-111111111111/operations/22222222-2222-4222-8222-222222222222/events", headers: {}, requestId: "r" });
    expect(answer.statusCode).toBe(404);
    expect(JSON.parse(answer.body)).toMatchObject({ error: { code: "NOT_FOUND", message: "NOT_FOUND: route not configured" } });
  });
});
