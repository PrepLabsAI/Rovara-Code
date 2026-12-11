// DESIGN-REVIEW-ON (owner 2026-12-11, Rule D): the control plane gains exactly one change here, the packed constant `dr` ("1") on the BROKER (infra/lib/core-engine.ts: the design review stage exists on every install, the same
// on beta and production; the broker reads it as DESIGN_REVIEW_ENABLED, core/design-review/switch.ts). `withoutCoreDesignReview` checks it is exactly that (one `dr` piece, the literal 1, on the broker and on no other
// function) and takes it out, so every pin and snapshot recorded before the change still holds (a re-pin is only for exactly this change). Stacks with no broker are left alone.
import { expect } from "vitest";
import { CORE_DESIGN_REVIEW_ON } from "@agentx/contracts";
import { packedPiecesOf, removePackedPieces } from "./broker-environment-template.js";

type Resource = { Type: string; Properties: Record<string, unknown> };

/** Takes the `dr` piece out of the broker's packed settings (in place), asserting it is exactly the literal 1 and that no other function carries it. Returns `template`. */
export function withoutCoreDesignReview<T>(template: T): T {
  const resources = (template as unknown as { Resources?: Record<string, Resource> }).Resources ?? {};
  const functions = Object.entries(resources).filter(([, resource]) => resource.Type === "AWS::Lambda::Function");
  const settingsOf = (resource: Resource): unknown => ((resource.Properties.Environment as { Variables?: Record<string, unknown> } | undefined)?.Variables ?? {})["AGENTX_SETTINGS"];
  for (const [id, resource] of functions) {
    if (!/^Broker[0-9A-F]{8}$/u.test(id)) {
      if (settingsOf(resource) !== undefined) expect(packedPiecesOf(settingsOf(resource)).has("dr"), `${id} must not carry the design review constant`).toBe(false);
      continue;
    }
    expect(packedPiecesOf(settingsOf(resource)).get("dr"), id).toBe(CORE_DESIGN_REVIEW_ON);
    removePackedPieces((resource.Properties.Environment as { Variables: Record<string, unknown> }).Variables, "AGENTX_SETTINGS", ["dr"]);
  }
  return template;
}
