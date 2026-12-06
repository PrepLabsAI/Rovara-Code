// Owner, 2026-12-06: setup never blocks a task. When the registry-token check stops a preparation, the run goes on without the private package install and says why. The note a person reads is built, in one place, from fixed
// codes and counts (never a path, never worker text, never any part of a token); the task page, the pull request, the log and a Get ready row all read it from there.
import { describe, expect, it } from "vitest";
import { PRIVATE_INSTALL_SKIP_REASONS, SETUP_UNFINISHED_NOTICE, SetupOutcomeSchema, privateInstallSkipFields, privateInstallSkipNote, readSetupOutcome, setupOutcomePullRequestLine, type PrivateInstallSkip } from "../../packages/contracts/src/index.js";
import { prepareLinesOf, setupOutcomeLogOf, setupOutcomeNotice } from "../../packages/broker/src/core/prepare/outcome.js";
import { setupOutcomeOf, setupOutcomeResult } from "../../packages/worker/src/prepare-best-effort.js";

const LIMITS = { limitFiles: 600_000, limitSeconds: 180 } as const;
const timeout: PrivateInstallSkip = { reason: "scan_time", area: "packages", files: 412_000, bytes: 9_000, seconds: 181, ...LIMITS };

describe("the plain note", () => {
  it("a token check that ran out of time says how many files it had covered, that work goes on without private packages, and what to do next", () => {
    expect(privateInstallSkipNote(timeout)).toBe("Couldn't finish the private package install safely: the token check ran out of time after 412000 files. Work continues without private packages. If this keeps happening, tell us; the check covers up to 600000 files in 180 s. Details: scan_time, 412000 files, 9000 bytes, 181 s.");
  });

  it("a token that was left says so, and the workspace was set up again", () => {
    expect(privateInstallSkipNote({ reason: "token_found" })).toBe("Couldn't finish the private package install safely: a package token was left in the workspace, so Rovara removed the workspace and set it up again. Work continues without private packages. If this keeps happening, tell us. Details: token_found.");
  });

  it.each(PRIVATE_INSTALL_SKIP_REASONS.map((reason) => [reason]))("%s has its own plain words, always the same sentence around them, and no path or token", (reason) => {
    const note = privateInstallSkipNote({ reason, area: "workspace", files: 7, bytes: 8, seconds: 9, ...LIMITS });
    expect(note.startsWith("Couldn't finish the private package install safely: ")).toBe(true);
    expect(note).toContain("Work continues without private packages. If this keeps happening, tell us");
    expect(note).not.toMatch(/\/|\\|ghp_|token=|_authToken/u);
    // The reason code and the counts the check had reached close the note: fixed codes and numbers, nothing else.
    expect(note.endsWith(`Details: ${reason}, 7 files, 8 bytes, 9 s.`)).toBe(true);
  });

  it.each(PRIVATE_INSTALL_SKIP_REASONS.map((reason) => [reason]))("%s: even with the largest counts the note fits one 400-character line of a Get ready row", (reason) => {
    const big = 999_999_999_999;
    expect(privateInstallSkipNote({ reason, area: "packages", files: big, bytes: big, seconds: big, limitFiles: big, limitSeconds: big }).length).toBeLessThanOrEqual(400);
  });

  it("only a token check that could not finish names what the check covers (a found token has no such limit)", () => {
    expect(privateInstallSkipNote({ reason: "token_found", ...LIMITS })).not.toContain("covers");
    expect(privateInstallSkipNote({ reason: "history_changed", ...LIMITS })).not.toContain("covers");
    expect(privateInstallSkipNote({ reason: "scan_files", ...LIMITS })).toContain("the check covers up to 600000 files in 180 s");
    expect(privateInstallSkipNote({ reason: "scan_files" })).not.toContain("covers up to");
  });

  it("the record fields are fixed codes and counts", () => {
    expect(privateInstallSkipFields(timeout)).toEqual({ privateInstallSkipped: "scan_time", scanArea: "packages", scanFiles: 412_000, scanBytes: 9_000, scanSeconds: 181 });
    expect(privateInstallSkipFields({ reason: "token_found" })).toEqual({ privateInstallSkipped: "token_found" });
  });
});

describe("the outcome a prepare result carries", () => {
  it("keeps the reason on the setup outcome, and an outcome with a reason this release does not know is still readable, without it", () => {
    expect(readSetupOutcome({ setup: "ok", privateInstall: timeout })).toMatchObject({ setup: "ok", privateInstall: timeout });
    expect(readSetupOutcome({ setup: "ok", privateInstall: { reason: "something_new" } })).toEqual({ setup: "ok" });
    expect(readSetupOutcome({ setup: "ok", privateInstall: { reason: "scan_time", files: -1, area: "elsewhere" } })).toEqual({ setup: "ok", privateInstall: { reason: "scan_time" } });
  });

  it("a best-effort outcome adds it without changing how the setup stands (a skipped install is not a failed step)", () => {
    const outcome = setupOutcomeOf({ setupFailure: undefined, commands: [], results: [], privateInstall: timeout });
    expect(outcome).toEqual({ setup: "ok", privateInstall: timeout });
    expect(setupOutcomeOf({ setupFailure: undefined, commands: [], results: [] })).toEqual({ setup: "ok" });
  });

  it("a strict preparation carries it alone, as `ok`; one that was never skipped carries nothing", () => {
    expect(setupOutcomeResult({ registryCheck: timeout })).toEqual({ setupOutcome: { setup: "ok", privateInstall: timeout } });
    expect(setupOutcomeResult({})).toEqual({});
    const recorded = { setup: "failed" as const, privateInstall: timeout };
    expect(setupOutcomeResult({ setupOutcome: recorded, registryCheck: timeout })).toEqual({ setupOutcome: recorded });
    expect(SetupOutcomeSchema.safeParse(setupOutcomeResult({ registryCheck: timeout }).setupOutcome).success).toBe(true);
  });
});

describe("what the task, the pull request and the log say", () => {
  const skipped = { setupOutcome: { setup: "ok" as const, privateInstall: timeout } };

  it("the task notice is the plain note; with nothing skipped and a setup that finished it says nothing", () => {
    expect(setupOutcomeNotice(skipped)).toBe(privateInstallSkipNote(timeout));
    expect(setupOutcomeNotice({ setupOutcome: { setup: "ok" } })).toBeUndefined();
    expect(setupOutcomeNotice({})).toBeUndefined();
  });

  it("a setup that did not finish AND a skipped install say both, in that order", () => {
    const both = { setupOutcome: { setup: "failed" as const, readinessSkipped: true as const, privateInstall: timeout } };
    expect(setupOutcomeNotice(both)).toBe(`${SETUP_UNFINISHED_NOTICE} ${privateInstallSkipNote(timeout)}`);
  });

  it("the pull request's Test setup section carries it, and the existing lines are unchanged", () => {
    expect(prepareLinesOf(skipped)).toEqual([privateInstallSkipNote(timeout)]);
    expect(setupOutcomePullRequestLine({ setup: "ok" })).toBeUndefined();
    expect(setupOutcomePullRequestLine({ setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 0, reason: "exited", exitCode: 2 }] })).toBe(
      "Setup couldn't finish: setup step 1 exited 2. The project's test commands were not run before this work started, so the checks that depend on the setup may not have been run.",
    );
    const both = setupOutcomePullRequestLine({ setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 0, reason: "exited", exitCode: 2 }], privateInstall: timeout });
    expect(both).toContain("Setup couldn't finish: setup step 1 exited 2.");
    expect(both?.endsWith(privateInstallSkipNote(timeout))).toBe(true);
  });

  it("the activity record (the log line kept with the task) has the reason code and the counts, and nothing else of the check", () => {
    const entry = setupOutcomeLogOf("task-1", { setup: "ok", privateInstall: timeout });
    expect(entry).toEqual({ event: "prepare.setup_outcome", taskId: "task-1", setup: "ok", privateInstallSkipped: "scan_time", scanArea: "packages", scanFiles: 412_000, scanBytes: 9_000, scanSeconds: 181 });
    expect(setupOutcomeLogOf("task-1", { setup: "ok" })).not.toHaveProperty("privateInstallSkipped");
  });
});
