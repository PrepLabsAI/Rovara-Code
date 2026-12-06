// SLACK-LINK (Slack account linking in the app): the control plane gains exactly one change here, the packed setting `wo` on the broker (infra/lib/control-plane.ts: the CoreAttentionEmailHost parameter, the web app's host,
// read by the broker as the https origin WEB_APP_ORIGIN, so a Slack link notice points at the person's Account page and the old browser pages redirect to the app). `withoutWebAppOrigin` checks it is exactly that
// (one `wo` piece, the CoreAttentionEmailHost reference, nothing else) and takes it out, so the pins and snapshots recorded before the change still hold (Rule D: a re-pin is only for exactly this change).
import { expect } from "vitest";
import { packedPiecesOf, removePackedPieces } from "./broker-environment-template.js";

type Resource = { Type: string; Properties: Record<string, unknown> };

/** Takes the `wo` piece out of the broker's packed settings (in place), asserting it is exactly the web app host's reference. Returns `template`. */
export function withoutWebAppOrigin<T>(template: T): T {
  const resources = (template as unknown as { Resources: Record<string, Resource> }).Resources;
  const brokers = Object.entries(resources).filter(([id, resource]) => /^Broker[0-9A-F]{8}$/u.test(id) && resource.Type === "AWS::Lambda::Function");
  expect(brokers).toHaveLength(1);
  const variables = (brokers[0]![1].Properties.Environment as { Variables: Record<string, unknown> }).Variables;
  expect(packedPiecesOf(variables.AGENTX_SETTINGS).get("wo")).toStrictEqual({ Ref: "CoreAttentionEmailHost" });
  removePackedPieces(variables, "AGENTX_SETTINGS", ["wo"]);
  return template;
}
