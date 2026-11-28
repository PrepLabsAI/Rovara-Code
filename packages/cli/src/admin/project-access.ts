// #1673: `rovara admin project grant|revoke`, as the person signed in with `rovara login`, through the project member routes the website uses:
//   PUT    /v1/dev/client/projects/{project}/members/{developerId}   give a person access to the project (a developer grant)
//   DELETE /v1/dev/client/projects/{project}/members/{developerId}   take it away
// The server checks the rights again (a company owner or admin, or the project's administrator) and finds the person only in the caller's own company. A developer ID or a
// Slack user ID goes to the route as it is; an email or a name is looked up in the company's member list, as `rovara company role` does. The change says what it will do
// on stderr and asks first, unless --yes.
import { SlackUserIdSchema } from "@agentx/contracts";
import { companyMember, type ChangeIo } from "../company/people.js";
import { developerAccessToken, type DeveloperSessionDeps } from "../developer/session.js";
import { appRequest, result, seg, str, type AppResult } from "../session/app-request.js";

const DEVELOPER_ID = /^[a-f0-9]{64}$/;

/** The person a grant or revoke names: what the route takes for them, and how the lines say who. */
async function personNamed(deps: DeveloperSessionDeps, env: string | undefined, typed: string): Promise<{ ref: string; who: string }> {
  const value = typed.trim();
  if (DEVELOPER_ID.test(value.toLowerCase())) return { ref: value.toLowerCase(), who: `developer ${value.slice(0, 12).toLowerCase()}` };
  if (SlackUserIdSchema.safeParse(value).success) return { ref: value, who: `Slack user ${value}` };
  const { member, who } = await companyMember(deps, env, value);
  return { ref: member.personId, who };
}

const OUTCOME_TEXT: Record<string, (who: string, project: string) => string> = {
  granted: (who, project) => `${who} can now hand tasks to ${project}.`,
  already_member: (who, project) => `${who} already had access to ${project}; nothing changed.`,
  revoked: (who, project) => `${who} no longer has access to ${project}.`,
  not_member: (who, project) => `${who} had no access to ${project} to take away; nothing changed.`,
};

export async function projectAccessChange(
  deps: DeveloperSessionDeps, env: string | undefined, input: { action: "grant" | "revoke"; project: string; developer: string }, io: ChangeIo,
): Promise<AppResult> {
  // Signed in first, so a missing `rovara login` is said before anything is looked up or asked.
  const session = await developerAccessToken(deps, env);
  const signedIn = { env: session.env, url: session.entry.url };
  const person = await personNamed(deps, env, input.developer);
  io.tell(input.action === "grant"
    ? `This gives ${person.who} access to project ${input.project}: they can hand it tasks from an AI tool.`
    : `This takes ${person.who}'s access to project ${input.project} away.`);
  if (!await io.confirm("Apply this change?")) return result(signedIn, { applied: false }, "Nothing changed.\n");
  const answer = await appRequest(deps, env, `/v1/dev/client/projects/${seg(input.project)}/members/${seg(person.ref)}`, { method: input.action === "grant" ? "PUT" : "DELETE" });
  const outcome = str(answer.body.outcome);
  const text = OUTCOME_TEXT[outcome]?.(person.who, input.project) ?? `The project's members changed (${outcome}).`;
  return result(answer, { applied: true, project: input.project, developerId: str(answer.body.developerId), outcome }, `${text}\n`);
}
