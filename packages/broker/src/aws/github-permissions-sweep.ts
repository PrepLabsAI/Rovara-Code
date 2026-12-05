// The daily refresh of every GitHub installation's granted-permissions snapshot (GithubInstallationBindings.recordPermissions), run by the reconciler's schedule.
//
// Why: the company's GitHub connection read says which of Rovara's permissions an installation still lacks from a STORED snapshot (it makes no GitHub call). A snapshot is written at a claim and by
// GitHub's `created` / `new_permissions_accepted` webhooks, so an installation bound before the snapshot existed (or one whose webhook was missed) has none and would say nothing, for ever. This
// sweep reads each active installation from GitHub (the App's own JWT, the same read a claim makes) and keeps the answer, at most once a day per installation.
//
//   - One State row, GITHUB_PERMISSIONS_SWEEP / STATE, holds the sweep's place: a cursor while a pass is under way, `nextSweepAt` (a day after the pass ended) when it is done. Each run does a
//     bounded amount (a time budget, SWEEP_READS_PER_RUN GitHub reads) and saves the cursor, so a large table is covered over several runs and a small one in one. The row is written with a
//     condition on what the run read, so two overlapping runs never rewind each other.
//   - An installation is read only when it is active and its snapshot is missing or older than SNAPSHOT_MAX_AGE_MS (a little under a day, so the daily pass never skips one it read yesterday).
//   - A read GitHub refuses, or one that names no permission, leaves the installation's snapshot as it was (unknown stays unknown: nobody is told to approve anything) and is tried in the next pass.
//   - Nothing here fails the reconciler's run: the caller catches, and every failure is logged by its error name (never a token, a key or what GitHub said).
import { GetCommand, PutCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import type { GithubPermissionLevel } from "@agentx/contracts";
import { isConditional } from "./broker-shared.js";
import { failureFields } from "./failure-fields.js";

const DAY_MS = 86_400_000;
/** A pass over every installation starts at most once in this time. */
export const SWEEP_INTERVAL_MS = DAY_MS;
/** A snapshot younger than this is not read again. */
export const SNAPSHOT_MAX_AGE_MS = 20 * 3_600_000;
/** GitHub reads one run makes at most. */
export const SWEEP_READS_PER_RUN = 25;
/** One run stops starting new pages after this long (the reconciler's own work comes first in its run, and its function has minutes). */
export const SWEEP_BUDGET_MS = 30_000;
const PAGE_ITEMS = 200;
const MARKER = { pk: "GITHUB_PERMISSIONS_SWEEP", sk: "STATE" } as const;
const BINDING_PK = "GITHUB_INSTALLATION#";

type Client = { send(command: unknown): Promise<unknown> };
/** A table key as DynamoDB hands it out and takes it back (the scan's start key); kept as it is. */
type Cursor = Record<string, unknown>;
const KEY_FIELDS = ["pk", "sk"] as const;
const keyOf = (row: Record<string, unknown>): Cursor => Object.fromEntries(KEY_FIELDS.map((field) => [field, row[field]]));

export interface GithubPermissionsSweepDependencies {
  client: Client;
  tableName: string;
  now?: () => number;
  /** One installation as GitHub says now (the App's JWT). Any failure is thrown. */
  installation(installationId: number): Promise<{ permissions?: Readonly<Record<string, GithubPermissionLevel>> | undefined; account: { type: string } }>;
  /** GithubInstallationBindings.recordPermissions. */
  record(installationId: number, permissions: Readonly<Record<string, GithubPermissionLevel>>, accountLogin: string | undefined, accountType: "User" | "Organization" | undefined): Promise<{ outcome: string }>;
  log: (entry: Record<string, unknown>) => void;
}

export interface GithubPermissionsSweepResult {
  /** `waiting`: the last pass ended less than a day ago. `more`: this run stopped with installations still to look at. `done`: the pass ended in this run. */
  state: "waiting" | "more" | "done";
  /** Installations read from GitHub this run. */
  read: number;
  /** Of those, how many were kept. */
  recorded: number;
  /** Of those, how many GitHub refused or answered with nothing readable. */
  failed: number;
}

interface Marker { updatedAt?: string; nextSweepAt?: string; cursor?: Cursor }

const text = (value: unknown, max: number): string | undefined => (typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined);

function markerOf(item: unknown): Marker {
  const row = item !== null && typeof item === "object" ? item as Record<string, unknown> : {};
  const cursor = row.cursor !== null && typeof row.cursor === "object" ? row.cursor as Record<string, unknown> : undefined;
  const valid = cursor !== undefined && text(cursor.pk, 200) !== undefined && text(cursor.sk, 200) !== undefined;
  const updatedAt = text(row.updatedAt, 40), nextSweepAt = text(row.nextSweepAt, 40);
  return { ...(updatedAt === undefined ? {} : { updatedAt }), ...(nextSweepAt === undefined ? {} : { nextSweepAt }), ...(valid ? { cursor } : {}) };
}

const installationIdOf = (pk: string): number | undefined => {
  const id = pk.startsWith(BINDING_PK) ? Number(pk.slice(BINDING_PK.length)) : Number.NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
};

/** Whether the installation row calls for a read now: active (a row from before states were kept is active) and no snapshot younger than SNAPSHOT_MAX_AGE_MS. */
function due(row: Record<string, unknown>, nowMs: number): boolean {
  if (row.state !== undefined && row.state !== "active") return false;
  const at = typeof row.permissionsAt === "string" ? Date.parse(row.permissionsAt) : Number.NaN;
  return !Number.isFinite(at) || nowMs - at >= SNAPSHOT_MAX_AGE_MS;
}

async function saveMarker(deps: GithubPermissionsSweepDependencies, before: Marker, next: { cursor?: Cursor; nextSweepAt?: string }, nowMs: number): Promise<void> {
  try {
    await deps.client.send(new PutCommand({
      TableName: deps.tableName,
      Item: { ...MARKER, entityType: "GITHUB_PERMISSIONS_SWEEP", updatedAt: new Date(nowMs).toISOString(), ...(next.cursor === undefined ? {} : { cursor: next.cursor }), ...(next.nextSweepAt === undefined ? {} : { nextSweepAt: next.nextSweepAt }) },
      ...(before.updatedAt === undefined ? { ConditionExpression: "attribute_not_exists(pk)" } : { ConditionExpression: "updatedAt = :previous", ExpressionAttributeValues: { ":previous": before.updatedAt } }),
    }));
  } catch (error) {
    if (!isConditional(error)) throw error;
  }
}

/** One run of the sweep. Throws only when the State table itself cannot be read or written; a GitHub failure is counted and logged. */
export async function sweepGithubPermissions(deps: GithubPermissionsSweepDependencies): Promise<GithubPermissionsSweepResult> {
  const clock = deps.now ?? Date.now;
  const started = clock();
  const held = (await deps.client.send(new GetCommand({ TableName: deps.tableName, Key: MARKER, ConsistentRead: true }))) as { Item?: unknown };
  const marker = markerOf(held.Item);
  if (marker.cursor === undefined && marker.nextSweepAt !== undefined && Date.parse(marker.nextSweepAt) > started) return { state: "waiting", read: 0, recorded: 0, failed: 0 };
  let cursor = marker.cursor;
  const result: GithubPermissionsSweepResult = { state: "more", read: 0, recorded: 0, failed: 0 };
  let finished = false;
  while (!finished && clock() - started < SWEEP_BUDGET_MS && result.read < SWEEP_READS_PER_RUN) {
    const page = (await deps.client.send(new ScanCommand({
      TableName: deps.tableName, Limit: PAGE_ITEMS,
      FilterExpression: "entityType = :binding AND sk = :sk", ExpressionAttributeValues: { ":binding": "GITHUB_INSTALLATION_BINDING", ":sk": "BINDING" },
      ExpressionAttributeNames: { "#state": "state" }, ProjectionExpression: "pk, sk, #state, permissionsAt",
      ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }),
    }))) as { Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: Record<string, unknown> };
    let resume = cursor;
    let capped = false;
    for (const row of page.Items ?? []) {
      const pk = text(row.pk, 200), sk = text(row.sk, 200), id = pk === undefined ? undefined : installationIdOf(pk);
      if (id !== undefined && due(row, clock())) {
        // The run's allowance is spent: the pass resumes at this installation (the scan starts after the one before it).
        if (result.read >= SWEEP_READS_PER_RUN) { capped = true; break; }
        await refreshOne(deps, id, result);
      }
      if (pk !== undefined && sk !== undefined) resume = keyOf(row);
    }
    if (capped) { cursor = resume; break; }
    const last = page.LastEvaluatedKey;
    if (last === undefined) { finished = true; break; }
    cursor = last;
  }
  const nowMs = clock();
  if (finished) {
    result.state = "done";
    await saveMarker(deps, marker, { nextSweepAt: new Date(nowMs + SWEEP_INTERVAL_MS).toISOString() }, nowMs);
  } else {
    await saveMarker(deps, marker, cursor === undefined ? {} : { cursor }, nowMs);
  }
  if (result.read > 0) deps.log({ event: "github.permissions_sweep", state: result.state, read: result.read, recorded: result.recorded, failed: result.failed });
  return result;
}

/** One installation: read from GitHub, kept when it names permissions. A failure is counted and logged by its class, never thrown. */
async function refreshOne(deps: GithubPermissionsSweepDependencies, installationId: number, result: GithubPermissionsSweepResult): Promise<void> {
  result.read += 1;
  try {
    const installation = await deps.installation(installationId);
    if (installation.permissions === undefined) { result.failed += 1; return; }
    const type = installation.account.type === "User" || installation.account.type === "Organization" ? installation.account.type : undefined;
    const outcome = await deps.record(installationId, installation.permissions, undefined, type);
    if (outcome.outcome === "recorded") result.recorded += 1;
  } catch (error) {
    result.failed += 1;
    deps.log({ event: "github.permissions_sweep_read_failed", installationId, ...failureFields(error) });
  }
}
