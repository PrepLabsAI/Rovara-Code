// START: the two-phase preparation's rules, in one place. The clone phase leaves a manifest `complete` with `installPending`; the install phase (or a one-pass preparation) finishes it. While it is pending only the
// reading steps may run on the workspace: a step that edits files, runs a check or publishes is refused here, the worker's own check that the broker ordered the install first.
import { INSTALL_PENDING_READING_MODES, agentXError } from "@agentx/contracts";

/** The steps that only read the workspace (the contracts list: the broker orders the install before every other step by the same words). */
export const INSTALL_PENDING_STEP_MODES: ReadonlySet<string> = INSTALL_PENDING_READING_MODES;

type Pending = { installPending?: true | undefined };

/** Throws WORKSPACE_NOT_READY while the install is pending. */
export function assertInstalled(manifest: Pending, what: string): void {
  if (manifest.installPending === true) throw agentXError("WORKSPACE_NOT_READY", `the project's install has not run in this workspace yet, so ${what} cannot start`);
}

/** A step of this mode (none = a plain task turn) may run on this manifest: any step when the install is not pending, a reading step when it is. */
export function assertStepMayRun(manifest: Pending, mode: string | undefined): void {
  if (mode === undefined || !INSTALL_PENDING_STEP_MODES.has(mode)) assertInstalled(manifest, "this step");
}

/** The split is for a task's own best-effort start of a project with no dev container and no saved environment (a dev container must exist before any step; the saved image is used in one pass). */
export function assertPhaseAllowed(phase: "clone" | "install" | undefined, facts: { bestEffort: boolean; readOnly: boolean; devcontainer: boolean; savedEnv: boolean }): void {
  if (phase !== undefined && (!facts.bestEffort || facts.readOnly || facts.devcontainer || facts.savedEnv)) {
    throw new Error("a split preparation is for a task's own best-effort start of a project without a dev container or a saved environment");
  }
}

/** The prepare option a payload's phase sets (none when it names none). */
export const preparePhaseOf = (payload: { phase?: "clone" | "install" | undefined }): { phase?: "clone" | "install" } => (payload.phase === undefined ? {} : { phase: payload.phase });

/**
 * After the clone phase: the install is pending unless it already ran or the manifest is already marked. A read-only clone writes no `readinessCommandKeys`; every install (strict or best effort) writes them, and a best-effort
 * one also leaves a `setupOutcome`, so a workspace with either is installed and the clone phase on it changes nothing.
 */
export const clonePhaseLeavesPending = (manifest: Pending & { setupOutcome?: unknown; readinessCommandKeys?: unknown }): boolean =>
  manifest.setupOutcome === undefined && manifest.readinessCommandKeys === undefined && manifest.installPending !== true;

/** A complete manifest is reused as it is, except that one the clone phase left pending is finished by every call but the clone phase again. */
export const isPrepared = (manifest: Pending & { complete: boolean }, phase: "clone" | "install" | undefined): boolean => manifest.complete && (manifest.installPending !== true || phase === "clone");

/** The result field that tells the broker the install is still to run: only the clone phase reports it (an older worker never does, and its one pass leaves nothing pending). */
export const installPendingResult = (manifest: Pending): { installPending?: true } => (manifest.installPending === true ? { installPending: true } : {});
