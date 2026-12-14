// The model policy (plan sections 8.6 and 12, roadmap M5a; owner pick 4, 2026-12-11): the ONE small file that says which Rovara AI models are held back, which are the defaults, what each one's price and qualification notes are, and how each is rated.
// It is the same on beta and production: there is no per-environment row, so an environment cannot differ. The CANDIDATES (what exists, what can be called, what it costs) come from the live Bedrock catalog
// (packages/model-gateway/src/model-catalog-job.ts), which runs in every environment; this file only decides what is offered from them (a `hold` hides a model) and what is chosen by default.
// Every other list is derived from this file, never typed again: the gateway stack's built-in lists (infra/lib/model-gateway.ts), the gateway's own (packages/gateway-client/src/rovara-ai-models.ts, written by
// scripts/generate-model-policy.ts and held byte-equal by a test), the disabled list a release sends (scripts/model-gateway-release/context.ts), the flat-price list and both rating tables.
// Leaf module: no imports, so the release scripts (which load before the build) and the broker read the same file. The model id lint exempts it by name (scripts/settings-lints.ts MODEL_DATA_FILES): a model is one more row here, and no baseline entry.
//
// Rows are the models Rovara AI names before the first catalog run (the seeds, in list order); the catalog can offer more, each only after its price and probe, and a model in the catalog with no row here is offered with no policy at all.
//
// Rules (releaseRegisterProblems enforces them; tests/contract/release-data-model-register.test.ts holds the file to them):
//  - price.status is complete (every price row the model needs, long-context and cache included), flat (one rate across the context window, so the gateway prices it flat) or unchecked. A default needs complete or flat. An unchecked price never stops a call: the gateway charges the conservative price (model-gateway/price-doubt.ts).
//  - qualification.status is qualified (needs runId: the matrix run that passed the 8-cell subset), provisional (the owner's named stopgap until the subset runs), unqualified or held. A default needs qualified or provisional.
//  - A model with a `hold` is not offered, and the hold carries the reason. Held models are the only ones context.ts sends as the disabled list.
//  - defaults are per step and must name a model that is not held.
//  - the install default (ROVARA_CORE_AGENT_MODEL) is the build default; a release writes it, and the broker replaces a hand-set unqualified one (installDefaultReplacement).
//  - ratings are the stop-gap first guess per job (not measured); a stored rating the gateway sends always wins over a row here.

/** Opt-in recording analysis with an approved workspace source. Agent defaults and model availability are managed separately. */
export const RECORDING_ANSWERS_MODEL = "gpt-6.3-astra";

/** The variable Rovara's own release (beta or production) sets on the broker and the dispatcher: the one thing that says "this is a Rovara hosted environment". A self-hosted install of public Code never carries it. */
export const RELEASE_ENVIRONMENT_VARIABLE = "ROVARA_RELEASE_ENVIRONMENT";
/** The Rovara release environments. They share this policy; the names are only for telling a hosted function from a self-hosted install. */
export const RELEASE_ENVIRONMENTS = ["beta", "production"] as const;
export type ReleaseRegisterEnv = (typeof RELEASE_ENVIRONMENTS)[number];

/** The Rovara release environment the hosted function runs in (beta or production), or undefined on a self-hosted install, where the policy has no say. Any other value is read as none. */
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
  /** Why the model is not offered. Absent: it is offered. The same on every environment. */
  readonly hold?: string;
}

/** A model's stop-gap rating: `order` is its typed strength tier (0 strongest) and `jobs` the band it holds for each checking job. A "light" model may point things out but may not block. */
export type PolicyRatingBands = Readonly<Partial<Record<"plan_check" | "code_review" | "security_review" | "build" | "quick", "full" | "light" | "none">>>;
export interface PolicyRating { readonly order: number; readonly jobs: PolicyRatingBands }

export interface ReleaseModelRegister {
  readonly schema: 2;
  readonly version: string;
  /** The default model for each step, the same on every environment. */
  readonly defaults: Readonly<Record<ReleaseRegisterStep, string>>;
  readonly models: readonly ReleaseRegisterModel[];
  /** The day the stop-gap ratings were written, and the ratings by canonical model name (no region, maker prefix, date or `-v1:0`; dots become dashes). NOT MEASURED: a first guess from vendor pages and price tiers. */
  readonly ratingsAsOf: string;
  readonly ratings: Readonly<Record<string, PolicyRating>>;
}

const FULL: PolicyRatingBands = { plan_check: "full", code_review: "full", security_review: "full" };
const NOT_SECURITY: PolicyRatingBands = { plan_check: "full", code_review: "full", security_review: "light" };
const NOTES: PolicyRatingBands = { plan_check: "light", code_review: "light", security_review: "light" };

export const RELEASE_MODEL_REGISTER: ReleaseModelRegister = {
  schema: 2,
  version: "2026-12-11.1",
  defaults: { plan: "claude-sonnet-5-5", build: "claude-sonnet-5-5", security_review: "claude-sonnet-5-5", plan_check: "claude-haiku-5-5", code_review: "claude-haiku-5-5" },
  models: [
  { id: "claude-haiku-4-5", bedrockId: "us.anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "claude-haiku-4-5-20251001", bedrockId: "us.anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5 (dated name)",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "claude-haiku-5-5", bedrockId: "us.anthropic.claude-haiku-5-5", name: "Claude Haiku 5.5",
    price: { status: "complete", source: "AWS states a real long-context band (100k) for Claude Haiku 5.5 (flat-priced-models.ts)" },
    qualification: { status: "provisional", source: "Owner's provisional default (plan decision D3, 2026-12-10); the 8-cell subset has not been run" } },
  { id: "claude-sonnet-5-5", bedrockId: "us.anthropic.claude-sonnet-5-5", name: "Claude Sonnet 5.5",
    price: { status: "flat", source: "Priced flat across the whole context window (packages/model-gateway/src/flat-priced-models.ts, #2052; Anthropic pricing table checked 2026-12-10)" },
    qualification: { status: "provisional", source: "Owner's provisional default (plan decision D3, 2026-12-10); the 8-cell subset has not been run" } },
  { id: "claude-opus-5-5", bedrockId: "us.anthropic.claude-opus-5-5", name: "Claude Opus 5.5",
    price: { status: "flat", source: "Priced flat across the whole context window (packages/model-gateway/src/flat-priced-models.ts, #2052; Anthropic pricing table checked 2026-12-10)" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "claude-fable-5-2", bedrockId: "us.anthropic.claude-fable-5-2", name: "Claude Fable 5.2",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "held", source: "Held (owner, 2026-12-07): needs an account-wide data-retention opt-in that is not approved" },
    hold: "Held (owner, 2026-12-07): needs an account-wide data-retention opt-in that is not approved" },
  { id: "qwen.qwen3-coder-480b-a35b-v1:0", bedrockId: "qwen.qwen3-coder-480b-a35b-v1:0", name: "Qwen3 Coder 480B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "qwen.qwen3-coder-30b-a3b-v1:0", bedrockId: "qwen.qwen3-coder-30b-a3b-v1:0", name: "Qwen3 Coder 30B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "qwen.qwen3-235b-a22b-2507-v1:0", bedrockId: "qwen.qwen3-235b-a22b-2507-v1:0", name: "Qwen3 235B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "mistral.devstral-2-123b", bedrockId: "mistral.devstral-2-123b", name: "Devstral 2 123B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "mistral.mistral-large-3-675b-instruct", bedrockId: "mistral.mistral-large-3-675b-instruct", name: "Mistral Large 3 675B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "deepseek.v3-v1:0", bedrockId: "deepseek.v3-v1:0", name: "DeepSeek V3",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "moonshotai.kimi-k2.5", bedrockId: "moonshotai.kimi-k2.5", name: "Kimi K2.5",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "zai.glm-5", bedrockId: "zai.glm-5", name: "GLM 5",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "zai.glm-4.7", bedrockId: "zai.glm-4.7", name: "GLM 4.7",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "us.amazon.nova-2-lite-v1:0", bedrockId: "us.amazon.nova-2-lite-v1:0", name: "Amazon Nova 2 Lite",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "openai.gpt-oss-120b-1:0", bedrockId: "openai.gpt-oss-120b-1:0", name: "GPT OSS 120B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "openai.gpt-oss-20b-1:0", bedrockId: "openai.gpt-oss-20b-1:0", name: "GPT OSS 20B",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "us.amazon.nova-pro-v1:0", bedrockId: "us.amazon.nova-pro-v1:0", name: "Amazon Nova Pro",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "moonshot.kimi-k2-thinking", bedrockId: "moonshot.kimi-k2-thinking", name: "Kimi K2 Thinking",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "minimax.minimax-m2.5", bedrockId: "minimax.minimax-m2.5", name: "MiniMax M2.5",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "us.moonshotai.kimi-k3", bedrockId: "us.moonshotai.kimi-k3", name: "Kimi K3",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "us.moonshotai.kimi-k3.1", bedrockId: "us.moonshotai.kimi-k3.1", name: "Kimi K3.1",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "us.amazon.ergo-1.0", bedrockId: "us.amazon.ergo-1.0", name: "Amazon Ergo 1.0",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "unqualified", source: "No qualification run yet (plan section 8.6)" } },
  { id: "us.openai.gpt-6.1-terra", bedrockId: "us.openai.gpt-6.1-terra", name: "GPT 6.1 Terra",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "held", source: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" },
    hold: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" },
  { id: "us.openai.gpt-6.2-sol", bedrockId: "us.openai.gpt-6.2-sol", name: "GPT 6.2 Sol",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "held", source: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" },
    hold: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" },
  { id: "us.openai.gpt-6-luna", bedrockId: "us.openai.gpt-6-luna", name: "GPT 6 Luna",
    price: { status: "unchecked", source: "Not audited when the register was seeded (2026-12-10): long-context and cache rows unknown" },
    qualification: { status: "held", source: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" },
    hold: "Held: AWS refuses these on Converse tool calls today; offered only after a passing two-turn Converse tool call (scripts/model-gateway-release/context.ts, DEC 243)" },
  ],
  ratingsAsOf: "2026-12-06",
  ratings: {
  "claude-fable-5-2": { order: 0, jobs: FULL },
  "claude-fable-5-1": { order: 0, jobs: FULL },
  "claude-fable-5": { order: 0, jobs: FULL },
  "claude-opus-5-5": { order: 0, jobs: FULL },
  "claude-opus-5": { order: 0, jobs: FULL },
  "claude-opus-4-8": { order: 0, jobs: FULL },
  "claude-opus-4-7": { order: 0, jobs: FULL },
  "claude-opus-4-6": { order: 0, jobs: FULL },
  "claude-sonnet-5-5": { order: 1, jobs: FULL },
  "claude-sonnet-5": { order: 1, jobs: FULL },
  "claude-sonnet-4-6": { order: 1, jobs: NOT_SECURITY },
  "claude-haiku-5-5": { order: 2, jobs: NOTES },
  "claude-haiku-4-5": { order: 2, jobs: NOTES },
  "gpt-6-2-astra": { order: 0, jobs: FULL },
  "gpt-6-2-sol": { order: 0, jobs: FULL },
  "gpt-6-1-sol": { order: 0, jobs: FULL },
  "gpt-6-astra": { order: 0, jobs: FULL },
  "gpt-6-sol": { order: 0, jobs: FULL },
  "gpt-5-6-sol": { order: 0, jobs: FULL },
  "gpt-5-6-terra": { order: 1, jobs: NOT_SECURITY },
  "gpt-5-5": { order: 0, jobs: FULL },
  "gpt-5-4": { order: 0, jobs: FULL },
  "gpt-5": { order: 0, jobs: FULL },
  "gpt-5-pro": { order: 0, jobs: FULL },
  "gpt-5-1": { order: 0, jobs: FULL },
  "gpt-5-2": { order: 0, jobs: FULL },
  "gpt-6-1-terra": { order: 2, jobs: NOTES },
  "gpt-6-luna": { order: 2, jobs: NOTES },
  "glm-5": { order: 2, jobs: NOTES },
  "glm-4-7": { order: 2, jobs: NOTES },
  "kimi-k3": { order: 2, jobs: NOTES },
  "kimi-k3-1": { order: 2, jobs: NOTES },
  },
};

/** The rules one model breaks on its own, in words: its statuses, its qualification run, and a hold reason where it is held. */
function modelProblems(model: ReleaseRegisterModel): string[] {
  const problems: string[] = [];
  if (!(RELEASE_PRICE_STATUSES as readonly string[]).includes(model.price.status)) problems.push(`${model.id}: price.status ${model.price.status} is not one of ${RELEASE_PRICE_STATUSES.join(", ")}`);
  if (!(RELEASE_QUALIFICATION_STATUSES as readonly string[]).includes(model.qualification.status)) problems.push(`${model.id}: qualification.status ${model.qualification.status} is not one of ${RELEASE_QUALIFICATION_STATUSES.join(", ")}`);
  if (model.qualification.status === "qualified" && (model.qualification.runId ?? "") === "") problems.push(`${model.id}: qualified needs the runId of the run that qualified it`);
  if (model.qualification.status === "held" && model.hold === undefined) problems.push(`${model.id}: held, yet offered`);
  if (model.hold !== undefined && model.hold.trim() === "") problems.push(`${model.id}: not offered without a hold reason`);
  return problems;
}

/** The rules one default (a step) breaks: the model must be in the policy, not held, and allowed to be a default. */
function defaultProblems(step: ReleaseRegisterStep, id: string | undefined, byId: ReadonlyMap<string, ReleaseRegisterModel>): string[] {
  const model = id === undefined ? undefined : byId.get(id);
  if (model === undefined) return [`default ${step}: ${String(id)} is not in the register`];
  const problems: string[] = [];
  if (model.hold !== undefined) problems.push(`default ${step}: ${model.id} is not offered`);
  const refusal = defaultRefusal(model);
  if (refusal !== undefined) problems.push(`default ${step}: ${model.id} ${refusal}`);
  return problems;
}

/** Every way a policy can break its own rules, in words; empty when it holds. */
export function releaseRegisterProblems(register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): string[] {
  const problems: string[] = [];
  const byId = new Map<string, ReleaseRegisterModel>();
  for (const model of register.models) {
    if (byId.has(model.id)) problems.push(`${model.id} is listed twice`);
    byId.set(model.id, model);
    problems.push(...modelProblems(model));
  }
  for (const step of RELEASE_STEPS) problems.push(...defaultProblems(step, register.defaults[step], byId));
  return problems;
}

/** Why a model may not be a default, or undefined when it may: it must be qualified or provisional, with complete or flat prices. */
export function defaultRefusal(model: Pick<ReleaseRegisterModel, "price" | "qualification">): string | undefined {
  if (model.qualification.status !== "qualified" && model.qualification.status !== "provisional") return `is ${model.qualification.status}; a default must be qualified or provisional`;
  if (model.price.status === "unchecked") return "has unchecked prices; a default needs complete or flat";
  return undefined;
}

/** The held model names, in policy order: the value of the gateway's disabled list, or undefined when nothing is held. */
export function releaseHeldModels(register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): string | undefined {
  const held = register.models.filter((model) => model.hold !== undefined).map((model) => model.id);
  return held.length === 0 ? undefined : held.join(",");
}

/** The model names the policy offers from the built-in lists, in policy order. */
export function releaseOfferedModels(register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): string[] {
  return register.models.filter((model) => model.hold === undefined).map((model) => model.id);
}

/** A Bedrock Claude system profile id (`us.anthropic.claude-sonnet-5-5`): the gateway calls these through InvokeModel; every other id goes through Converse. */
const CLAUDE_PROFILE = /^[a-z]{2}(?:-gov)?\.anthropic\.claude-/u;
const pairOf = (model: Pick<ReleaseRegisterModel, "id" | "bedrockId">): string => `${model.id}=${model.bedrockId}`;

/**
 * The built-in allow-lists the gateway stack and the gateway process start from, derived from the policy rows in order: `claude` is `<name>=<profile id>` for each Claude profile, `converse` the same for every other model.
 * (A held model stays in them: the disabled list, not the seed list, holds it back, so turning a model on is one change to its row.)
 */
export function releaseSeedLists(register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): { claude: string; converse: string } {
  return {
    claude: register.models.filter((model) => CLAUDE_PROFILE.test(model.bedrockId)).map(pairOf).join(","),
    converse: register.models.filter((model) => !CLAUDE_PROFILE.test(model.bedrockId)).map(pairOf).join(","),
  };
}

/** The models priced at one rate across the whole context window (price.status flat): what the gateway's price tiers read. */
export function releaseFlatPricedModels(register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): string[] {
  return register.models.filter((model) => model.price.status === "flat").map((model) => model.id);
}

/**
 * The install default model the hosted functions run with (ROVARA_CORE_AGENT_MODEL): what a release writes into the stack, for the step that runs most of a task (`build`).
 * Throws when the policy's own rules are broken, so a release never writes a default the rules refuse.
 */
export function releaseInstallDefaultModel(register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): string {
  const problems = releaseRegisterProblems(register);
  if (problems.length > 0) throw new Error(`the model register breaks its rules:\n- ${problems.join("\n- ")}`);
  return register.defaults.build;
}

/**
 * What the broker and the dispatcher do with the install default they were given. A model the policy does not name is left alone (an install may run its own gateway and models). A model the policy names that may not be
 * a default (unqualified, held, unchecked prices) is replaced by the policy's default: a hand-set default cannot keep an unqualified model in place. Returns `undefined` when nothing is set or nothing changes.
 */
export function installDefaultReplacement(current: string | undefined, register: ReleaseModelRegister = RELEASE_MODEL_REGISTER): { readonly replaced: string; readonly by: string; readonly why: string } | undefined {
  const name = current?.trim() ?? "";
  if (name === "") return undefined;
  const model = register.models.find((entry) => entry.id === name || entry.bedrockId === name);
  const why = model === undefined ? undefined : defaultRefusal(model);
  if (model === undefined || why === undefined) return undefined;
  return { replaced: name, by: register.defaults.build, why };
}
