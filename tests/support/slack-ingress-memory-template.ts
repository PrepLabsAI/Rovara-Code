// COLDSTART-1208 (Rule D): the Slack ingress Lambda's memory moved from 512 to SLACK_INGRESS_MEMORY_MB (1769, one full vCPU) so its cold start fits Slack's 3 s acknowledgement. It is the only change this makes to any template.
// Every digest and snapshot recorded before it was taken with 512, so a test that pins "everything else" starts from the template with exactly that one number put back, after asserting the new value in full.
import { expect } from "vitest";
import { SLACK_INGRESS_MEMORY_MB } from "../../infra/lib/control-plane.js";

const BEFORE = 512;
type Resource = { Type: string; Properties?: { MemorySize?: number } };

export function withoutSlackIngressMemoryChange<T>(template: T): T {
  const resources = (template as unknown as { Resources?: Record<string, Resource> }).Resources ?? {};
  const found = Object.entries(resources).filter(([id, resource]) => /^SlackIngress[0-9A-F]{8}$/u.test(id) && resource.Type === "AWS::Lambda::Function");
  if (found.length === 0) return template;
  expect(found, "exactly one Slack ingress function").toHaveLength(1);
  const properties = found[0]![1].Properties!;
  expect(properties.MemorySize, "the Slack ingress function has the full-vCPU memory").toBe(SLACK_INGRESS_MEMORY_MB);
  properties.MemorySize = BEFORE;
  return template;
}
