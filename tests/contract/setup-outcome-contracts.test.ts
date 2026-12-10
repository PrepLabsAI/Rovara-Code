// W-PREP: the typed best-effort mode on the prepare payload (absent = strict), its feature, and the typed `setupOutcome` the worker reports and the broker keeps.
import { describe, expect, it } from "vitest";
import {
  BEST_EFFORT_SETUP_SECONDS, PREPARE_BEST_EFFORT_FEATURE, PREPARE_PHASES_FEATURE, SETUP_OUTCOME_FAILURES_MAX, SETUP_UNFINISHED_NOTICE, WORKER_INVOCATION_FEATURES, WorkerInvocationSchema, readSetupOutcome, setupFailedIn, setupOutcomePullRequestLine,
} from "../../packages/contracts/src/index.js";
import { WORKER_IMPLEMENTED_FEATURES } from "../../packages/worker/src/implemented-features.js";

const base = { protocolVersion: 1, kind: "prepare", operationId: "7c0f4b9e-1111-4222-8333-444455556666", workspaceId: "7c0f4b9e-1111-4222-8333-444455557777", fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64) };
const project = { name: "payments", revision: 1, repositories: [{ name: "svc", url: "https://github.com/acme/svc.git", path: "svc", defaultBranch: "main", credentialRef: "svc-read" }], setup: [], readiness: [], orchestratorInstructions: "x" };
const parses = (payload: Record<string, unknown>) => WorkerInvocationSchema.safeParse({ ...base, payload: { project, repositoryGrant: "g", ...payload } }).success;
const pin = { repository: "svc", commit: "a".repeat(40) };

describe("the prepare payload's setup mode", () => {
  it("is optional (absent = strict), and the only value is best_effort", () => {
    expect(parses({})).toBe(true);
    expect(parses({ setupMode: "best_effort" })).toBe(true);
    expect(parses({ setupMode: "strict" })).toBe(false);
    expect(parses({ setupMode: "lenient" })).toBe(false);
    expect(parses({ setupMode: true })).toBe(false);
  });

  it("is refused together with a read-only preparation, which never runs the project's setup; a task's own preparation may be pinned to the commit it started from (a preparation made again for a released workspace)", () => {
    expect(parses({ setupMode: "best_effort", readOnly: true })).toBe(false);
    expect(parses({ setupMode: "best_effort", pins: [pin] })).toBe(true);
    expect(parses({ setupMode: "best_effort", readOnly: true, pins: [pin] })).toBe(false);
    expect(parses({ readOnly: true, pins: [pin] })).toBe(true);
  });

  it("is a feature the schema knows and this worker lists (a field an older worker's strict parse would refuse is only sent to a worker that lists it)", () => {
    expect(PREPARE_BEST_EFFORT_FEATURE).toBe("prepare.bestEffort.v1");
    expect(WORKER_INVOCATION_FEATURES).toContain(PREPARE_BEST_EFFORT_FEATURE);
    expect(WORKER_IMPLEMENTED_FEATURES).toContain(PREPARE_BEST_EFFORT_FEATURE);
  });

  it("a stuck install waits at most 10 minutes (owner decision)", () => {
    expect(BEST_EFFORT_SETUP_SECONDS).toBe(600);
  });
});

describe("the prepare payload's phase (START: clone first, install after)", () => {
  it("is optional, takes clone or install, and only goes with the best-effort start", () => {
    expect(parses({ setupMode: "best_effort", phase: "clone" })).toBe(true);
    expect(parses({ setupMode: "best_effort", phase: "install" })).toBe(true);
    expect(parses({ setupMode: "best_effort", phase: "both" })).toBe(false);
    expect(parses({ phase: "clone" }), "a strict preparation (the setup check) is never split").toBe(false);
    expect(parses({ setupMode: "best_effort", phase: "clone", readOnly: true })).toBe(false);
  });

  it("never goes with a saved environment (the saved image is used in one pass)", () => {
    const savedEnv = { digest: `sha256:${"a".repeat(64)}`, login: { username: "u", password: "p", endpoint: "https://x.dkr.ecr.us-east-1.amazonaws.com" }, testEnvRevision: 1 };
    expect(parses({ setupMode: "best_effort", phase: "install", savedEnv })).toBe(false);
  });

  it("is a feature the schema knows and this worker lists (an older worker is sent no field)", () => {
    expect(PREPARE_PHASES_FEATURE).toBe("prepare.phases.v1");
    expect(WORKER_INVOCATION_FEATURES).toContain(PREPARE_PHASES_FEATURE);
    expect(WORKER_IMPLEMENTED_FEATURES).toContain(PREPARE_PHASES_FEATURE);
  });
});

describe("the setup outcome, read tolerantly", () => {
  it("reads what a worker sends, ignores a field it does not know, reads an unknown reason as could-not-run, and reads nothing from a shape it cannot", () => {
    expect(readSetupOutcome({ setup: "ok" })).toEqual({ setup: "ok" });
    expect(readSetupOutcome({ setup: "failed", readinessSkipped: true, newer: 1, failed: [{ stage: "setup", index: 0, reason: "exited", exitCode: 1, summary: "setup step 1 exited 1" }] }))
      .toEqual({ setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 0, reason: "exited", exitCode: 1, summary: "setup step 1 exited 1" }] });
    expect(readSetupOutcome({ setup: "partial", failed: [{ stage: "readiness", index: 2, reason: "from-the-future" }] })?.failed?.[0]?.reason).toBe("could_not_run");
    expect(readSetupOutcome(undefined)).toBeUndefined();
    expect(readSetupOutcome({ setup: "weird" })).toBeUndefined();
    expect(readSetupOutcome({ setup: "failed", failed: Array.from({ length: SETUP_OUTCOME_FAILURES_MAX + 1 }, (_, index) => ({ stage: "readiness", index, reason: "exited" })) })).toBeUndefined();
    expect(readSetupOutcome({ setup: "failed", failed: [{ stage: "setup", index: 0, reason: "exited", summary: "line one\nline two" }] })).toBeUndefined();
  });

  it("says the setup failed in the task only when a setup step failed (not when only a test command did)", () => {
    expect(setupFailedIn(readSetupOutcome({ setup: "failed" }))).toBe(true);
    expect(setupFailedIn(readSetupOutcome({ setup: "partial" }))).toBe(false);
    expect(setupFailedIn(readSetupOutcome({ setup: "ok" }))).toBe(false);
    expect(setupFailedIn(undefined)).toBe(false);
  });

  it("words the pull request line in fixed words, counted from 1, within the section's 300 characters, and says nothing when nothing went wrong", () => {
    expect(setupOutcomePullRequestLine(undefined)).toBeUndefined();
    expect(setupOutcomePullRequestLine({ setup: "ok" })).toBeUndefined();
    const failed = setupOutcomePullRequestLine({ setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 0, reason: "exited", exitCode: 1, summary: "SECRET-LOOKING TEXT THE LINE MUST NOT COPY" }] })!;
    expect(failed).toContain("Setup couldn't finish");
    expect(failed).toContain("setup step 1 exited 1");
    expect(failed).not.toContain("SECRET");
    expect(setupOutcomePullRequestLine({ setup: "failed", failed: [{ stage: "setup", index: 2, reason: "timed_out" }] })).toContain("setup step 3 timed out");
    const partial = setupOutcomePullRequestLine({ setup: "partial", failed: [{ stage: "readiness", index: 1, reason: "exited", exitCode: 2 }, { stage: "readiness", index: 3, reason: "timed_out" }] })!;
    expect(partial).toContain("test command 2 exited 2, and 1 more");
    for (const line of [failed, partial]) expect(line.length).toBeLessThanOrEqual(300);
    expect(SETUP_UNFINISHED_NOTICE).toBe("Setup couldn't finish; work continues.");
  });
});
