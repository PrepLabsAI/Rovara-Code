// Signed-in checks on the hosted worker: where the stand-in for a hosted sign-in provider (Clerk, Auth0, Supabase, Firebase) runs. It is a container of the executor image that joins the task sandbox's network namespace (as the step
// containers do) and listens on the sandbox's loopback, so the app and the browser reach it without a name, a certificate or an allow-list entry. Its files (the run's keys, the accounts) are in a folder of the worker's run directory
// (the tmpfs the host's Docker sees at the same path), never in the workspace the sandbox mounts, and the folder is removed when the unit is over.
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import type { PreparedStandIn, SignedInStepPlan, SignedInStepSecret, StandInSlotInput } from "@agentx/verifier";
import { EXECUTOR_LABEL } from "./browser-evidence-run.js";
import type { DockerCli } from "./docker-cli.js";
import { createRunDirectoryFiles } from "./service-env.js";
import { TEST_SERVICES_RUN_DIR_ENVIRONMENT } from "./test-services-run.js";

/** The name the stand-in is reached by in the sandbox: its loopback. */
export const STAND_IN_HOST = "127.0.0.1";
/** The stand-in ends itself after this long if the worker never removed it (a unit is at most six minutes). */
const STAND_IN_LIFETIME_MS = 15 * 60_000;
const SAFE_PARENT = /^\/[A-Za-z0-9_./-]{1,400}$/u;

/** A folder of the worker's own for one unit's stand-in, under the run directory the worker's environment names. Undefined when this worker has none (no test-services run directory): a hosted provider is then not served here. */
export async function standInRunDirectory(environment: Readonly<Record<string, string | undefined>>): Promise<{ directory: string; remove(): Promise<void> } | undefined> {
  const parent = environment[TEST_SERVICES_RUN_DIR_ENVIRONMENT];
  if (parent === undefined || !SAFE_PARENT.test(parent) || parent.split("/").includes("..")) return undefined;
  try {
    const made = await createRunDirectoryFiles(parent, `signed-in-${randomBytes(6).toString("hex")}`);
    return { directory: made.directory, remove: () => rm(made.directory, { recursive: true, force: true }).catch(() => undefined) };
  } catch { return undefined; }
}

/** The docker client of the stand-in slot, over the worker's own (the slot reads `code`, the worker's client answers `exitCode`). */
const slotDockerOf = (docker: Pick<DockerCli, "run">): StandInSlotInput["docker"] => ({
  async run(args, options) {
    const done = await docker.run([...args], { signal: options.signal, timeoutMs: options.timeoutMs });
    return { code: done.exitCode ?? -1, stdout: done.stdout, stderr: done.stderr };
  },
});

/** The slot of one unit: the executor image on the sandbox's own network namespace, labelled like the step containers. A worker that runs as a user other than the image's `node` gives its own `uid:gid`, as the slot asks. */
export function standInSlotOf(input: { docker: Pick<DockerCli, "run">; runDir: string; executorImage: string; sandbox: string }): Pick<StandInSlotInput, "docker" | "runDir" | "executorImage" | "network" | "labelArgs" | "lifetimeMs" | "runAsUser"> {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  return {
    docker: slotDockerOf(input.docker), runDir: input.runDir, executorImage: input.executorImage, network: { joins: input.sandbox }, labelArgs: ["--label", `${EXECUTOR_LABEL}=1`], lifetimeMs: STAND_IN_LIFETIME_MS,
    ...(uid === undefined || gid === undefined || uid === 0 || uid === 1000 ? {} : { runAsUser: `${String(uid)}:${String(gid)}` }),
  };
}

/** The part of a step's plan that names the stand-in: where it is on the sandbox's loopback and the origins the browser may be answered for. Nothing for an app with no stand-in. */
export const standInPlanPart = (standIn: PreparedStandIn | undefined): Pick<SignedInStepPlan, "standIn"> | Record<string, never> => (standIn === undefined ? {} : { standIn: { target: standIn.publicOrigin, origins: [...new Set(standIn.bridgeOrigins)] } });

/** The part of a step's secret that carries the session the stand-in made for the role (path c of a hosted provider), copied out of its read-only form. */
export function standInSecretPart(session: ReturnType<PreparedStandIn["mintSignIn"]> | undefined): Pick<SignedInStepSecret, "standInSession"> | Record<string, never> {
  return session === undefined || session === null ? {} : { standInSession: { cookies: [...session.cookies], localStorage: [...session.localStorage] } };
}
