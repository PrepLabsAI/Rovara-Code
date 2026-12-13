// The people who follow a task on the web (a `web` binding each): the owner and co-owners (`owner`), the followers and commenters (`follower`), and the company's admins while a plan waits at the spending rule (`admin`). What each role is told
// is `decide.ts`'s; the delivery re-checks each person's live access before it sends. JOURNEY-CODE (J8): the project's own maintainers are told too (an `admin` binding each): a plan waits on whoever may decide it, and the project's
// administrators are among them, so they were never told and the asker had to chase them by hand.
import { SessionIdSchema, agentSessionKey, planNeedsAdmin, type AgentSessionRecord, type DocumentStore, type OrgId } from "@agentx/contracts";
import { estimateHighUsdOf } from "../decisions/waiting-index.js";
import { SessionStore } from "../sessions/store.js";

export type WebRole = "owner" | "follower" | "admin";
/** A word to a person that is not the task's status, kept on the task: the asker's reminder to the admins, an admin's stop of the owner's task. `id` is stable, so it is told once. */
export interface WebNote { id: string; role: WebRole; kind: "plan_admin_reminder" | "stopped_by_admin"; by: string; /** When it was made: a person first seen now is not told a note older than the first-sight window (a rollout). */ at?: string | undefined }
export interface WebPerson { id: string; role: WebRole }
/** The task's co-owners and commenters, as the ids the queue's rows and the inbox use. */
export interface PeopleRecipients { owners: readonly string[]; commenters: readonly string[] }
export type PeopleOf = (session: AgentSessionRecord) => Promise<PeopleRecipients>;

const PERSON = /^[a-f0-9]{64}$/u;
const PEOPLE_MAX = 50;
const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && PERSON.test(id)) : []);

/** The session's followers (the hosted product's `FOLLOWER#<person>` rows on the session's partition). A row that is not shaped like a person is left out. */
async function followerRows(store: Pick<DocumentStore, "query">, session: AgentSessionRecord): Promise<string[]> {
  const key = agentSessionKey(session.orgId, session.sessionId, "FOLLOWER#");
  const page = await store.query({ pk: key.pk, sk: { op: "beginsWith", prefix: "FOLLOWER#" }, limit: PEOPLE_MAX });
  return page.items.flatMap((item) => (/^FOLLOWER#[a-f0-9]{64}$/u.test(item.sk) ? [item.sk.slice("FOLLOWER#".length)] : []));
}

/** The session's owner and co-owners as `owner`, its followers and commenters as `follower`. A People list that cannot be read tells the others as before. */
export async function sessionPeople(store: Pick<DocumentStore, "query">, session: AgentSessionRecord, peopleOf?: PeopleOf): Promise<WebPerson[]> {
  const people = await peopleOf?.(session).catch(() => undefined);
  const owners = [session.owner.developerId, ...ids(people?.owners)];
  const followers = [...await followerRows(store, session), ...ids(people?.commenters)];
  const seen = new Set<string>();
  return [...owners.map((id) => ({ id, role: "owner" as const })), ...followers.map((id) => ({ id, role: "follower" as const }))].filter((person) => !seen.has(person.id) && seen.add(person.id)).slice(0, PEOPLE_MAX);
}

const ADMINS_MAX = 20;
const overAdminRule = (record: object): boolean => { const closed = (record as { closedAt?: unknown }).closedAt; return (closed === undefined || closed === null) && planNeedsAdmin(estimateHighUsdOf(record)); };

/**
 * Who follows a task on the web now: its people, and the company's live admins while the open task's plan is over the spending rule (waiting on them or not: an admin's view says "needs you" only while it waits, so what they last saw
 * moves back to Working when the wait ends and a second wait, after a re-plan, is told again). Anyone not named is told nothing, so a person removed hears no more.
 */
export function webPeopleOf(deps: {
  store: Pick<DocumentStore, "get" | "put" | "query">; orgId: OrgId; peopleOf?: PeopleOf | undefined; admins?: (() => Promise<ReadonlyArray<{ noticeId: string }>>) | undefined;
  /** The ids of the people who hold the project's administrator grant now (who may approve a plan of the project). A read that fails tells the others as before. */
  approvers?: ((project: string) => Promise<readonly string[]>) | undefined;
}) {
  return async ({ sessionId, record }: { sessionId: string; record: object }): Promise<WebPerson[]> => {
    const session = await new SessionStore(deps.store).get(deps.orgId, SessionIdSchema.parse(sessionId));
    if (session === undefined || session.subject.kind !== "task") return [];
    const people = await sessionPeople(deps.store, session, deps.peopleOf);
    const admins = deps.admins === undefined || !overAdminRule(record) ? [] : (await deps.admins()).slice(0, ADMINS_MAX);
    const named = new Set(people.map((person) => person.id));
    const companyAdmins = admins.filter((admin) => !named.has(admin.noticeId)).map((admin) => ({ id: admin.noticeId, role: "admin" as const }));
    for (const admin of companyAdmins) named.add(admin.id);
    const project = (record as { project?: unknown; closedAt?: unknown }).project;
    const open = (record as { closedAt?: unknown }).closedAt === undefined || (record as { closedAt?: unknown }).closedAt === null;
    const maintainers = deps.approvers === undefined || !open || typeof project !== "string" ? [] : ids(await deps.approvers(project).catch(() => undefined)).slice(0, ADMINS_MAX);
    return [...people, ...companyAdmins, ...maintainers.filter((id) => !named.has(id)).map((id) => ({ id, role: "admin" as const }))];
  };
}
