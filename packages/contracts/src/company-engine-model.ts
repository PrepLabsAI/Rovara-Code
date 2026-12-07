// DEPRECATED (model system slice 3, "one company record"): this is only the SHAPE of the old route's answer, kept so the prod web (v0.13.109), the CLI and Cloud's contract-drift check keep reading what they read. There is no
// engine-model setting any more: the company's choice is a pin in the company record (`app-model-selection.ts`), and `aws/company-engine-model-routes.ts` adapts this answer from it. Cloud follow-up: the web model dialog moves to
// the record's preview and save; then this file and that route are deleted.
// Per-company engine model (DEC 254n item 1, guided onboarding PR 14). The install-wide core engine agent model (ROVARA_CORE_AGENT_MODEL, `coreEngine.agentModel`) is the DEFAULT;
// a company may set its own, chosen from the models the model gateway offers THAT company now (OfferedAgentModels; the gateway stays the authority, Code holds no list).
//
//   GET /v1/dev/company/engine-model   any member of the company     -> CompanyEngineModelView
//   PUT /v1/dev/company/engine-model   owner or admin of the company  { model: <id> | null } -> CompanyEngineModelView (null clears it: back to the install default)
//
// The company is always the caller's LIVE membership, never a body, query, header or claim. A task whose company model the gateway does not offer that company now is refused
// BEFORE it starts (no machine, no spend) with ENGINE_MODEL_NOT_OFFERED; a list that cannot be read refuses with ENGINE_MODEL_UNCHECKED (never a guess).
import { z } from "zod";
import { AGENT_MODEL_NAME } from "./agent-model-choice.js";
import { ModelDisplayNameSchema } from "./model-display-name.js";
import { isCoreAgentModelId } from "./core-engine-infra.js";

/** A model id a company may hold: well formed as the gateway names models (and as the install's own setting is checked). Whether it is OFFERED is the gateway's live answer. */
export const CompanyEngineModelIdSchema = z.string().regex(AGENT_MODEL_NAME).refine((value) => isCoreAgentModelId(value));

/** The change: a model id, or null to clear the company's own model (the install default applies again). Nothing else is accepted. */
export const CompanyEngineModelBodySchema = z.object({ model: CompanyEngineModelIdSchema.nullable() }).strict();
export type CompanyEngineModelBody = z.infer<typeof CompanyEngineModelBodySchema>;

/**
 * What the read (and a successful change) answers:
 *   model      the model the company's tasks resolve to now: its own when set, else the install default (null where the install has none); when the company chose none and its sources do not offer the
 *              install default, the BEST offered model instead (resolved on every read, never saved);
 *   source     "company" when the company set its own, "install" otherwise;
 *   defaultNotOffered  only then: the install default the sources cannot run, which `model` replaces (the page says "Rovara is using <model> because your sources can't run <default>");
 *   offered    the model ids the gateway offers THIS company now, in the gateway's order;
 *   displayNames  Code API 1.31: the name people read for every id above (`model`, `defaultNotOffered`, `offered`, `preselect`), by id; the id stays the key;
 *   modelNote  only when the company's own model is a retired one the gateway no longer offers: the words that name the replacement;
 *   preselect  what a picker preselects: `model` when it is offered, else the BEST offered model, which is the gateway's first (the gateway lists its preferred model first).
 */
export const CompanyEngineModelViewSchema = z.object({
  model: z.string().regex(AGENT_MODEL_NAME).nullable(),
  source: z.enum(["company", "install"]),
  defaultNotOffered: z.string().regex(AGENT_MODEL_NAME).optional(),
  offered: z.array(z.string().regex(AGENT_MODEL_NAME)).min(1),
  preselect: z.string().regex(AGENT_MODEL_NAME),
  displayNames: z.record(z.string().regex(AGENT_MODEL_NAME), ModelDisplayNameSchema).optional(),
  /** Only when the company's own `model` is one its maker has retired (gateway-client retired-models.ts) and the gateway no longer offers: what happened and the one switch to make ("gpt-5 was shut down by its maker on 11 December 2026. Switch to gpt-6.2-sol in ..."). */
  modelNote: z.string().min(1).max(400).optional(),
}).strict();
export type CompanyEngineModelView = z.infer<typeof CompanyEngineModelViewSchema>;

/** A task start whose resolved company model the gateway does not offer the company now. Fixed words, no model named. */
export const ENGINE_MODEL_NOT_OFFERED = "This company's AI model isn't available. Pick another model in Company settings, AI and spending.";
/** A task start whose company model could not be checked (the gateway's list could not be read, or the setting is unreadable). Fixed words. */
export const ENGINE_MODEL_UNCHECKED = "This company's AI model couldn't be checked just now, so the task didn't start. Try again in a moment, or pick another model in Company settings, AI and spending.";
