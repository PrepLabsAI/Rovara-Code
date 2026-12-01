// #1702, #1703: a project's merge rules, read and tightened by the signed-in person (`rovara login`).
//   rovara project merge-rules <project>                         GET /v1/dev/client/projects/{project}/code-settings (any person who may use the project)
//   rovara project merge-rules set <project> [--merge-method ..] PUT /v1/dev/client/projects/{project}/code-settings (project or company admin; revision-checked)
// Loosening (turning self-approval on, removing a required reviewer, letting Rovara update branches again after "never") is never offered here; the server takes those only from the Rovara website.
// PR-SYNC-3 step 4: "Keep pull requests up to date" is shown, and `--keep-up-to-date never` tightens it (Rovara no longer updates branches on its own; "Update now" and a conflict go-ahead still work).
// A change prints before -> after on stderr and asks first, unless --yes. A refusal is printed in the server's own words.
import { randomUUID } from "node:crypto";
import {
  AgentXNameSchema, CODE_REVIEWERS_MAX, CodeSettingsResponseReaderSchema, CodeSettingsSchema, agentXError, type CodeSettings, type CodeSettingsResponseRead,
} from "@agentx/contracts";
import type { Command } from "commander";
import type { ChangeIo } from "../company/people.js";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { formatSuccess } from "../output.js";
import { appRequest, result, seg, terminalSafe, type AppResult, type Body } from "../session/app-request.js";

const codeSettingsPath = (project: string) => `/v1/dev/client/projects/${seg(project)}/code-settings`;

const collect = (value: string, previous: string[]) => [...previous, value];

function projectName(typed: string): string {
  const name = typed.trim();
  if (!AgentXNameSchema.safeParse(name).success) {
    throw agentXError("CONFIG_INVALID", `${terminalSafe(name)} is not a project name; use lower-case letters, digits and hyphens`);
  }
  return name;
}

type ReadCodeSettings = CodeSettingsResponseRead["settings"];

/** #1708: the broker adds its request's id to every answer; CodeSettingsResponseReaderSchema reads the route's own shape without rejecting it. */
function parsedResponse(body: Body): { settings: ReadCodeSettings; routeAnswer: Body } {
  const parsed = CodeSettingsResponseReaderSchema.safeParse(body);
  if (!parsed.success) {
    throw agentXError("RUNTIME_UNAVAILABLE", "Rovara answered the project's merge rules with something unexpected; try again, or upgrade the CLI");
  }
  const { requestId: _requestId, ...routeAnswer } = body;
  void _requestId;
  return { settings: parsed.data.settings, routeAnswer };
}

async function readMergeRules(deps: DeveloperSessionDeps, env: string | undefined, project: string): Promise<{ env: string; url: string; settings: ReadCodeSettings; routeAnswer: Body }> {
  const answer = await appRequest(deps, env, codeSettingsPath(project));
  return { env: answer.env, url: answer.url, ...parsedResponse(answer.body) };
}

const reviewersText = (reviewers: readonly string[]) => (reviewers.length === 0 ? "none" : reviewers.map(terminalSafe).join(", "));
const selfApprovalText = (allow: boolean) => (allow ? "yes" : "no");
/** A value a newer server sent that this CLI does not know reads as "unknown" (the forward reader), and is said so. */
const keepUpToDateText = (value: string | undefined) => (value === "never" ? "never (you update branches on GitHub)" : value === undefined || value === "when_needed" ? "when needed" : "not known to this CLI (upgrade it)");

function rulesLines(heading: string, settings: ReadCodeSettings): string[] {
  return [
    `${heading} (revision ${settings.revision}):`,
    `  Merge method: ${settings.mergeMethod}`,
    `  Code reviewers: ${reviewersText(settings.codeReviewers)}`,
    `  Self-approval: ${selfApprovalText(settings.allowSelfApproval)}`,
    `  Keep pull requests up to date: ${keepUpToDateText(settings.keepUpToDate)}`,
  ];
}

export async function projectMergeRules(deps: DeveloperSessionDeps, env: string | undefined, typedProject: string): Promise<AppResult> {
  const project = projectName(typedProject);
  const read = await readMergeRules(deps, env, project);
  return result(read, read.routeAnswer, `${rulesLines(`Merge rules for ${project}`, read.settings).join("\n")}\n`);
}

export interface MergeRulesSetOptions {
  mergeMethod?: string;
  addReviewer?: readonly string[];
  selfApproval?: string;
  keepUpToDate?: string;
}

export interface MergeRulesChange {
  mergeMethod?: CodeSettings["mergeMethod"];
  addReviewers: string[];
  selfApprovalOff: boolean;
  keepUpToDateNever: boolean;
}

function parseMergeMethod(typed: string | undefined): CodeSettings["mergeMethod"] | undefined {
  if (typed === undefined) return undefined;
  const method = typed.trim().toLowerCase();
  if (method !== "squash" && method !== "merge") {
    throw agentXError("CONFIG_INVALID", "--merge-method must be squash or merge");
  }
  return method;
}

function parseSelfApprovalOff(typed: string | undefined): boolean {
  if (typed === undefined) return false;
  const value = typed.trim().toLowerCase();
  if (value === "off") return true;
  if (value === "on" || value === "true" || value === "yes") {
    throw agentXError("CONFIG_INVALID", "--self-approval only accepts off; turning self-approval on can only be done on the Rovara website");
  }
  throw agentXError("CONFIG_INVALID", "--self-approval must be off (turning self-approval on can only be done on the Rovara website)");
}

function parseKeepUpToDateNever(typed: string | undefined): boolean {
  if (typed === undefined) return false;
  const value = typed.trim().toLowerCase().replaceAll("-", "_");
  if (value === "never") return true;
  if (value === "when_needed") throw agentXError("CONFIG_INVALID", "--keep-up-to-date only accepts never; letting Rovara update branches again can only be done on the Rovara website");
  throw agentXError("CONFIG_INVALID", "--keep-up-to-date must be never (letting Rovara update branches again can only be done on the Rovara website)");
}

function parseAddedReviewers(typed: readonly string[] | undefined): string[] {
  const reviewers: string[] = [];
  const seen = new Set<string>();
  for (const raw of typed ?? []) {
    const reviewer = raw.trim();
    if (reviewer === "") throw agentXError("CONFIG_INVALID", "--add-reviewer cannot be empty; give a GitHub username or org/team");
    if (!CodeSettingsSchema.shape.codeReviewers.safeParse([reviewer]).success) {
      throw agentXError("CONFIG_INVALID", `${terminalSafe(reviewer)} is not a valid reviewer name; use a GitHub username or org/team`);
    }
    const key = reviewer.toLowerCase();
    if (seen.has(key)) throw agentXError("CONFIG_INVALID", `reviewer ${terminalSafe(reviewer)} is named twice`);
    seen.add(key);
    reviewers.push(reviewer);
  }
  if (reviewers.length > CODE_REVIEWERS_MAX) {
    throw agentXError("CONFIG_INVALID", `a project can have at most ${CODE_REVIEWERS_MAX} required reviewers`);
  }
  return reviewers;
}

/** Validates the `merge-rules set` flags locally before any network call. */
export function parseMergeRulesChange(options: MergeRulesSetOptions): MergeRulesChange {
  const mergeMethod = parseMergeMethod(options.mergeMethod);
  const selfApprovalOff = parseSelfApprovalOff(options.selfApproval);
  const addReviewers = parseAddedReviewers(options.addReviewer);
  const keepUpToDateNever = parseKeepUpToDateNever(options.keepUpToDate);
  if (mergeMethod === undefined && addReviewers.length === 0 && !selfApprovalOff && !keepUpToDateNever) {
    throw agentXError("CONFIG_INVALID", "give at least one change: --merge-method <squash|merge>, --add-reviewer <name>, --self-approval off, or --keep-up-to-date never");
  }
  return { ...(mergeMethod === undefined ? {} : { mergeMethod }), addReviewers, selfApprovalOff, keepUpToDateNever };
}

type MergeRulesPatch = Partial<Pick<CodeSettings, "mergeMethod" | "codeReviewers" | "allowSelfApproval" | "keepUpToDate">>;

function planMergeRulesPatch(project: string, current: ReadCodeSettings, change: MergeRulesChange): { patch: MergeRulesPatch; diffLines: string[] } {
  const existing = new Set(current.codeReviewers.map((name) => name.toLowerCase()));
  for (const reviewer of change.addReviewers) {
    if (existing.has(reviewer.toLowerCase())) {
      throw agentXError("CONFIG_INVALID", `reviewer ${terminalSafe(reviewer)} is already a required reviewer for ${project}`);
    }
  }
  if (change.addReviewers.length > 0 && current.codeReviewers.length + change.addReviewers.length > CODE_REVIEWERS_MAX) {
    throw agentXError("CONFIG_INVALID", `a project can have at most ${CODE_REVIEWERS_MAX} required reviewers (currently ${current.codeReviewers.length}, adding ${change.addReviewers.length})`);
  }
  const patch: MergeRulesPatch = {};
  const diffLines: string[] = [];
  if (change.mergeMethod !== undefined && change.mergeMethod !== current.mergeMethod) {
    patch.mergeMethod = change.mergeMethod;
    diffLines.push(`  Merge method: ${current.mergeMethod} -> ${change.mergeMethod}`);
  }
  if (change.addReviewers.length > 0) {
    const nextReviewers = [...current.codeReviewers, ...change.addReviewers];
    patch.codeReviewers = nextReviewers;
    diffLines.push(`  Code reviewers: ${reviewersText(current.codeReviewers)} -> ${reviewersText(nextReviewers)}`);
  }
  if (change.selfApprovalOff && current.allowSelfApproval) {
    patch.allowSelfApproval = false;
    diffLines.push(`  Self-approval: ${selfApprovalText(current.allowSelfApproval)} -> no`);
  }
  if (change.keepUpToDateNever && current.keepUpToDate !== "never") {
    patch.keepUpToDate = "never";
    diffLines.push(`  Keep pull requests up to date: ${keepUpToDateText(current.keepUpToDate)} -> ${keepUpToDateText("never")}`);
  }
  return { patch, diffLines };
}

export async function projectMergeRulesSet(
  deps: DeveloperSessionDeps, env: string | undefined, typedProject: string, change: MergeRulesChange, io: ChangeIo,
): Promise<AppResult> {
  const project = projectName(typedProject);
  const read = await readMergeRules(deps, env, project);
  const { patch, diffLines } = planMergeRulesPatch(project, read.settings, change);
  if (diffLines.length === 0) {
    return result(read, { applied: false, ...read.routeAnswer }, `Merge rules for ${project} already match those settings; nothing changed.\n`);
  }
  io.tell(`This changes merge rules for ${project} (revision ${read.settings.revision}):`);
  for (const line of diffLines) io.tell(line);
  if (!await io.confirm("Apply this change?")) return result(read, { applied: false }, "Nothing changed.\n");
  const answer = await appRequest(deps, env, codeSettingsPath(project), {
    method: "PUT",
    body: { requestId: randomUUID(), expectedRevision: read.settings.revision, ...patch },
  });
  const updated = parsedResponse(answer.body);
  return result(answer, { applied: true, ...updated.routeAnswer }, `${rulesLines(`Updated merge rules for ${project}`, updated.settings).join("\n")}\n`);
}

export interface ProjectMergeRulesCommandContext {
  developerSession: () => DeveloperSessionDeps;
  developerEnv: (command: Command) => string | undefined;
  globalOptions: (command: Command) => { json: boolean };
  write: (text: string) => void;
  tell: (line: string) => void;
  confirmer: (yes: boolean) => (question: string) => Promise<boolean>;
}

export function registerProjectMergeRulesCommands(program: Command, context: ProjectMergeRulesCommandContext): void {
  const print = (command: Command, answer: AppResult) =>
    context.write(context.globalOptions(command).json ? formatSuccess({ env: answer.env, url: answer.url, ...answer.data }, true) : answer.text);
  const project = program.commands.find((command) => command.name() === "project") ?? program.command("project").description("AgentX projects");
  const mergeRules = project
    .command("merge-rules")
    .description("show or tighten a project's merge rules (merge method, required code reviewers, self-approval)")
    .argument("<project>", "the project's name")
    .action(async (typedProject: string, _options: unknown, command: Command) => {
      print(command, await projectMergeRules(context.developerSession(), context.developerEnv(command), typedProject));
    });
  mergeRules
    .command("set")
    .description("tighten a project's merge rules or change its merge method (project or company administrator); shows the change and asks first; to turn self-approval on or remove a reviewer, use the Rovara website")
    .argument("<project>", "the project's name")
    .option("--merge-method <method>", "how pull requests merge: squash or merge")
    .option("--add-reviewer <name>", "add a required GitHub reviewer (username or org/team; may be repeated; removing a reviewer can only be done on the Rovara website)", collect, [])
    .option("--self-approval <off>", "turn self-approval off (turning self-approval on can only be done on the Rovara website)")
    .option("--keep-up-to-date <never>", "stop Rovara updating pull request branches on its own: you update them on GitHub (it still tells you about conflicts; letting it update branches again can only be done on the Rovara website)")
    .option("--yes", "make the change without asking", false)
    .action(async (typedProject: string, options: MergeRulesSetOptions & { yes: boolean }, command: Command) => {
      const name = projectName(typedProject);
      const change = parseMergeRulesChange(options);
      const io: ChangeIo = { tell: context.tell, confirm: context.confirmer(options.yes) };
      print(command, await projectMergeRulesSet(context.developerSession(), context.developerEnv(command), name, change, io));
    });
}
