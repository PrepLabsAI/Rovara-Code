// What a Get ready run FOUND that a person may want in every later task's prompt (SESSION-2): knowledge, rules and spec folders, and the tool servers a repository's config names. The worker reads them from the clones before
// any command ran (plain code, no AI) and sends them once (`locations`); the broker keeps them for the run and the run's read shows them as "found, not saved". NOTHING here is ever written to the project: knowledge and
// rules decide what goes into every later task, and a tool name is a capability, so repository text must not set either by itself. Only a person's Save writes a knowledge or rules place, and a tool server is never written from
// a scan (a person adds it through the normal integration path).
import { z } from "zod";
import { redactText, when, type DocumentStore } from "@agentx/contracts";
import { SESSION_LOCATION_KINDS, type PromptLocation } from "@preplabsai/rovara-code-api";
import { environmentLocationsKey, expiryOf, type RunScope } from "../setup-agent/keys.js";
import { taskKey } from "../task-flow/keys.js";
import type { TaskRecord } from "../task-flow/records.js";

/** The most places a run keeps, and how long one may be. */
export const LOCATIONS_MAX = 40;
const plain = (value: string): boolean => redactText(value) === value && !/\p{Cc}/u.test(value);

const Location = z.object({
  repo: z.string().min(1).max(200), kind: z.enum(SESSION_LOCATION_KINDS),
  path: z.string().min(1).max(300).refine(plain).optional(), name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/u).refine(plain).optional(),
}).strict();
/** The body of the worker's `locations` callback. Strict: nothing else is read. */
export const LocationsBodySchema = z.object({ kind: z.literal("locations"), items: z.array(Location).max(LOCATIONS_MAX) }).strict();

/** Keeps the run's places once (the first stands), only for repositories the run was pinned to. */
export async function recordLocations(deps: { store: Pick<DocumentStore, "get" | "put">; now: () => number }, run: RunScope, rawBody: unknown): Promise<{ stored: boolean }> {
  const parsed = LocationsBodySchema.safeParse(rawBody);
  if (!parsed.success) return { stored: false };
  const task = (await deps.store.get(taskKey(run.taskId))) as Partial<TaskRecord> | undefined;
  const repos = new Set([...(task?.environmentRun?.repos ?? []).map((entry) => entry.repo), ...(task?.environmentRun?.carried ?? []).map((entry) => entry.repo)]);
  const items = parsed.data.items.filter((item) => repos.has(item.repo) && (item.kind === "mcp_server" ? item.name !== undefined : item.path !== undefined));
  const written = await deps.store.put({ item: { ...environmentLocationsKey(run), entityType: "ENV_SESSION_LOCATIONS", orgId: run.orgId, project: run.project, taskId: run.taskId, items: JSON.parse(JSON.stringify(items)) as never, ...expiryOf(deps.now()) }, condition: when.absent() });
  return { stored: written.applied };
}

/** The places a run found, as the run's read shows them (nothing for a run that sent none). */
export async function readLocations(store: Pick<DocumentStore, "get">, run: RunScope): Promise<PromptLocation[]> {
  const item = await store.get(environmentLocationsKey(run));
  if (item === undefined || item["taskId"] !== run.taskId || item["orgId"] !== run.orgId || item["project"] !== run.project || !Array.isArray(item["items"])) return [];
  const parsed = z.array(Location).safeParse(item["items"]);
  return parsed.success ? parsed.data : [];
}
