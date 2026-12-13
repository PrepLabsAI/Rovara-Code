// The hosted install's machine caps for the task queue (core/machine-queue; TASK-QUEUE-DESIGN.md section 4). Read on every request for a slot and every pass of the pump, so a change takes effect at once.
//
// Company: 20 machines running at once. A company's own number is the operator's row for it (`SETTINGS/MACHINE_CAPACITY#<company>`, `{ machines }`), beside the install's row; with none, the company has the default.
// Install: the operator's number of vCPUs (`SETTINGS/MACHINE_CAPACITY`, `{ installVcpu }`), when the operator set one. With none, only the companies' caps and the provider's own limits apply. A row that is there but cannot be read
// is a fault, never "no cap": nothing is granted until it reads.
// Drain (`{ drain: true }` on the same row): an operator's escape hatch before a rollback below the queue (docs/maintainers-release.md). Nothing new queues and the pump grants every waiting run whatever the caps say. Absent: the
// queue is on; it is not a product switch.
import { agentXError, type DocumentStore } from "@agentx/contracts";
import type { MachineCapacity } from "../core/machine-queue/queue.js";

export const DEFAULT_COMPANY_MACHINES = 20;
export const MACHINE_CAPACITY_KEY = { pk: "SETTINGS", sk: "MACHINE_CAPACITY" } as const;
const INSTALL_VCPU_MAX = 100_000;
const COMPANY_MACHINES_MAX = 10_000;
/** One company's own machine cap, set by the operator the way the install's vCPU cap is (a DynamoDB update of this row): `{ machines }`. */
export const companyCapacityKey = (companyId: string) => ({ pk: "SETTINGS", sk: `MACHINE_CAPACITY#${companyId}` }) as const;

/** The company's own cap, or the default when it has none. A row that is there but cannot be read is a fault, never "the default". */
async function companyMachinesOf(store: Pick<DocumentStore, "get">, companyId: string | undefined): Promise<number> {
  if (companyId === undefined) return DEFAULT_COMPANY_MACHINES;
  const machines = (await store.get(companyCapacityKey(companyId)))?.["machines"];
  if (machines === undefined) return DEFAULT_COMPANY_MACHINES;
  if (typeof machines !== "number" || !Number.isInteger(machines) || machines < 1 || machines > COMPANY_MACHINES_MAX) throw agentXError("CONFIG_INVALID", "the company's machine capacity is not readable");
  return machines;
}

export function hostedMachineCapacity(store: Pick<DocumentStore, "get">, companyId?: string): MachineCapacity {
  return {
    async limits() {
      const [row, company] = await Promise.all([store.get(MACHINE_CAPACITY_KEY), companyMachinesOf(store, companyId)]);
      if (row === undefined) return { company };
      const vcpu = row["installVcpu"];
      const drain = row["drain"];
      if (vcpu !== undefined && (typeof vcpu !== "number" || !Number.isInteger(vcpu) || vcpu < 1 || vcpu > INSTALL_VCPU_MAX)) throw agentXError("CONFIG_INVALID", "the install's machine capacity is not readable");
      if (drain !== undefined && typeof drain !== "boolean") throw agentXError("CONFIG_INVALID", "the install's machine capacity is not readable");
      return { company, ...(vcpu === undefined ? {} : { installVcpu: vcpu }), ...(drain === true ? { drain: true } : {}) };
    },
  };
}
