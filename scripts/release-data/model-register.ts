// The model register (plan sections 8.6 and 12, M5a): one versioned data file (model-register.json) listing the Rovara AI models each environment offers, with each one's price
// completeness, qualification status and hold. This module reads it and enforces its rules; nothing else reads the JSON.
// Not imported from packages/ or infra/: the release scripts that read it load before the build.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type RegisterEnv = "beta" | "production";
export const REGISTER_ENVIRONMENTS: readonly RegisterEnv[] = ["beta", "production"];
export const REGISTER_STEPS = ["plan", "build", "security_review", "plan_check", "code_review"] as const;
export type RegisterStep = (typeof REGISTER_STEPS)[number];
export const PRICE_STATUSES = ["complete", "flat", "unchecked"] as const;
export const QUALIFICATION_STATUSES = ["qualified", "provisional", "unqualified", "held"] as const;

export interface RegisterModel {
  readonly id: string;
  readonly bedrockId: string;
  readonly name: string;
  readonly price: { readonly status: (typeof PRICE_STATUSES)[number]; readonly source: string };
  readonly qualification: { readonly status: (typeof QUALIFICATION_STATUSES)[number]; readonly source: string; readonly runId?: string };
  readonly environments: Readonly<Record<RegisterEnv, { readonly offered: boolean; readonly hold?: string }>>;
}

export interface ModelRegister {
  readonly schema: 1;
  readonly version: string;
  readonly defaults: Readonly<Record<RegisterEnv, Readonly<Record<RegisterStep, string>>>>;
  readonly models: readonly RegisterModel[];
}

export const MODEL_REGISTER_PATH = fileURLToPath(new URL("./model-register.json", import.meta.url));

/** Every way the register can break its own rules, in words; empty when it holds. */
export function registerProblems(register: ModelRegister): string[] {
  const problems: string[] = [];
  const byId = new Map<string, RegisterModel>();
  for (const model of register.models) {
    if (byId.has(model.id)) problems.push(`${model.id} is listed twice`);
    byId.set(model.id, model);
    if (!(PRICE_STATUSES as readonly string[]).includes(model.price.status)) problems.push(`${model.id}: price.status ${model.price.status} is not one of ${PRICE_STATUSES.join(", ")}`);
    if (!(QUALIFICATION_STATUSES as readonly string[]).includes(model.qualification.status)) problems.push(`${model.id}: qualification.status ${model.qualification.status} is not one of ${QUALIFICATION_STATUSES.join(", ")}`);
    if (model.qualification.status === "qualified" && (model.qualification.runId ?? "") === "") problems.push(`${model.id}: qualified needs the runId of the run that qualified it`);
    if (model.qualification.status === "held" && REGISTER_ENVIRONMENTS.some((env) => model.environments[env].offered)) problems.push(`${model.id}: held, yet offered`);
    for (const env of REGISTER_ENVIRONMENTS) {
      const row = model.environments[env];
      if (!row.offered && (row.hold ?? "").trim() === "") problems.push(`${model.id}: not offered on ${env} without a hold reason`);
      if (row.offered && row.hold !== undefined) problems.push(`${model.id}: offered on ${env} but carries a hold reason`);
    }
  }
  for (const env of REGISTER_ENVIRONMENTS) {
    for (const step of REGISTER_STEPS) {
      const id = register.defaults[env]?.[step];
      const model = id === undefined ? undefined : byId.get(id);
      if (model === undefined) { problems.push(`default ${env}/${step}: ${String(id)} is not in the register`); continue; }
      if (!model.environments[env].offered) problems.push(`default ${env}/${step}: ${id} is not offered on ${env}`);
      if (model.qualification.status !== "qualified" && model.qualification.status !== "provisional") problems.push(`default ${env}/${step}: ${id} is ${model.qualification.status}; a default must be qualified or provisional`);
      if (model.price.status === "unchecked") problems.push(`default ${env}/${step}: ${id} has unchecked prices; a default needs complete or flat`);
    }
  }
  return problems;
}

/** The register from disk, refused with every problem named when it breaks a rule. */
export function loadModelRegister(path: string = MODEL_REGISTER_PATH): ModelRegister {
  const register = JSON.parse(readFileSync(path, "utf8")) as ModelRegister;
  const problems = registerProblems(register);
  if (problems.length > 0) throw new Error(`the model register breaks its rules:\n- ${problems.join("\n- ")}`);
  return register;
}

/** The held model names of an environment, in register order: the value of the gateway's disabled list (rovaraModelGatewayRovaraAiDisabled), or undefined when nothing is held. */
export function heldModelList(env: RegisterEnv, register: ModelRegister = loadModelRegister()): string | undefined {
  const held = register.models.filter((model) => !model.environments[env].offered).map((model) => model.id);
  return held.length === 0 ? undefined : held.join(",");
}

/** The model names an environment offers from the built-in lists, in register order. */
export function offeredModelIds(env: RegisterEnv, register: ModelRegister = loadModelRegister()): string[] {
  return register.models.filter((model) => model.environments[env].offered).map((model) => model.id);
}
