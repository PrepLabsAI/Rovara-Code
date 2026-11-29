// The size picker a session manager is built with in tests that are not about the size: always the standard x86 size.
import type { MachinePick } from "../../packages/broker/src/aws/worker-machines/machine-size-pick.js";

export const STANDARD_PICK: MachinePick = { rowId: "x86_64-4-16", reason: { code: "unmeasured_default", runs: 0 }, machine: { instanceType: "m6i.xlarge", chip: "x86_64" } };
export const standardPicker = async (): Promise<MachinePick> => STANDARD_PICK;
