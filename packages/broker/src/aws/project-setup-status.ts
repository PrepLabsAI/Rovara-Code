// Guided onboarding PR 8 (DEC 254j/254k/254l; design "Project setup checklist"): ONE project setup-status read for the resumable checklist, plus the per-project record of skipped
// optional rows.
//
//   GET /v1/dev/client/projects/{project}/setup-status          any member of the project's company
//   PUT /v1/dev/client/projects/{project}/setup-status/skips    a company owner or admin, or the project's administrator
//
// "Progress is read from the real state, not a saved wizard position": every row is derived on each request, from records Code already keeps:
//   repos        the project's latest revision (the same row `GET /v1/dev/client/projects/{project}` reads)
//   setupRun     the project's saved Environment (SETUP-AGENT-REMOVAL: Get ready is the only way a project is set up now): every repository saved (`set_up`) is done; a Get ready run going is running; else needs you, with the last run's real
//                status (`ready` or `failed`, its stop word, its fixed failure sentence and its cost) and `none` only when no run ever started
//   evalConfirm  done by itself: nothing finds evals to confirm any more (the setup agent that reported them is gone)
//   aiAndSpend   the project's settings row (its own per-task model budget) and the company's model choice row; neither saved means the install's defaults apply (prefilled: done)
//   slackChannel the project's Slack channel bindings (the existing binding rows, injected by the route)
//   linear       the SEAM for PR #838's team pick (`SetupStatusReaders.linearTeam`); absent on code/next, so optional or skipped
//   invites      no Code state: optional or skipped
//   firstTask    whether the project has any task that is not a setup run (the byWorkspaceProject index, then each workspace's task)
// The only stored state is which optional rows were skipped (`SETUP_SKIPS#<project>` in the company's partition), changed with an audit row in the same transaction.
//
// Rules held here:
//   - The company is the caller's, from live membership, and the project must be that company's (`recordInCompany` on its latest revision); every key below is built from it. Another company's
//     project, an unknown one and an unreadable name are one answer (the route's NOT_FOUND "project not found").
//   - A stored row that does not read back (wrong company or project, bad shape) is a fixed 503, never a guess and never a partial answer.
import { change, companyEventStep } from "../events/company-events.js";

import { GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import {
  OrgIdSchema, ProjectSetupSkipBodySchema, SETUP_SKIPPABLE_ROWS, SETUP_STATUS_ROWS, agentXError, companyScoped, workspaceProjectIndexValue,
  type DocumentKey, type DocumentStore, type OrgId, type ProjectSetupChecklist, type SetupRowState, type SetupSkippableRow, type SetupStatusRow, type StoredDocument,
  WORKSPACE_PROJECT_INDEX,
} from "@agentx/contracts";
import { readModelSelectionPolicy, PolicyUnreadable } from "../core/model-selection/policy-store.js";
import { readState } from "../core/environment/run-state.js";
import { noAutomatedTestsOfRecords } from "../core/environment/derive.js";
import { environmentRepositoriesOf, readEnvironment } from "../core/environment/store.js";
import { taskKey, taskPointerKey } from "../core/task-flow/keys.js";
import { recordInCompany } from "./company-check.js";
import { readRepositoryMoves, repositoryFullName } from "./github-credentials.js";
import { projectSettingsKey } from "./project-settings.js";
import { grantMay } from "../developer/role-may.js";

type Client = { send(command: unknown): Promise<unknown> };
type Item = Record<string, unknown>;

export const SETUP_STATUS_UNREADABLE = "the project's setup status could not be read";
export const NOT_A_SETUP_ADMIN = "only the project's administrators or a company owner or admin can change the setup checklist";
export const SETUP_SKIPS_BODY = "send the row (slackChannel, linear or invites) and skipped (true or false), and nothing else";
export const SETUP_SKIPS_STALE = "the checklist changed while you were saving; try again";

/** The most workspaces looked at, newest first, when asking whether the project has a task. */
const TASK_PROBE_WORKSPACES = 25;

const unreadable = () => agentXError("RUNTIME_UNAVAILABLE", SETUP_STATUS_UNREADABLE);

// ---- keys

/** The project's skipped optional rows: one record per company and project, in the company's own partition. The company id is an org id (never a '#'). */
export const setupSkipsKey = (companyId: string, project: string): DocumentKey => ({ pk: companyScoped(OrgIdSchema.parse(companyId), `SETUP_SKIPS#${project}`), sk: "META" });

// ---- what the route supplies (the reads that need the route's own seams)

export interface SetupStatusReaders {
  /** The project's Slack channel links, as the existing binding rows say (ids; a name only when the route could look it up). Absent or throwing: the row cannot be read (a fixed 503). */
  channels(): Promise<Array<{ channelId: string; name?: string; isPrivate?: boolean }>>;
  /**
   * The seam for PR #838 (Linear OAuth): the project's picked Linear team, when code/next has one. Absent today, so the row is `optional` (or `skipped`).
   * #838 supplies `GET /v1/dev/company/linear/projects/{project}`'s record here; nothing else in this file changes.
   */
  linearTeam?: (() => Promise<{ id: string; name?: string } | undefined>) | undefined;
  /**
   * L4-T2 (setup review G6): whether the company can run a model call now, as the model gateway says it: true (Rovara's AI chosen, or a key that passed its test), false (nothing to call), null (it could not say).
   * Absent: this install has no gateway to ask, and the AI row is as it was. A throw reads as null. Only a false makes the AI row `needs_you`; a guess never does.
   */
  modelCall?: (() => Promise<boolean | null>) | undefined;
}

export interface SetupStatusInput {
  documentClient: Client;
  tableName: string;
  now: () => number;
  companyId: string;
  project: string;
  /** The project's latest revision row (already checked to be this company's). */
  definition: { revision: number; repositories?: unknown };
  viewer: { companyRole: "owner" | "admin" | "member" | null; projectAdmin: boolean };
  readers: SetupStatusReaders;
}

const asRecord = (value: unknown): Item | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Item : undefined);

/** A read-only document store over the state table: `get` is the only thing the shared readers below use. Anything else throws. */
function readOnlyStore(client: Client, tableName: string): DocumentStore {
  const refuse = () => { throw new Error("read only"); };
  return new Proxy({}, {
    get(_target, name) {
      if (name === "get") return async (key: DocumentKey): Promise<StoredDocument | undefined> => (await client.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true })) as { Item?: StoredDocument }).Item;
      if (name === "indexes") return [];
      return refuse;
    },
  }) as DocumentStore;
}

// ---- skips

export interface SkipsRecord { skipped: SetupSkippableRow[]; revision: number }

/** The project's skipped rows. No record: none. A record that names another company or project, or does not parse, is unreadable (never applied). */
export async function readSkips(client: Client, tableName: string, companyId: string, project: string): Promise<SkipsRecord> {
  const item = asRecord((await client.send(new GetCommand({ TableName: tableName, Key: setupSkipsKey(companyId, project), ConsistentRead: true })) as { Item?: unknown }).Item);
  if (item === undefined) return { skipped: [], revision: 0 };
  const rows = item["skipped"];
  if (item["entityType"] !== "PROJECT_SETUP_SKIPS" || item["companyId"] !== companyId || item["project"] !== project || !Array.isArray(rows) || typeof item["revision"] !== "number" || !Number.isInteger(item["revision"])
    || !rows.every((row) => (SETUP_SKIPPABLE_ROWS as readonly unknown[]).includes(row)) || new Set(rows).size !== rows.length) throw unreadable();
  return { skipped: rows as SetupSkippableRow[], revision: item["revision"] };
}

/**
 * `PUT .../setup-status/skips`: set or clear one optional row's "Set up later" mark. `mayChange` is the caller's right (company owner or admin, or the project's administrator), decided by the
 * route from LIVE records before any body is read. A repeat of what is stored writes nothing and answers the same. The change and its audit row are one transaction, conditional on the revision read.
 */
export async function putSkip(input: {
  documentClient: Client; tableName: string; now: () => number; companyId: string; project: string; personId: string; mayChange: boolean; body: () => unknown;
}): Promise<{ project: string; row: SetupSkippableRow; skipped: boolean; skippedRows: SetupSkippableRow[] }> {
  if (!input.mayChange) throw agentXError("FORBIDDEN", NOT_A_SETUP_ADMIN);
  const body = ProjectSetupSkipBodySchema.safeParse(input.body());
  if (!body.success) throw agentXError("CONFIG_INVALID", SETUP_SKIPS_BODY);
  const { row, skipped } = body.data;
  const current = await readSkips(input.documentClient, input.tableName, input.companyId, input.project);
  const has = current.skipped.includes(row);
  if (has === skipped) return { project: input.project, row, skipped, skippedRows: orderedRows(current.skipped) };
  const next = orderedRows(skipped ? [...current.skipped, row] : current.skipped.filter((entry) => entry !== row));
  const at = new Date(input.now()).toISOString();
  const key = setupSkipsKey(input.companyId, input.project);
  try {
    await input.documentClient.send(new TransactWriteCommand({ TransactItems: [
      { Put: { TableName: input.tableName, Item: { ...key, entityType: "PROJECT_SETUP_SKIPS", companyId: input.companyId, project: input.project, skipped: next, revision: current.revision + 1, updatedAt: at, updatedBy: input.personId },
        ConditionExpression: current.revision === 0 ? "attribute_not_exists(pk)" : "#revision = :revision",
        ...(current.revision === 0 ? {} : { ExpressionAttributeNames: { "#revision": "revision" }, ExpressionAttributeValues: { ":revision": current.revision } }) } },
      // The audit event of the change (an outbox row in this State table, in this same transaction).
      companyEventStep(input.tableName, { action: "project.setup_skip_changed", company: input.companyId, at, actor: input.personId, project: input.project, changes: [...change("row", row), ...change("skipped", skipped)] }),
    ] }));
  } catch (error) {
    const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> } | undefined)?.CancellationReasons;
    if (reasons?.some((reason) => reason?.Code === "ConditionalCheckFailed") === true || (error as { name?: unknown }).name === "ConditionalCheckFailedException") throw agentXError("CHANGE_STALE", SETUP_SKIPS_STALE);
    throw agentXError("RUNTIME_UNAVAILABLE", SETUP_STATUS_UNREADABLE);
  }
  return { project: input.project, row, skipped, skippedRows: next };
}

const orderedRows = (rows: readonly SetupSkippableRow[]): SetupSkippableRow[] => SETUP_SKIPPABLE_ROWS.filter((row) => rows.includes(row));

// ---- the rows

/** The repos row. DEC 254zc(1): a repository this company's signed GitHub webhooks marked (moved to another owner, or off the App's list) carries `access`; the row's state and count are as before. */
async function reposRow(input: SetupStatusInput, client: Client, companyId: OrgId): Promise<ProjectSetupChecklist["repos"]> {
  const definition = input.definition;
  const items = (Array.isArray(definition.repositories) ? definition.repositories : []).flatMap((entry: unknown) => {
    const repository = asRecord(entry);
    if (typeof repository?.["name"] !== "string" || typeof repository["defaultBranch"] !== "string") return [];
    const full = typeof repository["url"] === "string" ? /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(repository["url"])?.[1] : undefined;
    return [{ name: repository["name"], defaultBranch: repository["defaultBranch"], ...(full === undefined ? {} : { fullName: full }) }];
  }).slice(0, 32);
  // A mark that cannot be read, or does not read back as this company's own, refuses the whole read (the fixed unreadable answer), never a guess.
  const moves = await readRepositoryMoves(client, input.tableName, companyId, items.flatMap((item) => (item.fullName === undefined || !repositoryFullName.safeParse(item.fullName).success ? [] : [item.fullName]))).catch(() => { throw unreadable(); });
  const marked = items.map((item) => { const access = item.fullName === undefined ? undefined : moves.get(item.fullName.toLowerCase()); return access === undefined ? item : { ...item, access }; });
  return { state: marked.length > 0 ? "done" : "needs_you", count: marked.length, items: marked };
}

/**
 * Row 139: a run that ended says how, from the run's own record (a limit stop that kept a partial proposal reads as failed, as the contract words it). Only a project nothing ever ran for is `none`.
 * The words are the broker's fixed ones (the stop word and the failure sentence), clipped to the contract's bounds; the cost is the run's own.
 */
function endedRunRow(view: Awaited<ReturnType<typeof readState>>["view"]): ProjectSetupChecklist["setupRun"] | undefined {
  if (view.status !== "ready" && view.status !== "failed") return undefined;
  const summary = view.summary;
  const status = view.status === "ready" && summary?.partial === true ? "failed" as const : view.status;
  return {
    state: "needs_you", status, approval: "none",
    ...(view.startedAt === undefined ? {} : { startedAt: view.startedAt }),
    ...(summary === undefined ? {} : { elapsedMs: summary.elapsedMs, costCents: summary.spendCents, commandsRun: summary.commandsRun, partial: summary.partial }),
    ...(view.stop === undefined ? {} : { stop: view.stop.slice(0, 60) }),
    ...(view.failure === undefined ? {} : { failure: view.failure.slice(0, 1_000) }),
  };
}

/**
 * The "Setup" row's state, from the saved Environment (SETUP-AGENT-REMOVAL): done when the project has repositories and every one is saved (`set_up`), with the "no automated tests" end state when the repositories
 * say so; running while a Get ready run goes; else needs you. The shape is the one Cloud's reader already takes (approval and check words), so an older Cloud reads it unchanged.
 */
async function setupRunRow(input: SetupStatusInput, client: Client, companyId: OrgId): Promise<ProjectSetupChecklist["setupRun"]> {
  const store = readOnlyStore(client, input.tableName);
  const repositories = environmentRepositoriesOf(input.definition.repositories);
  const states = await Promise.all(repositories.map(async (repository) => (await readEnvironment(store, companyId, input.project, repository)).state));
  const view = (await readState({ store, companyId, now: input.now }, input.project, input.definition.revision)).view;
  if (repositories.length > 0 && states.every((state) => state === "set_up")) {
    const noTests = await noAutomatedTestsOfRecords(store, companyId, input.project, repositories);
    return { state: "done", status: "ready", approval: "approved", check: { status: "ready" }, ...(noTests === undefined ? {} : { endState: "ready_no_tests", noAutomatedTests: { at: noTests.at, looked: [...noTests.looked] } }) };
  }
  if (view.status === "running") return { state: "running", status: "running", approval: "none", ...(view.startedAt === undefined ? {} : { startedAt: view.startedAt }) };
  const ended = endedRunRow(view);
  if (ended !== undefined) return ended;
  return { state: "needs_you", status: "none", approval: "none" };
}

/** The eval row is done by itself: nothing finds evals for a person to confirm any more. */
function evalConfirmRow(): ProjectSetupChecklist["evalConfirm"] {
  return { state: "done", report: "none" };
}

async function aiAndSpendRow(input: SetupStatusInput, client: Client, companyId: OrgId): Promise<ProjectSetupChecklist["aiAndSpend"]> {
  const row = asRecord((await client.send(new GetCommand({ TableName: input.tableName, Key: projectSettingsKey(companyId, input.project), ConsistentRead: true })) as { Item?: unknown }).Item);
  let budget: number | null = null;
  if (row !== undefined) {
    const overrides = asRecord(row["overrides"]);
    if (row["companyId"] !== companyId || row["projectName"] !== input.project || overrides === undefined) throw unreadable();
    const value = overrides["model_budget_usd"];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) budget = value;
  }
  let companyModelSaved: boolean;
  try { companyModelSaved = (await readModelSelectionPolicy(readOnlyStore(client, input.tableName), companyId)).revision > 0; }
  catch (error) { if (error instanceof PolicyUnreadable) throw unreadable(); throw error; }
  // L4-T2 (G6): the row is done only while a model call is possible. The gateway's answer decides; one that cannot be had is "unknown" and never blocks. No reader (no gateway on this install): as before.
  let call: boolean | null | undefined;
  if (input.readers.modelCall !== undefined) { try { const said = await input.readers.modelCall(); call = said === true || said === false ? said : null; } catch { call = null; } }
  const modelCall = call === undefined ? undefined : call === true ? "possible" as const : call === false ? "none" as const : "unknown" as const;
  // The seam for PR #835's company engine model: its reader joins `companyModelSaved` here.
  return { state: call === false ? "needs_you" : "done", source: budget !== null ? "project" : companyModelSaved ? "company" : "default", companyModelSaved, modelBudgetUsd: budget, ...(modelCall === undefined ? {} : { modelCall }) };
}

/** Whether the project has a task that is not a setup run. Looks at the newest workspaces of this company's own index partition (#1650: never the old unscoped one). */
async function hasRealTask(input: SetupStatusInput, client: Client, companyId: OrgId): Promise<boolean> {
  const page = await client.send(new QueryCommand({
    TableName: input.tableName, IndexName: WORKSPACE_PROJECT_INDEX.name, KeyConditionExpression: "#project = :project", ExpressionAttributeNames: { "#project": WORKSPACE_PROJECT_INDEX.partitionKey },
    ExpressionAttributeValues: { ":project": workspaceProjectIndexValue(companyId, input.project) }, ScanIndexForward: false, Limit: TASK_PROBE_WORKSPACES,
  })) as { Items?: unknown[] };
  for (const raw of page.Items ?? []) {
    const workspace = asRecord(raw);
    const id = workspace?.["id"];
    if (workspace === undefined || typeof id !== "string" || workspace["entityType"] === "WORKSPACE_COMPANY_POINTER" || !recordInCompany(workspace, companyId)) continue;
    if (typeof workspace["orgId"] === "string" && workspace["orgId"] !== companyId) continue;
    const pointer = asRecord((await client.send(new GetCommand({ TableName: input.tableName, Key: taskPointerKey(companyId, id), ConsistentRead: true })) as { Item?: unknown }).Item);
    const taskId = pointer?.["taskId"];
    if (typeof taskId !== "string") continue;
    const task = asRecord((await client.send(new GetCommand({ TableName: input.tableName, Key: taskKey(taskId), ConsistentRead: true })) as { Item?: unknown }).Item);
    if (task !== undefined && recordInCompany(task, companyId) && (typeof task["orgId"] !== "string" || task["orgId"] === companyId) && task["project"] === input.project && task["purpose"] !== "setup_agent" && task["purpose"] !== "wiki_build") return true;
  }
  return false;
}

// ---- the whole status

const REQUIRED: readonly SetupStatusRow[] = ["repos", "setupRun", "evalConfirm", "aiAndSpend", "firstTask"];

/** The optional row's state: set up wins, then a skip, else optional. */
const optionalState = (configured: boolean, skipped: boolean): SetupRowState => (configured ? "done" : skipped ? "skipped" : "optional");

/** One project's checklist, read now. Throws the fixed unreadable error when any stored row it needs does not read back. */
export async function readProjectSetupStatus(input: SetupStatusInput): Promise<ProjectSetupChecklist> {
  const companyId = OrgIdSchema.parse(input.companyId);
  const client = input.documentClient;
  try {
    const skips = await readSkips(client, input.tableName, companyId, input.project);
    const [channels, linearTeam, aiAndSpend, hasTask] = await Promise.all([
      input.readers.channels(), input.readers.linearTeam?.(), aiAndSpendRow(input, client, companyId), hasRealTask(input, client, companyId),
    ]);
    const repos = await reposRow(input, client, companyId);
    const setupRun = await setupRunRow(input, client, companyId);
    const evalConfirm = evalConfirmRow();
    const skipped = (row: SetupSkippableRow) => skips.skipped.includes(row);
    // N5 (owner: tasks are never blocked by setup): a first task can start whenever a model call is possible, with no finished setup run and no eval step.
    const canStart = aiAndSpend.state === "done";
    const rows: Record<SetupStatusRow, { state: SetupRowState }> = {
      repos, setupRun, evalConfirm, aiAndSpend,
      slackChannel: { state: optionalState(channels.length > 0, skipped("slackChannel")) },
      linear: { state: optionalState(linearTeam !== undefined, skipped("linear")) },
      invites: { state: optionalState(false, skipped("invites")) },
      firstTask: { state: hasTask ? "done" : "needs_you" },
    };
    const total = SETUP_STATUS_ROWS.length;
    const done = SETUP_STATUS_ROWS.filter((row) => rows[row].state === "done" || rows[row].state === "skipped").length;
    const nextRequired = REQUIRED.find((row) => rows[row].state !== "done") ?? null;
    return {
      project: input.project,
      viewer: { companyRole: input.viewer.companyRole, projectAdmin: input.viewer.projectAdmin, canSkip: grantMay(input.viewer.companyRole, "project.setup.skip", { role: input.viewer.projectAdmin ? "administrator" : undefined }) },
      progress: { done, total, percent: Math.round((100 * done) / total), nextRequired },
      repos, setupRun, evalConfirm, aiAndSpend,
      slackChannel: { state: rows.slackChannel.state, channels: channels.slice(0, 32) },
      linear: { state: rows.linear.state, team: linearTeam === undefined ? null : { id: linearTeam.id, ...(linearTeam.name === undefined ? {} : { name: linearTeam.name }) } },
      invites: { state: rows.invites.state },
      firstTask: { state: rows.firstTask.state, hasTask, canStart },
    };
  } catch (error) {
    // A fixed refusal stays as it is; a store fault or a record that does not read is one fixed unreadable answer (no cause echoed).
    if ((error as { code?: unknown }).code === "CONFIG_INVALID" || (error as { code?: unknown }).code === "RUNTIME_UNAVAILABLE") throw error;
    throw unreadable();
  }
}
