// BROKER-OPERATOR-SETTINGS (owner approval 2026-12-04, beta first): the two operator parameters of the broker Lambda. Each has an install row (packages/contracts/src/settings/install-rows.ts:
// `install.control-plane.BrokerMemoryMb` and `install.control-plane.BrokerSdkTracing`, class operator, kept across upgrades), and the defaults are today's behaviour: 512 MB and no SDK tracing.
//  - BrokerMemoryMb: the function's memory (Lambda gives CPU in proportion to memory). The default is the 512 MB `packagedFunction` has always given the broker, so only an operator who sets it changes it.
//  - BrokerSdkTracing: "true" makes the broker wrap its DynamoDB and S3 clients with X-Ray capture (packages/broker/src/aws/sdk-tracing.ts). It is packed to the broker as `bt`; "false" loads nothing.
import { CfnParameter, Token, type Stack } from "aws-cdk-lib";
import { INSTALL_ROWS } from "@agentx/contracts";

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

/**
 * The one place a control plane switch becomes a CloudFormation parameter FROM ITS INSTALL ROW: the id is the row's parameter name, and the default, the allowed values and the description are the row's, so the template and
 * the row cannot say two things. Declares the broker's two operator settings below and the two public-work switches (PublicRuns, RovaraPublicSignup). A row that is not a choice on the control plane has no parameter to declare.
 */
export function declareRowParameter(stack: Stack, parameter: string): CfnParameter {
  const row = INSTALL_ROWS.find((each) => each.install.part === "control-plane" && each.install.parameter === parameter);
  if (row === undefined || row.type.kind !== "choice") throw new Error(`${parameter} has no choice row on the control plane`);
  return new CfnParameter(stack, parameter, { type: "String", default: row.default, allowedValues: [...row.type.values], description: row.words });
}

/** Declares both parameters on the control plane stack, once. */
export function declareBrokerOperatorSettings(stack: Stack): BrokerOperatorSettings {
  const memoryMb = declareRowParameter(stack, "BrokerMemoryMb");
  const sdkTracing = declareRowParameter(stack, "BrokerSdkTracing");
  return { memoryMb, sdkTracing, memorySize: Token.asNumber(memoryMb.valueAsString) };
}
