// Pricing PR 12 (Rule D): the install's retired per-task cap `CoreTaskCapUsd` (default 5, packed `ct`) is replaced, in the same place, by the safety ceiling `CoreTaskSafetyCapUsd` (default 50, packed `tg`). A deployed
// stack keeps its parameter values, so raising the old parameter's default could never reach an existing stack; a new parameter does. Every digest and snapshot recorded before the change was taken with the old
// parameter, so a test that pins "everything else" starts from the template with the new one taken out and the retired one and its packed setting put back in its slot, after asserting the new shape in full.
// Key order is kept (the digests hash the JSON text).
import { expect } from "vitest";
import { packedPiecesOf } from "./broker-environment-template.js";

type Resource = { Type: string; Properties: Record<string, unknown> };

const OLD_PARAMETER = { Type: "String", Default: "5", AllowedPattern: "^([1-9][0-9]{0,2}|1000)$", Description: "Core engine per-task cap in whole USD, from 1 to 1000", MaxLength: 4 };

/** The packed setting with the piece `tg` taken out and `ct` (the retired parameter's reference) put in, the pieces being in code order, as CDK writes a packed value. */
function replaceTgWithCt(variables: Record<string, unknown>): void {
  const join = (variables["AGENTX_SETTINGS"] as { "Fn::Join": [string, unknown[]] })["Fn::Join"];
  const entries = [...packedPiecesOf(variables["AGENTX_SETTINGS"])].filter(([code]) => code !== "tg");
  entries.push(["ct", { Ref: "CoreTaskCapUsd" }]);
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const kept: unknown[] = [];
  for (const [code, value] of entries) {
    for (const piece of [`${kept.length === 0 ? "" : ","}${code}=`, value]) {
      if (typeof piece === "string" && typeof kept[kept.length - 1] === "string") kept[kept.length - 1] = `${String(kept[kept.length - 1])}${piece}`;
      else if (piece !== "") kept.push(piece);
    }
  }
  join[1] = kept;
}

/** The template as it was before the safety ceiling replaced the per-task cap. A template without the new parameter is left alone. */
export function withoutTaskSafetyCap<T>(template: T): T {
  const synthesized = template as unknown as { Parameters?: Record<string, unknown>; Resources: Record<string, Resource> };
  if (synthesized.Parameters?.["CoreTaskSafetyCapUsd"] === undefined) return template;
  expect(synthesized.Parameters).not.toHaveProperty("CoreTaskCapUsd");
  expect(synthesized.Parameters["CoreTaskSafetyCapUsd"]).toMatchObject({ Type: "String", Default: "50", AllowedPattern: "^([1-9][0-9]{0,2}|1000)$", MaxLength: 4 });
  synthesized.Parameters = Object.fromEntries(Object.entries(synthesized.Parameters).map(([name, value]) => (name === "CoreTaskSafetyCapUsd" ? ["CoreTaskCapUsd", { ...OLD_PARAMETER }] : [name, value])));
  (template as unknown as { Parameters: Record<string, unknown> }).Parameters = synthesized.Parameters;
  const functions = Object.entries(synthesized.Resources).filter(([id, resource]) => /^(Broker|Dispatcher)[0-9A-F]{8}$/u.test(id) && resource.Type === "AWS::Lambda::Function");
  expect(functions.map(([id]) => id.replace(/[0-9A-F]{8}$/u, "")).sort()).toEqual(["Broker", "Dispatcher"]);
  for (const [id, fn] of functions) {
    const variables = (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(packedPiecesOf(variables["AGENTX_SETTINGS"]).get("tg"), id).toEqual({ Ref: "CoreTaskSafetyCapUsd" });
    replaceTgWithCt(variables);
  }
  return template;
}
