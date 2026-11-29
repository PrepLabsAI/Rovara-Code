// SESSION-1 money, at the worker's door: a Get ready session that the broker started with its AI OFF (the company's model check refused) opens no model session and reads no model price, even when the install
// meters model calls; a session with the AI on gets both. This one line (`ai !== "off"`) is the whole worker-side "no AI for a company the check refused".
import { beforeEach, describe, expect, it, vi } from "vitest";

interface Captured { price: unknown; ports: { openSession?: unknown } }
const captured: { input?: Captured | undefined } = {};
const price = vi.fn(async () => ({ inputPerMTok: 3, outputPerMTok: 15 }));
vi.mock("../../packages/worker/src/environment-run.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  runEnvironmentSession: vi.fn(async (input: Captured) => { captured.input = input; return { workflowMode: "SETUP_AGENT", environmentRunSummary: { stop: "done" } }; }),
}));
vi.mock("../../packages/worker/src/setup-agent-price.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  modelSpendIsMetered: () => true,
  invocationModelPrice: (...args: unknown[]) => price(...(args as [])),
}));

const { runEnvironmentInvocation } = await import("../../packages/worker/src/setup-agent-invocation.js");
const COMMIT = "a".repeat(40);

async function run(ai: "off" | undefined) {
  const invocation = { kind: "task", operationId: "11111111-1111-4111-8111-111111111111", payload: { conversationId: "c", setupAgent: { limits: { commands: 40, sameStepTries: 3, wallClockMin: 45, budgetCents: 300, hostAsks: 5 } } } } as never;
  const dependencies = { rootPath: "/work", model: { provider: "p", modelId: "m" }, eventSink: async () => undefined, setupAgent: async () => ({}), docker: {}, environment: {} } as never;
  const environmentRun = { reason: "first" as const, ...(ai === undefined ? {} : { ai }), repos: [{ repo: "api", startedFrom: "scan" as const }] };
  await runEnvironmentInvocation(invocation, dependencies, { repositories: [{ name: "api", path: "repo/api", resolvedCommit: COMMIT }] } as never, "/work", environmentRun, [{ repository: "api", commit: COMMIT }], {}, "image");
}

describe("the session's AI at the worker", () => {
  beforeEach(() => { captured.input = undefined; price.mockClear(); });
  it("ai off: no price is read and no model session can be opened, though the install meters model calls", async () => {
    await run("off");
    expect(price).not.toHaveBeenCalled();
    expect(captured.input?.price).toBeUndefined();
    expect(captured.input?.ports.openSession).toBeUndefined();
  });
  it("ai on and metered: the price is read and a model session can be opened", async () => {
    await run(undefined);
    expect(price).toHaveBeenCalledTimes(1);
    expect(captured.input?.price).toEqual({ inputPerMTok: 3, outputPerMTok: 15 });
    expect(typeof captured.input?.ports.openSession).toBe("function");
  });
});
