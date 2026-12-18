// Batch TR (Rule D): the Broker Lambda's timeout moved from 30 s to CORE_BROKER_TIMEOUT_SECONDS (60 s) so the `test-reviews` core job has a 50 s pass of its own for its model calls; every other job is still sized for a 30 s run
// (core-host/app.ts `CORE_JOB_RUN_MS`). It is the only change this makes to any template (control plane only; the foundation is untouched). Every digest and snapshot recorded before it was taken with 30, so a test that pins
// "everything else" starts from the template with exactly that one number put back, after asserting the new value in full.
import { expect } from "vitest";
import { CORE_BROKER_TIMEOUT_SECONDS } from "@agentx/contracts";

const BEFORE = 30;
type Resource = { Type: string; Properties?: { Timeout?: number } };

export function withoutBrokerTimeoutChange<T>(template: T): T {
  const resources = (template as unknown as { Resources?: Record<string, Resource> }).Resources ?? {};
  const found = Object.entries(resources).filter(([id, resource]) => /^Broker[0-9A-F]{8}$/u.test(id) && resource.Type === "AWS::Lambda::Function");
  if (found.length === 0) return template;
  expect(found, "exactly one broker function").toHaveLength(1);
  const properties = found[0]![1].Properties!;
  expect(CORE_BROKER_TIMEOUT_SECONDS).toBe(60);
  expect(properties.Timeout, "the broker function has the test reviews pass's timeout").toBe(CORE_BROKER_TIMEOUT_SECONDS);
  properties.Timeout = BEFORE;
  return template;
}
