// The model setup of a company (model system, section 7A of the 2026-12-07 fix design): the company owns TWO models and a PATTERN, not seven pins.
//
//   - Two slots: Strong and Fast. Rovara PROPOSES them from facts only (the provider's own list price and whether the model is current), the company confirms or changes them. One provider is enough.
//   - Three patterns, each a fixed map of steps to slots: Balanced (the default offered to a new company), Lowest cost, Highest assurance. A fourth way, Customize, is the per-step table: a pin per step, as before.
//   - Steps point at a SLOT, not a model id: when a model retires the company changes one slot (or accepts the proposed replacement) and every step follows. Nothing is swapped silently.
//   - Rovara starts a step on the setup's model and moves THAT ONE step to Strong only on an objective trigger (`stepUpFor`): the checks still fail after a fix round, a step could not write its answer in the
//     required format, or the change is High risk. A low budget never moves a model (it stops a task and asks).
//
// Pure: no model id, rating or price table lives here. Every model in a setup is one a person set; every proposal is computed from the offered list the caller hands in.
import { z } from "zod";
import { ModelIdentifierSchema } from "./models.js";
import { canonicalModelName, modelCompany, modelHasPromptCache, type ModelIdentifier } from "./models-node.js";
import { STAGE_IDS, type StageId } from "./stage-model-shared.js";

/** The slots of a setup. */
export const SETUP_SLOTS = ["strong", "fast"] as const;
export const SetupSlotSchema = z.enum(SETUP_SLOTS);
export type SetupSlot = z.infer<typeof SetupSlotSchema>;
export const SLOT_WORDS: Readonly<Record<SetupSlot, string>> = { strong: "Strong", fast: "Fast" };

/** The patterns that map every step to a slot. */
export const SETUP_PATTERNS = ["balanced", "lowest_cost", "highest_assurance"] as const;
export const SetupPatternSchema = z.enum(SETUP_PATTERNS);
export type SetupPattern = z.infer<typeof SetupPatternSchema>;
/** What a company can choose: a pattern, or Customize (the per-step table of pins). */
export const SETUP_KINDS = [...SETUP_PATTERNS, "customize"] as const;
export const SetupKindSchema = z.enum(SETUP_KINDS);
export type SetupKind = z.infer<typeof SetupKindSchema>;
export const SETUP_KIND_WORDS: Readonly<Record<SetupKind, string>> = { balanced: "Balanced", lowest_cost: "Lowest cost", highest_assurance: "Highest assurance", customize: "Customize" };
export const SETUP_KIND_FOR: Readonly<Record<SetupKind, string>> = {
  balanced: "Low cost, strong checks: a cheaper model builds and a stronger one checks.",
  lowest_cost: "Many small tasks: every step on the Fast model, the security review on Strong only for a High risk change.",
  highest_assurance: "Sensitive code: every step on the Strong model, checks in separate sessions.",
  customize: "Choose the model of every step yourself.",
};

const Person = z.string().min(1).max(200);
const Instant = z.string().datetime();

/** The two models of a setup. */
export const SetupSlotsSchema = z.object({ strong: ModelIdentifierSchema, fast: ModelIdentifierSchema }).strict();
export type SetupSlots = z.infer<typeof SetupSlotsSchema>;
/** A slot that stands in for a model that retired, said when a person accepted the proposed replacement: the model it replaced. */
export const SetupReplacedSchema = z.object({ strong: ModelIdentifierSchema.optional(), fast: ModelIdentifierSchema.optional() }).strict();
export type SetupReplaced = z.infer<typeof SetupReplacedSchema>;

/**
 * What a company's record holds of its setup. `slots` are required for a pattern and optional for Customize (a Customize setup with slots can still step up; without them it never does).
 * `stepUp`: false turns Rovara's own step-up off for this company.
 */
export const ModelSetupSchema = z.object({
  pattern: SetupKindSchema,
  slots: SetupSlotsSchema.optional(),
  stepUp: z.boolean(),
  replaced: SetupReplacedSchema.optional(),
  by: Person, at: Instant,
}).strict().superRefine((setup, context) => {
  if (setup.pattern !== "customize" && setup.slots === undefined) context.addIssue({ code: "custom", path: ["slots"], message: "a pattern needs its two models" });
});
export type ModelSetup = z.infer<typeof ModelSetupSchema>;

/** What a Save sends: the same, without who and when (the server writes them). `stepUp` absent: on. */
export const ModelSetupInputSchema = z.object({
  pattern: SetupKindSchema,
  slots: SetupSlotsSchema.optional(),
  stepUp: z.boolean().optional(),
  replaced: SetupReplacedSchema.optional(),
}).strict().superRefine((setup, context) => {
  if (setup.pattern !== "customize" && setup.slots === undefined) context.addIssue({ code: "custom", path: ["slots"], message: "a pattern needs its two models" });
});
export type ModelSetupInput = z.infer<typeof ModelSetupInputSchema>;

// ---- The patterns ----

/** Each pattern's map of steps to slots. The pull request is written by the builder, so it follows the build. Security review in Lowest cost is Strong only on a High risk change (`patternSlot`). */
export const PATTERN_STEPS: Readonly<Record<SetupPattern, Readonly<Record<StageId, SetupSlot>>>> = {
  balanced: { understand: "strong", plan: "strong", plan_check: "strong", build: "fast", code_review: "strong", security_review: "strong", pull_request: "fast" },
  lowest_cost: { understand: "fast", plan: "fast", plan_check: "fast", build: "fast", code_review: "fast", security_review: "fast", pull_request: "fast" },
  highest_assurance: { understand: "strong", plan: "strong", plan_check: "strong", build: "strong", code_review: "strong", security_review: "strong", pull_request: "strong" },
};

/** The slot a pattern gives a step. Lowest cost gives the security review the Strong slot when the change is High risk. */
export function patternSlot(pattern: SetupPattern, stage: StageId, change: { highRisk?: boolean | undefined } = {}): SetupSlot {
  if (pattern === "lowest_cost" && stage === "security_review" && change.highRisk === true) return "strong";
  return PATTERN_STEPS[pattern][stage];
}

/** The model of every step under a pattern and two slots (the steps' models a price is worked out from). */
export function patternStageModels(pattern: SetupPattern, slots: SetupSlots, change: { highRisk?: boolean | undefined } = {}): Record<StageId, ModelIdentifier> {
  return Object.fromEntries(STAGE_IDS.map((stage) => [stage, slots[patternSlot(pattern, stage, change)]])) as Record<StageId, ModelIdentifier>;
}

/** The reviews are checked in a separate session under Highest assurance (the words beside the pattern; reviews always open their own session). */
export const SEPARATE_SESSION_STEPS: Readonly<Record<SetupPattern, readonly StageId[]>> = { balanced: [], lowest_cost: [], highest_assurance: ["plan_check", "code_review", "security_review"] };

// ---- Proposing the two models, from facts ----

/**
 * What the offered list says of one model, as far as a proposal reads it. Only the price is needed; every other fact is optional and read only when it is there (the per-company discovery fills them in). A fact that is
 * absent never drops a model; a fact that says "no" does.
 */
export interface SlotCandidate {
  model: ModelIdentifier;
  /** The list price in US dollars per million tokens (cached input and cache write: when a model has none, its input price stands for them). */
  priceUsdPerMillion?: { input: number; output: number; cacheRead?: number | undefined; cacheWrite?: number | undefined } | undefined;
  /** The provider will stop serving it on this day (YYYY-MM-DD), and the replacement it named. Absent: no date is known. */
  retiring?: { on: string; replacement?: string | undefined } | undefined;
  /** Already shut down. */
  retired?: true | undefined;
  /** The longest prompt the model takes, in tokens. */
  contextTokens?: number | undefined;
  /** Rovara's own tool-call probe against this company's source: "ok" or "failed". Absent: not probed. */
  probe?: "ok" | "failed" | undefined;
  /** What Rovara measured of the model's structured output: a strict schema, a tool call, or none. */
  structured?: "strict" | "tool" | "none" | undefined;
  /** The maker, when the list says it; else the model's own maker (or its provider). */
  maker?: string | undefined;
  /** An open-weight or custom-endpoint model, which has no ladder of its own and is placed by the probe alone. */
  open?: true | undefined;
  /** The day the model launched (YYYY-MM-DD), and how many of this install's tasks have run on it. */
  launchedOn?: string | undefined;
  tasksRun?: number | undefined;
  /** Measured extra rounds per call on this install (plan rewrites, format failures, fix rounds), over its last 20 tasks. Absent: 0 (the figure stays the list price). */
  extraRounds?: number | undefined;
  /** The order the company connected its sources in (0 first), for choosing between makers. */
  connectedRank?: number | undefined;
}

const sameModel = (a: ModelIdentifier, b: ModelIdentifier): boolean => canonicalModelName(a) === canonicalModelName(b);
const nameKey = (candidate: SlotCandidate): string => canonicalModelName(candidate.model);

/** One Rovara call's tokens (the mix the estimate prices at): fresh input, output, cached input and cache write. */
export const PROPOSAL_CALL_MIX = { input: 4_000, output: 1_200, cacheRead: 40_000, cacheWrite: 4_000 } as const;
/** A model that shuts down within this many days is not proposed. */
export const PROPOSAL_RETIRE_DAYS = 60;
/** Shortest prompt a proposed model takes. */
export const PROPOSAL_MIN_CONTEXT = 200_000;
/**
 * The three lines of the rule, in whole percents (prices are compared as whole micro-dollars, so a model at exactly half of Strong is at the line, never a rounding error over it): Strong is the dearest model at or
 * under 60% of the maker's top price; Fast is the dearest at or under 50% of Strong; Cheaper (the one-click swap) is the cheapest at or under 10% of Strong.
 */
export const STRONG_PERCENT = 60;
export const FAST_PERCENT = 50;
export const CHEAPER_PERCENT = 10;
/** "New here": launched under this many days ago, or run on fewer than this many tasks. */
export const NEW_HERE_DAYS = 30;
export const NEW_HERE_TASKS = 20;

/** A model's price for one Rovara call, in US dollars (a model with no cached-input or cache-write price pays its input price on those tokens; so does one with no prompt cache, when `model` is named). */
export function callPriceOf(price: NonNullable<SlotCandidate["priceUsdPerMillion"]>, model?: ModelIdentifier): number {
  return callMicrosOf(price, model) / 1_000_000;
}

/**
 * The same price in whole micro-dollars: tokens times dollars per million tokens IS micro-dollars, so the sum needs no division. The rule compares these integers, never floats (60% and 50% of a price are then exact).
 */
export function callMicrosOf(price: NonNullable<SlotCandidate["priceUsdPerMillion"]>, model?: ModelIdentifier): number {
  const mix = PROPOSAL_CALL_MIX;
  // The one per-model cache rule: a model with no prompt cache pays the full input price on the tokens a cached model reads or writes; a model not named keeps the listed cache prices.
  const cached = model === undefined || modelHasPromptCache(model);
  return Math.round(mix.input * price.input + mix.output * price.output + mix.cacheRead * (cached ? price.cacheRead ?? price.input : price.input) + mix.cacheWrite * (cached ? price.cacheWrite ?? price.input : price.input));
}

/** `price` is at or under `percent` of `of`, both in whole micro-dollars (integers only: no float boundary). */
const atOrUnder = (price: number, of: number, percent: number): boolean => price * 100 <= of * percent;

const CLOSED_COMPANIES: ReadonlySet<string> = new Set(["anthropic", "openai", "google"]);
/** Makers named by the list's own `maker` word that keep their weights closed (the list says it where the model's id cannot). */
const CLOSED_MAKER_WORDS: ReadonlySet<string> = new Set(["anthropic", "openai", "google", "xai"]);
/** The open-weight family of a closed maker (OpenAI's gpt-oss, which Bedrock lists under the vendor `openai`): the one place a maker's name does not say whether its weights are open. */
const OPEN_FAMILY_OF_CLOSED_MAKER = /(?:^|[./])gpt-oss(?:[-.]|$)/iu;

/**
 * Whether a model is open-weight or from an own endpoint, which has no maker ladder and is placed by the probe alone (section 2.6): any model that is not a closed maker's own. Read from the maker (the model's id names it, over Anthropic's
 * and OpenAI's own keys, Bedrock or OpenRouter; else the list's `maker` word), never from a list of open model names. A model whose maker Rovara cannot tell is open: it stays out of a proposal until the probe has cleared it.
 */
export function isOpenWeightModel(model: ModelIdentifier, maker?: string): boolean {
  const company = modelCompany(model);
  if (CLOSED_COMPANIES.has(company)) return OPEN_FAMILY_OF_CLOSED_MAKER.test(model.modelId);
  return !(company === "other" && maker !== undefined && CLOSED_MAKER_WORDS.has(maker.toLowerCase()));
}

/** Facts only: priced, not shut down, not shutting down within 60 days, a long enough prompt, and no failed probe or "none" for structured output. A fact that is not known never drops a model. */
export function isProposable(candidate: SlotCandidate, nowMs: number): boolean {
  if (candidate.priceUsdPerMillion === undefined || candidate.retired === true) return false;
  if (candidate.retiring !== undefined) {
    const left = (dayStart(candidate.retiring.on) - nowMs) / DAY_MS;
    if (!Number.isFinite(left) || left <= PROPOSAL_RETIRE_DAYS) return false;
  }
  if (candidate.contextTokens !== undefined && candidate.contextTokens < PROPOSAL_MIN_CONTEXT) return false;
  if (candidate.probe === "failed" || candidate.structured === "none") return false;
  return true;
}

/** `list` and `real` are whole micro-dollars per call. */
interface Priced { candidate: SlotCandidate; list: number; real: number; maker: string }
const makerOf = (candidate: SlotCandidate): string => {
  if (candidate.maker !== undefined) return candidate.maker;
  const company = modelCompany(candidate.model);
  return company === "other" ? `provider:${candidate.model.provider.toLowerCase()}` : company;
};
const byDearest = (a: Priced, b: Priced): number => (b.list - a.list) || nameKey(a.candidate).localeCompare(nameKey(b.candidate));
const byCheapest = (a: Priced, b: Priced): number => (a.real - b.real) || nameKey(a.candidate).localeCompare(nameKey(b.candidate));
/** The model launched under 30 days ago, or run on fewer than 20 of this install's tasks: it is offered as an option and not made the default. An unknown task count is none. */
export function isNewHere(candidate: SlotCandidate, nowMs: number): boolean {
  const young = candidate.launchedOn !== undefined && (nowMs - dayStart(candidate.launchedOn)) / DAY_MS < NEW_HERE_DAYS;
  return young || (candidate.tasksRun ?? 0) < NEW_HERE_TASKS;
}

export interface SlotProposalResult {
  slots: SetupSlots;
  /** Both slots are one model. */
  oneModel: boolean;
  /** Strong comes from a different maker than Fast (shown as a recommendation that one click undoes with `sameMaker`). */
  differentMakers: boolean;
  /** The same-maker pair, when `differentMakers` is true. */
  sameMaker?: SetupSlots | undefined;
  /** The one-click swaps: the maker's top model as Strong, and its cheapest (at or under 10% of Strong) as Fast. Never the default. */
  stepUp?: ModelIdentifier | undefined;
  cheaper?: ModelIdentifier | undefined;
  /** Strong is an open-weight or own-endpoint model because no closed-maker model is reachable. */
  onlyKind: boolean;
  /** Open models that passed the probe but are "New here": offered as options, not the default. */
  newHere: ModelIdentifier[];
}

/**
 * The two models Rovara proposes from the list it is handed, on facts alone (owner decision, 2026-12-07; MODEL-COMBOS-1207 section 2). Each model gets one price for Rovara's own call mix; inside one maker, Strong is the dearest model at or
 * under 60% of the maker's top price and Fast the dearest at or under 50% of Strong; with several makers Fast is the cheapest Fast and Strong a different maker's Strong; an open-weight or own-endpoint model is Fast only after a clean
 * probe (and not while it is New here) and Strong only when no closed-maker model is reachable. No ratings. No price, no proposal: undefined. A model the company did not choose is never in the list, so never proposed.
 *
 * `reference` (owner decision, 2026-12-07): every model each maker sells, priced, whether or not this company can reach it. The 60% and 50% lines are measured on the maker's FULL list (the reachable models and the
 * reference ones together), and Strong and Fast are picked from it; a model picked that the company cannot reach is replaced by the nearest reachable model of that maker at or below it in price. So a company that
 * cannot reach Fable still gets Opus + Sonnet, the same as every company on Anthropic. A reference model is never proposed itself, and a maker with no reachable model is never proposed at all.
 */
export function proposeSlots(candidates: readonly SlotCandidate[], options: { nowMs?: number; reference?: readonly SlotCandidate[] } = {}): SlotProposalResult | undefined {
  const nowMs = options.nowMs ?? Date.now();
  const all = pricedCandidates(candidates, nowMs);
  const open = all.filter((entry) => entry.candidate.open === true);
  const picks = ladderPicks(all.filter((entry) => entry.candidate.open !== true), referenceLadder(options.reference ?? []));
  const newHere = open.filter((entry) => isCleanProbe(entry) && isNewHere(entry.candidate, nowMs)).map((entry) => entry.candidate.model);
  if (picks.length === 0) return onlyKindProposal(open, newHere);
  const settled = settleMakers(picks, open.filter((entry) => isCleanProbe(entry) && !isNewHere(entry.candidate, nowMs)));
  const { chosen, strong, fast, own } = settled;
  const differentMakers = chosen.maker !== settled.fastMaker;
  const sameMaker = differentMakers && own !== undefined ? { strong: own.strong.candidate.model, fast: own.fast.candidate.model } : undefined;
  const stepUp = chosen.top === strong ? undefined : chosen.top.candidate.model;
  return {
    slots: { strong: strong.candidate.model, fast: fast.candidate.model }, oneModel: sameModel(strong.candidate.model, fast.candidate.model),
    differentMakers, ...(sameMaker === undefined ? {} : { sameMaker }), ...(stepUp === undefined ? {} : { stepUp }),
    ...(chosen.cheaper === undefined || chosen.cheaper === fast ? {} : { cheaper: chosen.cheaper.candidate.model }), onlyKind: false, newHere,
  };
}

/** The maker's other models as the full-list lines read them: priced only (no other fact), each with its one price. */
function referenceLadder(reference: readonly SlotCandidate[]): Priced[] {
  const priced: Priced[] = [];
  for (const candidate of reference) {
    if (candidate.priceUsdPerMillion === undefined || candidate.retired === true || candidate.open === true) continue;
    const list = callMicrosOf(candidate.priceUsdPerMillion, candidate.model);
    priced.push({ candidate, list, real: list, maker: makerOf(candidate) });
  }
  return priced;
}

/** Each proposable model with its one price (a model reachable twice keeps the cheaper). */
function pricedCandidates(candidates: readonly SlotCandidate[], nowMs: number): Priced[] {
  const priced = new Map<string, Priced>();
  for (const candidate of candidates) {
    if (!isProposable(candidate, nowMs)) continue;
    const list = callMicrosOf(candidate.priceUsdPerMillion!, candidate.model);
    const entry: Priced = { candidate, list, real: Math.round(list * (1 + Math.max(0, candidate.extraRounds ?? 0))), maker: makerOf(candidate) };
    const seen = priced.get(nameKey(candidate));
    if (seen === undefined || entry.list < seen.list) priced.set(nameKey(candidate), entry);
  }
  return [...priced.values()];
}

/**
 * Strong is the dearest model at or under 60% of the maker's top price, unless that leaves no room under it: a Fast model has to sit at or under 50% of Strong, and a Strong with nothing under it would be the maker's floor
 * model, not its general one. Then the top model is Strong. This is the doc's prose ("if none exists, the top two are close, Strong = top"), which its Google row needs: Carbon (top), Neon at 75% of it, Hydrogen at 37.5%. Hydrogen
 * is under the 60% line but has nothing at half of it, so Strong stays Carbon and Fast is Hydrogen. Anthropic gives Opus + Sonnet (Sonnet at exactly 50% of Opus), and without Fable Sonnet + Haiku.
 */
function strongOf(ladder: readonly Priced[], top: Priced): Priced {
  const found = ladder.find((entry) => atOrUnder(entry.list, top.list, STRONG_PERCENT));
  const leavesRoom = found !== undefined && ladder.some((entry) => entry !== found && atOrUnder(entry.list, found.list, FAST_PERCENT));
  return found !== undefined && leavesRoom ? found : top;
}

interface MakerPick { maker: string; top: Priced; strong: Priced; fast: Priced; cheaper?: Priced; rank: number }

/**
 * One maker's picks. The lines are measured on the maker's full list (the reachable models and the reference ones; a model whose measured cost is higher than the next model up is left out): Strong is the dearest model at or
 * under 60% of the top, Fast the dearest at or under 50% of Strong, Cheaper the cheapest reachable model at or under 10% of Strong. A pick the company cannot reach becomes the nearest reachable model at or below its price.
 */
function ladderPicks(closed: readonly Priced[], reference: readonly Priced[]): MakerPick[] {
  const ladders = new Map<string, Priced[]>();
  for (const entry of closed) ladders.set(entry.maker, [...(ladders.get(entry.maker) ?? []), entry]);
  const picks: MakerPick[] = [];
  for (const [maker, list] of ladders) {
    const reachable = ladderOf(list);
    // The maker's full list: what the company can reach, plus every other model the maker sells (a reachable model stands in for its own reference row).
    const named = new Set(list.map((entry) => nameKey(entry.candidate)));
    const full = ladderOf([...list, ...reference.filter((entry) => entry.maker === maker && !named.has(nameKey(entry.candidate)))]);
    const fullTop = full[0]!;
    const fullStrong = strongOf(full, fullTop);
    const fullFast = full.find((entry) => atOrUnder(entry.list, fullStrong.list, FAST_PERCENT)) ?? fullStrong;
    const reach = (model: Priced): Priced => nearestReachable(reachable, model, named);
    const fastReach = reach(fullFast), top = reach(fullTop);
    // Strong never lands in the Fast band (owner rule: Haiku is never the default Strong): a stand-in at or under 50% of the full-list Strong gives way to the nearest reachable model above.
    const standIn = reach(fullStrong);
    const inFastBand = !named.has(nameKey(fullStrong.candidate)) && atOrUnder(standIn.list, fullStrong.list, FAST_PERCENT);
    const above = inFastBand ? [...reachable].reverse().find((entry) => entry.list > fullStrong.list) : undefined;
    const strong = above ?? standIn;
    const fast = inFastBand && above === undefined ? standIn : fastReach;
    const cheaper = [...reachable].sort(byCheapest).find((entry) => atOrUnder(entry.list, fullStrong.list, CHEAPER_PERCENT));
    picks.push({ maker, top, strong, fast, ...(cheaper === undefined ? {} : { cheaper }), rank: Math.min(...list.map((entry) => entry.candidate.connectedRank ?? Number.MAX_SAFE_INTEGER)) });
  }
  return picks;
}

/** One maker's models dearest first, leaving out a model whose measured cost is higher than the next model up (it costs more than the dearer one). */
function ladderOf(list: readonly Priced[]): Priced[] {
  const sorted = [...list].sort(byDearest);
  return sorted.filter((entry, at) => at === 0 || entry.real <= sorted[at - 1]!.real);
}

/** The model itself when the company can reach it, else the dearest reachable model of the maker at or below its price (none that cheap: the cheapest reachable one). Strong then looks above when this lands in the Fast band. */
function nearestReachable(reachable: readonly Priced[], model: Priced, reachableNames: ReadonlySet<string>): Priced {
  if (reachableNames.has(nameKey(model.candidate))) return reachable.find((entry) => nameKey(entry.candidate) === nameKey(model.candidate)) ?? model;
  return reachable.find((entry) => entry.list <= model.list) ?? reachable[reachable.length - 1]!;
}

/** A model Rovara may use without a ladder of its own: it passed the probe with structured output "strict" or "tool". */
const isCleanProbe = (entry: Priced): boolean => entry.candidate.probe === "ok" && (entry.candidate.structured === "strict" || entry.candidate.structured === "tool");

/** No closed-maker model is reachable: the only kind of model offered stands in, by the same price bands, and only when it passed the probe. */
function onlyKindProposal(open: readonly Priced[], newHere: ModelIdentifier[]): SlotProposalResult | undefined {
  const usable = open.filter(isCleanProbe).sort(byDearest);
  const strong = usable[0];
  if (strong === undefined) return undefined;
  const fast = usable.find((entry) => entry !== strong && atOrUnder(entry.list, strong.list, FAST_PERCENT)) ?? strong;
  return { slots: { strong: strong.candidate.model, fast: fast.candidate.model }, oneModel: fast === strong, differentMakers: false, onlyKind: true, newHere };
}

/** With several makers (or an open Fast): Fast is the cheapest Fast, Strong a different maker's Strong (the one connected first), else the Fast maker's own. */
function settleMakers(picks: readonly MakerPick[], openFast: readonly Priced[]): { chosen: MakerPick; strong: Priced; fast: Priced; fastMaker: string; own: MakerPick | undefined } {
  const fastOptions = [...picks.map((pick) => ({ entry: pick.fast, maker: pick.maker })), ...openFast.map((entry) => ({ entry, maker: entry.maker }))];
  const strongest = [...picks].sort((a, b) => b.strong.list - a.strong.list)[0]!;
  const fastest = fastOptions.filter((option) => atOrUnder(option.entry.list, strongest.strong.list, FAST_PERCENT) || fastOptions.length === 1).sort((a, b) => byCheapest(a.entry, b.entry))[0] ?? { entry: strongest.fast, maker: strongest.maker };
  const others = picks.filter((pick) => pick.maker !== fastest.maker && pick.strong.real > fastest.entry.real).sort((a, b) => a.rank - b.rank || a.maker.localeCompare(b.maker));
  const own = picks.find((pick) => pick.maker === fastest.maker);
  const chosen = others[0] ?? own ?? strongest;
  return { chosen, strong: chosen.strong, fast: fastest.entry === chosen.strong && own !== undefined ? own.fast : fastest.entry, fastMaker: fastest.maker, own };
}

// ---- When a slot's model is going away ----

/** The notice window: a dated banner shows this many days before a model retires (two weeks). */
export const RETIREMENT_BANNER_DAYS = 14;
const DAY_MS = 86_400_000;
const dayStart = (day: string): number => Date.parse(`${day}T00:00:00.000Z`);

/** `source_off`: the company's "Use AI from" choice turns the model off (its source or its AI company is not one the choice allows); the model itself is fine. */
export const SLOT_PROBLEM_STATES = ["retired", "retiring", "not_offered", "source_off"] as const;
export type SlotProblemState = (typeof SLOT_PROBLEM_STATES)[number];
const Words = z.string().min(1).max(400);
export const SlotProposalSchema = z.object({
  slot: SetupSlotSchema,
  /** The model that is going away or gone. */
  instead: ModelIdentifierSchema,
  state: z.enum(SLOT_PROBLEM_STATES),
  /** The day the provider stops serving it (YYYY-MM-DD), when it said so. */
  retiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional(),
  /** The model Rovara proposes for the slot: the provider's own named replacement when it is current, else the proposal rule's model for that slot. Nothing is changed by it. */
  replacement: ModelIdentifierSchema.optional(),
}).strict();
export type SlotProposal = z.infer<typeof SlotProposalSchema>;
export const SetupHealthSchema = z.object({ proposals: z.array(SlotProposalSchema).max(2), /** Plain words, shown when a slot's model retires within two weeks or is already gone. */ banner: Words.max(800).optional() }).strict();
export type SetupHealth = z.infer<typeof SetupHealthSchema>;

/** What is wrong with the model a slot stands on, from the offered list's entry for it (none: no longer offered): shut down, shutting down within the notice window, or nothing. */
function slotProblem(found: SlotCandidate | undefined, nowMs: number): { state: SlotProblemState; retiresOn?: string } | undefined {
  if (found === undefined) return { state: "not_offered" };
  if (found.retired === true) return { state: "retired" };
  if (found.retiring === undefined) return undefined;
  const left = (dayStart(found.retiring.on) - nowMs) / DAY_MS;
  if (!Number.isFinite(left) || left > RETIREMENT_BANNER_DAYS) return undefined;
  return { state: left <= 0 ? "retired" : "retiring", retiresOn: found.retiring.on };
}

/**
 * What is wrong with the models a setup stands on, and what Rovara proposes: a slot whose model is already shut down, retires within the notice window, or is no longer offered. Pure and read only: it never changes a setup
 * (a retired model is never swapped silently; the company changes the slot, or accepts the replacement). `nameOf` words a model for people.
 */
export function setupHealth(input: { slots: SetupSlots | undefined; offered: readonly SlotCandidate[]; nowMs: number; nameOf: (model: ModelIdentifier) => string; /** The models the company's "Use AI from" choice turns off (its source or AI company is not allowed). Absent: none. */ isOff?: ((model: ModelIdentifier) => boolean) | undefined; /** The list a replacement is proposed from, when it is not the whole offered list (the models the choice leaves on). */ proposeFrom?: readonly SlotCandidate[] | undefined; /** Every model each maker sells, priced, reachable or not (the proposal's lines are measured on it). */ reference?: readonly SlotCandidate[] }): SetupHealth {
  const slots = input.slots;
  if (slots === undefined) return { proposals: [] };
  const proposed = proposeSlots(input.proposeFrom ?? input.offered, { nowMs: input.nowMs, ...(input.reference === undefined ? {} : { reference: input.reference }) });
  const proposals: SlotProposal[] = [];
  for (const slot of SETUP_SLOTS) {
    const found = input.offered.find((entry) => sameModel(entry.model, slots[slot]));
    const proposal = slotProposal(slot, slots[slot], found, input, proposed?.slots[slot]);
    if (proposal !== undefined) proposals.push(proposal);
  }
  const first = proposals[0];
  const banner = first === undefined ? undefined : proposals.map((proposal) => bannerLine(proposal, input.nameOf)).join(" ");
  return { proposals, ...(banner === undefined ? {} : { banner }) };
}

/** What is wrong with the model in one slot, and the model that would replace it: the one the list names for a retiring model if it can be proposed, else Rovara's own proposal for the slot. */
function slotProposal(slot: SetupSlot, model: ModelIdentifier, found: SlotCandidate | undefined, input: Parameters<typeof setupHealth>[0], proposedModel: ModelIdentifier | undefined): SlotProposal | undefined {
  const problem = input.isOff?.(model) === true ? { state: "source_off" as const } : slotProblem(found, input.nowMs);
  if (problem === undefined) return undefined;
  const retiresOn = "retiresOn" in problem ? problem.retiresOn : undefined;
  const named = found?.retiring?.replacement;
  const byName = named === undefined ? undefined : (input.proposeFrom ?? input.offered).find((entry) => isProposable(entry, input.nowMs) && entry.model.modelId === named);
  const replacement = byName?.model ?? proposedModel;
  return { slot, instead: model, state: problem.state, ...(retiresOn === undefined ? {} : { retiresOn }), ...(replacement === undefined || sameModel(replacement, model) ? {} : { replacement }) };
}

function bannerLine(proposal: SlotProposal, nameOf: (model: ModelIdentifier) => string): string {
  const slot = SLOT_WORDS[proposal.slot];
  const model = nameOf(proposal.instead);
  const when = proposal.state === "retiring" ? `retires on ${proposal.retiresOn}` : proposal.state === "retired" ? "has retired" : proposal.state === "source_off" ? "is turned off by your Use AI from choice" : "is no longer offered";
  const next = proposal.replacement === undefined ? "Choose another model for this slot." : `Rovara suggests ${nameOf(proposal.replacement)}.`;
  return `Your ${slot} model, ${model}, ${when}. ${next}`;
}

// ---- Stepping up on evidence ----

/** The three objective triggers. Nothing else moves a step: a low budget, a rating or a guess never does. */
export const STEP_UP_TRIGGERS = ["FAILED_CHECKS", "FORMAT", "HIGH_RISK"] as const;
export type StepUpTrigger = (typeof STEP_UP_TRIGGERS)[number];
/** What the broker knows of a task, from its own records, when it chooses a step's model. */
export interface StepUpFacts {
  /** How many times Rovara sent the work back to coding by itself since the plan was approved, counting the round now starting. */
  autoSendBacks: number;
  /** The step could not write its answer in the required format on the first try (the plan could not be read). */
  formatFailed: boolean;
  /** The change is High risk by the broker's own floor (paths and access checks), never by a model's word. */
  highRisk: boolean;
}
export const NO_STEP_UP_FACTS: StepUpFacts = { autoSendBacks: 0, formatFailed: false, highRisk: false };
/** The fix round after which a build moves to Strong: the first fix did not pass the checks, so the next round runs on Strong. */
export const STEP_UP_AFTER_FIX_ROUNDS = 2;
const REVIEW_STAGES: ReadonlySet<StageId> = new Set<StageId>(["code_review", "security_review"]);
const FORMAT_STAGES: ReadonlySet<StageId> = new Set<StageId>(["plan"]);

/** The one trigger that applies to a step now, or undefined. Exactly one step is ever moved: the one named by `stage`. */
export function stepUpFor(stage: StageId, facts: StepUpFacts): StepUpTrigger | undefined {
  if (stage === "build" && facts.autoSendBacks >= STEP_UP_AFTER_FIX_ROUNDS) return "FAILED_CHECKS";
  if (FORMAT_STAGES.has(stage) && facts.formatFailed) return "FORMAT";
  if (REVIEW_STAGES.has(stage) && facts.highRisk) return "HIGH_RISK";
  return undefined;
}

export const STEP_UP_WORDS: Readonly<Record<StepUpTrigger, string>> = {
  FAILED_CHECKS: "after the first fix did not pass the checks",
  FORMAT: "because the step could not write its answer in the required format",
  HIGH_RISK: "because the change is High risk",
};

// ---- What the setup looks like to a reader of the setting ----

const PriceRange = z.object({ typicalMicros: z.number().int().min(0), upToMicros: z.number().int().min(0) }).strict();
/** One pattern as the setup screen draws it: its name, who it is for, which slot each step uses, and (when the rates are known) what it costs for a small and a standard change. */
export const SetupPatternCardSchema = z.object({
  pattern: SetupPatternSchema, name: Words, forWords: Words,
  steps: z.record(z.enum(STAGE_IDS), SetupSlotSchema),
  /** The steps whose check runs in a separate session (Highest assurance). */
  separateSession: z.array(z.enum(STAGE_IDS)).max(7),
  price: z.object({ small: PriceRange, standard: PriceRange, priced: z.boolean(), basis: z.enum(["history", "default"]), /** What the figure prices, in words: only the Quick path (the whole run), as Start prices it. Absent from an older answer. */ basisWords: Words.max(400).optional() }).strict().optional(),
}).strict();
export type SetupPatternCard = z.infer<typeof SetupPatternCardSchema>;

/**
 * The setup a company's record holds, as the state shows it. `implied`: nothing was saved as a setup, but the company has pins, which read as a Customize setup with those same models.
 * The three optional parts after it are worked out where the offered list is known (the route that answers the company's page), never stored: Rovara's proposal for the two models, what is wrong with the models the setup
 * stands on (a dated banner), and the pattern cards.
 */
export const ModelSetupViewSchema = z.object({
  pattern: SetupKindSchema.nullable(),
  slots: SetupSlotsSchema.optional(),
  stepUp: z.boolean(),
  replaced: SetupReplacedSchema.optional(),
  implied: z.literal(true).optional(),
  proposal: z.object({
    pattern: z.literal("balanced"), slots: SetupSlotsSchema, oneModel: z.boolean(),
    /** Strong is a different maker's from Fast: a recommendation, undone in one click by `sameMaker`. Absent in an older answer: false. */
    differentMakers: z.boolean().optional(), sameMaker: SetupSlotsSchema.optional(),
    /** The one-click swaps (never the default): the maker's top model as Strong, and its cheapest as Fast. */
    stepUp: ModelIdentifierSchema.optional(), cheaper: ModelIdentifierSchema.optional(),
    /** Strong is an open-weight or own-endpoint model, because no closed-maker model is reachable. */
    onlyKind: z.boolean().optional(),
    /** Models that passed the probe and are New here: offered as options, not the default. */
    newHere: z.array(ModelIdentifierSchema).max(20).optional(),
    /** The model each slot stood on that this proposal replaces ("Was X"): a slot whose model retired, is gone, or is turned off by the "Use AI from" choice. Absent: no slot is replaced. */
    was: SetupReplacedSchema.optional(),
  }).strict().optional(),
  health: SetupHealthSchema.optional(),
  patterns: z.array(SetupPatternCardSchema).max(3).optional(),
}).strict();
export type ModelSetupView = z.infer<typeof ModelSetupViewSchema>;

/** The setup as the record holds it: the saved one, else a Customize setup standing for the company's own pins, else none. */
export function setupViewOf(saved: ModelSetup | undefined, hasPersonPins: boolean): ModelSetupView {
  if (saved !== undefined) return { pattern: saved.pattern, ...(saved.slots === undefined ? {} : { slots: saved.slots }), stepUp: saved.stepUp, ...(saved.replaced === undefined ? {} : { replaced: saved.replaced }) };
  return hasPersonPins ? { pattern: "customize", stepUp: true, implied: true } : { pattern: null, stepUp: true };
}
