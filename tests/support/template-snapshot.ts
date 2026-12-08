import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { withoutEmergencyStop } from "./emergency-stop-template.js";
import { withoutTaskSafetyCap } from "./task-safety-cap-template.js";
import { withoutBrokerOperatorSettings } from "./broker-operator-settings-template.js";
import { withoutCoreDispatchRedriveChange } from "./core-dispatch-redrive-template.js";
import { withoutSlackIngressMemoryChange } from "./slack-ingress-memory-template.js";

/** Asset hashes change whenever bundled code changes; the names and shapes must not. */
export function normalizedTemplate(stack: Stack): unknown {
  const text = JSON.stringify(Template.fromStack(stack).toJSON());
  // BROKER-OPERATOR-SETTINGS (Rule D): the two broker parameters are asserted and taken out, so every recorded snapshot holds (tests/support/broker-operator-settings-template.ts).
  // DISPATCH-BACKOFF-1207 (Rule D): the core dispatch queue's redrive limit is put back to the recorded 21 after asserting its new value (tests/support/core-dispatch-redrive-template.ts).
  // COLDSTART-1208 (Rule D): the Slack ingress function's memory is put back to the recorded 512 after asserting its new value (tests/support/slack-ingress-memory-template.ts).
  return withoutBrokerOperatorSettings(withoutTaskSafetyCap(withoutEmergencyStop(withoutCoreDispatchRedriveChange(withoutSlackIngressMemoryChange(JSON.parse(text.replace(/[a-f0-9]{64}/g, "<asset-hash>")))))));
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
