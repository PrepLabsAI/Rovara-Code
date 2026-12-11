// The install's default model (ROVARA_CORE_AGENT_MODEL, the stack parameter CoreAgentModel) against the model register (contracts release-model-register.ts; plan 8.6, M5a). A release writes the register's
// default into the stack, so a hand-set value is overwritten at the next release; until then, and for any value a person sets afterwards, a default the register REFUSES (a model it names that is unqualified,
// held or has unchecked prices) is replaced here by the register's default, once, before anything reads the environment, and said in the log. A model the register does not name is left alone: an install may
// run its own gateway and models. Reads only the environment it is given, no AWS call; its log line goes through the broker environment's one start-up logger (no company is in scope yet).
import { CORE_AGENT_MODEL_VARIABLE, RELEASE_MODEL_REGISTER, hostedReleaseEnvironment, installDefaultReplacement, type ReleaseModelRegister } from "@agentx/contracts";
import { logStartup } from "./broker-environment.js";

/** The words logged when a default is replaced. Names the models, never a secret. */
export const INSTALL_DEFAULT_REPLACED = "the install default model is not allowed by the model register; the register's default is used";

/** The words logged when the register cannot say which default to use: the current value is kept and the function starts. */
export const INSTALL_DEFAULT_KEPT = "the install default model was not checked against the model register; the current value is kept";

/**
 * Replaces a refused install default in `env` (the hosted function's own environment) and returns what was done, or undefined when nothing changed. Only in Rovara's own hosted environments (the release sets
 * ROVARA_RELEASE_ENVIRONMENT to beta or production): a self-hosted install of public Code keeps the operator's model untouched. Never throws: this runs at start-up, so a register that cannot decide (its environments
 * name different defaults) keeps the current value and says so in the log.
 */
export function applyRegisterInstallDefault(env: Record<string, string | undefined>, log: (line: string) => void = (line) => { logStartup({ event: "install_default_model.register", detail: line }); }, register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): { replaced: string; by: string } | undefined {
  if (hostedReleaseEnvironment(env) === undefined) return undefined;
  let replacement: ReturnType<typeof installDefaultReplacement>;
  try {
    replacement = installDefaultReplacement(env[CORE_AGENT_MODEL_VARIABLE], register);
  } catch (error) {
    log(`${INSTALL_DEFAULT_KEPT}: ${error instanceof Error ? error.message : "unknown error"}`);
    return undefined;
  }
  if (replacement === undefined) return undefined;
  env[CORE_AGENT_MODEL_VARIABLE] = replacement.by;
  log(`${INSTALL_DEFAULT_REPLACED}: ${replacement.replaced} (${replacement.why}) -> ${replacement.by}`);
  return { replaced: replacement.replaced, by: replacement.by };
}
