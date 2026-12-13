// CloudFormation change set rows, from the `describe-change-set` JSON: shared by the gateway release ports and the control plane release gate (scripts/release-protected-gate.ts). Imports types only.
import type { ChangeRow } from "./types.js";

const str = (value: unknown): string => (typeof value === "string" ? value : "");

export function parseChangeRows(changes: unknown): ChangeRow[] {
  const rows: ChangeRow[] = [];
  for (const change of (changes as Array<{ ResourceChange?: Record<string, unknown> }> | undefined) ?? []) {
    const rc = change.ResourceChange ?? {};
    const replacement = rc.Replacement === "True" || rc.Replacement === "False" || rc.Replacement === "Conditional" ? rc.Replacement : null;
    const details = Array.isArray(rc.Details) ? (rc.Details as Array<{ Target?: { Attribute?: unknown; Name?: unknown } }>) : null;
    const changedProperties = details === null
      ? undefined
      : [...new Set(details.map((d) => (typeof d.Target?.Attribute === "string" ? (typeof d.Target.Name === "string" ? `${d.Target.Attribute}:${d.Target.Name}` : d.Target.Attribute) : "")).filter((n) => n !== ""))];
    rows.push({
      action: str(rc.Action),
      logicalId: str(rc.LogicalResourceId),
      physicalId: typeof rc.PhysicalResourceId === "string" ? rc.PhysicalResourceId : null,
      resourceType: str(rc.ResourceType),
      replacement,
      ...(changedProperties === undefined ? {} : { changedProperties }),
    });
  }
  return rows;
}
