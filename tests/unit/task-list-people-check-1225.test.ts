// ONE-PLAN 1225 (A): the people check of a task list, on the real route wiring (`developerTaskRouteDependencies`: the real `checkTaskPerson`, its identity, membership, grant, project and Slack-workspace reads, over one fake table). A page of 20
// rows is judged three times each, the way the check is asked on beta; the table counts every read that reaches it.
// Held here: (1) the check RUNS for every row and every call and only the stored rows it reads are kept, for the one list request; (2) the read count of a request that includes the people check is pinned, so a repeat cannot come back
// unseen; (3) two companies and two people, one after the other and at the same time on one warm process, share nothing, and each gets the answer they would get with no memo at all; (4) a person removed between two requests is refused on the next;
// (5) a row a person may not see stays hidden when it follows ones they may; (6) a write in the request (the first sight of a person) empties what was kept; (7) a read that failed is not kept; (8) the worst staleness: a change in the middle
// of one request reaches only rows whose data was not yet read, and is seen by the very next request.
import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { companyMembershipFromDynamo } from "../../packages/broker/src/aws/company-check.js";
import { developerTaskRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { withRequestReadMemo } from "../../packages/broker/src/core/request-read-memo.js";
import type { DeveloperTaskRecord } from "../../packages/broker/src/developer/task-records.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { companyProjectRow } from "../support/company-layout-projects.js";
import { T0 } from "../support/developer-fakes.js";

const GH = "https://github.com";
const CO_A = `org_${"a".repeat(20)}`;
const CO_B = `org_${"b".repeat(20)}`;
const SLACK_USER = "U0SAMSLACK";
const CREATED = new Date(T0 - 60_000).toISOString();
const ROWS = 20;
const taskId = (company: string, row: number) => `${company === CO_A ? "aaaaaaaa" : "bbbbbbbb"}-0000-4000-8000-${String(row).padStart(12, "0")}`;
const idOf = (subject: string) => ownerKeyForSubject(GH, subject);
/** Gale belongs to company A, Hana to company B; Ira belongs to A and holds a grant on no project. */
const GALE = { subject: "gh-gale", id: idOf("gh-gale"), name: "Gale", company: CO_A };
const HANA = { subject: "gh-hana", id: idOf("gh-hana"), name: "Hana", company: CO_B };
const IRA = { subject: "gh-ira", id: idOf("gh-ira"), name: "Ira", company: CO_A };
/** Juno belongs to A too, holds the payments grant, and is on no task yet. */
const JUNO = { subject: "gh-juno", id: idOf("gh-juno"), name: "Juno", company: CO_A };
type Who = typeof GALE;

/** A hosted, unshared task of a Slack-linked person on a project: the people check reads the project, the company's Slack workspaces and the person's grants for it. Rows 17 to 19 are on "ledger", where nobody holds a grant. */
const projectOf = (row: number) => row >= ROWS - 3 ? "ledger" : "payments";
const taskOf = (company: string, owner: Who, row: number): DeveloperTaskRecord => ({
  pk: `DEVTASK#${taskId(company, row)}`, sk: "META", entityType: "DEVELOPER_TASK", taskId: taskId(company, row), developerId: owner.id, provider: "rovara-sign-in", developerName: owner.name, slackUserId: SLACK_USER,
  client: "web", project: projectOf(row), title: "Task", workspaceId: `workspace-${taskId(company, row)}`, ownerKey: "f".repeat(64), conversationId: "conversation", startingRevision: 1,
  charge: { member: { pk: "member", sk: "counter" }, organization: { pk: "organization", sk: "counter" } }, shared: false, createdAt: CREATED, updatedAt: CREATED, companyId: company,
  workflow: { revision: 7, stage: "PLAN_REVIEW", state: "WAITING" },
}) as unknown as DeveloperTaskRecord;
const OWNERS: Record<string, Who> = { [CO_A]: GALE, [CO_B]: HANA };

const requestOf = new AsyncLocalStorage<string>();

/** One table holding both companies; every send that reaches it is noted with the request that made it (and what it is). */
function world() {
  const db = new FakeDynamoDb();
  const reads: Array<{ request: string; name: string; key: string }> = [];
  const writes: string[] = [];
  for (const who of [GALE, HANA, IRA, JUNO]) {
    db.set({ pk: `DEVELOPER#${who.id}`, sk: "META", developerId: who.id, provider: "github", issuer: GH, subject: who.subject, displayName: who.name, firstSignInAt: CREATED, lastSignInAt: CREATED, revoked: false, ...(who === JUNO ? {} : { slackUserId: SLACK_USER }) });
    db.set({ pk: `COMPANY_MEMBER#${who.id}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: who.id, companyId: who.company, role: "member", joinedAt: CREATED });
  }
  for (const company of [CO_A, CO_B]) {
    for (const project of ["payments", "ledger"]) db.set(companyProjectRow(company, project, 7, {}));
    for (let row = 0; row < ROWS; row++) db.set(taskOf(company, OWNERS[company]!, row) as unknown as Record<string, unknown>);
  }
  db.set({ pk: `ORG#${CO_A}#MEMBER#${GALE.id}`, sk: "PROJECT#payments", projectName: "payments", role: "developer" });
  db.set({ pk: `ORG#${CO_B}#MEMBER#${HANA.id}`, sk: "PROJECT#payments", projectName: "payments", role: "developer" });
  db.set({ pk: `ORG#${CO_A}#MEMBER#${JUNO.id}`, sk: "PROJECT#payments", projectName: "payments", role: "developer" });
  const original = db.send.bind(db) as (command: never) => Promise<unknown>;
  (db as unknown as { send: unknown }).send = (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = command.constructor.name;
    if (/^(Put|Update|Delete|TransactWrite)/u.test(name)) writes.push(name);
    else reads.push({ request: requestOf.getStore() ?? "-", name, key: JSON.stringify(command.input.Key ?? command.input.ExpressionAttributeValues) });
    return original(command as never);
  };
  const developer = { signInTableName: "signin", issuer: "https://code.example.test", companies: companyMembershipFromDynamo(db, "signin") };
  /** The route dependencies of one person's request (the same shape the deployed broker builds for it). */
  const depsOf = (who: Who) => developerTaskRouteDependencies({ documentClient: db, tableName: "state", developer, now: () => T0, tasks: {}, workspaces: { requireCompany: async () => who.company } } as never,
    { developerId: who.id, name: who.name, sessionId: `session-${who.name}`, amr: "github" } as never);
  return { db, reads, writes, depsOf };
}
type World = ReturnType<typeof world>;

/** What one check says: the answer, never the objects behind it. */
const outcome = async (run: () => Promise<{ eligible: boolean; channelMember: boolean }>): Promise<string> => {
  try { const proof = await run(); return `${proof.eligible ? "eligible" : "ineligible"}/${proof.channelMember ? "present" : "absent"}`; } catch (error) { return `refused:${(error as { code?: string; name?: string }).code ?? (error as Error).name}`; }
};

/** A list request of `who` over `company`'s page: every row's person check, three times, as the list's checks ask it. `listing: false` is a request memo that is not a list's. */
async function listRequest(w: World, who: Who, company: string, options: { listing?: boolean; name?: string; between?: (row: number) => Promise<void> | void } = {}): Promise<string[]> {
  const deps = w.depsOf(who);
  return requestOf.run(options.name ?? `${who.name}@${company}`, () => withRequestReadMemo(async () => {
    const outcomes: string[] = [];
    for (let row = 0; row < ROWS; row++) {
      await options.between?.(row);
      const task = taskOf(company, OWNERS[company]!, row);
      for (let call = 0; call < 3; call++) outcomes.push(await outcome(() => deps.checkTaskPerson!(task, task.developerId)));
    }
    return outcomes;
  }, { listing: options.listing ?? true }));
}
const withoutMemo = async (w: World, who: Who, company: string): Promise<string[]> => {
  const deps = w.depsOf(who);
  const outcomes: string[] = [];
  for (let row = 0; row < ROWS; row++) { const task = taskOf(company, OWNERS[company]!, row); for (let call = 0; call < 3; call++) outcomes.push(await outcome(() => deps.checkTaskPerson!(task, task.developerId))); }
  return outcomes;
};
const readsOf = (w: World, request: string) => w.reads.filter((read) => read.request === request);
const keysOf = (w: World, request: string) => readsOf(w, request).map((read) => `${read.name} ${read.key}`);

/**
 * What a page of 20 rows (3 checks each) sends to the table. Measured by this test: without the memo (`NO_MEMO`, a request memo that is not a list's, which keeps only the rows it always kept) and in a list. The people check's own rows are
 * the project's record, catalogue row and revisions, the company's Slack workspaces and the person's grants: each read once for the page in a list.
 */
const NO_MEMO_READS = 388;
const LIST_READS = 50;

describe("the people check on a page of 20 rows", () => {
  it("runs for every row and every call, and its answers are what they would be with no memo at all", async () => {
    const w = world();
    const listed = await listRequest(w, GALE, CO_A);
    expect(listed).toHaveLength(ROWS * 3);
    expect(listed).toEqual(await withoutMemo(w, GALE, CO_A));
    // payments rows pass, the three ledger rows (no grant) do not
    expect(new Set(listed.slice(0, (ROWS - 3) * 3))).toEqual(new Set(["eligible/present"]));
    expect(listed.slice((ROWS - 3) * 3).every((answer) => answer !== "eligible/present")).toBe(true);
  });

  it("is read from the table once for each row and list it asks, not once for each ask", async () => {
    const w = world();
    await listRequest(w, GALE, CO_A, { listing: false, name: "plain" });
    await listRequest(w, GALE, CO_A, { name: "list" });
    const plain = readsOf(w, "plain"), list = readsOf(w, "list");
    if (process.env["PEOPLE_DEBUG"] !== undefined) { const shape = (read: { name: string; key: string }) => `${read.name} ${read.key}`.replace(/[0-9a-f]{64}/gu, "H").replace(/[ab]{8}-0000-4000-8000-\d{12}/gu, "T").replace(/org_[ab]{20}/gu, "ORG"); const count = (reads: typeof plain) => Object.entries(reads.reduce<Record<string, number>>((all, read) => ({ ...all, [shape(read)]: (all[shape(read)] ?? 0) + 1 }), {})); console.log(JSON.stringify({ plain: count(plain), list: count(list) }, null, 1)); }
    expect(plain.length).toBe(NO_MEMO_READS);
    expect(list.length).toBe(LIST_READS);
    // the people check's own rows: every key once in a list
    const own = list.filter((read) => /PERSON|PROJECT_CATALOG|#PROJECT#|SLACK_WORKSPACES|#MEMBER#/u.test(read.key));
    expect(own.length).toBeGreaterThan(0);
    expect(new Set(own.map((read) => `${read.name} ${read.key}`)).size).toBe(own.length);
    // ... and a request that is not a list's reads them as often as before
    expect(plain.filter((read) => /SLACK_WORKSPACES/u.test(read.key)).length).toBe(ROWS * 3);
    expect(list.filter((read) => /SLACK_WORKSPACES/u.test(read.key)).length).toBe(1);
    expect(w.writes).toEqual([]);
  });

  it("keeps no answer: the check is asked for every row and call (it is not skipped), and a row's answer is its own", async () => {
    const w = world();
    const deps = w.depsOf(GALE);
    let asked = 0;
    const counted = async (task: DeveloperTaskRecord) => { asked += 1; return outcome(() => deps.checkTaskPerson!(task, task.developerId)); };
    const answers = await requestOf.run("count", () => withRequestReadMemo(async () => {
      const out: string[] = [];
      for (let row = 0; row < ROWS; row++) for (let call = 0; call < 3; call++) out.push(await counted(taskOf(CO_A, GALE, row)));
      return out;
    }, { listing: true }));
    expect(asked).toBe(ROWS * 3);
    expect(answers).toEqual(await withoutMemo(w, GALE, CO_A));
  });
});

describe("what two requests on one warm process share", () => {
  const matrix: Array<[Who, string]> = [[GALE, CO_A], [HANA, CO_B], [IRA, CO_A], [GALE, CO_B], [HANA, CO_A]];

  it("nothing, one after the other: each gets the answer it would get with no memo, and reads for itself", async () => {
    const w = world();
    const expected = new Map<string, string[]>();
    for (const [who, company] of matrix) expected.set(`${who.name}@${company}`, await withoutMemo(w, who, company));
    w.reads.length = 0;
    for (const [who, company] of [...matrix, ...matrix.slice().reverse()]) {
      const name = `${who.name}@${company}#${String(w.reads.length)}`;
      expect(await listRequest(w, who, company, { name })).toEqual(expected.get(`${who.name}@${company}`));
      // each request read the table for its own page: none was answered from another's
      expect(readsOf(w, name).length, name).toBeGreaterThan(0);
    }
  });

  it("nothing, at the same time: two companies and three people in flight on one process", async () => {
    const w = world();
    const expected = new Map<string, string[]>();
    for (const [who, company] of matrix) expected.set(`${who.name}@${company}`, await withoutMemo(w, who, company));
    w.reads.length = 0;
    const answers = await Promise.all(matrix.map(([who, company]) => listRequest(w, who, company)));
    matrix.forEach(([who, company], at) => expect(answers[at], `${who.name}@${company}`).toEqual(expected.get(`${who.name}@${company}`)));
    // every request read for itself, and read the same thing alone as it did among the others
    const alone = world();
    for (const [who, company] of matrix) {
      await listRequest(alone, who, company);
      expect(keysOf(w, `${who.name}@${company}`).sort(), `${who.name}@${company}`).toEqual(keysOf(alone, `${who.name}@${company}`).sort());
    }
    // another company's keys are never read for a request of this one's
    for (const read of readsOf(w, `Gale@${CO_A}`)) expect(read.key).not.toContain(CO_B);
    for (const read of readsOf(w, `Hana@${CO_B}`)) expect(read.key).not.toContain(CO_A);
  });
});

describe("who may see a row", () => {
  it("a person removed between two requests is refused on the next one", async () => {
    for (const removal of ["membership", "grant", "sign-in revoked"] as const) {
      const w = world();
      const first = await listRequest(w, GALE, CO_A, { name: "before" });
      expect(first.slice(0, 3)).toEqual(["eligible/present", "eligible/present", "eligible/present"]);
      if (removal === "membership") w.db.delete(`COMPANY_MEMBER#${GALE.id}`, "COMPANY");
      else if (removal === "grant") w.db.delete(`ORG#${CO_A}#MEMBER#${GALE.id}`, "PROJECT#payments");
      else w.db.set({ ...w.db.get(`DEVELOPER#${GALE.id}`, "META")!, revoked: true });
      const second = await listRequest(w, GALE, CO_A, { name: "after" });
      expect(second, removal).toEqual(await withoutMemo(w, GALE, CO_A));
      expect(second.some((answer) => answer === "eligible/present"), removal).toBe(false);
    }
  });

  it("a row a person may not see stays hidden when it follows ones they may (and the other way round)", async () => {
    const w = world();
    const deps = w.depsOf(GALE);
    const order = [0, 17, 1, 18, 2, 19, 3, 17, 4];
    const answers = await requestOf.run("order", () => withRequestReadMemo(async () => {
      const out: string[] = [];
      for (const row of order) { const task = taskOf(CO_A, GALE, row); out.push(await outcome(() => deps.checkTaskPerson!(task, task.developerId))); }
      return out;
    }, { listing: true }));
    expect(answers.map((answer, at) => [order[at]! >= ROWS - 3, answer === "eligible/present"])).toEqual(order.map((row) => [row >= ROWS - 3, row < ROWS - 3]));
    // another person on the same company's page, in the same request, is judged on their own rows
    const iraDeps = w.depsOf(IRA);
    const mixed = await requestOf.run("mixed", () => withRequestReadMemo(async () => {
      const out: string[] = [];
      for (const row of [0, 1, 0]) {
        const task = taskOf(CO_A, GALE, row);
        out.push(await outcome(() => deps.checkTaskPerson!(task, GALE.id)), await outcome(() => iraDeps.checkTaskPerson!(task, IRA.id)));
      }
      return out;
    }, { listing: true }));
    expect(mixed).toEqual(["eligible/present", "refused:PROJECT_ACCESS_DENIED", "eligible/present", "refused:PROJECT_ACCESS_DENIED", "eligible/present", "refused:PROJECT_ACCESS_DENIED"]);
  });
});

describe("writes, failures and the worst staleness", () => {
  it("the first sight of a person (a write in the request) empties what was kept: the row it wrote is read again", async () => {
    const w = world();
    const deps = w.depsOf(GALE);
    const task = taskOf(CO_A, GALE, 0);
    const stored = () => w.db.find((row) => row.pk === `DEVTASK#${task.taskId}` && /^PERSON/u.test(String(row.sk))).length;
    const answers = await requestOf.run("first-sight", () => withRequestReadMemo(async () => {
      // Juno is on no list of this task: refused, and the absent registry rows are what the request has read (and kept)
      const asked = () => outcome(() => deps.checkTaskPerson!(task, JUNO.id));
      const before = [await asked(), await asked()];
      expect(stored()).toBe(0);
      const registryReads = () => w.reads.filter((read) => read.request === "first-sight" && read.key.includes(`PERSON_SUBJECT#${JUNO.id}`)).length;
      expect(registryReads()).toBe(1);
      // Juno is seen for the first time: the registry rows are written through the request's own client ...
      await deps.registerTaskWebPerson!(task, JUNO.id);
      expect(stored()).toBe(2);
      expect(w.writes).toContain("TransactWriteCommand");
      // ... so the absent row the request had kept is not served again
      return [...before, await asked(), await asked()];
    }, { listing: true }));
    expect(answers.slice(0, 2)).toEqual(["refused:PROJECT_ACCESS_DENIED", "refused:PROJECT_ACCESS_DENIED"]);
    expect(answers.slice(2)).toEqual(["eligible/present", "eligible/present"]);
  });

  it("a read that failed is not kept: the next ask reads again, and every other row is answered as it is with no memo", async () => {
    const w = world();
    w.db.injectFault({ command: "QueryCommand", match: (input) => String((input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":pk"]).includes("#MEMBER#"), error: { name: "ProvisionedThroughputExceededException" }, times: 1 });
    const answers = await listRequest(w, GALE, CO_A);
    expect(answers[0]).toMatch(/^refused/u);
    const expected = await withoutMemo(world(), GALE, CO_A);
    expect(answers.slice(1)).toEqual(expected.slice(1));
    // the grants of the person: one read that failed, one that was kept for the rest of the page
    expect(readsOf(w, `Gale@${CO_A}`).filter((read) => read.key.includes("#MEMBER#") && read.name === "QueryCommand")).toHaveLength(2);
  });

  it("worst staleness: a grant removed in the middle of one request reaches only the rows whose data was not yet read; the next request sees it", async () => {
    const w = world();
    const removeAt = 8;
    const answers = await listRequest(w, GALE, CO_A, { name: "during", between: (row) => { if (row === removeAt) w.db.delete(`ORG#${CO_A}#MEMBER#${GALE.id}`, "PROJECT#payments"); } });
    // the grant (read for row 0) is the request's one read of it: rows after the removal are still judged on what the request read, for the rest of THIS request only
    expect(answers.slice(removeAt * 3, (ROWS - 3) * 3).every((answer) => answer === "eligible/present")).toBe(true);
    const next = await listRequest(w, GALE, CO_A, { name: "next" });
    expect(next.every((answer) => answer !== "eligible/present")).toBe(true);
    expect(next).toEqual(await withoutMemo(w, GALE, CO_A));
  });
});
