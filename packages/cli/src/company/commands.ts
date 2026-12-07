// #1613: `rovara company show` and `rovara company rename <name>`: the signed-in person's own company (GET and PUT /v1/dev/company/details, company-details-routes.ts).
// A person in no company is told so by the server in its own words; a member who is not an owner or admin is refused with the reason.
import { COMPANY_DETAILS_PATH, CompanyRenameBodySchema, REPORT_ORIGINS, REPORT_PAGE_DEFAULT, REPORT_PAGE_MAX, REPORT_PATHS, REPORT_STATES, agentXError } from "@agentx/contracts";
import type { Command } from "commander";
import { companyMembers, companyRemove, companyRole, type ChangeIo } from "./people.js";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { formatSuccess } from "../output.js";
import { appRequest, result, str, type AppResult, type Body } from "../session/app-request.js";
import { companyInvite, companyInviteResend, companyInviteWithdraw, companyInvites, inviteHours } from "./invites.js";
import { companyModel, companyModelSet, modelOrDefault } from "./engine-model.js";
import { companyLearningModel, companyLearningModelSet, learningModelOrDefault } from "./learning-model.js";
import { companyReportTasks, type ReportTasksFlags } from "./report-tasks.js";
import { companyStepModelClear, companyStepModelSet, companyStepModelSetup, companyStepModels, setupKindOf, stageOf, thinkingOf } from "./step-models.js";

const ROLE_WORDS: Record<string, string> = { owner: "owner", admin: "administrator", member: "member" };

function detailsText(body: Body, renamed: boolean): string {
  const members = typeof body.members === "number" ? body.members : 0;
  const count = `${members.toLocaleString("en-US")}${body.membersAtLeast === true ? "+" : ""} ${members === 1 && body.membersAtLeast !== true ? "member" : "members"}`;
  const name = body.name === null || body.name === undefined ? "(no name)" : str(body.name);
  return [
    ...(renamed ? [`Renamed your company to ${name}.`] : []),
    `Company: ${name}`,
    `  ID: ${str(body.companyId)}`,
    `  Your role: ${ROLE_WORDS[String(body.role)] ?? str(body.role)}`,
    `  Members: ${count}`,
  ].join("\n") + "\n";
}

export async function companyShow(deps: DeveloperSessionDeps, env: string | undefined): Promise<AppResult> {
  const answer = await appRequest(deps, env, COMPANY_DETAILS_PATH);
  return result(answer, answer.body, detailsText(answer.body, false));
}

export async function companyRename(deps: DeveloperSessionDeps, env: string | undefined, name: string): Promise<AppResult> {
  const body = CompanyRenameBodySchema.safeParse({ name });
  if (!body.success) throw agentXError("CONFIG_INVALID", "give the company's new name: 1 to 80 characters, with no control characters");
  const answer = await appRequest(deps, env, COMPANY_DETAILS_PATH, { method: "PUT", body: body.data });
  return result(answer, answer.body, detailsText(answer.body, true));
}

export interface CompanyCommandContext {
  developerSession: () => DeveloperSessionDeps;
  developerEnv: (command: Command) => string | undefined;
  globalOptions: (command: Command) => { json: boolean };
  write: (text: string) => void;
  /** #1648: where a change says what it will do (stderr), and how it asks first: with --yes it answers yes. */
  tell: (line: string) => void;
  confirmer: (yes: boolean) => (question: string) => Promise<boolean>;
}

export function registerCompanyCommands(program: Command, context: CompanyCommandContext): void {
  const print = (command: Command, answer: AppResult) => context.write(context.globalOptions(command).json ? formatSuccess({ env: answer.env, url: answer.url, ...answer.data }, true) : answer.text);
  const company = program.command("company").description("your company on this Rovara: its name, ID, your role, its members and invites, and the AI models its tasks run on");
  company
    .command("show")
    .description("show your company's name, ID, your role in it and how many members it has")
    .action(async (_options: unknown, command: Command) => print(command, await companyShow(context.developerSession(), context.developerEnv(command))));
  company
    .command("rename")
    .description("give your company a new name (a company owner or administrator only)")
    .argument("<name>", "the new name, 1 to 80 characters")
    .action(async (name: string, _options: unknown, command: Command) => print(command, await companyRename(context.developerSession(), context.developerEnv(command), name)));
  // #1647: invites (a company owner or administrator only).
  company
    .command("invite")
    .description("invite a teammate to your company as a member, by email; prints the one-time command they run to join (a company owner or administrator only)")
    .argument("<email>", "the email the teammate signs in with")
    .option("--expires-in-hours <hours>", "how long the invite works, 1 to 720 hours (default 168, one week)")
    .action(async (email: string, options: { expiresInHours?: string }, command: Command) => print(command, await companyInvite(context.developerSession(), context.developerEnv(command), email, inviteHours(options.expiresInHours))));
  const invites = company
    .command("invites")
    .description("list your company's invites: pending, joined, withdrawn and expired (a company owner or administrator only)")
    .option("--email <email>", "only the invites for this email")
    .action(async (options: { email?: string }, command: Command) => print(command, await companyInvites(context.developerSession(), context.developerEnv(command), options.email)));
  invites
    .command("withdraw")
    .description("withdraw an invite, so its command no longer works (a company owner or administrator only)")
    .argument("<email>", "the invited email (or the invite's full hash)")
    .action(async (email: string, _options: unknown, command: Command) => print(command, await companyInviteWithdraw(context.developerSession(), context.developerEnv(command), email)));
  invites
    .command("resend")
    .description("give a pending invite a new link and a new expiry; the old link stops working; prints the new one-time command (a company owner or administrator only)")
    .argument("<email>", "the invited email")
    .option("--expires-in-hours <hours>", "how long the new link works, 1 to 720 hours (default 168, one week)")
    .action(async (email: string, options: { expiresInHours?: string }, command: Command) => print(command, await companyInviteResend(context.developerSession(), context.developerEnv(command), email, inviteHours(options.expiresInHours))));
  registerPeopleCommands(company, context, print);
  registerModelCommands(company, context, print);
  registerReportCommands(company, context, print);
}

/** #1648: members, roles and removal (a company owner or administrator; the server checks the rules again). */
function registerPeopleCommands(company: Command, context: CompanyCommandContext, print: (command: Command, answer: AppResult) => void): void {
  const io = (yes: boolean): ChangeIo => ({ tell: context.tell, confirm: context.confirmer(yes) });
  const session = () => context.developerSession();
  company
    .command("members")
    .description("who is in your company: name, email, role, how they sign in and when they joined (a company owner or administrator only)")
    .option("--all", "also show people who were removed", false)
    .action(async (options: { all: boolean }, command: Command) => print(command, await companyMembers(session(), context.developerEnv(command), options)));
  company
    .command("role")
    .description("change a member's role to member, admin or owner (an owner or administrator; only an owner changes an owner or makes one); shows the change and asks first")
    .argument("<member>", "the member's email, name or person id")
    .argument("<role>", "member, admin or owner")
    .option("--yes", "make the change without asking", false)
    .action(async (member: string, role: string, options: { yes: boolean }, command: Command) => print(command, await companyRole(session(), context.developerEnv(command), member, role, io(options.yes))));
  company
    .command("remove")
    .description("remove a member from your company and hand what they own to you (or --to someone else); shows what moves and asks first")
    .argument("<member>", "the member's email, name or person id")
    .option("--to <member>", "the member who takes over their agents, chains, projects and open tasks (default: you)")
    .option("--yes", "make the change without asking", false)
    .action(async (member: string, options: { to?: string; yes: boolean }, command: Command) => print(command, await companyRemove(session(), context.developerEnv(command), member, options.to === undefined ? {} : { to: options.to }, io(options.yes))));
}

/** #1692-#1698: the company's model, learning model and each step's model (any member reads; a company owner or administrator changes; the server checks the rules again). */
function registerModelCommands(company: Command, context: CompanyCommandContext, print: (command: Command, answer: AppResult) => void): void {
  const io = (yes: boolean): ChangeIo => ({ tell: context.tell, confirm: context.confirmer(yes) });
  const session = () => context.developerSession();
  const model = company
    .command("model")
    .description("the AI model your company's tasks run on, where it comes from, and the models offered to your company now")
    .action(async (_options: unknown, command: Command) => print(command, await companyModel(session(), context.developerEnv(command))));
  model
    .command("set")
    .description("change the model your company's tasks run on, or go back to the install's default (a company owner or administrator); shows the change and asks first")
    .argument("[model-id]", "a model offered to your company (rovara company model lists them)")
    .option("--default", "go back to the install's default model", false)
    .option("--yes", "make the change without asking", false)
    .action(async (id: string | undefined, options: { default: boolean; yes: boolean }, command: Command) => {
      const chosen = modelOrDefault(id, options.default);
      print(command, await companyModelSet(session(), context.developerEnv(command), chosen, io(options.yes)));
    });
  const learningModel = company
    .command("learning-model")
    .description("the Claude model your company's lessons learn with, where it comes from, and the Claude models offered to your company now")
    .action(async (_options: unknown, command: Command) => print(command, await companyLearningModel(session(), context.developerEnv(command))));
  learningModel
    .command("set")
    .description("change the Claude model your company's lessons learn with, or go back to the install's default (a company owner or administrator); shows the change and asks first")
    .argument("[claude-model-id]", "a Claude model offered to your company (rovara company learning-model lists them)")
    .option("--default", "go back to the install's default learning model", false)
    .option("--yes", "make the change without asking", false)
    .action(async (id: string | undefined, options: { default: boolean; yes: boolean }, command: Command) => {
      const chosen = learningModelOrDefault(id, options.default);
      print(command, await companyLearningModelSet(session(), context.developerEnv(command), chosen, io(options.yes)));
    });
  const models = company
    .command("models")
    .description("the model each step of your company's tasks runs on (understand, plan, plan_check, build, code_review, security_review, pull_request), why, and its price")
    .action(async (_options: unknown, command: Command) => print(command, await companyStepModels(session(), context.developerEnv(command))));
  models
    .command("set")
    .description("set the model one step runs on (a company owner or administrator); steps that share a setting change together; shows the change and asks first")
    .argument("<step>", "understand, plan, plan_check, build, code_review, security_review or pull_request")
    .argument("<model-id>", "a model offered to your company (rovara company models lists them)")
    .option("--thinking <level>", "the thinking level: off, minimal, low, medium or high")
    .option("--fallback <model-id>", "a backup model offered to your company, used when the first cannot be")
    .option("--yes", "make the change without asking", false)
    .action(async (step: string, id: string, options: { thinking?: string; fallback?: string; yes: boolean }, command: Command) => {
      const stage = stageOf(step);
      const thinking = thinkingOf(options.thinking);
      const flags = { ...(thinking === undefined ? {} : { thinking }), ...(options.fallback === undefined ? {} : { fallback: options.fallback }) };
      print(command, await companyStepModelSet(session(), context.developerEnv(command), stage, id, flags, io(options.yes)));
    });
  models
    .command("setup")
    .description("choose your model setup: a pattern (balanced, lowest-cost, highest-assurance) with two models (Strong and Fast), or customize to set every step yourself (a company owner or administrator); shows the change and asks first")
    .argument("<pattern>", "balanced, lowest-cost, highest-assurance or customize")
    .option("--strong <model-id>", "the Strong model (default: the one already set, else Rovara's suggestion)")
    .option("--fast <model-id>", "the Fast model (default: the one already set, else Rovara's suggestion)")
    .option("--no-step-up", "do not let Rovara move one step to the Strong model when the checks still fail, an answer cannot be written in its format, or the change is High risk")
    .option("--yes", "make the change without asking", false)
    .action(async (pattern: string, options: { strong?: string; fast?: string; stepUp: boolean; yes: boolean }, command: Command) => {
      const kind = setupKindOf(pattern);
      const flags = { ...(options.strong === undefined ? {} : { strong: options.strong }), ...(options.fast === undefined ? {} : { fast: options.fast }), ...(options.stepUp ? {} : { stepUp: false }) };
      print(command, await companyStepModelSetup(session(), context.developerEnv(command), kind, flags, io(options.yes)));
    });
  models
    .command("clear")
    .description("clear the model set for one step, so it follows your company's model again (a company owner or administrator); shows the change and asks first")
    .argument("<step>", "understand, plan, plan_check, build, code_review, security_review or pull_request")
    .option("--yes", "make the change without asking", false)
    .action(async (step: string, options: { yes: boolean }, command: Command) => {
      const stage = stageOf(step);
      print(command, await companyStepModelClear(session(), context.developerEnv(command), stage, io(options.yes)));
    });
}

/** #1706: the company's cost and time report (a company owner or administrator only). */
function registerReportCommands(company: Command, context: CompanyCommandContext, print: (command: Command, answer: AppResult) => void): void {
  const report = company
    .command("report")
    .description("your company's cost and time report (a company owner or administrator only)");
  report
    .command("tasks")
    .description("list tasks that started in a time range, oldest first: start time, project, title, origin, state, first pull request, feature, cost, and optional time split (a company owner or administrator only)")
    .option("--from <time>", "start of the range (ISO time such as 2026-11-01 or 2026-11-01T00:00:00.000Z, or duration such as 7d; required unless --cursor is given)")
    .option("--to <time>", "end of the range (ISO time or duration; default: now)")
    .option("--project-name <name>", "only tasks in this project (does not clash with global --project)")
    .option("--origin <origin>", `where the task started: ${REPORT_ORIGINS.join(", ")}`)
    .option("--state <state>", `task state: ${REPORT_STATES.join(", ")}`)
    .option("--path <path>", `workflow path: ${REPORT_PATHS.join(", ")}`)
    .option("--limit <count>", `maximum rows per page, 1 to ${REPORT_PAGE_MAX} (default ${REPORT_PAGE_DEFAULT})`)
    .option("--cursor <cursor>", "continue from the next cursor printed by an earlier page")
    .action(async (options: ReportTasksFlags, command: Command) =>
      print(command, await companyReportTasks(context.developerSession(), context.developerEnv(command), options)));
}
