// The dispatcher's step 5 modules (admission with the per-run stop, metering, identity, approvers, audit, the gateway's model keys), assembled in one place so the deployed function and its tests build the SAME thing.
// The dispatcher holds no signing right for the model gateway (only the broker's role may use the task key), so the pre-call spend bound is not computed here: it is asked of the broker (next-call-bound-request.ts),
// and wherever that cannot be had the bound is unknown and the task stops as unknown spend.
import type { CoreAdapterModule } from "../core-host/registry.js";
import { gatewayModelKeysModules, hostedSecurityModules, type ProjectTaskCap } from "../core-host/hosted-modules.js";
import { nextCallReaderFromBroker } from "./next-call-bound-request.js";
import type { LambdaClient } from "@aws-sdk/client-lambda";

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
