// DEC 254zb (TE-C5 part C): what each machine size row launches as on Code's own AWS install (EC2 workers, infra/lib/ec2-workers.ts).
// One pinned type per row, of the row's exact vCPU/memory shape (Intel m6i: every Rovara machine is x86). The provisioner's IAM allows only these types (infra/lib/session-lifecycle.ts),
// so a stored row can never become any other instance. m6i.large is the launch template's own default (production-foundation.ts).
import { MACHINE_SIZE_ROWS } from "./machine-size.js";

export interface MachineLaunch { readonly instanceType: string }

export const MACHINE_LAUNCH_TYPES: Readonly<Record<string, MachineLaunch>> = Object.freeze({
  "x86_64-2-8": Object.freeze({ instanceType: "m6i.large" }),
  "x86_64-4-16": Object.freeze({ instanceType: "m6i.xlarge" }),
  "x86_64-8-32": Object.freeze({ instanceType: "m6i.2xlarge" }),
  "x86_64-16-64": Object.freeze({ instanceType: "m6i.4xlarge" }),
  "x86_64-32-128": Object.freeze({ instanceType: "m6i.8xlarge" }),
});

/** Every type a worker may launch as: the IAM allow-list of the provisioner's RunInstances. */
export const MACHINE_LAUNCH_INSTANCE_TYPES: readonly string[] = Object.freeze(MACHINE_SIZE_ROWS.map((row) => MACHINE_LAUNCH_TYPES[row.id]!.instanceType));

/** The public Amazon Linux 2023 x86_64 AMI parameter: the launch template's own (infra EC2_WORKER_AMI_PARAMETER), what every worker boots from until a qualified AMI is pinned. */
export const MACHINE_LAUNCH_AMI_PARAMETER = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64";

/** The machine a stored row id launches as. The id is untrusted (a stored value): anything but a listed row is none, never guessed. */
export function machineLaunchOf(rowId: unknown): MachineLaunch | undefined {
  if (typeof rowId !== "string" || !Object.hasOwn(MACHINE_LAUNCH_TYPES, rowId)) return undefined;
  const launch = MACHINE_LAUNCH_TYPES[rowId]!;
  return { instanceType: launch.instanceType };
}
