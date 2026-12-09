// BROKER-OPERATOR-SETTINGS (owner approval 2026-12-04, beta first): the two operator parameters of the broker Lambda. Each has an install row (packages/contracts/src/settings/install-rows.ts:
// `install.control-plane.BrokerMemoryMb` and `install.control-plane.BrokerSdkTracing`, class operator, kept across upgrades), and the defaults are today's behaviour: 512 MB and no SDK tracing.
//  - BrokerMemoryMb: the function's memory (Lambda gives CPU in proportion to memory). The default is the 512 MB `packagedFunction` has always given the broker, so only an operator who sets it changes it.
//  - BrokerSdkTracing: "true" makes the broker wrap its DynamoDB and S3 clients with X-Ray capture (packages/broker/src/aws/sdk-tracing.ts). It is packed to the broker as `bt`; "false" loads nothing.
import { CfnParameter, Token, type Stack } from "aws-cdk-lib";

/** The sizes the memory parameter allows, in MB. 1769 is one full vCPU: list requests are CPU-bound (measured on beta 2026-12-09). */
export const BROKER_MEMORY_MB_VALUES = ["512", "1024", "1536", "1769", "2048"] as const;
/** Today's size: what a template without the parameter gave the broker. */
export const BROKER_MEMORY_MB_DEFAULT = "512";

export interface BrokerOperatorSettings {
  readonly memoryMb: CfnParameter;
  readonly sdkTracing: CfnParameter;
  /** The function's `memorySize`: the parameter, read as a number (CloudFormation takes the string). */
  readonly memorySize: number;
}

/** Declares both parameters on the control plane stack, once. */
export function declareBrokerOperatorSettings(stack: Stack): BrokerOperatorSettings {
  const memoryMb = new CfnParameter(stack, "BrokerMemoryMb", {
    type: "String",
    default: BROKER_MEMORY_MB_DEFAULT,
    allowedValues: [...BROKER_MEMORY_MB_VALUES],
    description: "The broker function's memory in MB (512, 1024, 1536, 1769 or 2048; the default, 512, is today's size). Lambda gives CPU in proportion to memory, so more memory makes each request faster and costs more per second",
  });
  const sdkTracing = new CfnParameter(stack, "BrokerSdkTracing", {
    type: "String",
    default: "false",
    allowedValues: ["true", "false"],
    description: "true: the broker records each of its DynamoDB and S3 calls as an X-Ray subsegment, so a trace shows where a request's time went; false (the default): nothing is recorded and nothing changes",
  });
  return { memoryMb, sdkTracing, memorySize: Token.asNumber(memoryMb.valueAsString) };
}
