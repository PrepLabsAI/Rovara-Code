import { expect } from "vitest";

type Resource = { Type: string; Properties: Record<string, unknown> };

/** The tables that had no point-in-time recovery before PLATFORM-SAFETY; the other control plane tables already had it. */
const TABLES_WITHOUT_RECOVERY_BEFORE = ["SlackThreads", "TurnRecords", "ChannelApiState"];

/**
 * PLATFORM-SAFETY (findings 7 and 10): the control plane gains point-in-time recovery on three tables (Slack threads, turn records, the channel API's state), deletion protection on every table that holds state (the event log keeps its
 * own first-create cleanup and has none), and two alarms on the machine line (MachineQueueWait, MachineStartShortage; the metrics come from the broker's own embedded lines: no filter, no permission). Checked to be exactly this,
 * then taken out (called by `withoutDecisionsIndexMissAlarm`, so every pin that takes the earlier alarms out takes this out too and holds as recorded). Only a control plane has them.
 */
export function withoutPlatformSafety<T>(input: T): T {
  const resources = (input as { Resources: Record<string, Resource> }).Resources;
  for (const prefix of ["MachineQueueWaitAlarm", "MachineStartShortageAlarm"]) {
    const ids = Object.keys(resources).filter((id) => id.startsWith(prefix));
    expect(ids, prefix).toHaveLength(1);
    expect(resources[ids[0]!]!.Type).toBe("AWS::CloudWatch::Alarm");
    delete resources[ids[0]!];
  }
  const tables = Object.entries(resources).filter(([, each]) => each.Type === "AWS::DynamoDB::Table");
  expect(tables.length).toBeGreaterThanOrEqual(6);
  for (const [id, table] of tables) {
    if (id.startsWith("EventLogTable")) { expect(table.Properties["DeletionProtectionEnabled"]).toBeUndefined(); continue; }
    expect(table.Properties["DeletionProtectionEnabled"], id).toBe(true);
    delete table.Properties["DeletionProtectionEnabled"];
    if (TABLES_WITHOUT_RECOVERY_BEFORE.some((prefix) => id.startsWith(prefix))) {
      expect(table.Properties["PointInTimeRecoverySpecification"], id).toEqual({ PointInTimeRecoveryEnabled: true });
      delete table.Properties["PointInTimeRecoverySpecification"];
    }
  }
  return input;
}
