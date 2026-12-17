// A fake world for the Get ready session's broker tests (SESSION-1, SESSION-2): a memory store with a two-repository project, a starter that does what the real one does (the task, the project's pointer, and the rows
// a Continue keeps), heads that tests can move, saved Environment records written by the real save, and the way a run ends. No AWS, no model, no clock.
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { projectMetaKey, type OrgId } from "@agentx/contracts";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { setupAgentKey } from "../../packages/broker/src/core/environment/keys.js";
import { recordRepoResult, type EnvironmentSessionDeps } from "../../packages/broker/src/core/environment/session.js";
import { carryItems, recordRunImage } from "../../packages/broker/src/core/environment/session-carry.js";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { sessionAutoSave } from "../../packages/broker/src/aws/environment-session-wiring.js";
import type { AuditEvent, AuditSink } from "@agentx/contracts";
import { TEST_COMPANY } from "./test-owner.js";

export const ORG: OrgId = TEST_COMPANY;
export const PROJECT = "shop";
export const COMMIT_API = "a".repeat(40);
export const COMMIT_WEB = "b".repeat(40);
export const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
export const REQUEST = "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11";
export const REQUEST_2 = "7f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11";
export const REQUEST_3 = "9f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11";
export const SENDER = "person p_0a1b2c";
const REPOSITORIES = { api: "https://github.com/acme/api", web: "https://github.com/acme/web" } as const;

export const scanOf = (commit: string, extra: Record<string, unknown> = {}) => ({
  repo: "api", commit, state: "read", scannerVersion: "1", digest: "d", ecosystems: [], versions: [], browserDownloads: [], registries: [], notes: [],
  install: [{ text: "npm ci", source: { kind: "scan", detector: "node", file: "package-lock.json", quote: "package-lock.json" } }],
  checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test", source: { kind: "ci", file: ".github/workflows/ci.yml", quote: "run: npm test" } }], ...extra,
});

/** The image workers run on in the tests' installs, unless a test says otherwise. */
export const WORKER_IMAGE = `registry.test/worker@sha256:${"1".repeat(64)}`;
export interface WorldOptions { /** Rovara saves a clean repository as its row is stored (SAVE); every audit event it stages is in `staged`. */ autoSave?: boolean; scan?: unknown; starts?: string[]; /** The install's worker image setting now (default: one image; `undefined` explicitly: not known). */ image?: string | undefined; /** The image of the machine that runs the runs (default: the setting's); `undefined`: the worker never says. */ machine?: string | undefined }

export async function world(options: WorldOptions = {}) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...projectMetaKey(ORG, PROJECT), entityType: "PROJECT_META", companyId: ORG, project: PROJECT, incarnationRevision: 1, status: "active" } });
  const cancelled: string[] = [];
  const started: Array<{ requestId: string }> = [];
  const heads = new Map([["api", COMMIT_API], ["web", COMMIT_WEB]]);
  const image = { value: "image" in options ? options.image : WORKER_IMAGE };
  const machine = { value: "machine" in options ? options.machine : image.value };
  let scans = 0;
  let clock = NOW;
  const byRequest = new Map<string, string>();
  const deps: EnvironmentSessionDeps = {
    store, companyId: ORG, now: () => clock,
    latest: async () => ({ revision: 3, definition: { revision: 3, repositories: [{ name: "api", url: REPOSITORIES.api, path: "repo/api" }, { name: "web", url: REPOSITORIES.web, path: "repo/web" }] } as never }),
    heads: async () => heads,
    earlier: async (requestId) => byRequest.get(requestId),
    image: () => image.value, sender: SENDER,
    scan: async () => { scans += 1; return options.scan === undefined ? scanOf(COMMIT_API) as never : options.scan as never; },
    starter: {
      async start(request) {
        started.push({ requestId: request.requestId });
        const known = byRequest.get(request.requestId);
        if (known !== undefined) return { taskId: known, duplicate: true };
        const existing = await store.get(setupAgentKey(ORG, PROJECT));
        if (existing?.["requestId"] === request.requestId) return { taskId: existing["taskId"] as string, duplicate: true };
        const taskId = `00000000-0000-4000-8000-${String(started.length).padStart(12, "0")}`;
        // The real start writes the task, the pointer and the kept rows in ONE transaction.
        const applied = await store.transact([
          { kind: "put", item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", companyId: ORG, taskId, project: PROJECT, purpose: "setup_agent", workspaceId: `w-${taskId}`, environmentRun: JSON.parse(JSON.stringify(request.environment)) as never, createdAt: new Date(clock).toISOString() } },
          { kind: "put", item: { ...setupAgentKey(ORG, PROJECT), entityType: "SETUP_AGENT", orgId: ORG, project: PROJECT, taskId, requestId: request.requestId, requestedBy: "p1", basedOnRevision: 3, startedAt: new Date(clock).toISOString(), limits: {} } },
          ...carryItems({ orgId: ORG, project: PROJECT, taskId }, request.carried, clock),
        ]);
        if (!applied.applied) throw new Error("the start did not commit");
        byRequest.set(request.requestId, taskId);
        return { taskId, duplicate: false };
      },
      async cancel(request) { cancelled.push(request.taskId); },
    },
  };
  const scope = (taskId: string) => ({ orgId: ORG, project: PROJECT, taskId });
  const staged: AuditEvent[] = [];
  const audit: AuditSink = { stage: (event) => { staged.push(event); return []; }, record: async () => undefined };
  const autoSave = options.autoSave === true ? sessionAutoSave({ companyId: ORG, store, now: () => clock, audit, projects: { latest: async () => { const found = await deps.latest(PROJECT); return found === undefined ? undefined : { definition: found.definition } as never; } } }) : undefined;
  const record = async (taskId: string, body: unknown) => {
    // The worker names the image of its machine at the start of every run (the `image` callback).
    if (machine.value !== undefined) await recordRunImage({ store }, scope(taskId), { kind: "image", image: machine.value });
    return recordRepoResult({ store, now: () => clock, scan: deps.scan, autoSave }, scope(taskId), body);
  };
  /** The run ends the way a stop or a finish does: the task is closed and says how it ended. */
  const end = async (taskId: string, status: "done" | "stopped" | "failed" = "stopped") => {
    const task = (await store.get(taskKey(taskId)))!;
    await store.put({ item: { ...task, closedAt: new Date(clock).toISOString(), environmentRunEnd: { status, at: new Date(clock).toISOString() } } });
  };
  /** A person's Save, through the real writer (so the record, pointer and digest are real). Time moves forward one minute first, so a save is always later than the rows before it. */
  const save = async (repo: "api" | "web", expectedRevision: number, install: string[], checks: Array<[string, string]> = []) => {
    clock += 60_000;
    return saveEnvironment({ store, now: () => clock }, { orgId: ORG, project: PROJECT, repository: { name: repo, url: REPOSITORIES[repo], path: `repo/${repo}` }, by: "p1", body: { expectedRevision, install: install.map((text) => ({ text })), checks: checks.map(([id, text]) => ({ id, label: id, text })) } });
  };
  return { store, deps, started, cancelled, heads, image, machine, staged, audit, scans: () => scans, scope, record, end, save, advance: (ms: number) => { clock += ms; }, now: () => clock };
}
export type World = Awaited<ReturnType<typeof world>>;

export const report = (repo: string, commit: string, extra: Record<string, unknown> = {}) => ({
  kind: "repo_result", repo, commit, startedFrom: "scan", outcome: "ok", install: [{ text: "npm ci" }], checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test", result: { status: "passed", seconds: 1 } }],
  verified: true, asks: [], aiCents: 0, notes: [], ...extra,
});
