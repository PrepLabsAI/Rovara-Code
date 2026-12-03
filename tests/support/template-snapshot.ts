import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { buildAgentXApp } from "../../infra/lib/app.js";

/** Asset hashes change whenever bundled code changes; the names and shapes must not. */
export function normalizedTemplate(stack: Stack): unknown {
  const text = JSON.stringify(Template.fromStack(stack).toJSON());
  return withTaskCapDefaultBefore(JSON.parse(text.replace(/[a-f0-9]{64}/g, "<asset-hash>")));
}

/**
 * Rule D for the install-wide per-task ceiling's default (owner decision 2026-12-02, pricing review PR 12): CoreTaskCapUsd's default moved from "5" to "50" and nothing else in the template did. Every recorded pin and
 * snapshot was taken at "5", so they are compared with the default put back; tests/contract/core-engine-infrastructure.test.ts asserts the new default ("50") on the live template. A template without the
 * parameter is left alone.
 */
export function withTaskCapDefaultBefore<T>(template: T): T {
  const parameter = (template as { Parameters?: Record<string, { Default?: string }> }).Parameters?.["CoreTaskCapUsd"];
  if (parameter !== undefined) {
    if (parameter.Default !== "50") throw new Error("CoreTaskCapUsd's default is expected to be 50");
    parameter.Default = "5";
  }
  return template;
}

/**
 * The production stacks, built with the same ids and props as infra/lib/app.ts
 * (default deployment mode "instances-ebs", no agentxRegion context: region "us-east-1",
 * no agentxEnv context: legacy naming). Includes the release pipeline: infra/lib/app.ts
 * builds it as one of the live deployment's stacks.
 */
export function legacyProductionStacks(): Stack[] {
  const app = buildAgentXApp();
  return app.node.children.filter((child): child is Stack => Stack.isStack(child));
}
