import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createDispatcherHandler } from "../../packages/broker/src/aws/dispatcher.js";
import { parseRuntimeBinding } from "../../packages/broker/src/aws/lambda.js";

// Representative wire values from the retired architecture, kept with its design history.
const routing = JSON.parse(readFileSync(new URL("../fixtures/retired-runtime/historical-routing.json", import.meta.url), "utf8")) as {
  runtimeArn: string; endpointQualifier: string; capacityProviderArn: string; runtimeSessionId: string;
};

function historicalBinding(deploymentMode: "instances-ebs" | "demo-microvm") {
  return {
    deploymentMode, runtimeArn: routing.runtimeArn, endpointQualifier: routing.endpointQualifier,
    ...(deploymentMode === "instances-ebs" ? { capacityProviderArn: routing.capacityProviderArn } : {}),
  };
}

// #1650: the old engine's Slack thread workspace routes that read and closed these pinned revisions refuse now (a project is found in its company), so only the
// registration check and the dispatcher's handling of retired outbox work remain here.
it.each(["instances-ebs", "demo-microvm"] as const)("refuses a retired %s runtime binding as a new registration's binding", (mode) => {
  expect(() => parseRuntimeBinding(historicalBinding(mode))).toThrow(/CONFIG_INVALID/);
});

it("fails outstanding retired outbox work without delivering it to EC2, and acknowledges terminal history", async () => {
  const operationId = randomUUID();
  const workspaceId = randomUUID();
  const record = { id: randomUUID(), entityType: "OUTBOX", status: "QUEUED", operationId, workspaceId,
    runtimeArn: routing.runtimeArn, runtimeSessionId: routing.runtimeSessionId, endpointQualifier: routing.endpointQualifier,
    invocation: { protocolVersion: 1, operationId, workspaceId, kind: "resume", fence: 1, projectRevision: 1,
      callbackCapability: "c".repeat(64), payload: {} } };
  const deliverEc2 = vi.fn(async () => "DELIVERED" as const);
  const markFailed = vi.fn(async () => undefined);
  const markDelivered = vi.fn(async () => undefined);
  const markDispatching = vi.fn(async () => true);
  const handler = createDispatcherHandler({ deliverEc2, markFailed, markDelivered, markDispatching, maxAttempts: 1, log: () => undefined });
  const event = { Records: [{ messageId: "old", body: JSON.stringify(record) }] };
  expect(await handler(event)).toEqual({ batchItemFailures: [] });
  expect(markFailed).toHaveBeenCalledWith(expect.objectContaining({ operationId }), expect.stringContaining("retired deployment mode"));
  expect(deliverEc2).not.toHaveBeenCalled();
  expect(markDelivered).not.toHaveBeenCalled();
  markDispatching.mockResolvedValue(false);
  expect(await handler(event)).toEqual({ batchItemFailures: [] });
  expect(markDelivered).toHaveBeenCalledWith(record.id);
  expect(markFailed).toHaveBeenCalledTimes(1);
});
