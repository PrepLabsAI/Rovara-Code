// Machine capacity metrics (PLATFORM-SAFETY): the waiting count and the oldest wait of the machine line, and a machine start that failed on quota or capacity. CloudWatch embedded metric format on stdout (no IAM, as
// connector-metrics.ts), dimensionless, in the metrics namespace the install's alarms read. Counts and seconds only: never a company, a task or a person.
export type CapacityMetric = "MachineQueueWaiting" | "MachineQueueOldestWaitSeconds" | "MachineStartShortage" | "PublicMachineWarning" | "PublicMachineMeterError" | "PublicMachineStopSlow";
type Write = (line: string) => void;
const stdout: Write = (line) => console.log(line);

/** One metric line. A write failure never breaks the pass or the start it was taken from. */
export function emitCapacityMetric(metric: CapacityMetric, value: number, unit: "Count" | "Seconds", write: Write = stdout, namespace: string = process.env.AGENTX_METRICS_NAMESPACE || "AgentX"): void {
  if (!Number.isFinite(value) || value < 0) return;
  try {
    write(JSON.stringify({
      _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: namespace, Dimensions: [[]], Metrics: [{ Name: metric, Unit: unit }] }] },
      component: "broker",
      event: "metric",
      [metric]: value,
    }));
  } catch {
    // stdout itself is gone: nothing left to report to.
  }
}

/** Counts a machine start that failed on EC2's quota or capacity: `shortage` is what `machineShortageOf` said of the failure (undefined: some other failure, nothing counted). */
export function emitMachineShortage(shortage: string | undefined): void {
  if (shortage !== undefined) emitCapacityMetric("MachineStartShortage", 1, "Count");
}
