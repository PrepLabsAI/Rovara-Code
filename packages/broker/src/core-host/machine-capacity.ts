// The hosted install's machine caps for the task queue (core/machine-queue; TASK-QUEUE-DESIGN.md section 4). Read on every request for a slot and every pass of the pump, so a change takes effect at once.
//
// Company: 20 machines running at once. A company's own number (set by its admin) arrives with the settings slice; until then every company has the default.
// Install: the operator's number of vCPUs (`SETTINGS/MACHINE_CAPACITY`, `{ installVcpu }`), when the operator set one. With none, only the companies' caps and the provider's own limits apply. A row that is there but cannot be read
// is a fault, never "no cap": nothing is granted until it reads.
// Drain (`{ drain: true }` on the same row): an operator's escape hatch before a rollback below the queue (docs/maintainers-release.md). Nothing new queues and the pump grants every waiting run whatever the caps say. Absent: the
// queue is on; it is not a product switch.
import { agentXError, type DocumentStore } from "@agentx/contracts";
import type { MachineCapacity } from "../core/machine-queue/queue.js";

export const DEFAULT_COMPANY_MACHINES = 20;
export const MACHINE_CAPACITY_KEY = { pk: "SETTINGS", sk: "MACHINE_CAPACITY" } as const;
const INSTALL_VCPU_MAX = 100_000;

export function hostedMachineCapacity(store: Pick<DocumentStore, "get">): MachineCapacity {
  return {
    async limits() {
      const row = await store.get(MACHINE_CAPACITY_KEY);
      if (row === undefined) return { company: DEFAULT_COMPANY_MACHINES };
      const vcpu = row["installVcpu"];
      const drain = row["drain"];
      if (vcpu !== undefined && (typeof vcpu !== "number" || !Number.isInteger(vcpu) || vcpu < 1 || vcpu > INSTALL_VCPU_MAX)) throw agentXError("CONFIG_INVALID", "the install's machine capacity is not readable");
      if (drain !== undefined && typeof drain !== "boolean") throw agentXError("CONFIG_INVALID", "the install's machine capacity is not readable");
      return { company: DEFAULT_COMPANY_MACHINES, ...(vcpu === undefined ? {} : { installVcpu: vcpu }), ...(drain === true ? { drain: true } : {}) };
    },
  };
}
