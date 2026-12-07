// The setup a company's page draws, worked out where the offered list is known (the page's GET): Rovara's proposal for the two models, what is wrong with the models the setup stands on (a dated banner two weeks ahead, never a
// silent swap), and the three pattern cards with their prices. Read only: nothing here is stored, and nothing changes a setup.
import {
  PATTERN_STEPS, SEPARATE_SESSION_STEPS, SETUP_KIND_FOR, SETUP_KIND_WORDS, SETUP_PATTERNS, agentModelIdentity, modelDisplayName, proposeSlots, setupHealth,
  type ModelIdentifier, type ModelSelectionState, type ModelSetupView, type OfferedAgentModel, type SetupPatternCard, type SetupSlots, type SlotCandidate,
} from "@agentx/contracts";
import type { PatternPrice } from "../core/cost/start-estimates.js";

/** The offered list as the proposal and the banner read it: each model, its list price and its retirement day. A model with no price (`priceKnown: false`, or none sent) is never proposed. */
export function slotCandidatesOf(offered: readonly OfferedAgentModel[]): SlotCandidate[] {
  return offered.map((entry) => ({
    model: agentModelIdentity(entry.model),
    ...(entry.price === undefined ? {} : { priceUsdPerMillion: { input: entry.price.inputUsdPerMillion, output: entry.price.outputUsdPerMillion } }),
    ...(entry.retiring === undefined ? {} : { retiring: { on: entry.retiring.on, ...(entry.retiring.replacement === undefined ? {} : { replacement: entry.retiring.replacement }) } }),
    // The facts the list carries today: the maker's own word, the longest prompt, and the result of the model's check. The per-company discovery (C-DISCOVER) adds the rest here (probe detail, structured output, open-weight,
    // launch day, tasks run, extra rounds, the order the sources were connected in); a fact that is absent never drops a model.
    ...(entry.maker === undefined ? {} : { maker: entry.maker }),
    ...(entry.limits === undefined ? {} : { contextTokens: entry.limits.contextWindow }),
    ...(entry.status?.state === "ok" ? { probe: "ok" as const } : entry.status?.state === "failed_check" ? { probe: "failed" as const } : {}),
  }));
}

const cardOf = (pattern: (typeof SETUP_PATTERNS)[number], price: PatternPrice | undefined): SetupPatternCard => ({
  pattern, name: SETUP_KIND_WORDS[pattern], forWords: SETUP_KIND_FOR[pattern], steps: { ...PATTERN_STEPS[pattern] }, separateSession: [...SEPARATE_SESSION_STEPS[pattern]],
  ...(price === undefined ? {} : { price: { small: price.small, standard: price.standard, priced: price.priced, basis: price.basis } }),
});

export interface SetupViewInput {
  state: Pick<ModelSelectionState, "setup">;
  offered: readonly OfferedAgentModel[];
  nowMs: number;
  /** The price of each pattern for two models (`AgentModelChoice.priceSetup`). Absent, or a failure: the cards carry no price. */
  priceSetup?: ((slots: SetupSlots, project?: string) => Promise<PatternPrice[]>) | undefined;
  project?: string | undefined;
}

/** The setup of the state with the proposal, the health and the pattern cards added. A company's own two models, when it has them, are what the cards are priced at; else Rovara's proposal. */
export async function setupViewWith(input: SetupViewInput): Promise<ModelSetupView | undefined> {
  const base = input.state.setup;
  if (base === undefined) return undefined;
  const candidates = slotCandidatesOf(input.offered);
  const proposal = proposeSlots(candidates, { nowMs: input.nowMs });
  const nameOf = (model: ModelIdentifier): string => modelDisplayName(model.modelId, input.offered.find((entry) => agentModelIdentity(entry.model).modelId === model.modelId)?.displayName);
  const health = setupHealth({ slots: base.slots, offered: candidates, nowMs: input.nowMs, nameOf });
  const pricedAt = base.slots ?? proposal?.slots;
  let prices: PatternPrice[] = [];
  if (pricedAt !== undefined && input.priceSetup !== undefined) prices = await input.priceSetup(pricedAt, input.project).catch(() => []);
  return {
    ...base,
    ...(proposal === undefined ? {} : {
      proposal: {
        pattern: "balanced" as const, slots: proposal.slots, oneModel: proposal.oneModel, differentMakers: proposal.differentMakers, onlyKind: proposal.onlyKind,
        ...(proposal.sameMaker === undefined ? {} : { sameMaker: proposal.sameMaker }), ...(proposal.stepUp === undefined ? {} : { stepUp: proposal.stepUp }),
        ...(proposal.cheaper === undefined ? {} : { cheaper: proposal.cheaper }), ...(proposal.newHere.length === 0 ? {} : { newHere: proposal.newHere }),
      },
    }),
    health,
    patterns: SETUP_PATTERNS.map((pattern) => cardOf(pattern, prices.find((entry) => entry.pattern === pattern))),
  };
}
