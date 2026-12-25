import { isPublicCompany } from "../../core/public-compute.js";
// MEASURE: the size a workspace's next worker launches as. Always on: there is no switch, and the session manager is built with a picker everywhere (a required dependency, not an optional spread).
//
// The decision is contracts' `pickMachine`, fed by `decideMachine` (core/test-env/machine-size.ts): the project's override, its recent measured runs and the defaults. Whose project: the workspace's own record
// names its company and project (the same strongly consistent read the session lifecycle already trusts). The pick is remembered under the project (`recordMachinePick`) so the runs that end on that machine
// are recorded against the size and reason they had. Any fault reads as "nothing known": a worker always starts, at the default size.
import { OrgIdSchema, MACHINE_DEFAULT_ROW, machineLaunchOf, type MachineLaunch, type MachinePickResult, type OrgId } from "@agentx/contracts";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDocumentStore } from "@rovara/aws-adapters";
import { decideMachine, recordMachinePick } from "../../core/test-env/machine-size.js";
import { readWorkspaceMeta } from "./workspace-company.js";

/** What the next launch uses: the machine, and the size and reason it was picked for. */
export interface MachinePick extends MachinePickResult { machine: MachineLaunch }

export interface MachinePickDependencies {
  documentClient: Pick<DynamoDBDocumentClient, "send">;
  tableName: string;
  now?: () => number;
  /** A fixed event name, never the error's text. Default: one JSON line to the Lambda's log, so a denied or failed read of the picker's rows (an IAM gap) is never silent. */
  log?: (event: "machine_size.pick_failed") => void;
}

const logLine = (event: "machine_size.pick_failed"): void => { console.log(JSON.stringify({ component: "broker", event })); };

const DEFAULT_PICK: MachinePick = { rowId: MACHINE_DEFAULT_ROW, reason: { code: "unmeasured_default", runs: 0 }, machine: machineLaunchOf(MACHINE_DEFAULT_ROW)! };

/** The size picker the session manager uses before each provisioning. Never throws. */
export function machineSizePicker(dependencies: MachinePickDependencies): (workspaceId: string) => Promise<MachinePick> {
  return async (workspaceId) => {
    try {
      // Built at the first use, not at import: the Lambdas build their session manager (and so this picker) before their table name is known to be set.
      const rows = { store: new DynamoDocumentStore({ client: dependencies.documentClient, tableName: dependencies.tableName }), now: dependencies.now ?? Date.now };
      const meta = await readWorkspaceMeta(dependencies.documentClient, dependencies.tableName, workspaceId);
      const owner = meta === undefined ? undefined : ownerOf(meta.item);
      if (owner === undefined || isPublicCompany(owner.companyId)) return DEFAULT_PICK;
      const decided = await decideMachine(rows, owner.companyId, owner.project);
      const machine = machineLaunchOf(decided.rowId);
      if (machine === undefined) return DEFAULT_PICK;
      // Remembered for the runs that end on this machine; a note that cannot be written never stops the worker from starting.
      await recordMachinePick(rows, { orgId: owner.companyId, project: owner.project, workspaceId, pick: decided }).catch(() => (dependencies.log ?? logLine)("machine_size.pick_failed"));
      return { ...decided, machine };
    } catch {
      (dependencies.log ?? logLine)("machine_size.pick_failed");
      return DEFAULT_PICK;
    }
  };
}

/** The company and project a workspace record names. Both must be present and well formed; a record whose `orgId` names another company is nobody's. */
function ownerOf(item: Record<string, unknown>): { companyId: OrgId; project: string } | undefined {
  const company = OrgIdSchema.safeParse(item["companyId"]);
  const project = item["projectName"];
  if (!company.success || (item["orgId"] !== undefined && item["orgId"] !== company.data)) return undefined;
  if (typeof project !== "string" || project === "") return undefined;
  return { companyId: company.data, project };
}
