// BROKER-OPERATOR-SETTINGS (Rule D): the control plane declares two operator parameters for the broker, BrokerMemoryMb (default "512") and BrokerSdkTracing (default "false", packed `bt`). Every digest and snapshot
// recorded before them was taken with a broker of the literal 512 MB and without the setting, so a test that pins "everything else" starts from the template with exactly these additions taken out: the two
// parameters removed, the broker's MemorySize put back to the number 512 and the `bt` piece removed from its packed settings, after asserting the new shape in full. Key order is kept (the digests hash the JSON text).
import { expect } from "vitest";
import { packedPiecesOf, removePackedPieces } from "./broker-environment-template.js";

type Resource = { Type: string; Properties: Record<string, unknown> };

/** The parameters' own definitions, as the template has them (the defaults are today's behaviour). */
export const BROKER_OPERATOR_PARAMETERS = {
  BrokerMemoryMb: { Type: "String", Default: "512", AllowedValues: ["512", "1024", "1536", "1769", "2048"] },
  BrokerSdkTracing: { Type: "String", Default: "false", AllowedValues: ["true", "false"] },
} as const;

/** The template as it was before the two broker parameters. A template without them is left alone. */
export function withoutBrokerOperatorSettings<T>(template: T): T {
  const synthesized = template as unknown as { Parameters?: Record<string, unknown>; Resources: Record<string, Resource> };
  if (synthesized.Parameters?.["BrokerMemoryMb"] === undefined) return template;
  expect(synthesized.Parameters["BrokerMemoryMb"]).toMatchObject(BROKER_OPERATOR_PARAMETERS.BrokerMemoryMb);
  expect(synthesized.Parameters["BrokerSdkTracing"]).toMatchObject(BROKER_OPERATOR_PARAMETERS.BrokerSdkTracing);
  delete synthesized.Parameters["BrokerMemoryMb"];
  delete synthesized.Parameters["BrokerSdkTracing"];
  const brokers = Object.entries(synthesized.Resources).filter(([id, resource]) => /^Broker[0-9A-F]{8}$/u.test(id) && resource.Type === "AWS::Lambda::Function");
  expect(brokers).toHaveLength(1);
  const [, broker] = brokers[0]!;
  expect(broker.Properties["MemorySize"]).toEqual({ Ref: "BrokerMemoryMb" });
  broker.Properties["MemorySize"] = 512;
  const variables = (broker.Properties["Environment"] as { Variables: Record<string, unknown> }).Variables;
  expect(packedPiecesOf(variables["AGENTX_SETTINGS"]).get("bt")).toEqual({ Ref: "BrokerSdkTracing" });
  removePackedPieces(variables, "AGENTX_SETTINGS", ["bt"]);
  return template;
}
