/**
 * The install's machine vCPU cap, set by the release (PLATFORM-SAFETY, finding 7). It was a hand-written DynamoDB row (`SETTINGS/MACHINE_CAPACITY`), which no release wrote, so on production every company raced until EC2 refused.
 * Now release data (scripts/release-data/control-plane.ts) says the number for each environment, passed as this context; the broker and the dispatcher read it as ROVARA_MACHINE_INSTALL_VCPU
 * (packages/broker/src/core-host/machine-capacity.ts). The operator's row stays an override and wins when it is there. A self-hosted deploy passes none, so its template is unchanged.
 * app.ts reads the context from the merged context object it already holds, like verification-results.ts.
 */
import type { aws_lambda as lambda } from "aws-cdk-lib";

export const MACHINE_INSTALL_VCPU_CONTEXT_KEY = "agentxMachineInstallVcpu";
/** The variable the broker and the dispatcher read. */
export const MACHINE_INSTALL_VCPU_VARIABLE = "ROVARA_MACHINE_INSTALL_VCPU";
const MAX_VCPU = 100_000;

/** A whole number of vCPUs from 1 to 100000 (the CLI sends strings), or undefined when the release passes none. Anything else is refused. */
export function machineInstallVcpuFromContext(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
  const vcpu = Number(text);
  if (!/^[0-9]+$/u.test(text) || !Number.isInteger(vcpu) || vcpu < 1 || vcpu > MAX_VCPU) throw new Error(`${MACHINE_INSTALL_VCPU_CONTEXT_KEY} must be a whole number of vCPUs from 1 to ${String(MAX_VCPU)}`);
  return vcpu;
}

/** The control plane's prop: present only when the release passes it, so a template without the context is unchanged. */
export function machineInstallVcpuProps(contextValue: unknown): { machineInstallVcpu?: number } {
  const vcpu = machineInstallVcpuFromContext(contextValue);
  return vcpu === undefined ? {} : { machineInstallVcpu: vcpu };
}

/** Puts the variable on the functions that run the machine queue: nothing at all when the release passed none. */
export function addMachineInstallVcpu(vcpu: number | undefined, ...functions: readonly lambda.Function[]): void {
  if (vcpu === undefined) return;
  for (const fn of functions) fn.addEnvironment(MACHINE_INSTALL_VCPU_VARIABLE, String(vcpu));
}
