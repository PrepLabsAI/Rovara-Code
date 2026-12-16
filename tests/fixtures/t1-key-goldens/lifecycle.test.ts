// Captured on engine-boundary base 2e717e946 before T1; amended only for E's persisted usageStartQuote and for W-PREP's `setupMode` on the task's prepare payload. No git-history dependency.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type * as Crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { DocumentKey, StoredDocument } from "@agentx/contracts";
import { createHarness } from "../../support/task-flow-harness.js";
import { normalizeT1Golden } from "../../support/t1-golden-normalizer.js";
import { dynamoWorld } from "../../support/ports/dynamodb-harness.js";
import { MemoryQueueService } from "../../../packages/broker/src/ports/memory-queue.js";
import { TASK_FLOW_INDEXES } from "../../../packages/broker/src/core/task-flow/flow.js";
import { locateWorkspace } from "../../../packages/broker/src/core/task-flow/workspace-location.js";
import { workspaceOperations, type TaskView } from "../../../packages/broker/src/core/task-flow/reads.js";
import type { WorkspaceRecord } from "../../../packages/broker/src/core/task-flow/records.js";

interface GoldenSnapshot {
  phase: string; nextId: number; clock: number; keys: DocumentKey[]; rows: StoredDocument[];
  taskViewJson: string; listTasksJson: string; workspaceOperationsJson: string; workspaceOperationsWithoutKeysJson: string;
}
interface Golden { base: string; backend: string; snapshots: GoldenSnapshot[] }

const ids = vi.hoisted(() => ({ value: 0 }));
vi.mock("node:crypto", async (original) => ({
  ...await original<typeof Crypto>(),
  randomUUID: () => `00000000-0000-4000-8000-${String(++ids.value).padStart(12, "0")}`,
}));

describe("T1 unmodified-base lifecycle goldens", () => {
  // #1650: the "legacy" run (a workspace in the old unscoped partition, read as the placeholder company's) is gone with that fallback.
  for (const backend of ["memory", "dynamo"] as const) {
    it(`${backend}: preserves exact stored keys, rows and JSON through two dispatched operations and close`, async () => {
      ids.value = 0;
      const h = createHarness(backend === "memory" ? {} : {
        backend: (clock) => ({ store: dynamoWorld({ indexes: TASK_FLOW_INDEXES }).store, queues: new MemoryQueueService({ now: () => clock.now }) }),
      });
      let nextId = 0;
      h.deps.newId = () => `10000000-0000-4000-8000-${String(++nextId).padStart(12, "0")}`;
      const puts = vi.spyOn(h.store, "put");
      const updates = vi.spyOn(h.store, "update");
      const transactions = vi.spyOn(h.store, "transact");
      const rows = async () => {
        const keys = new Map<string, DocumentKey>();
        const add = ({ pk, sk }: DocumentKey) => { keys.set(`${pk}\u0000${sk}`, { pk, sk }); };
        for (const [call] of puts.mock.calls) add(call.item);
        for (const [call] of updates.mock.calls) add(call.key);
        for (const [call] of transactions.mock.calls) for (const item of call) add(item.kind === "put" ? item.item : item.key);
        const found = await Promise.all([...keys.values()].map((key) => h.store.get(key)));
        return found.filter((row) => row !== undefined).sort((a, b) => a.pk.localeCompare(b.pk) || a.sk.localeCompare(b.sk));
      };
      await h.registerProject();
      const started = await h.flow.start(h.owner, {
        requestId: "20000000-0000-4000-8000-000000000001", project: "payments", instructions: "Add a health endpoint",
      });
      const snapshots: GoldenSnapshot[] = [];
      const capture = async (phase: string) => {
        const storedRows = await rows();
        const operations = await workspaceOperations(h.deps, started.task.workspaceId);
        snapshots.push({ phase, nextId, clock: h.clock.now,
          keys: storedRows.map(({ pk, sk }) => ({ pk, sk })), rows: storedRows,
          taskViewJson: JSON.stringify(await h.flow.get(h.owner, started.task.taskId)),
          listTasksJson: JSON.stringify(await h.flow.list(h.owner)),
          workspaceOperationsJson: JSON.stringify(operations),
          // The migration may change ONLY these storage fields in operation JSON.
          workspaceOperationsWithoutKeysJson: JSON.stringify(operations.map(({ pk, sk, ...operation }) => {
            void pk; void sk;
            return operation;
          })),
        });
      };
      await capture("start");
      const drain = async () => {
        for (let round = 0; round < 12; round++) {
          const report = await h.flow.dispatchOnce({ maxMessages: 10 });
          if (report.received === 0) return;
          h.clock.advance(70);
        }
        throw new Error("golden dispatch did not drain");
      };
      await drain();
      await capture("prepare-dispatched");
      const workspace = (await locateWorkspace(h.deps, started.task.workspaceId))?.workspace as unknown as WorkspaceRecord;
      const machineId = workspace.machine!.machineId;
      const prepare = h.machines.delivered(machineId).at(-1)!;
      expect(prepare.kind).toBe("prepare");
      h.machines.finish(machineId, prepare.operationId);
      await h.flow.recordResult({ workspaceId: workspace.id, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED" });
      await capture("prepare-result");
      await drain();
      await capture("second-dispatched");
      const run = h.machines.delivered(machineId).at(-1)!;
      expect(run).toBeDefined();
      expect(run.kind).toBe("task");
      expect(run.operationId).not.toBe(prepare.operationId);
      expect([prepare.kind, run.kind]).toEqual(["prepare", "task"]);
      h.machines.finish(machineId, run.operationId);
      await h.flow.recordResult({ workspaceId: workspace.id, operationId: run.operationId, fence: 2, status: "SUCCEEDED", outcome: { kind: "ended" } });
      expect((await h.flow.get(h.owner, started.task.taskId)).status).toBe("SUCCEEDED");
      await capture("second-result");
      expect((await h.flow.close(h.owner, started.task.taskId)).status).toBe("CLOSED");
      await capture("closed");
      const actual = `${JSON.stringify({ base: ["2e717e946", "86ed134cacec979a9a0f4a0e4c69771"].join(""), backend, snapshots }, null, 2)}\n`;
      const fixture = fileURLToPath(new URL(`./${backend}.json`, import.meta.url));
      if (process.env.T1_CAPTURE_BASE_GOLDENS === "1") writeFileSync(fixture, `${JSON.stringify(normalizeT1Golden(JSON.parse(actual) as Golden), null, 2)}\n`);
      expect(existsSync(fixture), "base golden must have been captured before migrating production keys").toBe(true);
      const base: unknown = JSON.parse(readFileSync(fixture, "utf8"));
      const normalized = JSON.parse(actual) as Golden;
      const strip = (pk: string) => pk.startsWith(`ORG#${h.deps.companyId}#WORKSPACE#`) || (pk.startsWith(`ORG#${h.deps.companyId}#IDEMPOTENCY#`) && !pk.endsWith("#DEVTASK")) ? pk.slice(`ORG#${h.deps.companyId}#`.length) : pk;
      for (const snapshot of normalized.snapshots) {
        // T1 adds exactly one row the base never had: a new workspace's id-only discovery pointer (WORKSPACE#<id>/META,
        // WORKSPACE_COMPANY_POINTER). It is asserted separately below; every other byte must still match the base capture.
        const pointer = (key: DocumentKey) => key.pk.startsWith("WORKSPACE#") && key.sk === "META";
        snapshot.rows = snapshot.rows.filter((row) => !(pointer(row) && row.entityType === "WORKSPACE_COMPANY_POINTER"));
        snapshot.keys = snapshot.keys.filter((key) => !pointer(key));
        // parity-watchdogs adds the 50-minute prepare watch (core/task-flow/prepare-watch.ts): one SETUP_WATCH row written with
        // the prepare and deleted in the same transaction that records the prepare's result (prepare-result.ts:14). The base never
        // had it, so it is left out of the byte comparison and its whole life is asserted separately below (no leak past the result).
        const watch = (key: DocumentKey) => key.pk.endsWith("#SETUP_WATCH");
        snapshot.rows = snapshot.rows.filter((row) => !watch(row));
        snapshot.keys = snapshot.keys.filter((key) => !watch(key));
        // The run-key record (L2, #2232) adds exactly one row when a run is created: ORG#<company>#RUNKEY#<operation>/STATE, a RUN_KEY_RECORD
        // in the `no_key` state. The base never had it, so it is left out of the byte comparison and asserted separately below (one row, only that shape).
        const runKey = (key: DocumentKey) => key.pk.includes("#RUNKEY#");
        snapshot.rows = snapshot.rows.filter((row) => !runKey(row));
        snapshot.keys = snapshot.keys.filter((key) => !runKey(key));
        // startupReason is asserted on the untouched captures below; exclude only this exact addition from the base comparison.
        snapshot.taskViewJson = snapshot.taskViewJson.replace('"startupReason":"own-machine-starting",', "");
        for (const row of [...snapshot.keys, ...snapshot.rows]) row.pk = strip(row.pk);
        snapshot.keys.sort((a: DocumentKey, b: DocumentKey) => a.pk.localeCompare(b.pk) || a.sk.localeCompare(b.sk));
        snapshot.rows.sort((a: DocumentKey, b: DocumentKey) => a.pk.localeCompare(b.pk) || a.sk.localeCompare(b.sk));
        snapshot.workspaceOperationsJson = JSON.stringify((JSON.parse(snapshot.workspaceOperationsJson) as DocumentKey[]).map((row: DocumentKey) => ({ ...row, pk: strip(row.pk) })));
      }
      for (const snapshot of snapshots) {
        const view = JSON.parse(snapshot.taskViewJson) as TaskView;
        if (view.status === "STARTING") {
          expect(view.startupReason, `startupReason at ${snapshot.phase}`).toBe("own-machine-starting");
        } else {
          expect(view, `startupReason absent at ${snapshot.phase}`).not.toHaveProperty("startupReason");
        }
      }
      expect(`${JSON.stringify(normalizeT1Golden(normalized), null, 2)}\n`).toBe(`${JSON.stringify(base, null, 2)}\n`);
      // The prepare watch lives only until the prepare's result: at most one row before it, none from the result onward (incl. close).
      for (const snapshot of snapshots) {
        const watches = snapshot.rows.filter((row) => row.pk.endsWith("#SETUP_WATCH")).length;
        expect(watches, `SETUP_WATCH rows at ${snapshot.phase}`).toBe(["start", "prepare-dispatched"].includes(snapshot.phase) ? 1 : 0);
      }
      // The run-key record: none until the prepare's result creates the run's operation; then exactly one, the run's own, in the `no_key` state (no key minted yet), and its key listed with it.
      for (const snapshot of snapshots) {
        const records = snapshot.rows.filter((row) => row.pk.includes("#RUNKEY#"));
        expect(records.length, `RUNKEY rows at ${snapshot.phase}`).toBe(["start", "prepare-dispatched"].includes(snapshot.phase) ? 0 : 1);
        expect(snapshot.keys.filter((key) => key.pk.includes("#RUNKEY#")), `RUNKEY keys at ${snapshot.phase}`).toEqual(records.map(({ pk, sk }) => ({ pk, sk })));
        for (const record of records) {
          expect(record, `RUNKEY row at ${snapshot.phase}`).toMatchObject({
            pk: `ORG#${h.deps.companyId}#RUNKEY#${run.operationId}`, sk: "STATE", entityType: "RUN_KEY_RECORD", companyId: h.deps.companyId,
            operationId: run.operationId, state: "no_key", createdWithRun: true,
          });
        }
      }
      for (const snapshot of snapshots) {
        expect(snapshot.rows.some((row) => row.pk.startsWith("WORKSPACE#") && row.entityType !== "WORKSPACE_COMPANY_POINTER")).toBe(false);
        expect(snapshot.rows.some((row) => row.entityType === "WORKSPACE_COMPANY_POINTER")).toBe(true);
        expect(snapshot.rows.some((row) => row.pk.startsWith(`ORG#${h.deps.companyId}#WORKSPACE#`))).toBe(true);
      }
    });
  }
});
