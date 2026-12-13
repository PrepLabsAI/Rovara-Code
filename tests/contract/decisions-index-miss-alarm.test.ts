// DECISIONS-INDEX-MISS (2026-12-09): the "waiting on you" index's reconcile (packages/broker/src/core-host/decisions-reconcile.ts) emits `DecisionsIndexMiss` for a task that waits on a person and had no row AFTER the
// company's first complete cycle, and `DecisionsIndexBackfilled` for the same finds DURING that first cycle. The control plane has exactly one alarm, on the first, and none on the second.
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { HEALTH_ALARM_SUFFIXES } from "@agentx/contracts";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";
import { environmentNaming } from "../../infra/lib/naming.js";
import { INDEX_BACKFILL_METRIC, INDEX_MISS_METRIC, indexMetricEntry } from "../../packages/broker/src/core-host/decisions-reconcile.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";
import { withoutDecisionsIndexMissAlarm } from "../support/worker-callback-alarm-template.js";

skipLambdaBundling();

describe("the decisions index miss alarm", () => {
  const named = Template.fromStack(new ControlPlaneStack(new App(), "DecisionsMissControlPlane", { naming: environmentNaming("staging") }));
  const legacy = Template.fromStack(new ControlPlaneStack(new App(), "DecisionsMissLegacyControlPlane"));

  it("alarms on any one miss in a 5-minute period, in the namespace the broker emits to, and treats a quiet period as fine", () => {
    named.hasResourceProperties("AWS::CloudWatch::Alarm", { AlarmName: "agentx-staging-DecisionsIndexMiss", MetricName: "DecisionsIndexMiss", Namespace: "AgentX/staging", Statistic: "Sum", Period: 300, Threshold: 1, EvaluationPeriods: 1, ComparisonOperator: "GreaterThanOrEqualToThreshold", TreatMissingData: "notBreaching" });
    legacy.hasResourceProperties("AWS::CloudWatch::Alarm", { AlarmName: "AgentXDecisionsIndexMiss", MetricName: "DecisionsIndexMiss", Namespace: "AgentX", Threshold: 1, EvaluationPeriods: 1 });
  });

  it("is the only resource added, and has no filter, permission or variable of its own", () => {
    for (const template of [named, legacy]) {
      const json = structuredClone(template.toJSON()) as { Resources: Record<string, { Type: string }> };
      const before = Object.keys(json.Resources).length;
      withoutDecisionsIndexMissAlarm(json);
      // One: this alarm. `withoutDecisionsIndexMissAlarm` also takes out PLATFORM-SAFETY's two machine-line alarms (tests/support/platform-safety-template.ts), so three resources go.
      expect(before - Object.keys(json.Resources).length).toBe(3);
    }
  });

  it("never reads the backfill's metric: no alarm in either layout is on DecisionsIndexBackfilled", () => {
    for (const template of [named, legacy]) {
      expect(JSON.stringify(template.toJSON())).not.toContain(INDEX_BACKFILL_METRIC);
      const alarms = Object.values(template.findResources("AWS::CloudWatch::Alarm")).filter((alarm) => (alarm.Properties as { MetricName?: string }).MetricName === INDEX_MISS_METRIC);
      expect(alarms).toHaveLength(1);
    }
  });

  it("is on the exact metric the broker emits (name, dimensionless, namespace of the install), and is read by the admin health probe", () => {
    expect(INDEX_MISS_METRIC).toBe("DecisionsIndexMiss");
    const entry = indexMetricEntry(INDEX_MISS_METRIC, 3, "AgentX/staging") as { _aws: { CloudWatchMetrics: Array<{ Namespace: string; Dimensions: string[][]; Metrics: Array<{ Name: string }> }> } };
    expect(entry._aws.CloudWatchMetrics[0]).toMatchObject({ Namespace: "AgentX/staging", Dimensions: [[]], Metrics: [{ Name: "DecisionsIndexMiss" }] });
    expect(HEALTH_ALARM_SUFFIXES).toContain("DecisionsIndexMiss");
    expect(HEALTH_ALARM_SUFFIXES).not.toContain("DecisionsIndexBackfilled");
  });
});
