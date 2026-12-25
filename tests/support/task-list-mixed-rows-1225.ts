// ONE-PLAN 1225 Lane A: a page of 20 task-list rows in every state a person's list holds, built on the journey world's real core (the real list route, the real `taskStanding`, one fake table, one fake bucket). The plan card, the build,
// the pull request and the ready pull request are driven for real; the other rows are copies of those records under new ids (the task's record, People list, workspace, operations, bucket objects), changed to the state the row's kind needs.
// Used by tests/unit/task-list-read-counts-1225.test.ts, which counts the store reads of the list and pins its answer.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { createJourneyWorld, MAYA, OMAR, type JourneyWorld } from "../journeys/harness/hosted-core.js";
import { buildUntilPullRequest, hostReady, planUntilCard, startTask } from "../journeys/harness/task.js";

type Json = Record<string, unknown>;
const DAY = 86_400_000;

export type RowKind = "plan-card" | "building" | "pull-request" | "in-review" | "merged-recent" | "merged-settled" | "failed" | "waiting-for-place" | "closed" | "other-project" | "no-project-grant" | "not-own";

/** A task's records as they stood at one moment, kept under ids of their own so the task going on does not change them. */
interface Template { taskId: string; workspaceId: string; createdAt: string; indexStatus: string }

export interface MixedRows {
  world: JourneyWorld;
  /** The 20 rows, newest first. `ids` are the ids that belong to the row alone (its task and its workspace): a store key that holds one is that row's own. */
  rows: Array<{ taskId: string; kind: RowKind; ids: string[] }>;
}

const isIndexRow = (item: Json): boolean => item["entityType"] === "DEVELOPER_TASK_INDEX";

/** Copies every record and bucket object that names the task or its workspace, with new ids (and `createdFrom` replaced by `createdAt`). The person's index row is left out: a caller adds it for a row that is to be listed. */
function copyRecords(world: JourneyWorld, from: { taskId: string; workspaceId: string; createdAt: string }, to: { taskId: string; workspaceId: string; createdAt: string }): void {
  const swap = (text: string): string => text.split(from.taskId).join(to.taskId).split(from.workspaceId).join(to.workspaceId).split(from.createdAt).join(to.createdAt);
  const names = (text: string): boolean => text.includes(from.taskId) || text.includes(from.workspaceId);
  for (const row of world.harness.db.find((item: Json) => !isIndexRow(item) && names(JSON.stringify(item))) as Json[]) world.harness.db.set(JSON.parse(swap(JSON.stringify(row))) as Json);
  const s3 = world.harness.s3;
  for (const [key, text] of [...s3.objects]) if (names(key)) s3.objects.set(swap(key), swap(text));
  for (const [key, bytes] of [...s3.binary]) if (names(key)) s3.binary.set(swap(key), bytes);
}

/** The task as it stands now, frozen under new ids. */
function freeze(world: JourneyWorld, taskId: string): Template {
  const meta = world.taskRow(taskId) as unknown as Json;
  const index = world.harness.db.find((item: Json) => isIndexRow(item) && String(item["sk"]).endsWith(`#${taskId}`))[0] as Json;
  const frozen: Template = { taskId: randomUUID(), workspaceId: randomUUID(), createdAt: String(meta["createdAt"]), indexStatus: String(index["status"]) };
  copyRecords(world, { taskId, workspaceId: String(meta["workspaceId"]), createdAt: frozen.createdAt }, frozen);
  return frozen;
}

const DEAL: Array<[RowKind, "plan" | "build" | "pr" | "ready"]> = [
  ["plan-card", "plan"], ["building", "build"], ["pull-request", "pr"], ["in-review", "ready"], ["merged-recent", "ready"], ["failed", "build"], ["plan-card", "plan"], ["closed", "plan"], ["in-review", "ready"], ["other-project", "plan"],
  ["waiting-for-place", "plan"], ["pull-request", "pr"], ["merged-settled", "ready"], ["building", "build"], ["no-project-grant", "plan"], ["in-review", "ready"], ["not-own", "plan"], ["plan-card", "plan"], ["in-review", "ready"], ["failed", "build"],
];

/** Builds the 20 rows. Takes about 25 seconds (it drives a real task through plan, build and pull request). */
export async function buildMixedRows(): Promise<MixedRows> {
  const world = await createJourneyWorld({ page: true });
  const db = world.harness.db;
  const company = world.harness.runtime.flow.deps.companyId;
  const original = await startTask(world, { instructions: "Task number one" });
  await planUntilCard(world, original);
  const templates = { plan: freeze(world, original), build: undefined as unknown as Template, pr: undefined as unknown as Template, ready: undefined as unknown as Template };
  await world.approvePlan(original);
  templates.build = freeze(world, original);
  const pullRequest = await buildUntilPullRequest(world, original);
  templates.pr = freeze(world, original);
  await world.linkGithubAsConnected(MAYA, "maya-gh");
  await hostReady(world, pullRequest);
  templates.ready = freeze(world, original);
  // The task the stretches were driven on is not a row of the page.
  // (through the table's own client: the fake's own `delete` leaves the core's wire copy of the row standing)
  for (const item of db.find((row: Json) => isIndexRow(row) && String(row["sk"]).endsWith(`#${original}`)) as Json[]) await world.harness.db.send(new DeleteCommand({ TableName: "state", Key: { pk: item["pk"], sk: item["sk"] } }));
  // The person may list the "billing" project too; they hold no grant for "ledger".
  db.set({ pk: `ORG#${company}#MEMBER#${MAYA.developerId}`, sk: "PROJECT#billing", entityType: "MEMBERSHIP", ownerKey: MAYA.developerId, projectName: "billing", grantId: randomUUID(), role: "developer", companyId: company });
  const base = Date.now() - 3 * DAY;
  const rows: MixedRows["rows"] = [];
  for (const [at, [kind, from]] of DEAL.entries()) {
    const template = templates[from];
    const taskId = randomUUID(), workspaceId = randomUUID();
    const createdAt = new Date(base + (at + 1) * 60_000).toISOString();
    copyRecords(world, template, { taskId, workspaceId, createdAt });
    const meta = db.get(`DEVTASK#${taskId}`, "META") as Json;
    const workflow = meta["workflow"] as Json | undefined;
    const write = (metaPatch: Json, status: string = template.indexStatus): void => {
      // The task's own change time is named here (a driven task's is whenever its last job ran, which differs run to run), so the page is the same every run.
      const next = { ...meta, updatedAt: createdAt, ...metaPatch };
      db.set(next);
      db.set({ ...next, pk: `DEVELOPER#${MAYA.developerId}`, sk: `TASK#${createdAt}#${taskId}`, entityType: "DEVELOPER_TASK_INDEX", status, developerId: MAYA.developerId });
    };
    const merged = (daysAgo: number): void => write({ updatedAt: new Date(Date.now() - daysAgo * DAY).toISOString(), workflow: { ...workflow, stage: "MERGED", state: "COMPLETE", outcome: "MERGED", pullRequests: ((workflow?.["pullRequests"] ?? []) as Json[]).map((pull) => ({ ...pull, state: "MERGED" })) } }, "SUCCEEDED");
    switch (kind) {
      case "merged-recent": merged(1); break;
      case "merged-settled": merged(10); break;
      case "failed": write({ workflow: { ...workflow, state: "BLOCKED", blockReason: "A check still fails after the last fix." } }, "FAILED"); break;
      case "waiting-for-place": write({ queued: { at: createdAt } }, "STARTING"); break;
      case "closed": write({ closedAt: createdAt, workflow: { ...workflow, stage: "CLOSED", state: "COMPLETE", outcome: "CLOSED" } }, "CLOSED"); break;
      case "other-project": write({ project: "billing" }); break;
      case "no-project-grant": write({ project: "ledger" }); break;
      case "not-own": write({ developerId: OMAR.developerId }); break;
      default: write({}); break;
    }
    rows.push({ taskId, kind, ids: [taskId, workspaceId] });
  }
  return { world, rows: rows.reverse() };
}

/** One store read, as the table was asked: the door it came through, the command, the table and the key (or the query). */
export interface Read { door: "client" | "store" | "bucket"; command: string; table: string; key: string; /** Where in the broker the read was asked from (its first source frames), so a repeated key can be traced to its readers. */ from: string }

/**
 * Every read the table (both its doors: the document client's, and the core store's own wire) and the bucket are sent while `run` runs. A write is not a read and is not counted (a list writes nothing: `writes` says so). A
 * command that is not known to be a read is listed in `others`.
 */
export async function recordingReads<T>(world: JourneyWorld, run: () => Promise<T>): Promise<{ result: T; reads: Read[]; writes: string[] }> {
  const reads: Read[] = [];
  const writes: string[] = [];
  const text = (value: unknown): string => typeof value === "string" ? value : String((value as { S?: string } | undefined)?.S ?? JSON.stringify(value));
  const note = (door: Read["door"]) => (command: unknown): void => {
    const { name } = (command as { constructor: { name: string } }).constructor;
    const from = (new Error().stack ?? "").split("\n").filter((line) => /packages\/(broker|aws-adapters)\/src/u.test(line) && !/request-read-memo/u.test(line)).slice(0, 4).map((line) => line.replace(/^.*packages\//u, "").replace(/\)$/u, "")).join(" < ");
    const input = (command as { input?: { TableName?: string; Key?: Record<string, unknown> | string; ExpressionAttributeValues?: Record<string, unknown>; KeyConditionExpression?: string; IndexName?: string; RequestItems?: Record<string, { Keys: Array<Record<string, unknown>> }> } }).input ?? {};
    if (/^(Put|Update|Delete|TransactWrite)/u.test(name)) { writes.push(name); return; }
    if (door === "bucket") { reads.push({ door, command: name, table: "bucket", key: typeof input.Key === "string" ? input.Key : "?", from }); return; }
    const table = input.TableName ?? "?";
    if (/^BatchGet/u.test(name)) { for (const [named, request] of Object.entries(input.RequestItems ?? {})) for (const key of request.Keys) reads.push({ door, command: name, table: named, key: `${text(key["pk"])} | ${text(key["sk"])}`, from }); return; }
    const key = typeof input.Key === "object" ? `${text(input.Key["pk"])} | ${text(input.Key["sk"])}` : `${input.IndexName ?? "-"} ${input.KeyConditionExpression ?? ""} ${JSON.stringify(Object.fromEntries(Object.entries(input.ExpressionAttributeValues ?? {}).map(([name, value]) => [name, text(value)])))}`;
    reads.push({ door, command: name, table, key, from });
  };
  // The document client's commands for the State table are carried on by the store's own wire (core-browser-journey.ts `wireClient`), so the wire is counted for a command only when no client command is carrying it: one read, one count.
  const carried = new AsyncLocalStorage<true>();
  type Sender = { send: (command: unknown, options?: unknown) => Promise<unknown> };
  const doors: Array<{ target: Sender; note: (command: unknown) => void; carrying?: true; skipsCarried?: true }> = [
    { target: world.harness.db as unknown as Sender, note: note("client"), carrying: true },
    { target: world.harness.storeWire as unknown as Sender, note: note("store"), skipsCarried: true },
    { target: world.harness.s3 as unknown as Sender, note: note("bucket") },
  ];
  const originals = doors.map((door) => door.target.send);
  doors.forEach((door, at) => {
    door.target.send = function (this: unknown, command: unknown, options?: unknown) {
      if (!(door.skipsCarried === true && carried.getStore() === true)) door.note(command);
      const send = (): Promise<unknown> => originals[at]!.call(door.target, command, options);
      return door.carrying === true ? carried.run(true, send) : send();
    };
  });
  try { return { result: await run(), reads, writes }; } finally { doors.forEach((door, at) => { door.target.send = originals[at]!; }); }
}
