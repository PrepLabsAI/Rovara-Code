// The dispatcher's step 5 modules (admission with the per-run stop, metering, identity, approvers, audit, the gateway's model keys), assembled in one place so the deployed function and its tests build the SAME thing.
// The dispatcher holds no signing right for the model gateway (only the broker's role may use the task key), so the pre-call spend bound is not computed here: it is asked of the broker (next-call-bound-request.ts),
// and wherever that cannot be had the bound is unknown and the task stops as unknown spend.
import type { CoreAdapterModule } from "../core-host/registry.js";
import { gatewayModelKeysModules, hostedSecurityModules, type ProjectTaskCap } from "../core-host/hosted-modules.js";
import { nextCallReaderFromBroker } from "./next-call-bound-request.js";
import type { LambdaClient } from "@aws-sdk/client-lambda";
import type { OrgId } from "@agentx/contracts";
import { gatewayModelAccessFromEnvironment } from "../core-host/gateway-model-access.js";
import type { CompanyTaskCapReader } from "../core-host/company-task-cap-read.js";
import { companyTaskReadersFromBroker } from "./company-task-cap-request.js";
import { endpointHostsReaderFromBroker } from "./endpoint-hosts-request.js";
import { lazyModelAccessClient } from "./model-access-ask.js";

export interface DispatcherSecurityInputs {
  env: NodeJS.ProcessEnv;
  runStopWired: boolean;
  projectTaskCap: ProjectTaskCap | undefined;
  clientConfiguration: { region?: string };
  log: (entry: Record<string, unknown>) => void;
  /** The Lambda client that asks the broker's helper (tests give a fake; the deployed function builds its own). */
  brokerClient?: Pick<LambdaClient, "send"> | undefined;
}

export function dispatcherSecurityModules(inputs: DispatcherSecurityInputs): CoreAdapterModule[] {
  return [
    ...hostedSecurityModules({
      env: inputs.env,
      // A dispatch decides nothing for a person, so the identity point names nobody here, and the approvers point (lane L2a) gets no proof key: it refuses every proof.
      identity: { membershipOf: async () => undefined, displayNameOf: async () => undefined },
      runStopWired: inputs.runStopWired,
      // LIMIT-001: the most the next call can cost is the BROKER's answer (never a reader of this function, which has no signing right); always a reader, so a missing answer is unknown spend, never "no check".
      nextCall: (_store, env) => nextCallReaderFromBroker(env, inputs.clientConfiguration, inputs.log, inputs.brokerClient),
      ...(inputs.projectTaskCap === undefined ? {} : { projectTaskCap: inputs.projectTaskCap }),
    }),
    ...gatewayModelKeysModules(inputs.env),
  ];
}

/**
 * The two dispatcher reads that need the task key's signing right, which the dispatcher does not have (items 2 and 3 of #1964's audit): the host names of a project's own AI addresses (the egress refusal) and the company's
 * per-task budget (the dispatcher's cap, PRICING PR 12 F2). Both are ASKED of the helper function (BrokerModelAccess, which runs as the broker's role) and both FAIL CLOSED: an answer that cannot be had throws, so egress is
 * restricted to the base list (never open) and the run is refused as unknown spend. Built in one place so the deployed function and its tests build the SAME thing. Neither reader exists only where the install has no model gateway
 * (no hosts and no company budget to read), as before. One Lambda client is shared.
 */
export function dispatcherHelperReaders(inputs: { clientConfiguration: { region?: string }; log: (entry: Record<string, unknown>) => void; brokerClient?: Pick<LambdaClient, "send"> | undefined }): {
  endpointHosts: (companyId: OrgId, env: NodeJS.ProcessEnv) => ((project: string) => Promise<readonly string[]>) | undefined;
  companyTaskReaders: (env: NodeJS.ProcessEnv) => { cap: CompanyTaskCapReader; default: CompanyTaskCapReader } | undefined;
} {
  const client = lazyModelAccessClient(inputs.clientConfiguration, inputs.brokerClient);
  let company: { readers: { cap: CompanyTaskCapReader; default: CompanyTaskCapReader } | undefined } | undefined;
  return {
    endpointHosts: (companyId, env) => (gatewayModelAccessFromEnvironment(env) === undefined ? undefined : endpointHostsReaderFromBroker(env, inputs.clientConfiguration, inputs.log, client)(companyId)),
    // One set of readers (and its 30-second memory) for the life of the process.
    companyTaskReaders: (env) => (company ??= { readers: companyTaskReadersFromBroker(env, inputs.clientConfiguration, inputs.log, { client }) }).readers,
  };
}
