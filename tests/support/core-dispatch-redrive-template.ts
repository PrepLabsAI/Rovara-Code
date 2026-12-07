// DISPATCH-BACKOFF-1207 (Rule D): the core dispatch queue's redrive limit moved from 21 to DISPATCH_ATTEMPTS_MAX + 1 (the retry delay is capped at 15 s and the attempts raised so the total wait does not shrink).
// It is the only change this makes to any template. Every digest and snapshot recorded before it was taken with 21, so a test that pins "everything else" starts from the template with exactly that one
// number put back, after asserting the new value in full (the queue's name, and a redrive limit one above the broker's attempts).
import { expect } from "vitest";
import { DISPATCH_ATTEMPTS_MAX } from "../../packages/broker/src/core/task-flow/dispatch.js";

const BEFORE = 21;
type Queue = { Type: string; Properties?: { QueueName?: unknown; RedrivePolicy?: { maxReceiveCount?: number } } };

export function withoutCoreDispatchRedriveChange<T>(template: T): T {
  const resources = (template as unknown as { Resources?: Record<string, Queue> }).Resources ?? {};
  const queues = Object.values(resources).filter((resource) => resource.Type === "AWS::SQS::Queue" && /-core-dispatch$/u.test(String(resource.Properties?.QueueName)));
  if (queues.length === 0) return template;
  expect(queues, "exactly one core dispatch queue").toHaveLength(1);
  const policy = queues[0]!.Properties!.RedrivePolicy!;
  expect(policy.maxReceiveCount, "the core dispatch queue's redrive limit is one above the broker's attempts").toBe(DISPATCH_ATTEMPTS_MAX + 1);
  policy.maxReceiveCount = BEFORE;
  return template;
}
