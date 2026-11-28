// #1613: `rovara company show` and `rovara company rename <name>`: the signed-in person's own company (GET and PUT /v1/dev/company/details, company-details-routes.ts).
// A person in no company is told so by the server in its own words; a member who is not an owner or admin is refused with the reason.
import { COMPANY_DETAILS_PATH, CompanyRenameBodySchema, agentXError } from "@agentx/contracts";
import type { Command } from "commander";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { formatSuccess } from "../output.js";
import { appRequest, result, str, type AppResult, type Body } from "../session/app-request.js";
import { companyInvite, companyInviteWithdraw, companyInvites, inviteHours } from "./invites.js";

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
}

export function registerCompanyCommands(program: Command, context: CompanyCommandContext): void {
  const print = (command: Command, answer: AppResult) => context.write(context.globalOptions(command).json ? formatSuccess({ env: answer.env, url: answer.url, ...answer.data }, true) : answer.text);
  const company = program.command("company").description("your company on this Rovara: its name, ID, your role, how many members it has, and inviting teammates");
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
}
