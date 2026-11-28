// #1648: a company owner or admin runs their company's people from the CLI, with the same rules as the website (owner decision 2026-11-28):
//   rovara company members [--all]                    GET  /v1/dev/company/members (every page)
//   rovara company role <member> <role> [--yes]       PUT  /v1/dev/company/members/{personId}/role
//   rovara company remove <member> [--to <member>]    GET  …/removal-preview, then POST …/removal (a fresh request id; the role seen fences the change)
// Invites are invites.ts (#1647). The server checks every rule again (live owner or admin, only an owner changes an owner, nobody changes themselves, one owner
// stays); its refusal is printed in its own words. A change prints what it will do on stderr and asks first, unless --yes.
import { randomUUID } from "node:crypto";
import { COMPANY_DETAILS_PATH, agentXError } from "@agentx/contracts";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { appRequest, result, seg, str, terminalSafe, type AppResult, type Body } from "../session/app-request.js";

const MEMBERS_PATH = "/v1/dev/company/members";
/** The most member pages one command reads (100 people each). */
const MAX_PAGES = 50;
const ROLES = ["member", "admin", "owner"] as const;
export type CompanyRole = (typeof ROLES)[number];
const ROLE_WORDS: Record<string, string> = { owner: "owner", admin: "administrator", member: "member" };
const METHOD_WORDS: Record<string, string> = { slack: "Slack", oidc: "company sign-in", github: "GitHub" };
export interface CompanyMemberView { personId: string; role: string; joinedAt: string; name?: string; email?: string; signsInWith?: string; revokedAt?: string }

const pad = (value: number) => String(value).padStart(2, "0");
/** A time as this computer's local clock: "2026-12-05 09:05". */
export function localTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return terminalSafe(iso);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}
const day = (iso: string) => localTime(iso).slice(0, 10);

const asMember = (value: unknown): CompanyMemberView | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.personId !== "string" || typeof row.role !== "string" || typeof row.joinedAt !== "string") return undefined;
  return {
    personId: row.personId, role: row.role, joinedAt: row.joinedAt,
    ...(typeof row.name === "string" ? { name: row.name } : {}), ...(typeof row.email === "string" ? { email: row.email } : {}),
    ...(typeof row.signsInWith === "string" ? { signsInWith: row.signsInWith } : {}), ...(typeof row.revokedAt === "string" ? { revokedAt: row.revokedAt } : {}),
  };
};

/** Every member of the signed-in person's company, page by page. */
async function allMembers(deps: DeveloperSessionDeps, env: string | undefined): Promise<{ env: string; url: string; members: CompanyMemberView[]; more: boolean }> {
  const members: CompanyMemberView[] = [];
  let cursor: string | undefined;
  let answer: Awaited<ReturnType<typeof appRequest>> | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    answer = await appRequest(deps, env, `${MEMBERS_PATH}?limit=100${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`);
    const rows = Array.isArray(answer.body.members) ? answer.body.members : [];
    for (const row of rows) { const member = asMember(row); if (member !== undefined) members.push(member); }
    cursor = answer.body.more === true && typeof answer.body.cursor === "string" ? answer.body.cursor : undefined;
    if (cursor === undefined) break;
  }
  return { env: answer!.env, url: answer!.url, members, more: cursor !== undefined };
}

const who = (member: CompanyMemberView) => {
  const name = member.name === undefined ? undefined : terminalSafe(member.name);
  const email = member.email === undefined ? undefined : terminalSafe(member.email);
  return name !== undefined && email !== undefined ? `${name} (${email})` : name ?? email ?? `person ${member.personId.slice(0, 12)}`;
};

/**
 * The live member a person typed: their email, their exact name, or their person id (64 hex characters, as `members --json` shows it).
 * None, or a name two people share, is refused with what to type instead.
 */
export function findMember(members: readonly CompanyMemberView[], typed: string): CompanyMemberView {
  const live = members.filter((member) => member.revokedAt === undefined);
  const key = typed.trim();
  const lower = key.toLowerCase();
  const byId = live.filter((member) => member.personId === lower);
  const byEmail = live.filter((member) => member.email?.toLowerCase() === lower);
  const byName = live.filter((member) => member.name?.toLowerCase() === lower);
  const found = byId.length > 0 ? byId : byEmail.length > 0 ? byEmail : byName;
  if (found.length === 1) return found[0]!;
  if (found.length > 1) throw agentXError("CONFIG_INVALID", `${found.length} members are called ${terminalSafe(key)}; name them by email instead (rovara company members shows each one's)`);
  throw agentXError("NOT_FOUND", `no member of your company is ${terminalSafe(key)}; rovara company members lists who is in it`);
}

/** #1673: the live member of the signed-in person's company that `typed` names (email, exact name or person id, as findMember), and how a line names them. */
export async function companyMember(deps: DeveloperSessionDeps, env: string | undefined, typed: string): Promise<{ member: CompanyMemberView; who: string }> {
  const member = findMember((await allMembers(deps, env)).members, typed);
  return { member, who: who(member) };
}

async function companyName(deps: DeveloperSessionDeps, env: string | undefined): Promise<{ env: string; url: string; name: string; companyId: string }> {
  const details = await appRequest(deps, env, COMPANY_DETAILS_PATH);
  return { env: details.env, url: details.url, name: details.body.name === null || details.body.name === undefined ? "your company" : str(details.body.name), companyId: str(details.body.companyId) };
}

// ---- members

function memberLine(member: CompanyMemberView): string {
  const parts = [`  ${who(member)}`, ROLE_WORDS[member.role] ?? terminalSafe(member.role)];
  if (member.signsInWith !== undefined) parts.push(`signs in with ${METHOD_WORDS[member.signsInWith] ?? terminalSafe(member.signsInWith)}`);
  parts.push(`joined ${day(member.joinedAt)}`);
  if (member.revokedAt !== undefined) parts.push(`removed ${day(member.revokedAt)}`);
  return parts.join(", ");
}

export async function companyMembers(deps: DeveloperSessionDeps, env: string | undefined, options: { all: boolean }): Promise<AppResult> {
  const listed = await allMembers(deps, env);
  const shown = options.all ? listed.members : listed.members.filter((member) => member.revokedAt === undefined);
  const lines = shown.length === 0 ? ["Your company has no members to show."] : [`${shown.length} ${shown.length === 1 ? "member" : "members"}:`, ...shown.map(memberLine)];
  if (listed.more) lines.push(`More members are not shown (the first ${MAX_PAGES * 100}).`);
  return result(listed, { members: shown, more: listed.more }, `${lines.join("\n")}\n`);
}

// ---- role and removal

export interface ChangeIo {
  /** Says what the change will do (stderr), before asking. */
  tell(line: string): void;
  /** Asks "Apply this change?"; true goes ahead. With --yes it answers yes. */
  confirm(question: string): Promise<boolean>;
}

const declined = (env: string, url: string): AppResult => result({ env, url }, { applied: false }, "Nothing changed.\n");

export async function companyRole(deps: DeveloperSessionDeps, env: string | undefined, typed: string, role: string, io: ChangeIo): Promise<AppResult> {
  if (!(ROLES as readonly string[]).includes(role)) throw agentXError("CONFIG_INVALID", "the role is member, admin or owner");
  const listed = await allMembers(deps, env);
  const member = findMember(listed.members, typed);
  if (member.role === role) return result(listed, { applied: false, personId: member.personId, role }, `${who(member)} is already ${ROLE_WORDS[role]}.\n`);
  const company = await companyName(deps, env);
  io.tell(`This changes ${who(member)}'s role in ${company.name} from ${ROLE_WORDS[member.role] ?? terminalSafe(member.role)} to ${ROLE_WORDS[role]}.`);
  if (!await io.confirm("Apply this change?")) return declined(listed.env, listed.url);
  const answer = await appRequest(deps, env, `${MEMBERS_PATH}/${seg(member.personId)}/role`, { method: "PUT", body: { role } });
  return result(answer, { applied: true, personId: member.personId, role }, `${who(member)}'s role in ${company.name} is now ${ROLE_WORDS[role]}.\n`);
}

const count = (value: unknown, one: string, many: string) => { const n = typeof value === "number" ? value : 0; return `${n} ${n === 1 ? one : many}`; };
const names = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map(terminalSafe) : []);

const objectOf = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? value as Record<string, unknown> : {});

/** What the removal preview says the removal will do, as the lines shown before the question. */
function removalLines(member: CompanyMemberView, company: string, preview: Body, to: string): string[] {
  const handOver = objectOf(preview.handOver);
  const owned = names(preview.ownedProjects), granted = names(preview.projectGrants);
  const lines = [`This removes ${who(member)} (${ROLE_WORDS[str(preview.role)] ?? terminalSafe(str(preview.role))}) from ${company}: their sign-ins end and their access to ${company}'s projects is taken away.`];
  if (granted.length > 0) lines.push(`  Project access they lose: ${granted.join(", ")}.`);
  lines.push(`  ${to} takes over ${count(handOver.agents, "agent", "agents")}, ${count(handOver.chains, "chain", "chains")}, ${count(handOver.projects, "project", "projects")}${owned.length > 0 ? ` (${owned.join(", ")})` : ""} and ${count(handOver.tasks, "open task", "open tasks")}.`);
  if (typeof handOver.tasksLeft === "number" && handOver.tasksLeft > 0) lines.push(`  ${count(handOver.tasksLeft, "open task", "open tasks")} cannot be handed over and will stay without an owner.`);
  if (typeof preview.awaitingTheirDecision === "number" && preview.awaitingTheirDecision > 0) lines.push(`  ${count(preview.awaitingTheirDecision, "task is", "tasks are")} waiting on their decision.`);
  return lines;
}

export async function companyRemove(deps: DeveloperSessionDeps, env: string | undefined, typed: string, options: { to?: string }, io: ChangeIo): Promise<AppResult> {
  const listed = await allMembers(deps, env);
  const member = findMember(listed.members, typed);
  const successor = options.to === undefined ? undefined : findMember(listed.members, options.to);
  const preview = (await appRequest(deps, env, `${MEMBERS_PATH}/${seg(member.personId)}/removal-preview${successor === undefined ? "" : `?successorId=${seg(successor.personId)}`}`)).body;
  if (preview.mayRemove === false) throw agentXError("FORBIDDEN", member.role === "owner" ? "only an owner can remove an owner" : "you cannot remove this member");
  const company = await companyName(deps, env);
  const named = objectOf(preview.successor).name;
  const to = typeof named === "string" ? terminalSafe(named) : successor !== undefined ? who(successor) : "you";
  for (const line of removalLines(member, company.name, preview, to)) io.tell(line);
  if (!await io.confirm("Apply this change?")) return declined(listed.env, listed.url);
  const answer = await appRequest(deps, env, `${MEMBERS_PATH}/${seg(member.personId)}/removal`, {
    method: "POST", body: { requestId: randomUUID(), expectedRole: str(preview.role), ...(successor === undefined ? {} : { successorId: successor.personId }) },
  });
  const moved = objectOf(answer.body.moved);
  return result(answer, { applied: true, personId: member.personId, ...answer.body },
    `Removed ${who(member)} from ${company.name}. ${to === "you" ? "You took" : `${to} took`} over ${count(moved.agents, "agent", "agents")}, ${count(moved.chains, "chain", "chains")}, ${count(moved.projects, "project", "projects")} and ${count(moved.tasks, "open task", "open tasks")}.\n`);
}
