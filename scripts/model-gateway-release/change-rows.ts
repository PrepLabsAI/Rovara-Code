// CloudFormation change set rows, from the `describe-change-set` JSON: shared by the gateway release ports and the control plane release gate (scripts/release-protected-gate.ts). Imports types only.
import type { ChangeDetail, ChangeRow } from "./types.js";

const str = (value: unknown): string => (typeof value === "string" ? value : "");

interface RawDetail {
  Target?: { Attribute?: unknown; Name?: unknown };
  Evaluation?: unknown;
  ChangeSource?: unknown;
  CausingEntity?: unknown;
}

const targetOf = (d: RawDetail): string =>
  typeof d.Target?.Attribute === "string" ? (typeof d.Target.Name === "string" ? `${d.Target.Attribute}:${d.Target.Name}` : d.Target.Attribute) : "";

const detailOf = (d: RawDetail): ChangeDetail => ({
  target: targetOf(d),
  evaluation: str(d.Evaluation),
  changeSource: str(d.ChangeSource),
  causingEntity: typeof d.CausingEntity === "string" ? d.CausingEntity : null,
});

const replacementOf = (value: unknown): ChangeRow["replacement"] =>
  value === "True" || value === "False" || value === "Conditional" ? value : null;

const detailFieldsOf = (raw: unknown): Pick<ChangeRow, "changedProperties" | "details"> => {
  if (!Array.isArray(raw)) return {};
  const details = raw as RawDetail[];
  return { changedProperties: [...new Set(details.map(targetOf).filter((n) => n !== ""))], details: details.map(detailOf) };
};

const rowOf = (rc: Record<string, unknown>): ChangeRow => ({
  action: str(rc.Action),
  logicalId: str(rc.LogicalResourceId),
  physicalId: typeof rc.PhysicalResourceId === "string" ? rc.PhysicalResourceId : null,
  resourceType: str(rc.ResourceType),
  replacement: replacementOf(rc.Replacement),
  ...detailFieldsOf(rc.Details),
});

export function parseChangeRows(changes: unknown): ChangeRow[] {
  return ((changes as Array<{ ResourceChange?: Record<string, unknown> }> | undefined) ?? []).map((change) => rowOf(change.ResourceChange ?? {}));
}
