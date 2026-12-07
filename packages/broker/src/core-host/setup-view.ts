// The setup a company's page draws, worked out where the offered list is known (the page's GET): Rovara's proposal for the two models, what is wrong with the models the setup stands on (a dated banner two weeks ahead, never a
// silent swap), and the three pattern cards with their prices. Read only: nothing here is stored, and nothing changes a setup.
import {
  PATTERN_STEPS, SEPARATE_SESSION_STEPS, SETUP_KIND_FOR, SETUP_KIND_WORDS, SETUP_PATTERNS, agentModelIdentity, deriveFromSources, isOpenWeightModel, modelDisplayName, modelOffBy, proposeSlots, setupHealth,
  type ModelIdentifier, type ModelRules, type ModelSelectionState, type ModelSetupView, type OfferedAgentModel, type SetupHealth, type SetupPatternCard, type SetupReplaced, type SetupSlots, type SlotCandidate,
} from "@agentx/contracts";
import type { PatternPrice } from "../core/cost/start-estimates.js";
import { makerReference, referencePriceOf } from "./maker-reference.js";

/** What Rovara measured of a model on this install, by the model's gateway name (the per-company discovery fills it in). A fact that is absent is not known: an open-weight model without them stays out of a proposal. */
export interface SlotFact { structured?: "strict" | "tool" | "none" | undefined; launchedOn?: string | undefined; tasksRun?: number | undefined; extraRounds?: number | undefined; connectedRank?: number | undefined }
export type SlotFacts = Readonly<Record<string, SlotFact>>;

/**
 * The offered list as the proposal and the banner read it: each model, its list price and its retirement day. A model with no price (`priceKnown: false`, or none sent) is never proposed. A model that is not a closed maker's own
 * (open-weight on Bedrock, OpenRouter or Rovara's AI, or from an own endpoint) is marked `open`: it has no maker ladder and, without the facts (a clean probe with structured output, and not New here), never becomes the default.
 */
export function slotCandidatesOf(offered: readonly OfferedAgentModel[], facts: SlotFacts = {}): SlotCandidate[] {
  return offered.map((entry) => ({
    model: agentModelIdentity(entry.model),
    ...(isOpenWeightModel(agentModelIdentity(entry.model), entry.maker) ? { open: true as const } : {}),
    ...factsOf(facts[entry.model]),
    ...(entry.price === undefined ? {} : { priceUsdPerMillion: listedPriceOf(entry.model, entry.price) }),
    ...(entry.retiring === undefined ? {} : { retiring: { on: entry.retiring.on, ...(entry.retiring.replacement === undefined ? {} : { replacement: entry.retiring.replacement }) } }),
    // The facts the list carries today: the maker's own word, the longest prompt, and the result of the model's check. The per-company discovery (C-DISCOVER) adds the rest here (probe detail, structured output, open-weight,
    // launch day, tasks run, extra rounds, the order the sources were connected in); a fact that is absent never drops a model.
    ...(entry.maker === undefined ? {} : { maker: entry.maker }),
    ...(entry.limits === undefined ? {} : { contextTokens: entry.limits.contextWindow }),
    ...(entry.status?.state === "ok" ? { probe: "ok" as const } : entry.status?.state === "failed_check" ? { probe: "failed" as const } : {}),
  }));
}

/**
 * The list sends an input and an output price only, and Rovara's call is mostly cached input. Where the install's catalog lists the same model at the same input and output prices, its cached-input and cache-write prices
 * are the model's too, so the model is priced on the same basis as the maker reference list the lines are measured on. Any other model keeps its input price on cached tokens (a known limit until the list carries them).
 */
function listedPriceOf(name: string, price: { inputUsdPerMillion: number; outputUsdPerMillion: number }): NonNullable<SlotCandidate["priceUsdPerMillion"]> {
  const listed = referencePriceOf(agentModelIdentity(name));
  const sameRates = listed !== undefined && listed.input === price.inputUsdPerMillion && listed.output === price.outputUsdPerMillion;
  return { input: price.inputUsdPerMillion, output: price.outputUsdPerMillion, ...(sameRates ? { cacheRead: listed.cacheRead, cacheWrite: listed.cacheWrite } : {}) };
}

const factsOf = (fact: SlotFact | undefined): Partial<SlotCandidate> => fact === undefined ? {} : {
  ...(fact.structured === undefined ? {} : { structured: fact.structured }), ...(fact.launchedOn === undefined ? {} : { launchedOn: fact.launchedOn }), ...(fact.tasksRun === undefined ? {} : { tasksRun: fact.tasksRun }),
  ...(fact.extraRounds === undefined ? {} : { extraRounds: fact.extraRounds }), ...(fact.connectedRank === undefined ? {} : { connectedRank: fact.connectedRank }),
};

/** What a pattern's price is of, said beside every figure: Start prices a Quick task whole and a Full task's planning only, so a pattern is priced as a Quick task. */
export const PATTERN_PRICE_BASIS_WORDS = "Priced as a Quick task (the whole run): a small change names 1 file, a standard one 5 files. A Full task is priced at Start for its planning, then again from its plan. Step-ups can add to this.";

const cardOf = (pattern: (typeof SETUP_PATTERNS)[number], price: PatternPrice | undefined): SetupPatternCard => ({
  pattern, name: SETUP_KIND_WORDS[pattern], forWords: SETUP_KIND_FOR[pattern], steps: { ...PATTERN_STEPS[pattern] }, separateSession: [...SEPARATE_SESSION_STEPS[pattern]],
  ...(price === undefined ? {} : { price: { small: price.small, standard: price.standard, priced: price.priced, basis: price.basis, basisWords: PATTERN_PRICE_BASIS_WORDS } }),
});

export interface SetupViewInput {
  state: Pick<ModelSelectionState, "setup">;
  offered: readonly OfferedAgentModel[];
  nowMs: number;
  /** The price of each pattern for two models (`AgentModelChoice.priceSetup`). Absent, or a failure: the cards carry no price. */
  priceSetup?: ((slots: SetupSlots, project?: string) => Promise<PatternPrice[]>) | undefined;
  project?: string | undefined;
  /** What Rovara measured of each offered model (by gateway name), when known. */
  facts?: SlotFacts | undefined;
  /**
   * The company's rules (the record's, or a draft's): the "Use AI from" choice. The proposal is made from the models it leaves on (a source the company did not choose is never used), and a slot model it turns off is marked
   * (`health`, state `source_off`) with the proposal that replaces it ("Was X" in `proposal.was`). Absent: nothing is turned off.
   */
  rules?: ModelRules | undefined;
  /** Every model each maker sells, priced, reachable or not (the proposal's lines are measured on it). Absent: the catalog's (`makerReference`). */
  reference?: readonly SlotCandidate[] | undefined;
}

/** The setup of the state with the proposal, the health and the pattern cards added. A company's own two models, when it has them, are what the cards are priced at; else Rovara's proposal. */
export async function setupViewWith(input: SetupViewInput): Promise<ModelSetupView | undefined> {
  const base = input.state.setup;
  if (base === undefined) return undefined;
  const candidates = slotCandidatesOf(input.offered, input.facts);
  // The choice of sources decides what is proposed: the same derivation the resolver and the Save use (a setup, once saved, runs under it).
  const derived = input.rules === undefined ? undefined : deriveFromSources(input.rules).rules;
  const isOff = (model: ModelIdentifier): boolean => derived !== undefined && modelOffBy(derived, model) !== undefined;
  const reference = input.reference ?? makerReference();
  const turnedOn = derived === undefined ? candidates : candidates.filter((entry) => !isOff(entry.model));
  const proposal = proposeSlots(turnedOn, { nowMs: input.nowMs, reference });
  const nameOf = (model: ModelIdentifier): string => modelDisplayName(model.modelId, input.offered.find((entry) => agentModelIdentity(entry.model).modelId === model.modelId)?.displayName);
  const health = setupHealth({ slots: base.slots, offered: candidates, nowMs: input.nowMs, nameOf, isOff, proposeFrom: turnedOn, reference });
  const was = wasOf(health, proposal?.slots);
  const pricedAt = base.slots ?? proposal?.slots;
  let prices: PatternPrice[] = [];
  if (pricedAt !== undefined && input.priceSetup !== undefined) prices = await input.priceSetup(pricedAt, input.project).catch(() => []);
  return {
    ...base,
    ...(proposal === undefined ? {} : { proposal: proposalViewOf(proposal, was) }),
    health,
    patterns: SETUP_PATTERNS.map((pattern) => cardOf(pattern, prices.find((entry) => entry.pattern === pattern))),
  };
}

/** The proposal as the page reads it: the two models, the swaps and cautions, and "Was X" for a slot model it replaces. */
function proposalViewOf(proposal: NonNullable<ReturnType<typeof proposeSlots>>, was: SetupReplaced | undefined): NonNullable<ModelSetupView["proposal"]> {
  return {
    pattern: "balanced", slots: proposal.slots, oneModel: proposal.oneModel, differentMakers: proposal.differentMakers, onlyKind: proposal.onlyKind,
    ...(proposal.sameMaker === undefined ? {} : { sameMaker: proposal.sameMaker }), ...(proposal.stepUp === undefined ? {} : { stepUp: proposal.stepUp }),
    ...(proposal.cheaper === undefined ? {} : { cheaper: proposal.cheaper }), ...(proposal.newHere.length === 0 ? {} : { newHere: proposal.newHere }), ...(was === undefined ? {} : { was }),
  };
}

/** The model each slot stood on that the proposal replaces ("Was X"): a slot that is going away, gone, or turned off by the "Use AI from" choice, when the proposal puts another model in its place. */
function wasOf(health: SetupHealth, slots: SetupSlots | undefined): SetupReplaced | undefined {
  if (slots === undefined) return undefined;
  const found: SetupReplaced = Object.fromEntries(health.proposals.filter((entry) => entry.instead.modelId !== slots[entry.slot].modelId).map((entry) => [entry.slot, entry.instead]));
  return Object.keys(found).length === 0 ? undefined : found;
}
