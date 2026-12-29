// OP-FIVE (1225): the hosted call treats a cut answer as a failure only when the call says so (`cutIsFailure`, the test review alone): the limit stays 4,096 and the money held is priced as before for every call; a cut answer is booked
// once at its real counts, thrown as a cut answer and logged with the counts only. Every other review returns a cut answer as before. Stubs as in vision-review-hosted-bv9.test.ts.
import { describe, expect, it, vi } from "vitest";
import { applyUpdateOps, evaluateCondition, type Condition, type StoredDocument, type UpdateOp } from "@agentx/contracts";
import { TierReviewAnswerCut, callWithDeadline, tierReviewTask } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { hostedTierReview } from "../../packages/broker/src/core-host/hosted-tier-review.js";
import { runPriceFor } from "../support/hosted-run-price.js";
import { signingWorld } from "../support/model-gateway.js";

vi.mock("../../packages/broker/src/core/task-flow/stage-machine.js", async (original) => ({ ...(await original<object>()), readWorkspace: async () => ({ id: "11111111-1111-4111-8111-111111111111", projectName: "demo" }) }));
vi.mock("../../packages/broker/src/core/task-flow/reads.js", async (original) => ({ ...(await original<object>()), workspaceOperations: async () => [{ kind: "task", id: "22222222-2222-4222-8222-222222222222", fence: 3, companyId: "org_corehost00000000000a" }] }));
vi.mock("../../packages/broker/src/core/model-gateway/describer.js", async (original) => ({ ...(await original<object>()), taskPayerOf: async () => ({ payer: { kind: "project", project: "demo" }, person: undefined, origin: "app", repairDraft: false }) }));

const COMPANY = "org_corehost00000000000a";
const MODEL = "claude-sonnet-4-6";
const signer = signingWorld().signer;
const price = { ...runPriceFor(MODEL), companyId: COMPANY };
const TASK = { pk: "TASK#t1", sk: "TASK", taskId: "t1", companyId: COMPANY, project: "demo", workspaceId: "w1", workflow: { stage: "WAIT_FOR_MERGE" } };
const PROMPT = "review this ".repeat(50);

/** A store with the rows a restart would keep: the task, and whatever the adapter puts. */
function rowsStore() {
  const rows = new Map<string, Record<string, unknown>>();
  return { rows, store: {
    get: async () => TASK,
    put: async ({ item }: { item: { pk: string; sk: string } }) => { rows.set(`${item.pk}|${item.sk}`, item); },
    query: async ({ pk }: { pk: string }) => ({ items: [...rows.values()].filter((row) => row["pk"] === pk) }),
    delete: async ({ key }: { key: { pk: string; sk: string } }) => { rows.delete(`${key.pk}|${key.sk}`); },
    // The port's `update` (L2's run key record flips through it): the same rules as the port's in-memory store: the condition is read against the row as it is (an absent row is `undefined`), the steps apply to it
    // (an absent row is created from its key and the steps), and `return: "new"` answers with the result.
    update: async ({ key, ops, condition, return: wanted }: { key: { pk: string; sk: string }; ops: readonly UpdateOp[]; condition?: Condition; return?: "old" | "new" }) => {
      const at = `${key.pk}|${key.sk}`;
      const before = rows.get(at) as StoredDocument | undefined;
      if (condition !== undefined && !evaluateCondition(before, condition)) return { applied: false, reason: "condition_failed" };
      const after = applyUpdateOps(before, key, ops);
      rows.set(at, after);
      return wanted === "new" ? { applied: true, item: after } : wanted === "old" && before !== undefined ? { applied: true, item: before } : { applied: true };
    },
  } };
}

function world(input: { store?: ReturnType<typeof rowsStore>["store"]; taskLimitMicros?: number; taskLimitSupported?: () => Promise<boolean>; room?: number; reply?: () => Promise<Response> | Response; booking?: (report: unknown) => Promise<boolean>; timeoutMs?: number } = {}) {
  const posts: Array<{ headers: Headers; body: string }> = [];
  const booked: unknown[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const fetchStub = (async (url: string | URL, init?: RequestInit) => {
    const where = new URL(String(url));
    if (where.pathname.endsWith("/rate-quote")) return Response.json({ runPrice: { ...price, expiresAt: Date.now() + 300_000 } });
    posts.push({ headers: new Headers(init?.headers), body: init?.body as string });
    if (input.reply === undefined) return Response.json({ content: [{ type: "text", text: "{\"findings\":[]}" }], usage: { input_tokens: 10, output_tokens: 5 } });
    const reply = input.reply;
    return new Promise<Response>((resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); Promise.resolve(reply()).then(resolve, reject); });
  }) as unknown as typeof fetch;
  const flow = { log: (entry: Record<string, unknown>) => { logs.push(entry); }, store: input.store ?? (input.taskLimitMicros === undefined ? rowsStore().store : { ...rowsStore().store, get: async () => ({ ...TASK, taskLimitMicros: input.taskLimitMicros }) }), companyId: COMPANY, admission: { admit: async () => ({ allowed: true }) }, modelAccess: { route: async () => ({ alias: MODEL }) } };
  const built = hostedTierReview({
    env: { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example", ROVARA_CORE_AGENT_MODEL: MODEL }, taskTokens: () => ({ signer, issuer: "https://api.example/v1/auth" }), flow: flow as never, companyId: COMPANY, now: () => new Date(),
    taskRoomUsd: async () => input.room ?? 5, booking: { bookUsageReport: input.booking ?? (async (report) => { booked.push(report); return true; }) }, fetch: fetchStub, ...(input.taskLimitSupported === undefined ? {} : { taskLimitSupported: input.taskLimitSupported }), ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  })!;
  const run = (prompt = PROMPT) => tierReviewTask.run({ taskId: "t1" }, () => built.call({ model: undefined, prompt, purpose: "code_review", signal: new AbortController().signal }));
  return { built, run, posts, booked, logs };
}

/** A reply whose answer ended for the given reason, with its counts. */
const answered = (text: string, stop: string, tokens: { output: number; thinking?: number }) => () => Response.json({
  content: [{ type: "text", text }], stop_reason: stop, usage: { input_tokens: 3_822, output_tokens: tokens.output, ...(tokens.thinking === undefined ? {} : { output_tokens_details: { thinking_tokens: tokens.thinking } }) },
});
type Purpose = "code_review" | "security_review" | "questions" | "vision_review";
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { reviewer?: { ceilingUsd: number } };
const callAs = (w: ReturnType<typeof world>, input: { purpose: Purpose; cutIsFailure?: true | "page_check" }) => tierReviewTask.run({ taskId: "t1" }, () => w.built.call({ model: undefined, prompt: PROMPT, signal: new AbortController().signal, ...input }));
const sentLimit = (w: ReturnType<typeof world>): number => (JSON.parse(w.posts[0]!.body) as { max_tokens: number }).max_tokens;
const ceilingOf = (w: ReturnType<typeof world>): number => claimsOf(w.posts[0]!.headers.get("x-api-key")!).reviewer!.ceilingUsd;

describe("the hosted call and a cut test review answer", () => {
  // Kills: any change of the limit or the hold: a test review's call goes out with 4,096 and the same ceiling as any other code review.
  it("a call that says a cut answer is a failure is sent with the same limit and priced the same as one that does not", async () => {
    const plain = world(); await callAs(plain, { purpose: "code_review" });
    const flagged = world(); await callAs(flagged, { purpose: "code_review", cutIsFailure: true });
    expect(sentLimit(plain)).toBe(4_096);
    expect(sentLimit(flagged)).toBe(4_096);
    expect(ceilingOf(flagged)).toBeCloseTo(ceilingOf(plain), 12);
    const input = { taskId: "t1", purpose: "code_review" as const, model: undefined, promptChars: PROMPT.length, prompt: PROMPT };
    const between = world({ room: ceilingOf(plain) * 1.0001 });
    expect(await between.built.meter(input)).toBe(true);
  });

  // Kills (OP-CUT round 5, F5): a page check's cut answer logged as a test review's (the line names the check), or not thrown as a cut answer.
  it("a page check's cut answer is thrown the same, and its log line names the page check, not the test review", async () => {
    const partial = '{"answers":[{"id":"1","agrees":false,"reason":"the badge';
    const w = world({ reply: answered(partial, "max_tokens", { output: 4_096 }) });
    const error: unknown = await callWithDeadline((input) => tierReviewTask.run({ taskId: "t1" }, () => w.built.call(input)), { model: undefined, prompt: PROMPT, purpose: "code_review", cutIsFailure: "page_check" }, 10_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TierReviewAnswerCut);
    expect(w.logs).toHaveLength(1);
    expect(w.logs[0]).toMatchObject({ event: "page_check.answer_cut", taskId: "t1", maxTokens: 4_096, outputTokens: 4_096 });
  });

  // Kills: a cut answer returned as if whole (the strict reader would read half a reply), booked twice or never, logged with the answer's text, or logged as a failed call.
  it("a cut answer is booked once at its real counts, thrown as a cut answer, and logged with the counts and never the text", async () => {
    const partial = '{"answers":[{"id":"1.1","checks":{"pass":true,"reason":"asserts the limit';
    const w = world({ reply: answered(partial, "max_tokens", { output: 4_096, thinking: 700 }) });
    const error: unknown = await callWithDeadline((input) => tierReviewTask.run({ taskId: "t1" }, () => w.built.call(input)), { model: undefined, prompt: PROMPT, purpose: "code_review", cutIsFailure: true }, 10_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TierReviewAnswerCut);
    expect((error as TierReviewAnswerCut).text).toBe(partial);
    expect(w.posts, "never repeated at once").toHaveLength(1);
    expect(w.booked).toMatchObject([{ payload: { tokens: { input: 3_822, output: 4_096 } } }]);
    expect(w.logs).toHaveLength(1);
    expect(w.logs[0]).toMatchObject({ event: "test_review.answer_cut", taskId: "t1", maxTokens: 4_096, outputTokens: 4_096, thinkingTokens: 700 });
    // Counts only: every field but the line's own names (event, task, company, component) and the fixed word for the reply format (OP 1228) is a number.
    expect(w.logs[0]!["replyFormat"]).toBe("plain");
    expect(Object.entries(w.logs[0]!).filter(([key]) => !["event", "taskId", "companyId", "component", "replyFormat"].includes(key)).every(([, value]) => typeof value === "number")).toBe(true);
    expect(JSON.stringify(w.logs)).not.toContain("asserts the limit");
  });

  // Kills: a cut check that fires on any answer, or on a review that did not say so (they are returned as before, cut or not).
  it("a whole answer is returned whole, and a cut answer of any call that does not say so is returned as before", async () => {
    const long = `{"answers":[]}${" ".repeat(9_000)}`;
    const whole = world({ reply: answered(long, "end_turn", { output: 4_000 }) });
    expect(await callAs(whole, { purpose: "code_review", cutIsFailure: true })).toBe(long);
    expect(whole.logs).toEqual([]);
    const other = world({ reply: answered("{", "max_tokens", { output: 4_096 }) });
    expect(await callAs(other, { purpose: "code_review" })).toBe("{");
    expect(other.logs).toEqual([]);
    for (const purpose of ["security_review", "questions"] as const) {
      const asking = world({ reply: answered("{", "max_tokens", { output: 4_096 }) });
      expect(await callAs(asking, { purpose, cutIsFailure: true }), purpose).toBe("{");
      expect(asking.logs, purpose).toEqual([]);
    }
  });
});
