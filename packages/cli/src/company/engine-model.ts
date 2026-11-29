// #1692, #1693: the model the signed-in person's company runs its tasks on.
//   rovara company model                           GET /v1/dev/company/engine-model (any member)
//   rovara company model set <model-id> | --default PUT /v1/dev/company/engine-model {model | null} (a company owner or admin)
// The gateway's list is the authority: a model it does not offer the company now is refused here, before anything is sent, and the server checks it again.
// A change prints what it will do on stderr and asks first, unless --yes. A refusal is printed in the server's own words.
import { CompanyEngineModelViewSchema, agentXError, type CompanyEngineModelView } from "@agentx/contracts";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { appRequest, result, terminalSafe, type AppResult, type Body } from "../session/app-request.js";
import type { ChangeIo } from "./people.js";

const ENGINE_MODEL_PATH = "/v1/dev/company/engine-model";

async function readView(deps: DeveloperSessionDeps, env: string | undefined): Promise<{ env: string; url: string; view: CompanyEngineModelView }> {
  const answer = await appRequest(deps, env, ENGINE_MODEL_PATH);
  return { env: answer.env, url: answer.url, view: parsedView(answer.body) };
}

/** #1708: the broker adds its request's id to every answer; the view's schema is strict and holds only the route's own fields. */
function parsedView(body: Body): CompanyEngineModelView {
  const { requestId: _requestId, ...fields } = body;
  void _requestId;
  const view = CompanyEngineModelViewSchema.safeParse(fields);
  if (!view.success) throw agentXError("RUNTIME_UNAVAILABLE", "Rovara answered the company model with something unexpected; try again, or upgrade the CLI");
  return view.data;
}

const sourceWords = (view: CompanyEngineModelView) => (view.source === "company" ? "chosen by your company" : "the install's default");
const modelWords = (view: CompanyEngineModelView) => (view.model === null ? "no model" : terminalSafe(view.model));
const offered = (view: CompanyEngineModelView, model: string | null) => model !== null && view.offered.includes(model);

function viewLines(view: CompanyEngineModelView): string[] {
  const lines = [`Your company's tasks run on: ${modelWords(view)} (${sourceWords(view)})`];
  if (view.defaultNotOffered !== undefined) lines.push(`  Rovara is using this model because your AI sources can't run its default, ${terminalSafe(view.defaultNotOffered)}. To choose your own: rovara company model set <model-id>`);
  else if (view.model === null) lines.push("  The install has no default model; choose one: rovara company model set <model-id>");
  else if (!offered(view, view.model)) lines.push("  This model isn't offered to your company now, so tasks won't start until another is chosen: rovara company model set <model-id>");
  lines.push("Models offered to your company now:");
  for (const model of view.offered) lines.push(`  ${model === view.model ? "*" : " "} ${terminalSafe(model)}`);
  return lines;
}

export async function companyModel(deps: DeveloperSessionDeps, env: string | undefined): Promise<AppResult> {
  const read = await readView(deps, env);
  return result(read, read.view, `${viewLines(read.view).join("\n")}\n`);
}

/** `model`: the model to set, or null to clear the company's own (the install default applies again). */
export async function companyModelSet(deps: DeveloperSessionDeps, env: string | undefined, model: string | null, io: ChangeIo): Promise<AppResult> {
  const read = await readView(deps, env);
  const { view } = read;
  if (model === null && view.source === "install") return result(read, { applied: false, ...view }, `Your company already uses the install's default model (${modelWords(view)}).\n`);
  if (model !== null && view.source === "company" && view.model === model) return result(read, { applied: false, ...view }, `Your company's tasks already run on ${terminalSafe(model)}.\n`);
  if (model !== null && !offered(view, model)) {
    throw agentXError("CONFIG_INVALID", `${terminalSafe(model)} isn't offered to your company now; choose one of: ${view.offered.map(terminalSafe).join(", ")}`);
  }
  const after = model === null ? "the install's default model" : terminalSafe(model);
  io.tell(`This changes the model your company's tasks run on from ${modelWords(view)} (${sourceWords(view)}) to ${after}.`);
  if (!await io.confirm("Apply this change?")) return result(read, { applied: false }, "Nothing changed.\n");
  const answer = await appRequest(deps, env, ENGINE_MODEL_PATH, { method: "PUT", body: { model } });
  const changed = parsedView(answer.body);
  return result(answer, { applied: true, ...changed }, `Your company's tasks now run on ${modelWords(changed)} (${sourceWords(changed)}).\n`);
}

/** The model `set` was given: a model id, or --default; exactly one. */
export function modelOrDefault(model: string | undefined, useDefault: boolean): string | null {
  if (useDefault && model !== undefined) throw agentXError("CONFIG_INVALID", "give a model id or --default, not both");
  if (useDefault) return null;
  if (model === undefined || model.trim() === "") throw agentXError("CONFIG_INVALID", "give the model id to use (rovara company model lists them), or --default for the install's default");
  return model.trim();
}
