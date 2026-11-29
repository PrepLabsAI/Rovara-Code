// MEASURE: what one ended run says about its machine. The worker posts what the run used (`machineUse`, beside its result: a field an older broker ignores); here it is read tolerantly and kept three ways:
//   - on the operation: `machineUse` (what it used) and `machine` (the size and reason its machine was picked with), for whoever shows the run;
//   - on the task: `machine`, the same size and reason of its latest run, so the task page can say why;
//   - as one measured run of the project (`recordMachineRun`), which the next pick reads.
// Best effort: nothing here ever fails a result (the caller drops a fault), and a repeat of the same result changes nothing.
import { OrgIdSchema, change, readMachineUse, when, type UpdateOp } from "@agentx/contracts";
import { readMachinePick, recordMachineRun } from "../test-env/machine-size.js";
import type { TaskFlowDeps } from "./deps.js";
import { taskKey } from "./keys.js";
import { readOperation } from "./results.js";
import { fromDocument, toDocument, type TaskPointerRecord, type WorkspaceRecord } from "./records.js";
import { iso } from "./support.js";
import { locateWorkspace } from "./workspace-location.js";

export async function recordMachineOfRun(deps: TaskFlowDeps, input: { workspaceId: string; operationId: string; reportedUse: unknown }): Promise<void> {
  const orgId = OrgIdSchema.safeParse(deps.companyId);
  const location = orgId.success ? await locateWorkspace(deps, input.workspaceId) : undefined;
  const project = fromDocument<WorkspaceRecord>(location?.workspace)?.projectName;
  if (!orgId.success || location === undefined || typeof project !== "string" || project === "") return;
  const operation = await readOperation(deps, input.workspaceId, input.operationId);
  if (operation === undefined) return;
  const use = readMachineUse(input.reportedUse);
  const rows = { store: deps.store, now: () => (deps.now?.() ?? new Date()).getTime() };
  const pick = await readMachinePick(rows, orgId.data, project, input.workspaceId);
  if (use === undefined && pick === undefined) return;
  const machine = pick === undefined ? undefined : toDocument({ size: pick.rowId, reason: pick.reason });
  const ops: UpdateOp[] = [...(use === undefined ? [] : [change.set("machineUse", toDocument(use))]), ...(machine === undefined ? [] : [change.set("machine", machine)])];
  await deps.store.update({ key: location.operationKey(input.operationId), ops, condition: when.present() });
  if (use !== undefined) await recordMachineRun(rows, { orgId: orgId.data, project, operationId: input.operationId, endedAt: operation.updatedAt, use, ...(pick === undefined ? {} : { rowId: pick.rowId }) });
  if (machine !== undefined) {
    const pointer = fromDocument<TaskPointerRecord>(await deps.store.get(location.taskPointerKey()));
    if (pointer !== undefined) await deps.store.update({ key: taskKey(pointer.taskId), ops: [change.set("machine", machine), change.set("updatedAt", iso(deps))], condition: when.present() });
  }
}
