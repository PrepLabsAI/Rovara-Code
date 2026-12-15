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

export function parseChangeRows(changes: unknown): ChangeRow[] {
  const rows: ChangeRow[] = [];
  for (const change of (changes as Array<{ ResourceChange?: Record<string, unknown> }> | undefined) ?? []) {
    const rc = change.ResourceChange ?? {};
    const replacement = rc.Replacement === "True" || rc.Replacement === "False" || rc.Replacement === "Conditional" ? rc.Replacement : null;
    const details = Array.isArray(rc.Details) ? (rc.Details as RawDetail[]) : null;
    const changedProperties = details === null ? undefined : [...new Set(details.map(targetOf).filter((n) => n !== ""))];
    rows.push({
      action: str(rc.Action),
      logicalId: str(rc.LogicalResourceId),
      physicalId: typeof rc.PhysicalResourceId === "string" ? rc.PhysicalResourceId : null,
      resourceType: str(rc.ResourceType),
      replacement,
      ...(changedProperties === undefined ? {} : { changedProperties }),
      ...(details === null ? {} : { details: details.map(detailOf) }),
    });
  }
  return rows;
}
