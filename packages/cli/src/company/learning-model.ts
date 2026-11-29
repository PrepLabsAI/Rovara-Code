// #1694, #1695: the Claude model the signed-in person's company's lessons learn with.
//   rovara company learning-model                                   GET /v1/dev/company/learning-model (any member)
//   rovara company learning-model set <claude-model-id> | --default PUT /v1/dev/company/learning-model {model | null} (a company owner or admin)
// Only Claude models are accepted: a Bedrock `us.anthropic.` id or a non-Claude model is refused here, before any network call.
// The gateway's list is the authority: a Claude model it does not offer the company now is refused here before any PUT is sent, and the server checks it again.
// A change prints what it will do on stderr and asks first, unless --yes. A refusal is printed in the server's own words.
import {
  CompanyLearningModelIdSchema,
  CompanyLearningModelViewSchema,
  agentXError,
  type CompanyLearningModelView,
} from "@agentx/contracts";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { appRequest, result, terminalSafe, type AppResult, type Body } from "../session/app-request.js";
import type { ChangeIo } from "./people.js";

const LEARNING_MODEL_PATH = "/v1/dev/company/learning-model";

async function readView(deps: DeveloperSessionDeps, env: string | undefined): Promise<{ env: string; url: string; view: CompanyLearningModelView }> {
  const answer = await appRequest(deps, env, LEARNING_MODEL_PATH);
  return { env: answer.env, url: answer.url, view: parsedView(answer.body) };
}

/** #1708: the broker adds its request's id to every answer; the view's schema is strict and holds only the route's own fields. */
function parsedView(body: Body): CompanyLearningModelView {
  const { requestId: _requestId, ...fields } = body;
  void _requestId;
  const view = CompanyLearningModelViewSchema.safeParse(fields);
  if (!view.success) throw agentXError("RUNTIME_UNAVAILABLE", "Rovara answered the company learning model with something unexpected; try again, or upgrade the CLI");
  return view.data;
}

const sourceWords = (view: CompanyLearningModelView) => (view.source === "company" ? "chosen by your company" : "the install's default");
const modelWords = (view: CompanyLearningModelView) => (view.model === null ? "no model" : terminalSafe(view.model));
const offered = (view: CompanyLearningModelView, model: string | null) => model !== null && view.offered.includes(model);

function validateClaudeModel(model: string): string {
  if (!CompanyLearningModelIdSchema.safeParse(model).success) {
    throw agentXError(
      "CONFIG_INVALID",
      `${terminalSafe(model)} is not a Claude model id; lessons learn on Claude models only (not a Bedrock us.anthropic. id or a non-Claude model). Run rovara company learning-model to see the Claude models offered to your company`,
    );
  }
  return model;
}

function viewLines(view: CompanyLearningModelView): string[] {
  const lines = [`Your company's lessons learn with: ${modelWords(view)} (${sourceWords(view)})`];
  if (view.offered.length === 0) {
    lines.push("  No Claude model is available to your company now, so lessons can't learn until one is.");
    return lines;
  }
  if (view.model === null) lines.push("  The install has no default learning model; choose one: rovara company learning-model set <claude-model-id>");
  else if (!offered(view, view.model)) lines.push("  This model isn't offered to your company now, so lessons can't learn until another is chosen: rovara company learning-model set <claude-model-id>");
  lines.push("Claude models offered to your company now:");
  for (const model of view.offered) lines.push(`  ${model === view.model ? "*" : " "} ${terminalSafe(model)}`);
  return lines;
}

export async function companyLearningModel(deps: DeveloperSessionDeps, env: string | undefined): Promise<AppResult> {
  const read = await readView(deps, env);
  return result(read, read.view, `${viewLines(read.view).join("\n")}\n`);
}

/** `model`: the Claude model id to set, or null to clear the company's own (the install default applies again). */
export async function companyLearningModelSet(deps: DeveloperSessionDeps, env: string | undefined, model: string | null, io: ChangeIo): Promise<AppResult> {
  if (model !== null) validateClaudeModel(model);
  const read = await readView(deps, env);
  const { view } = read;
  if (model === null && view.source === "install") {
    return result(read, { applied: false, ...view }, `Your company's lessons already use the install's default learning model (${modelWords(view)}).\n`);
  }
  if (model !== null && !offered(view, model)) {
    const hint = view.offered.length === 0
      ? "no Claude model is available to your company now"
      : `choose one of: ${view.offered.map(terminalSafe).join(", ")}`;
    throw agentXError("CONFIG_INVALID", `${terminalSafe(model)} isn't offered to your company now; ${hint}`);
  }
  if (model !== null && view.source === "company" && view.model === model) {
    return result(read, { applied: false, ...view }, `Your company's lessons already learn with ${terminalSafe(model)}.\n`);
  }
  const after = model === null ? "the install's default learning model" : terminalSafe(model);
  io.tell(`This changes the model your company's lessons learn with from ${modelWords(view)} (${sourceWords(view)}) to ${after}.`);
  if (!await io.confirm("Apply this change?")) return result(read, { applied: false }, "Nothing changed.\n");
  const answer = await appRequest(deps, env, LEARNING_MODEL_PATH, { method: "PUT", body: { model } });
  const changed = parsedView(answer.body);
  return result(answer, { applied: true, ...changed }, `Your company's lessons now learn with ${modelWords(changed)} (${sourceWords(changed)}).\n`);
}

/** The learning model `set` was given: a Claude model id, or --default; exactly one. */
export function learningModelOrDefault(model: string | undefined, useDefault: boolean): string | null {
  if (useDefault && model !== undefined) throw agentXError("CONFIG_INVALID", "give a Claude model id or --default, not both");
  if (useDefault) return null;
  if (model === undefined || model.trim() === "") {
    throw agentXError("CONFIG_INVALID", "give the Claude model id to use (rovara company learning-model lists them), or --default for the install's default");
  }
  return validateClaudeModel(model.trim());
}
