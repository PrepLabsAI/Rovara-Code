// Port lane L7a: the read allowance of a tracking pass and the answer of a sweep step. Same shapes as Cloud's `aws/workflow-merge-recovery.ts` (the sweep itself is the runtime's).
import type { ReadBudget } from "@agentx/contracts";
import type { PassFailureClass } from "./failure-class.js";

/** A tracking pass's allowance of requests to the code host (one `beforeRequest` for each), and the signal that stops them. */
export type MergeReadBudget = ReadBudget;

export type MergeRecoveryResult =
  /** `nextAt` (a tracking row only): when the row must be looked at again if nothing wakes it sooner. */
  | { kind: "OBSERVED"; nextAt?: number }
  /** `reason`: why the pass failed, as a fixed class (never the error's own words); the sweep logs it and no more. */
  /** `changed`: the job was cut after it changed something (the sweep sets it): the row is not quiet, and the job that finishes it settles after a short wait. */
  | { kind: "RETRY"; retryAt: number; scope: "task" | "github-global"; reason?: PassFailureClass; changed?: true }
  | { kind: "TERMINAL"; release: "confirmed" | "queued" }
  | { kind: "MISSING" };

/** How often a task's merge is observed even when nothing woke it. */
export const SWEEP_INTERVAL_MS = 5 * 60_000;
