// The install's default model (ROVARA_CORE_AGENT_MODEL, the stack parameter CoreAgentModel) against the model register (contracts release-model-register.ts; plan 8.6, M5a). A release writes the register's
// default into the stack, so a hand-set value is overwritten at the next release; until then, and for any value a person sets afterwards, a default the register REFUSES (a model it names that is unqualified,
// held or has unchecked prices) is replaced here by the register's default, once, before anything reads the environment, and said in the log. A model the register does not name is left alone: an install may
// run its own gateway and models. Leaf module: reads only the environment it is given, no AWS call.
import { CORE_AGENT_MODEL_VARIABLE, installDefaultReplacement } from "@agentx/contracts";

/** The words logged when a default is replaced. Names the models, never a secret. */
export const INSTALL_DEFAULT_REPLACED = "the install default model is not allowed by the model register; the register's default is used";

/** Replaces a refused install default in `env` (the hosted function's own environment) and returns what was done, or undefined when nothing changed. */
export function applyRegisterInstallDefault(env: Record<string, string | undefined>, log: (line: string) => void = (line) => console.warn(line)): { replaced: string; by: string } | undefined {
  const replacement = installDefaultReplacement(env[CORE_AGENT_MODEL_VARIABLE]);
  if (replacement === undefined) return undefined;
  env[CORE_AGENT_MODEL_VARIABLE] = replacement.by;
  log(`${INSTALL_DEFAULT_REPLACED}: ${replacement.replaced} (${replacement.why}) -> ${replacement.by}`);
  return { replaced: replacement.replaced, by: replacement.by };
}
