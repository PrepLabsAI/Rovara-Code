// Slack tasks exist only where task threads can be read (SHARED_TASKS). Every deployment sets it now (the legacy one too, for the Slack Lambda and the channel API); a process without it
// (an older deployment, a test) wires the broker for stop only, and a top-level mention there takes the chat agent's path, as it did before Slack tasks, instead of being refused
// with the task-threads-off notice.
// vitest: fresh-modules (after other files in a shared worker it found the legacy chat's startWorkflow still wired; the state that carries over is not found yet.)
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awsSlackRouterDependencies, type SlackRouterTransport } from "../../packages/broker/src/aws/slack-ingress.js";

const transport: SlackRouterTransport = {
  postMessage: vi.fn(async () => ({})), update: vi.fn(), postEphemeral: vi.fn(), checkMember: vi.fn(),
  enqueue: vi.fn(), route: vi.fn(), enqueueAnswer: vi.fn(),
};
const TASK_HANDLERS = ["startWorkflow", "requestWorkflowChoice", "chooseWorkflowPath", "pendingWorkflowChoice", "routeRequest", "answerWorkflowChoice", "captureFeedbackNote", "recordThreadNote"] as const;

beforeEach(() => {
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("STATE_TABLE_NAME", "state");
  vi.stubEnv("SLACK_THREADS_TABLE_NAME", "threads");
  vi.stubEnv("BROKER_FUNCTION_NAME", "broker");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Slack tasks, by deployment", () => {
  it("are off where SHARED_TASKS is not set: a mention goes to the chat agent; stop still works", () => {
    const dependencies = awsSlackRouterDependencies(transport) as unknown as Record<string, unknown>;
    for (const name of TASK_HANDLERS) expect(dependencies[name], name).toBeUndefined();
    expect(dependencies.sharedTask).toBeUndefined();
    expect(typeof dependencies.stopTask).toBe("function");
    expect(typeof dependencies.chatgpt).toBe("function");
  });

  it("are on where task threads can be read (SHARED_TASKS=enabled)", () => {
    vi.stubEnv("SHARED_TASKS", "enabled");
    const dependencies = awsSlackRouterDependencies(transport) as unknown as Record<string, unknown>;
    for (const name of TASK_HANDLERS) expect(typeof dependencies[name], name).toBe("function");
    expect(dependencies.sharedTask).toBeDefined();
  });

});
