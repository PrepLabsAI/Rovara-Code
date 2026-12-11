// The model register for the release scripts: the data and its rules live in packages/contracts/src/release-model-register.ts (a leaf module with no imports, so a release script that loads before the
// build and the broker read the same file). This is the script-side surface: the names the release data and the parity check use.
import {
  RELEASE_ENVIRONMENTS, RELEASE_MODEL_REGISTER, RELEASE_STEPS, releaseHeldModels, releaseInstallDefaultModel, releaseOfferedModels, releaseRegisterProblems,
  type ReleaseModelRegister, type ReleaseRegisterEnv, type ReleaseRegisterModel, type ReleaseRegisterStep,
} from "../../packages/contracts/src/release-model-register.js";

export type RegisterEnv = ReleaseRegisterEnv;
export type RegisterStep = ReleaseRegisterStep;
export type RegisterModel = ReleaseRegisterModel;
export type ModelRegister = ReleaseModelRegister;
export const REGISTER_ENVIRONMENTS: readonly RegisterEnv[] = RELEASE_ENVIRONMENTS;
export const REGISTER_STEPS: readonly RegisterStep[] = RELEASE_STEPS;
export const registerProblems = releaseRegisterProblems;

/** The register, refused with every problem named when it breaks a rule. */
export function loadModelRegister(register: ModelRegister = RELEASE_MODEL_REGISTER): ModelRegister {
  const problems = releaseRegisterProblems(register);
  if (problems.length > 0) throw new Error(`the model register breaks its rules:\n- ${problems.join("\n- ")}`);
  return register;
}

/** The held model names of an environment (the gateway's disabled list), or undefined when nothing is held. */
export const heldModelList = (env: RegisterEnv, register: ModelRegister = RELEASE_MODEL_REGISTER): string | undefined => releaseHeldModels(env, register);
/** The model names an environment offers from the built-in lists. */
export const offeredModelIds = (env: RegisterEnv, register: ModelRegister = RELEASE_MODEL_REGISTER): string[] => releaseOfferedModels(env, register);
/** The install default model a release writes for an environment (CoreAgentModel). */
export const installDefaultModel = (env: RegisterEnv, register: ModelRegister = RELEASE_MODEL_REGISTER): string => releaseInstallDefaultModel(env, register);
