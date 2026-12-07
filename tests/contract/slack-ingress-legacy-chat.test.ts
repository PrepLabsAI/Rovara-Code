// Slack tasks exist only where task threads can be read (SHARED_TASKS). Every deployment sets it now (the legacy one too, for the Slack Lambda and the channel API); a process without it
// (an older deployment, a test) wires the broker for stop only, and a top-level mention there takes the chat agent's path, as it did before Slack tasks, instead of being refused
// with the task-threads-off notice.
// vitest: fresh-modules (after other files in a shared worker it found the legacy chat's startWorkflow still wired; the state that carries over is not found yet.)
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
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
  vi.restoreAllMocks();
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

// SLACK-UX-1207 review: the real claim behind the one "Already started" notice. One conditional put on the Slack threads table, keyed by thread and task, kept an hour; a lost race is false, any other error is thrown.
describe("the Already started notice's claim, on DynamoDB", () => {
  type Sent = { input: { TableName?: string; Item?: Record<string, unknown>; ConditionExpression?: string; ExpressionAttributeValues?: Record<string, unknown> } };
  const claimOf = (send: (command: Sent) => Promise<unknown>) => {
    vi.stubEnv("SHARED_TASKS", "enabled");
    const spy = vi.spyOn(DynamoDBDocumentClient.prototype, "send").mockImplementation(send as never);
    const claim = (awsSlackRouterDependencies(transport) as unknown as { sharedTask: { claimStartedNotice: (subject: string, taskId: string, now: number) => Promise<boolean> } }).sharedTask.claimStartedNotice;
    return { claim, spy };
  };
  const fakeTable = () => {
    const rows = new Map<string, { expiresAt: number }>();
    return async (command: Sent) => {
      const { Item, ConditionExpression, ExpressionAttributeValues } = command.input;
      expect(ConditionExpression).toBe("attribute_not_exists(pk) OR expiresAt <= :now");
      const key = `${String(Item!.pk)}|${String(Item!.sk)}`;
      const held = rows.get(key);
      if (held !== undefined && held.expiresAt > Number(ExpressionAttributeValues![":now"])) throw Object.assign(new Error("conditional"), { name: "ConditionalCheckFailedException" });
      rows.set(key, { expiresAt: Number(Item!.expiresAt) });
      return {};
    };
  };

  it("writes one row per thread and task to the threads table, expiring in an hour", async () => {
    const sent: Sent[] = [];
    const { claim } = claimOf(async (command) => { sent.push(command); return {}; });
    expect(await claim("T1:C1:1.1", "task-a", 1_000)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input).toEqual({
      TableName: "threads", Item: { pk: "STARTED_NOTICE#T1:C1:1.1#task-a", sk: "META", expiresAt: 1_000 + 3_600 },
      ConditionExpression: "attribute_not_exists(pk) OR expiresAt <= :now", ExpressionAttributeValues: { ":now": 1_000 },
    });
  });

  it("answers true once per thread and task within the hour, again after it, and apart for another task or thread", async () => {
    const { claim } = claimOf(fakeTable());
    expect(await claim("T1:C1:1.1", "task-a", 1_000)).toBe(true);
    expect(await claim("T1:C1:1.1", "task-a", 1_001)).toBe(false);
    expect(await claim("T1:C1:1.1", "task-a", 1_000 + 3_599)).toBe(false);
    expect(await claim("T1:C1:1.1", "task-b", 1_002)).toBe(true);
    expect(await claim("T1:C1:2.2", "task-a", 1_002)).toBe(true);
    // A post that failed after the claim silences the notice for the hour only.
    expect(await claim("T1:C1:1.1", "task-a", 1_000 + 3_600)).toBe(true);
  });

  it("throws any error but a lost race, so the caller says nothing rather than guess", async () => {
    const { claim } = claimOf(async () => { throw Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" }); });
    await expect(claim("T1:C1:1.1", "task-a", 1_000)).rejects.toThrow("throttled");
  });
});
