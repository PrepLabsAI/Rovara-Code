// AI behaviour checks: the worker host's pieces for a task that carries `promptChecks` (main.ts spreads `promptChecksHostMember`): the sealed rounds' Docker and workspace key, the gateway's product route (the task token, minted for this operation
// and sent only to the gateway's own origin) and the judges (the task's own model routes, each with its own key slot).
import { createDockerCli, type DockerCli } from "../docker-cli.js";
import { modelAccessSource } from "../model-access.js";
import type { PromptChecksPayload } from "@agentx/contracts";
import { evalEnvironmentWithGateway, evalGatewayOriginFrom, evalGatewayTokenSource } from "./eval-wiring.js";
import { judgeCandidateFor } from "./prompt-check-judge-model.js";
import type { PromptCheckHost } from "./prompt-check-binding.js";

export interface PromptChecksHostInput {
  readonly payload: { readonly promptChecks?: PromptChecksPayload | undefined; readonly evalGatewayUrl?: string | undefined };
  readonly invocation: { readonly callbackCapability: string };
  readonly controlPlaneUrl: string;
  readonly environment: NodeJS.ProcessEnv;
  /** The eval's Docker when the task has one; else a new one. */
  readonly docker: DockerCli | undefined;
  readonly workspaceKey: () => Promise<string>;
}

/** `{ promptChecksHost }` for run-task's dependencies, or nothing when the task carries no AI behaviour checks. */
export function promptChecksHostMember(input: PromptChecksHostInput): { promptChecksHost?: (payload: PromptChecksPayload) => PromptCheckHost } {
  if (input.payload.promptChecks === undefined) return {};
  const { controlPlaneUrl } = input;
  const capability = input.invocation.callbackCapability;
  return { promptChecksHost: (payload) => {
    const environment = evalEnvironmentWithGateway(input.environment, input.payload.evalGatewayUrl);
    const origin = evalGatewayOriginFrom(environment);
    return {
      environment, docker: input.docker ?? createDockerCli(), workspaceKey: input.workspaceKey,
      ...(origin === undefined ? {} : { gateway: { origin, tokenSource: evalGatewayTokenSource({ origin, controlPlaneUrl, capability }) } }),
      judges: (payload.access?.judges ?? []).map((judge) => judgeCandidateFor({ model: judge.model, route: judge.modelRoute, access: modelAccessSource({ controlPlaneUrl, capability, ...(judge.keySlot === undefined ? {} : { slot: judge.keySlot }) }) })),
    };
  } };
}
