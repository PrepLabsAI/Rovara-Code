// The model register (plan sections 8.6 and 12, roadmap M5a): the Rovara AI models each hosted environment offers, with each one's price completeness, qualification status and hold, as versioned DATA.
// Leaf module: no imports, so the release scripts (which load before the build) and the broker read the same file. The model id lint exempts it by name (scripts/settings-lints.ts MODEL_DATA_FILES), as it does
// flat-priced-models.ts: a model is one more row here, and no baseline entry.
//
// Models of the built-in lists only (infra/lib/model-gateway.ts ROVARA_AI_US_MODELS, ROVARA_AI_US_CONVERSE_MODELS), in list order. Beta also runs the live catalog, which can offer more, each only after its probe; the catalog is not listed here.
//
// Rules (releaseRegisterProblems enforces them; tests/contract/release-data-model-register.test.ts holds the file to them):
//  - price.status is complete (every price row the model needs, long-context and cache included), flat (one rate across the context window, named in flat-priced-models.ts) or unchecked. A default needs complete or flat.
//  - qualification.status is qualified (needs runId: the matrix run that passed the 8-cell subset on that environment), provisional (the owner's named stopgap until the subset runs), unqualified or held. A default needs qualified or provisional.
//  - A model with offered=false carries the hold reason. Held models are the only ones context.ts sends as the disabled list.
//  - defaults are per environment and per step, and must name a model offered there.
//  - the install default (ROVARA_CORE_AGENT_MODEL) is the build default; a release writes it, and the broker replaces a hand-set unqualified one (installDefaultReplacement).

export const RELEASE_ENVIRONMENTS = ["beta", "production"] as const;
export type ReleaseRegisterEnv = (typeof RELEASE_ENVIRONMENTS)[number];
/** The variable Rovara's own release (beta or production) sets on the broker and the dispatcher: the one thing that says "this is a Rovara hosted environment". A self-hosted install of public Code never carries it. */
export const RELEASE_ENVIRONMENT_VARIABLE = "ROVARA_RELEASE_ENVIRONMENT";

/** The Rovara release environment the hosted function runs in (beta or production), or undefined on a self-hosted install, where the register has no say. Any other value is read as none. */
export function hostedReleaseEnvironment(env: Record<string, string | undefined>): ReleaseRegisterEnv | undefined {
  const value = env[RELEASE_ENVIRONMENT_VARIABLE];
  return RELEASE_ENVIRONMENTS.find((name) => name === value);
}
export const RELEASE_STEPS = ["plan", "build", "security_review", "plan_check", "code_review"] as const;
export type ReleaseRegisterStep = (typeof RELEASE_STEPS)[number];
export const RELEASE_PRICE_STATUSES = ["complete", "flat", "unchecked"] as const;
export const RELEASE_QUALIFICATION_STATUSES = ["qualified", "provisional", "unqualified", "held"] as const;

export interface ReleaseRegisterModel {
  readonly id: string;
  readonly bedrockId: string;
  readonly name: string;
  readonly price: { readonly status: (typeof RELEASE_PRICE_STATUSES)[number]; readonly source: string };
  readonly qualification: { readonly status: (typeof RELEASE_QUALIFICATION_STATUSES)[number]; readonly source: string; readonly runId?: string };
  readonly environments: Readonly<Record<ReleaseRegisterEnv, { readonly offered: boolean; readonly hold?: string }>>;
}

export interface ReleaseModelRegister {
  readonly schema: 1;
  readonly version: string;
  readonly defaults: Readonly<Record<ReleaseRegisterEnv, Readonly<Record<ReleaseRegisterStep, string>>>>;
  readonly models: readonly ReleaseRegisterModel[];
}

export const RELEASE_MODEL_REGISTER: ReleaseModelRegister = {
  schema: 1,
  version: "2026-12-10.1",
  defaults: { beta: { plan: "claude-sonnet-5-5", build: "claude-sonnet-5-5", security_review: "claude-sonnet-5-5", plan_check: "claude-haiku-5-5", code_review: "claude-haiku-5-5" }, production: { plan: "claude-sonnet-5-5", build: "claude-sonnet-5-5", security_review: "claude-sonnet-5-5", plan_check: "claude-haiku-5-5", code_review: "claude-haiku-5-5" } },
  models: [
  { id: "claude-haiku-4-5", bedrockId: "us.anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "claude-haiku-4-5-20251001", bedrockId: "us.anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5 (dated name)",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "claude-haiku-5-5", bedrockId: "us.anthropic.claude-haiku-5-5", name: "Claude Haiku 5.5",
    price: { status: "complete", source: "AWS states a real long-context band (100k) for Claude Haiku 5.5 (flat-priced-models.ts)" },
    qualification: { status: "provisional", source: "Owner's provisional default (plan decision D3, 2026-12-10); the 8-cell subset has not been run" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "claude-sonnet-5-5", bedrockId: "us.anthropic.claude-sonnet-5-5", name: "Claude Sonnet 5.5",
    price: { status: "flat", source: "Priced flat across the whole context window (packages/model-gateway/src/flat-priced-models.ts, #2052; Anthropic pricing table checked 2026-12-10)" },
    qualification: { status: "provisional", source: "Owner's provisional default (plan decision D3, 2026-12-10); the 8-cell subset has not been run" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "claude-opus-5-5", bedrockId: "us.anthropic.claude-opus-5-5", name: "Claude Opus 5.5",
    price: { status: "flat", source: "Priced flat across the whole context window (packages/model-gateway/src/flat-priced-models.ts, #2052; Anthropic pricing table checked 2026-12-10)" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "claude-fable-5-2", bedrockId: "us.anthropic.claude-fable-5-2", name: "Claude Fable 5.2",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "held", source: "Held (owner, 2026-12-07): needs an account-wide data-retention opt-in that is not approved" },
    environments: { beta: { offered: false, hold: "Held (owner, 2026-12-07): needs an account-wide data-retention opt-in that is not approved" }, production: { offered: false, hold: "Held (owner, 2026-12-07): needs an account-wide data-retention opt-in that is not approved" } } },
  { id: "qwen.qwen3-coder-480b-a35b-v1:0", bedrockId: "qwen.qwen3-coder-480b-a35b-v1:0", name: "Qwen3 Coder 480B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "qwen.qwen3-coder-30b-a3b-v1:0", bedrockId: "qwen.qwen3-coder-30b-a3b-v1:0", name: "Qwen3 Coder 30B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "qwen.qwen3-235b-a22b-2507-v1:0", bedrockId: "qwen.qwen3-235b-a22b-2507-v1:0", name: "Qwen3 235B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "mistral.devstral-2-123b", bedrockId: "mistral.devstral-2-123b", name: "Devstral 2 123B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "mistral.mistral-large-3-675b-instruct", bedrockId: "mistral.mistral-large-3-675b-instruct", name: "Mistral Large 3 675B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "deepseek.v3-v1:0", bedrockId: "deepseek.v3-v1:0", name: "DeepSeek V3",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "moonshotai.kimi-k2.5", bedrockId: "moonshotai.kimi-k2.5", name: "Kimi K2.5",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "zai.glm-5", bedrockId: "zai.glm-5", name: "GLM 5",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "zai.glm-4.7", bedrockId: "zai.glm-4.7", name: "GLM 4.7",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "us.amazon.nova-2-lite-v1:0", bedrockId: "us.amazon.nova-2-lite-v1:0", name: "Amazon Nova 2 Lite",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "openai.gpt-oss-120b-1:0", bedrockId: "openai.gpt-oss-120b-1:0", name: "GPT OSS 120B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "openai.gpt-oss-20b-1:0", bedrockId: "openai.gpt-oss-20b-1:0", name: "GPT OSS 20B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "us.amazon.nova-pro-v1:0", bedrockId: "us.amazon.nova-pro-v1:0", name: "Amazon Nova Pro",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "moonshot.kimi-k2-thinking", bedrockId: "moonshot.kimi-k2-thinking", name: "Kimi K2 Thinking",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "minimax.minimax-m2.5", bedrockId: "minimax.minimax-m2.5", name: "MiniMax M2.5",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "us.moonshotai.kimi-k3", bedrockId: "us.moonshotai.kimi-k3", name: "Kimi K3",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "us.moonshotai.kimi-k3.1", bedrockId: "us.moonshotai.kimi-k3.1", name: "Kimi K3.1",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "us.amazon.ergo-1.0", bedrockId: "us.amazon.ergo-1.0", name: "Amazon Ergo 1.0",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" },
    environments: { beta: { offered: true }, production: { offered: true } } },
  { id: "us.openai.gpt-6.1-terra", bedrockId: "us.openai.gpt-6.1-terra", name: "GPT 6.1 Terra",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "held", source: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" },
    environments: { beta: { offered: false, hold: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" }, production: { offered: false, hold: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" } } },
  { id: "us.openai.gpt-6.2-sol", bedrockId: "us.openai.gpt-6.2-sol", name: "GPT 6.2 Sol",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "held", source: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" },
    environments: { beta: { offered: false, hold: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" }, production: { offered: false, hold: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" } } },
  { id: "us.openai.gpt-6-luna", bedrockId: "us.openai.gpt-6-luna", name: "GPT 6 Luna",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "held", source: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" },
    environments: { beta: { offered: false, hold: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" }, production: { offered: false, hold: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" } } },
  ],
};

/** The rules one model breaks on its own, in words: its statuses, its qualification run, and a hold reason where it is not offered. */
function modelProblems(model: ReleaseRegisterModel): string[] {
  const problems: string[] = [];
  if (!(RELEASE_PRICE_STATUSES as readonly string[]).includes(model.price.status)) problems.push(`${model.id}: price.status ${model.price.status} is not one of ${RELEASE_PRICE_STATUSES.join(", ")}`);
  if (!(RELEASE_QUALIFICATION_STATUSES as readonly string[]).includes(model.qualification.status)) problems.push(`${model.id}: qualification.status ${model.qualification.status} is not one of ${RELEASE_QUALIFICATION_STATUSES.join(", ")}`);
  if (model.qualification.status === "qualified" && (model.qualification.runId ?? "") === "") problems.push(`${model.id}: qualified needs the runId of the run that qualified it`);
  if (model.qualification.status === "held" && RELEASE_ENVIRONMENTS.some((env) => model.environments[env].offered)) problems.push(`${model.id}: held, yet offered`);
  for (const env of RELEASE_ENVIRONMENTS) {
    const row = model.environments[env];
    if (!row.offered && (row.hold ?? "").trim() === "") problems.push(`${model.id}: not offered on ${env} without a hold reason`);
    if (row.offered && row.hold !== undefined) problems.push(`${model.id}: offered on ${env} but carries a hold reason`);
  }
  return problems;
}

/** The rules one default (an environment and a step) breaks: the model must be in the register, offered there, and allowed to be a default. */
function defaultProblems(env: ReleaseRegisterEnv, step: ReleaseRegisterStep, id: string | undefined, byId: ReadonlyMap<string, ReleaseRegisterModel>): string[] {
  const model = id === undefined ? undefined : byId.get(id);
  if (model === undefined) return [`default ${env}/${step}: ${String(id)} is not in the register`];
  const problems: string[] = [];
  if (!model.environments[env].offered) problems.push(`default ${env}/${step}: ${model.id} is not offered on ${env}`);
  const refusal = defaultRefusal(model);
  if (refusal !== undefined) problems.push(`default ${env}/${step}: ${model.id} ${refusal}`);
  return problems;
}

/** Every way a register can break its own rules, in words; empty when it holds. */
export function releaseRegisterProblems(register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): string[] {
  const problems: string[] = [];
  const byId = new Map<string, ReleaseRegisterModel>();
  for (const model of register.models) {
    if (byId.has(model.id)) problems.push(`${model.id} is listed twice`);
    byId.set(model.id, model);
    problems.push(...modelProblems(model));
  }
  for (const env of RELEASE_ENVIRONMENTS) for (const step of RELEASE_STEPS) problems.push(...defaultProblems(env, step, register.defaults[env]?.[step], byId));
  return problems;
}

/** Why a model may not be a default, or undefined when it may: it must be qualified or provisional, with complete or flat prices. */
export function defaultRefusal(model: Pick<ReleaseRegisterModel, "price" | "qualification">): string | undefined {
  if (model.qualification.status !== "qualified" && model.qualification.status !== "provisional") return `is ${model.qualification.status}; a default must be qualified or provisional`;
  if (model.price.status === "unchecked") return "has unchecked prices; a default needs complete or flat";
  return undefined;
}

/** The held model names of an environment, in register order: the value of the gateway's disabled list, or undefined when nothing is held. */
export function releaseHeldModels(env: ReleaseRegisterEnv, register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): string | undefined {
  const held = register.models.filter((model) => !model.environments[env].offered).map((model) => model.id);
  return held.length === 0 ? undefined : held.join(",");
}

/** The model names an environment offers from the built-in lists, in register order. */
export function releaseOfferedModels(env: ReleaseRegisterEnv, register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): string[] {
  return register.models.filter((model) => model.environments[env].offered).map((model) => model.id);
}

/**
 * The install default model the hosted functions run with (ROVARA_CORE_AGENT_MODEL): what a release writes into the stack, from the register, for the step that runs most of a task (`build`).
 * Throws when the register's own rules are broken, so a release never writes a default the rules refuse.
 */
export function releaseInstallDefaultModel(env: ReleaseRegisterEnv, register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): string {
  const problems = releaseRegisterProblems(register);
  if (problems.length > 0) throw new Error(`the model register breaks its rules:\n- ${problems.join("\n- ")}`);
  return register.defaults[env].build;
}

/**
 * What the broker and the dispatcher do with the install default they were given. A model the register does not name is left alone (an install may run its own gateway and models). A model the register names that may not be
 * a default (unqualified, held, unchecked prices) is replaced by the register's default, which must be the same on every environment: a hand-set default cannot keep an unqualified model in place. Returns `undefined` when
 * nothing is set or nothing changes; throws when it must replace and the environments disagree (the install cannot tell which default is its own).
 */
export function installDefaultReplacement(current: string | undefined, register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): { readonly replaced: string; readonly by: string; readonly why: string } | undefined {
  const name = current?.trim() ?? "";
  if (name === "") return undefined;
  const model = register.models.find((entry) => entry.id === name || entry.bedrockId === name);
  const why = model === undefined ? undefined : defaultRefusal(model);
  if (model === undefined || why === undefined) return undefined;
  const wanted = new Set(RELEASE_ENVIRONMENTS.map((env) => register.defaults[env].build));
  if (wanted.size !== 1) throw new Error("the install default model is not allowed by the model register, and the register's environments name different defaults");
  return { replaced: name, by: [...wanted][0]!, why };
}
