// The hosted start box classifier (lead 4 L4-HC; DEC 173): Slack's own router prompt and parser (contracts/slack-routing.ts), asked as ONE small call through the SAME model seam the hosted answers use
// (`AnswerModel`: on hosted, the answers gateway adapter with its answers token, company binding and the company's own key). No second copy of the sorting, no second gateway path, no key in Code.
//
//  - The person's words arrive only inside the fenced `<message>` the prompt builds; the whole reply must be exactly one route object; the model's reason is dropped here.
//  - One call, a fixed small token cap (`START_ROUTER_MAX_OUTPUT_TOKENS`), a fixed small ceiling. Every call is opened and closed once (the adapter's own bookkeeping), whatever happened.
//  - ANY refusal (no connected key, the month's limit, over budget, a gateway fault, a missing gateway) is the outcome `unavailable`: the suggestion says the classifier is unavailable and the page falls back to its
//    one-press Quick. A reply that is not a route is `invalid`; a deadline that passed is `timeout`. Nothing the gateway, the model or the caller sent is echoed or logged. It never throws.
//  - The company is bound ONCE, where the router is made (`createModelStartRouter` for one company, from a model made for that company): the call cannot name another.
import { randomBytes } from "node:crypto";
import { AGENTX_NAME_PATTERN, REQUEST_ROUTER_SYSTEM_PROMPT, parseRequestRoute, requestRouterPrompt, type OrgId } from "@agentx/contracts";
import { AnswerModelRefused, type AnswerModel } from "./ports.js";
import type { StartRouter } from "./start-suggest.js";

/**
 * The most the router may write. The route object is about 40 tokens, but a reasoning model writes its thinking first and the gateway counts that against the cap: at 120 the answer was cut off before the object on
 * 12-06 and every suggestion "failed" (G1206-278). Room for the thinking and the object; the reply is still read only if it is exactly one route.
 */
export const START_ROUTER_MAX_OUTPUT_TOKENS = 800;
/**
 * The NOMINAL ceiling of one classification, in cents. The adapter refuses a call whose worst case at the answers model's price is above it, and the answers model is whatever the install has (ROVARA_CORE_ANSWERS_MODEL, else
 * its agent model), so the ceiling must hold the dearest Claude model's worst case for the longest allowed text: at the older Opus rates (15 / 75 / 18.75 dollars per million) that is about 16 cents (the adapter counts every
 * request byte at the dearest input rate, plus the whole output cap at the output rate). At 4 cents every suggestion on such an install was refused as "unavailable". This is a refusal threshold, not what a call costs:
 * the real bounds are the 4,000-character text cap, the output cap above, the hourly allowance, the company's own key and the gateway's monthly limit; a call on a Sonnet-class model costs a fraction of a cent.
 */
export const START_ROUTER_CEILING_CENTS = 20;
const PERSON_MAX = 100;

/** An id of the shape the gateway adapter's reservation takes (`answer:` + this). Fresh for every call, so a classification never shares a reservation or a meter key with an answer. */
const callId = (): string => `a${randomBytes(16).toString("hex").slice(0, 31)}`;

export function createModelStartRouter(input: { model: AnswerModel; companyId: OrgId; project: string; personId: string }): StartRouter {
  return async (text, signal) => {
    const unavailable = { kind: "unclear", outcome: "unavailable" } as const;
    if (!AGENTX_NAME_PATTERN.test(input.project) || typeof input.personId !== "string" || input.personId === "" || input.personId.length > PERSON_MAX) return unavailable;
    try {
      if (!(await input.model.available())) return unavailable;
      const session = await input.model.open({ companyId: input.companyId, project: input.project, personId: input.personId, answerId: callId(), ceilingCents: START_ROUTER_CEILING_CENTS });
      let spent: { costCents?: number | undefined; tokens: number } = { tokens: 0 };
      try {
        const reply = await session.complete({ system: REQUEST_ROUTER_SYSTEM_PROMPT, transcript: requestRouterPrompt(text), maxOutputTokens: START_ROUTER_MAX_OUTPUT_TOKENS, signal, remainingCents: START_ROUTER_CEILING_CENTS });
        spent = { ...(reply.costCents === undefined ? {} : { costCents: reply.costCents }), tokens: (reply.tokens?.input ?? 0) + (reply.tokens?.output ?? 0) };
        const route = parseRequestRoute(reply.text);
        return route === undefined ? { kind: "unclear", outcome: "invalid" } : { kind: route.kind, outcome: "ok" };
      } catch (error) {
        // A refusal the company or the gateway made (no key, no room, over budget) is "unavailable" even when the deadline has also passed; a plain fault after the deadline is a timeout.
        if (error instanceof AnswerModelRefused && error.reason !== "unavailable") return unavailable;
        return signal.aborted ? { kind: "unclear", outcome: "timeout" } : unavailable;
      } finally {
        await session.finish(spent).catch(() => undefined);
      }
    } catch {
      return unavailable;
    }
  };
}

/**
 * The hosted wiring's classifier for each company, project and person: a router over the company's answers model, or undefined when the deployment has none (no gateway, a Bedrock-only agent model, no
 * task-token key): the suggestion then says `unavailable` and asks nothing. `models` is read on every request (a deployment whose signer arrives late is picked up then).
 */
export function hostedStartRoute(models: () => ((companyId: OrgId) => AnswerModel | undefined) | undefined): (companyId: OrgId, scope: { project: string; personId: string }) => StartRouter | undefined {
  return (companyId, scope) => {
    const model = models()?.(companyId);
    return model === undefined ? undefined : createModelStartRouter({ model, companyId, project: scope.project, personId: scope.personId });
  };
}
