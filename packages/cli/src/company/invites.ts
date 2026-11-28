// #1647: a company owner or admin invites a teammate from the terminal (the company pre-approval routes, developer-routes.ts companyPreapprovalRoute).
//
//   rovara company invite <email> [--expires-in-hours N]   POST   /v1/dev/company/preapprovals   -> the invite, shown once, and the command the teammate runs
//   rovara company invites [--email <email>]                GET    /v1/dev/company/preapprovals   -> the company's invites, newest first
//   rovara company invites withdraw <email>                 DELETE /v1/dev/company/preapprovals/{emailHash}
//   rovara company invites resend <email> [--expires-in-hours N]  POST /v1/dev/company/preapprovals/{emailHash}/resend -> a new link, shown once (#1648)
//
// Rovara keeps only a hash of each invited email, so the list names invites by that hash; the email is hashed here the same way to find one.
// The teammate redeems the invite with `rovara login <url> --company <id> --invite <secret>` (developer/login.ts), signing in with the invited email.
import {
  CLI_COMMAND_NAME, CLI_PACKAGE_NAME, COMPANY_DETAILS_PATH, COMPANY_PREAPPROVALS_PATH, CompanyDetailsViewSchema, CompanyInviteEmailHashSchema, CompanyPreapprovalCreatedSchema,
  CompanyPreapprovalListSchema, agentXError, companyInviteEmailHash, type CompanyPreapprovalList, type CompanyPreapprovalView,
} from "@agentx/contracts";
import { z } from "zod";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { ReportedFailure } from "../output.js";
import { appRequest, result, terminalSafe, type AppResult } from "../session/app-request.js";

/** One week unless the inviter says otherwise. */
export const DEFAULT_INVITE_HOURS = 168;
const Email = z.string().trim().min(3).max(320).email();
const ADMIN_ONLY = "Only a company owner or admin can invite people or see the company's invites.";
const UNEXPECTED = `AgentX answered with something unexpected; try again, or upgrade: npx ${CLI_PACKAGE_NAME}@latest whoami`;

function inviteEmail(email: string): string {
  const parsed = Email.safeParse(email);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "give the teammate's email address, for example dev@example.com");
  return parsed.data;
}

export function inviteHours(value: string | undefined): number {
  if (value === undefined) return DEFAULT_INVITE_HOURS;
  const hours = /^\d{1,3}$/u.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw agentXError("CONFIG_INVALID", "--expires-in-hours takes a whole number of hours from 1 to 720 (30 days)");
  return hours;
}

/** An email, or the hash `company invites` shows for one (the whole 64 characters). */
function emailHashOf(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (CompanyInviteEmailHashSchema.safeParse(trimmed).success) return trimmed;
  return companyInviteEmailHash(inviteEmail(value));
}

/** The broker adds its request's id to every answer; the schemas here are the route's own fields. */
function routeFields(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([key]) => key !== "requestId"));
}

const when = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const STATUS_WORDS: Record<CompanyPreapprovalView["status"], string> = { pending: "pending", used: "joined", withdrawn: "withdrawn", expired: "expired" };

function inviteLine(invite: CompanyPreapprovalView): string {
  const times = invite.status === "used" && invite.usedAt !== undefined ? `joined ${when(invite.usedAt)}`
    : invite.status === "pending" ? `made ${when(invite.createdAt)}, ends ${when(invite.expiresAt)}`
      : invite.status === "expired" ? `ended ${when(invite.expiresAt)}` : `made ${when(invite.createdAt)}`;
  return `  ${STATUS_WORDS[invite.status].padEnd(9)}  ${invite.emailHash.slice(0, 12)}  ${invite.role.padEnd(6)}  ${times}`;
}

async function companyOf(deps: DeveloperSessionDeps, env: string | undefined): Promise<{ companyId: string; name: string | null }> {
  const answer = await appRequest(deps, env, COMPANY_DETAILS_PATH);
  const details = CompanyDetailsViewSchema.safeParse(routeFields(answer.body));
  if (!details.success) throw agentXError("RUNTIME_UNAVAILABLE", UNEXPECTED);
  if (details.data.role === "member") throw new ReportedFailure("FORBIDDEN", ADMIN_ONLY, 1);
  return { companyId: details.data.companyId, name: details.data.name };
}

async function inviteList(deps: DeveloperSessionDeps, env: string | undefined): Promise<{ env: string; url: string; list: CompanyPreapprovalList }> {
  const answer = await appRequest(deps, env, COMPANY_PREAPPROVALS_PATH);
  const list = CompanyPreapprovalListSchema.safeParse(routeFields(answer.body));
  if (!list.success) throw agentXError("RUNTIME_UNAVAILABLE", UNEXPECTED);
  return { env: answer.env, url: answer.url, list: list.data };
}

export async function companyInvite(deps: DeveloperSessionDeps, env: string | undefined, email: string, hours: number): Promise<AppResult> {
  const address = inviteEmail(email);
  const company = await companyOf(deps, env);
  const hash = companyInviteEmailHash(address);
  // The server refuses a second live invite for one email without saying why; say it here, with the way out.
  const pending = (await inviteList(deps, env)).list.invites.find((invite) => invite.emailHash === hash && invite.status === "pending");
  if (pending !== undefined) {
    throw agentXError("CONFIG_INVALID", `${address} already has an invite that ends ${when(pending.expiresAt)}. To send them a new link: ${CLI_COMMAND_NAME} company invites resend ${address}`);
  }
  const answer = await appRequest(deps, env, COMPANY_PREAPPROVALS_PATH, { method: "POST", body: { email: address, role: "member", expiresInHours: hours } });
  const created = CompanyPreapprovalCreatedSchema.safeParse(routeFields(answer.body));
  if (!created.success) throw agentXError("RUNTIME_UNAVAILABLE", UNEXPECTED);
  return inviteMade(answer, company, address, hash, created.data.invite, `Invited ${address} to ${companyNameOf(company)} as a member.`);
}

const companyNameOf = (company: { name: string | null }) => (company.name === null ? "your company" : terminalSafe(company.name));

/** What an invite (made, or given a new link) prints: the one-time command the teammate runs. */
function inviteMade(answer: { env: string; url: string }, company: { companyId: string; name: string | null }, address: string, hash: string, invite: { secret: string; expiresAt: string }, first: string): AppResult {
  const { secret, expiresAt } = invite;
  const command = `npx ${CLI_PACKAGE_NAME}@latest login ${answer.url} --company ${company.companyId} --invite ${secret}`;
  const text = [
    `${first} The invite works once and ends ${when(expiresAt)}.`,
    "Send them this command to run on their computer. It is shown only now, so copy it:",
    "",
    `  ${command}`,
    "",
    `They sign in with GitHub or your company login, using the email ${address}. Slack works for an invite only from this Rovara's own Slack workspace.`,
    `To see your invites: ${CLI_COMMAND_NAME} company invites. To withdraw this one: ${CLI_COMMAND_NAME} company invites withdraw ${address}`,
  ].join("\n") + "\n";
  return result(answer, { companyId: company.companyId, email: address, emailHash: hash, role: "member", expiresAt, invite: secret, command }, text);
}

/**
 * #1648: a pending invite gets a new link and a new expiry; the old link stops working. Rovara keeps only the email's hash, so the address is the one the
 * person typed (the server matches it by hash). Only a pending invite can be resent; anything else is the server's one "not found", said here with the way out.
 */
export async function companyInviteResend(deps: DeveloperSessionDeps, env: string | undefined, email: string, hours: number): Promise<AppResult> {
  const address = inviteEmail(email);
  const company = await companyOf(deps, env);
  const hash = companyInviteEmailHash(address);
  let answer: Awaited<ReturnType<typeof appRequest>>;
  try {
    answer = await appRequest(deps, env, `${COMPANY_PREAPPROVALS_PATH}/${hash}/resend`, { method: "POST", body: { expiresInHours: hours } });
  } catch (error) {
    if (error instanceof ReportedFailure && error.failureCode === "NOT_FOUND") {
      throw new ReportedFailure("NOT_FOUND", `${address} has no pending invite to resend (it may have been used, withdrawn or have ended). To invite them again: ${CLI_COMMAND_NAME} company invite ${address}`, error.exitCode);
    }
    throw error;
  }
  const created = CompanyPreapprovalCreatedSchema.safeParse(routeFields(answer.body));
  if (!created.success) throw agentXError("RUNTIME_UNAVAILABLE", UNEXPECTED);
  return inviteMade(answer, company, address, hash, created.data.invite, `Sent ${address} a new invite link to ${companyNameOf(company)}; the old one no longer works.`);
}

export async function companyInvites(deps: DeveloperSessionDeps, env: string | undefined, email: string | undefined): Promise<AppResult> {
  const hash = email === undefined ? undefined : emailHashOf(email);
  const answer = await inviteList(deps, env);
  const invites = hash === undefined ? answer.list.invites : answer.list.invites.filter((invite) => invite.emailHash === hash);
  const lines = invites.length === 0
    ? [hash === undefined ? "Your company has no invites." : "No invites for that email."]
    : [`Invites (Rovara keeps only a hash of each email; find one with --email <email>):`, ...invites.map(inviteLine)];
  if (answer.list.more && hash === undefined) lines.push("More invites are not shown.");
  return result(answer, { invites, more: answer.list.more }, lines.join("\n") + "\n");
}

export async function companyInviteWithdraw(deps: DeveloperSessionDeps, env: string | undefined, emailOrHash: string): Promise<AppResult> {
  const hash = emailHashOf(emailOrHash);
  let answer: Awaited<ReturnType<typeof appRequest>>;
  try {
    answer = await appRequest(deps, env, `${COMPANY_PREAPPROVALS_PATH}/${hash}`, { method: "DELETE" });
  } catch (error) {
    // The server answers one "not found" for no invite, another company's, and a caller who is not an owner or admin.
    if (error instanceof ReportedFailure && error.failureCode === "NOT_FOUND") throw new ReportedFailure("NOT_FOUND", "No invite to withdraw for that email in your company (only a company owner or admin can withdraw one).", error.exitCode);
    throw error;
  }
  return result(answer, { emailHash: hash, withdrawn: true }, "Withdrew the invite. Its command no longer works.\n");
}
