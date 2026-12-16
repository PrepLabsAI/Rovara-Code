// B3 + B5-HOLDS: the broker's side of the owner/admin Continue at a project's paused own AI account (the gateway's `sourcestops.read` / `sourcestop.continue`, contract in B5's PR #2230).
//   - the gateway client: both ops, 409 `settling` and `conflict` answered (never thrown), every other answer the fixed refusals;
//   - who: a company owner or admin only; anyone else is told whom to ask, and nothing is called; the held pause is never sent;
//   - order: the broker's own audit record BEFORE the gateway call (a refused write clears nothing); a fresh request id per press, the same id when the same press is sent again;
//   - faults: settling asked again a bounded number of times, then fixed words; conflict read again (gone: go on; a new stop: shown, nothing retried); no gateway: fixed words;
//   - the task page: a member sees "Ask a company owner or admin to choose Continue", an admin a Continue.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TokenSigner } from "../../packages/broker/src/developer/tokens.js";
import { taskKeySigner } from "../../packages/broker/src/core-host/gateway-model-access.js";
import { CUSTOMER_SOURCE_STOP_CAUSE, SOURCE_STOP_ASK_ADMIN, WorkflowSnapshotSchema, blockWorkflow, createWorkflowSnapshot, isProjectSourceStop, stopWords, typedStopOfReason, type AuditEvent } from "@agentx/contracts";
import { companyRecordsGateway, sourceStopHostOf } from "../../packages/broker/src/core-host/company-records-gateway.js";
import { SOURCE_STOP_HELD, SOURCE_STOP_NEW_PAUSE, SOURCE_STOP_SETTLING_TRIES, SOURCE_STOP_STILL_SETTLING, atProjectSourceStop, continueRequestIdOf, continueSourceStops, mayContinueSourceStop } from "../../packages/broker/src/core/task-actions/effects/source-stop.js";
import type { PressContext, SourceStopHost, SourceStopRow, Standing } from "../../packages/broker/src/core/task-actions/types.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const exported = pair.publicKey.export({ format: "jwk" }) as { n: string; e: string };
const KID = createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("base64url").slice(0, 16);
const bareKey = (): TokenSigner => ({ publicJwk: async () => ({ kty: "RSA", n: exported.n, e: exported.e, kid: KID, alg: "RS256", use: "sig" }) as never, sign: async (input) => sign("sha256", input, pair.privateKey) });
const tokens = () => ({ signer: taskKeySigner(bareKey()), issuer: "https://api.staging.example/v1/auth" });
const at = "2026-12-16T03:00:00.000Z";
const running = () => WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: at }), state: "RUNNING" });
const taskAt = (limit: string | undefined): TaskRecord => ({
  taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", companyId: COMPANY, project: "payments",
  workflow: limit === undefined ? running() : blockWorkflow(running(), stopWords({ limit: limit as never }), at, { stop: { limit } }),
} as unknown as TaskRecord);
const STOP: SourceStopRow = { source: "bedrock_byo", routeClass: "agent", project: "payments", stopId: "stop-1" };
const OTHER_PROJECT: SourceStopRow = { source: "bedrock_byo", routeClass: "agent", project: "billing", stopId: "stop-9" };
const ADMIN_OWNER: Standing = { kind: "owner", acting: {} as never, admin: true };
const MEMBER_OWNER: Standing = { kind: "owner", acting: {} as never, admin: false };

function world(answers: Array<"continued" | "duplicate" | "settling" | "conflict" | "held">, lists: SourceStopRow[][] = [[STOP]], options: { auditFails?: boolean } = {}) {
  const log: string[] = [];
  const asked: Array<SourceStopRow & { by: string; requestId: string }> = [];
  const audits: AuditEvent[] = [];
  let reads = 0;
  const host: SourceStopHost = {
    list: async () => { log.push("list"); return lists[Math.min(reads++, lists.length - 1)]!; },
    continue: async (input) => { log.push("continue"); asked.push(input); return answers.shift() ?? "continued"; },
    wait: async () => { log.push("wait"); },
  };
  const ctx = (standing: Standing | undefined, requestId = "press-1", task = taskAt("customer_source")): PressContext => ({
    env: { deps: undefined as never, options: {}, sourceStops: host }, via: "page",
    deps: { audit: { record: async (event: AuditEvent) => { log.push("audit"); if (options.auditFails === true) throw new Error("audit down"); audits.push(event); }, stage: () => [] }, now: () => new Date(at) } as never,
    caller: { principal: { personId: "person-1" } as never, companyRole: standing?.kind === "owner" && standing.admin ? "admin" : undefined },
    task, standing, binding: { revision: 1 }, requestId, values: {},
  });
  return { host, ctx, log, asked, audits };
}

describe("who may clear the pause", () => {
  it("only at a project's paused own AI account, and only a company owner or admin", () => {
    expect(atProjectSourceStop(taskAt("customer_source"))).toBe(true);
    // The held pause (an old company-wide row) is Rovara's team's to clear: never this path.
    expect(atProjectSourceStop(taskAt("customer_source_held"))).toBe(false);
    expect(atProjectSourceStop(taskAt("org"))).toBe(false);
    expect(atProjectSourceStop(taskAt(undefined))).toBe(false);
    const task = taskAt("customer_source");
    expect(mayContinueSourceStop("step.retry", ADMIN_OWNER, task)).toBe(true);
    expect(mayContinueSourceStop("step.retry", { kind: "admin" }, task)).toBe(true);
    expect(mayContinueSourceStop("step.retry", MEMBER_OWNER, task)).toBe(false);
    expect(mayContinueSourceStop("step.retry", { kind: "reader" }, task)).toBe(false);
    // Any other move, or any other stop: the entry's own rule decides, as before.
    expect(mayContinueSourceStop("task.close", MEMBER_OWNER, task)).toBeUndefined();
    expect(mayContinueSourceStop("step.retry", MEMBER_OWNER, taskAt("customer_source_held"))).toBeUndefined();
  });

  it("the words: the pause waits for an owner's or admin's Continue (no 24 hours), and the typed stop names an admin as its fixer", () => {
    expect(CUSTOMER_SOURCE_STOP_CAUSE).not.toMatch(/24 hours/u);
    expect(CUSTOMER_SOURCE_STOP_CAUSE).toMatch(/company owner or admin chooses Continue/u);
    const typed = typedStopOfReason({ limit: "customer_source" })!;
    expect(isProjectSourceStop(typed)).toBe(true);
    expect(typed).toMatchObject({ fixer: "admin", action: { id: "step.retry", label: "Continue", allowed: true } });
    expect(isProjectSourceStop(typedStopOfReason({ limit: "customer_source_held" }))).toBe(false);
  });

  it("anyone else is told whom to ask, and nothing is called or written", async () => {
    const w = world([]);
    await expect(continueSourceStops(w.ctx(MEMBER_OWNER))).rejects.toMatchObject({ code: "FORBIDDEN", detail: { said: SOURCE_STOP_ASK_ADMIN, writes: "none" } });
    expect(w.log).toEqual([]);
  });
});

describe("an owner's or admin's Continue", () => {
  it("writes the broker's audit record, then clears each live stop of the task's project (never another project's)", async () => {
    const w = world(["continued"], [[STOP, OTHER_PROJECT]]);
    await continueSourceStops(w.ctx(ADMIN_OWNER));
    expect(w.log).toEqual(["list", "audit", "continue"]);
    expect(w.asked).toEqual([{ ...STOP, by: "person-1", requestId: continueRequestIdOf("press-1", STOP) }]);
    expect(w.audits[0]).toMatchObject({ action: "company.source_stop_continued", actor: { type: "person", id: "person-1" }, details: { outcome: "requested", stopId: "stop-1", project: "payments", requestId: w.asked[0]!.requestId } });
  });

  it("a fresh request id per press, the same id when the same press is sent again, in the gateway's format", () => {
    const first = continueRequestIdOf("press-1", STOP), again = continueRequestIdOf("press-1", STOP), next = continueRequestIdOf("press-2", STOP);
    expect(again).toBe(first);
    expect(next).not.toBe(first);
    expect(continueRequestIdOf("press-1", { ...STOP, stopId: "stop-2" })).not.toBe(first);
    for (const id of [first, next]) expect(id).toMatch(/^[A-Za-z0-9_.:-]{8,100}$/u);
  });

  it("a duplicate (the same press again) is cleared already: it goes on", async () => {
    const w = world(["duplicate"]);
    await expect(continueSourceStops(w.ctx(ADMIN_OWNER))).resolves.toBeUndefined();
  });

  it("an audit record that cannot be written clears nothing", async () => {
    const w = world(["continued"], [[STOP]], { auditFails: true });
    await expect(continueSourceStops(w.ctx(ADMIN_OWNER))).rejects.toThrow("audit down");
    expect(w.asked).toEqual([]);
  });

  it("settling: asked again shortly with the SAME id, then cleared", async () => {
    const w = world(["settling", "continued"]);
    await continueSourceStops(w.ctx({ kind: "admin" }));
    expect(w.log).toEqual(["list", "audit", "continue", "wait", "continue"]);
    expect(new Set(w.asked.map((entry) => entry.requestId)).size).toBe(1);
  });

  it("settling every time: a bounded number of asks, then fixed words (nothing retried)", async () => {
    const w = world(Array.from({ length: 10 }, () => "settling" as const));
    await expect(continueSourceStops(w.ctx(ADMIN_OWNER))).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", detail: { said: SOURCE_STOP_STILL_SETTLING } });
    expect(w.asked).toHaveLength(SOURCE_STOP_SETTLING_TRIES);
  });

  it("conflict, and the stop is gone: it was cleared by another request; it goes on", async () => {
    const w = world(["conflict"], [[STOP], []]);
    await expect(continueSourceStops(w.ctx(ADMIN_OWNER))).resolves.toBeUndefined();
    expect(w.log).toEqual(["list", "audit", "continue", "list"]);
  });

  it("conflict, and a NEW stop latched on the row: it is shown, nothing is retried", async () => {
    const w = world(["conflict"], [[STOP], [{ ...STOP, stopId: "stop-2" }]]);
    await expect(continueSourceStops(w.ctx(ADMIN_OWNER))).rejects.toMatchObject({ code: "CHANGE_STALE", detail: { said: SOURCE_STOP_NEW_PAUSE } });
    expect(w.asked).toHaveLength(1);
  });

  it("conflict, and the SAME stop is still on: it was not cleared, so it is asked again (bounded), never read as cleared", async () => {
    const w = world(["conflict", "continued"], [[STOP], [STOP]]);
    await expect(continueSourceStops(w.ctx(ADMIN_OWNER))).resolves.toBeUndefined();
    expect(w.log).toEqual(["list", "audit", "continue", "list", "wait", "continue"]);
    const stuck = world(Array.from({ length: 10 }, () => "conflict" as const), [[STOP]]);
    await expect(continueSourceStops(stuck.ctx(ADMIN_OWNER))).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", detail: { said: SOURCE_STOP_STILL_SETTLING } });
    expect(stuck.asked).toHaveLength(SOURCE_STOP_SETTLING_TRIES);
  });

  it("held (an operator-only stop, B5 e0610bc40): ask Rovara's team, asked once, never retried", async () => {
    const w = world(["held", "continued"]);
    await expect(continueSourceStops(w.ctx(ADMIN_OWNER))).rejects.toMatchObject({ code: "FORBIDDEN", detail: { said: SOURCE_STOP_HELD } });
    expect(w.asked).toHaveLength(1);
    expect(w.log).not.toContain("wait");
  });

  it("no gateway wired: fixed words, nothing written", async () => {
    const w = world([]);
    const ctx = w.ctx(ADMIN_OWNER);
    await expect(continueSourceStops({ ...ctx, env: { ...ctx.env, sourceStops: undefined } })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(w.log).toEqual([]);
  });
});

describe("the gateway client (B5's contract)", () => {
  const client = (reply: (body: Record<string, unknown>) => Response) => {
    const sent: Array<Record<string, unknown>> = [];
    const gateway = companyRecordsGateway({
      gatewayUrl: "https://gateway.example", signing: tokens,
      fetch: (async (_url: string, init: { body: string }) => { const body = JSON.parse(init.body) as Record<string, unknown>; sent.push(body); return reply(body); }) as unknown as typeof fetch,
    });
    return { gateway, sent };
  };
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const conflict = (type: string) => new Response(JSON.stringify({ error: { type, message: "x" } }), { status: 409 });

  it("reads the company's stops, and sends a Continue with exactly the contract's fields", async () => {
    const { gateway, sent } = client((body) => (body["op"] === "sourcestops.read"
      ? ok({ company: COMPANY, stops: [
        { ...STOP, stoppedAt: at, settling: 0, costMicros: 2114, heldMicros: 2019, ceilingMicros: 4000, continuable: true },
        // B5 e0610bc40: an operator-only stop (OpenRouter), and one an older gateway did not mark: never offered to an admin's Continue.
        { ...STOP, source: "openrouter", stopId: "stop-or", continuable: false },
        { ...STOP, routeClass: "answers", stopId: "stop-old" },
      ] })
      : ok({ company: COMPANY, outcome: "continued" })));
    const host = sourceStopHostOf(gateway, COMPANY)!;
    expect(await host.list()).toMatchObject([STOP]);
    expect(await host.continue({ ...STOP, by: "person-1", requestId: "srcstop:abcdef12" })).toBe("continued");
    expect(sent[1]).toEqual({ company: COMPANY, op: "sourcestop.continue", by: "person-1", requestId: "srcstop:abcdef12", ...STOP });
  });

  it("answers settling and conflict as outcomes; any other 409 is the change refusal; a wrong company or a garbled answer is unavailable", async () => {
    for (const [type, outcome] of [["settling", "settling"], ["conflict", "conflict"], ["held", "held"]] as const) {
      expect(await client(() => conflict(type)).gateway.continueSourceStop!(COMPANY, { ...STOP, by: "p", requestId: "srcstop:abcdef12" })).toBe(outcome);
    }
    await expect(client(() => conflict("unreadable")).gateway.continueSourceStop!(COMPANY, { ...STOP, by: "p", requestId: "srcstop:abcdef12" })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(client(() => ok({ company: "org_bbbbbbbbbbbbbbbbbbbb", outcome: "continued" })).gateway.continueSourceStop!(COMPANY, { ...STOP, by: "p", requestId: "srcstop:abcdef12" })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    await expect(client(() => ok({ company: COMPANY, outcome: "maybe" })).gateway.continueSourceStop!(COMPANY, { ...STOP, by: "p", requestId: "srcstop:abcdef12" })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    // A plain records op keeps its 409 as the change refusal it always was.
    await expect(client(() => conflict("conflict")).gateway.writeLimits(COMPANY, { by: "p", requestId: "r", rows: [] })).rejects.toMatchObject({ code: "CHANGE_STALE" });
  });

  it("no host where the client does not serve the ops", () => {
    expect(sourceStopHostOf(undefined, COMPANY)).toBeUndefined();
    expect(sourceStopHostOf({} as never, COMPANY)).toBeUndefined();
  });
});
