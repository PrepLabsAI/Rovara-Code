// ONE-PLAN 1225 (A): the people check's stored rows, kept for ONE task LIST request and for nothing else. The check itself is never kept (it runs for every row and every call); only the rows it reads are, each under its WHOLE command (table,
// key or key condition and values, consistency, limit, cursor, order). Held here: only a list opens it (a task's page, an action, a sign-in check and every other request memo never does); a write, a command not known to be a read, and a failed
// read leave nothing kept; a read of any other row, table, person or company is another read; each caller is given its own copy.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import { isListingRequest, withRequestReadMemo } from "../../packages/broker/src/core/request-read-memo.js";
import { classifyDocumentClientCommand, withRequestMemo } from "../../packages/broker/src/aws/request-read-memo-client.js";

const CO = "org_aaaaaaaaaaaaaaaaaaaa";
const OTHER = "org_bbbbbbbbbbbbbbbbbbbb";
const PERSON = "f".repeat(64);
const get = (pk: string, sk: string, extra: Record<string, unknown> = {}, table = "state") => new GetCommand({ TableName: table, Key: { pk, sk }, ConsistentRead: true, ...extra });
const query = (pk: string, prefix: string, extra: Record<string, unknown> = {}, table = "state") => new QueryCommand({ TableName: table, KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)", ExpressionAttributeValues: { ":pk": pk, ":prefix": prefix }, ConsistentRead: true, ...extra });

/** The people check's reads: every row and list the check asks for besides the ones `isMemoizedRecord` keeps. */
const PEOPLE_READS = [
  get("DEVTASK#t1", `PERSON#p1`), get("DEVTASK#t1", `PERSON_SUBJECT#${PERSON}`),
  get(`ORG#${CO}#PROJECT#payments`, "META"), get(`ORG#${CO}#PROJECT#payments`, "REV#000000000007"), get(`ORG#${CO}#PROJECT_CATALOG`, "PROJECT#payments"), get("SLACK_TEAM#T1", "BINDING"),
  query(`ORG#${CO}#PROJECT#payments`, "REV#", { ScanIndexForward: false, Limit: 20 }), query(`ORG#${CO}#SLACK_WORKSPACES`, "TEAM#"), query(`ORG#${CO}#SLACK_BINDING#T1`, "CHANNEL#"), query(`ORG#${CO}#MEMBER#${PERSON}`, "PROJECT#"),
];

/** A client that answers every command with a fresh object and counts what reached it. */
function counting() {
  const sent: unknown[] = [];
  const client = { send: async (command: unknown) => { sent.push(command); return { Item: { n: sent.length }, Items: [{ n: sent.length }] }; } };
  return { sent, client: withRequestMemo(client as never) };
}

describe("which request opens the memo for the people check's rows", () => {
  it("only the task list does: a plain request memo, a nested one and no memo at all are not listing", async () => {
    expect(isListingRequest()).toBe(false);
    expect(await withRequestReadMemo(async () => isListingRequest())).toBe(false);
    expect(await withRequestReadMemo(async () => isListingRequest(), { listing: false })).toBe(false);
    expect(await withRequestReadMemo(async () => isListingRequest(), { listing: true })).toBe(true);
    // a memo already open is the request's one memo: asking inside it for another kind changes nothing, either way
    expect(await withRequestReadMemo(async () => withRequestReadMemo(async () => isListingRequest(), { listing: true }))).toBe(false);
    expect(await withRequestReadMemo(async () => withRequestReadMemo(async () => isListingRequest(), { listing: false }), { listing: true })).toBe(true);
    expect(isListingRequest()).toBe(false);
  });

  it("is asked for by the task list route and by nothing else in the broker", () => {
    const sources: string[] = [];
    const walk = (dir: string): void => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (path.endsWith(".ts")) sources.push(path); } };
    walk(new URL("../../packages/broker/src", import.meta.url).pathname);
    const asking = sources.filter((path) => /listing:\s*true/u.test(readFileSync(path, "utf8")) && /withRequestReadMemo/u.test(readFileSync(path, "utf8")) && !path.endsWith("request-read-memo.ts"));
    expect(asking.map((path) => path.replace(/^.*packages\/broker\/src\//u, ""))).toEqual(["aws/developer-tasks.ts"]);
    const list = readFileSync(asking[0]!, "utf8");
    // ... and there it is the GET /v1/dev/tasks branch, after `?involved=1`, that opens it
    const at = list.indexOf("}, { listing: true });");
    const branch = list.lastIndexOf('if (request.method === "GET" && url.pathname === "/v1/dev/tasks")', at);
    expect(branch).toBeGreaterThan(0);
    expect(list.slice(branch + 10, at)).not.toMatch(/if \(request\.method/u);
    expect(list.match(/\{ listing: true \}/gu)).toHaveLength(1);
  });

  it("a task's page, an action and a sign-in check read every row of the people check from the table each time", async () => {
    for (const open of [<T>(run: () => Promise<T>) => withRequestReadMemo(run), <T>(run: () => Promise<T>) => run()]) {
      const { sent, client } = counting();
      await open(async () => { for (const command of PEOPLE_READS) { await client.send(command); await client.send(command); } });
      expect(sent).toHaveLength(PEOPLE_READS.length * 2);
    }
  });
});

describe("what a list keeps of the people check's reads", () => {
  it("each row and list is read once however often it is asked, each caller given its own copy", async () => {
    const { sent, client } = counting();
    const answers = await withRequestReadMemo(async () => {
      const out: unknown[] = [];
      for (const command of PEOPLE_READS) out.push(await Promise.all([client.send(command), client.send(command), client.send(command)]));
      return out;
    }, { listing: true });
    expect(sent).toHaveLength(PEOPLE_READS.length);
    for (const copies of answers as Array<Array<{ Item: { n: number } }>>) {
      expect(copies[0]).toEqual(copies[1]);
      expect(copies[0]).not.toBe(copies[1]);
      copies[0]!.Item.n = -1;
      expect(copies[1]!.Item.n).not.toBe(-1);
    }
  });

  it("is kept under the whole command: another table, key, prefix, consistency, limit, cursor or order is another read", async () => {
    const { sent, client } = counting();
    const base = query(`ORG#${CO}#MEMBER#${PERSON}`, "PROJECT#");
    const commands = [
      base, query(`ORG#${CO}#MEMBER#${PERSON}`, "PROJECT#", {}, "other-table"), query(`ORG#${OTHER}#MEMBER#${PERSON}`, "PROJECT#"), query(`ORG#${CO}#MEMBER#${"e".repeat(64)}`, "PROJECT#"), query(`ORG#${CO}#MEMBER#${PERSON}`, "REV#"),
      query(`ORG#${CO}#MEMBER#${PERSON}`, "PROJECT#", { ConsistentRead: false }), query(`ORG#${CO}#MEMBER#${PERSON}`, "PROJECT#", { Limit: 1 }), query(`ORG#${CO}#MEMBER#${PERSON}`, "PROJECT#", { ExclusiveStartKey: { pk: "a", sk: "b" } }),
      query(`ORG#${CO}#MEMBER#${PERSON}`, "PROJECT#", { ScanIndexForward: false }),
      get("DEVTASK#t1", "PERSON#p1"), get("DEVTASK#t2", "PERSON#p1"), get("DEVTASK#t1", "PERSON#p2"), get("DEVTASK#t1", "PERSON#p1", {}, "other-table"), get("DEVTASK#t1", "PERSON#p1", { ConsistentRead: false }),
    ];
    await withRequestReadMemo(async () => { for (const command of commands) { await client.send(command); await client.send(command); } }, { listing: true });
    expect(sent).toHaveLength(commands.length);
  });

  it("is one request's: the next request, and a read after the request answered, go to the table", async () => {
    const { sent, client } = counting();
    const run = () => withRequestReadMemo(async () => { await client.send(PEOPLE_READS[0]); await client.send(PEOPLE_READS[0]); }, { listing: true });
    await run();
    await run();
    expect(sent).toHaveLength(2);
    let late: Promise<unknown> | undefined;
    await withRequestReadMemo(async () => { late = (async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return client.send(PEOPLE_READS[0]); })(); }, { listing: true });
    await late;
    await client.send(PEOPLE_READS[0]);
    expect(sent).toHaveLength(4);
  });

  it("two requests at the same time on one process share nothing", async () => {
    const answers = new Map<string, number>();
    const client = { send: async (command: unknown) => { const key = JSON.stringify((command as { input: unknown }).input); await new Promise((resolve) => setTimeout(resolve, 2)); answers.set(key, (answers.get(key) ?? 0) + 1); return { Item: { seen: answers.get(key) } }; } };
    const memo = withRequestMemo(client as never) as unknown as { send(command: unknown): Promise<{ Item: { seen: number } }> };
    const request = () => withRequestReadMemo(async () => (await Promise.all([memo.send(PEOPLE_READS[0]), memo.send(PEOPLE_READS[0])])).map((answer) => answer.Item.seen), { listing: true });
    const [first, second] = await Promise.all([request(), request()]);
    // each request read the table once for itself (a request that shared the other's read would have read once between them)
    expect(answers.get(JSON.stringify((PEOPLE_READS[0] as { input: unknown }).input))).toBe(2);
    expect(first[0]).toBe(first[1]);
    expect(second[0]).toBe(second[1]);
    expect(first[0]).not.toBe(second[0]);
  });

  it("a failed read is not kept: the next ask reads again and gets its answer", async () => {
    let calls = 0;
    const client = { send: async () => { calls += 1; if (calls === 1) throw new Error("throttled"); return { Item: { ok: true } }; } };
    const memo = withRequestMemo(client as never);
    await withRequestReadMemo(async () => {
      await expect(memo.send(PEOPLE_READS[1])).rejects.toThrow("throttled");
      await expect(memo.send(PEOPLE_READS[1])).resolves.toEqual({ Item: { ok: true } });
      await expect(memo.send(PEOPLE_READS[1])).resolves.toEqual({ Item: { ok: true } });
    }, { listing: true });
    expect(calls).toBe(2);
  });

  it("an absent row is a kept answer, and a write empties it: the row the request wrote is read again", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const sent: string[] = [];
    const client = { send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push(command.constructor.name);
      if (command instanceof PutCommand) { rows.set(String((command.input.Item as { sk: string }).sk), command.input.Item as Record<string, unknown>); return {}; }
      if (command instanceof GetCommand) { const item = rows.get(String((command.input.Key as { sk: string }).sk)); return item === undefined ? {} : { Item: item }; }
      return {};
    } };
    const memo = withRequestMemo(client as never) as unknown as { send(command: unknown): Promise<{ Item?: unknown }> };
    const subject = get("DEVTASK#t1", `PERSON_SUBJECT#${PERSON}`);
    await withRequestReadMemo(async () => {
      expect((await memo.send(subject)).Item).toBeUndefined();
      expect((await memo.send(subject)).Item).toBeUndefined();
      expect(sent).toEqual(["GetCommand"]);
      await memo.send(new PutCommand({ TableName: "state", Item: { pk: "DEVTASK#t1", sk: `PERSON_SUBJECT#${PERSON}`, personId: "p1" } }));
      expect((await memo.send(subject)).Item).toMatchObject({ personId: "p1" });
      expect((await memo.send(subject)).Item).toMatchObject({ personId: "p1" });
    }, { listing: true });
    expect(sent).toEqual(["GetCommand", "PutCommand", "GetCommand"]);
  });

  it.each([
    ["a put", new PutCommand({ TableName: "state", Item: { pk: "DEVTASK#t1", sk: "PERSON#p9" } })],
    ["an update", new UpdateCommand({ TableName: "state", Key: { pk: "DEVTASK#t1", sk: "PEOPLE" }, UpdateExpression: "SET a = :a", ExpressionAttributeValues: { ":a": 1 } })],
    ["a transaction (the first sight of a person)", new TransactWriteCommand({ TransactItems: [{ Put: { TableName: "state", Item: { pk: "DEVTASK#t1", sk: "PERSON#p9" } } }] })],
    ["a command this memo does not know", { constructor: { name: "SomethingNew" }, input: {} }],
  ])("%s empties everything kept", async (_label, write) => {
    const { sent, client } = counting();
    await withRequestReadMemo(async () => {
      for (const command of PEOPLE_READS) await client.send(command);
      await client.send(write);
      for (const command of PEOPLE_READS) await client.send(command);
    }, { listing: true });
    expect(sent).toHaveLength(PEOPLE_READS.length * 2 + 1);
  });
});

describe("what is never kept for the people check", () => {
  const classify = (command: unknown, listing: boolean) => withRequestReadMemo(async () => classifyDocumentClientCommand(command).kind, { listing });
  it("a row, list or command outside the list's own people check is a plain read (or a write), in a list too", async () => {
    for (const command of [
      // the sign-in table's rows and every other table's rows
      get(`SESSION#s1`, "META"), get("SIGNIN_CLIENTS", "CLIENT#web-app"), get(`DEVELOPER#${PERSON}`, "STATE", {}, "signin"), get("TASK_ENGINE#t1", "OTHER"),
      // money, which is read, read again and compared to see whether it moved
      get(`ORG#${CO}#COST#t1`, "TOTAL"), query(`ORG#${CO}#COST#t1`, "ENTRY#"),
      // another partition of a company, another prefix of a task's partition
      get(`ORG#${CO}#REPORT`, "TASKFEAT#t1"), get("DEVTASK#t1", "COMMENT#c1"), query("DEVTASK#t1", "COMMENT#"), query(`ORG#${CO}#WORKSPACE#w1`, "OPERATION#"), query(`DEVELOPER#${PERSON}`, "TASK#"),
      // a read that is not a plain read of a key (a projection, a batch)
      get("DEVTASK#t1", "PERSON#p1", { ProjectionExpression: "pk" }), get("DEVTASK#t1", "PERSON#p1", { ConsistentRead: undefined, ExpressionAttributeNames: { "#a": "b" } }),
    ]) expect(await classify(command, true), JSON.stringify((command as { input: unknown }).input)).toBe("read");
  });

  it("outside a list the same reads are plain reads", async () => {
    for (const command of PEOPLE_READS) {
      expect(await classify(command, false), JSON.stringify((command as { input: unknown }).input)).toBe("read");
      expect(classifyDocumentClientCommand(command).kind).toBe("read");
    }
  });

  it("the rows a request memo has always kept are kept in a request of any kind", async () => {
    for (const listing of [false, true]) {
      expect(await classify(get("DEVTASK#t1", "PEOPLE"), listing)).toBe("record");
      expect(await classify(get(`COMPANY_MEMBER#${PERSON}`, "COMPANY", {}, "signin"), listing)).toBe("record");
      expect(await classify(get(`DEVELOPER#${PERSON}`, "META", {}, "signin"), listing)).toBe("record");
      expect(await classify(get("TASK_ENGINE#t1", "STAMP"), listing)).toBe("record");
    }
  });
});
