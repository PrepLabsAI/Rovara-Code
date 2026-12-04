// Check reports v2 follow-up S3. When a candidate snapshot fails, the task page used to say only "candidate repository X is not a readable Git worktree" / "could not be safely committed"; the cause lived in the worker log.
// The worker now says why in one plain phrase from a fixed table (CANDIDATE_CAPTURE_REASONS), chosen from the same Git cause labels the log carries; Git's own text, paths and secrets are never copied.
import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CANDIDATE_CAPTURE_REASONS, WORKFLOW_CODING_STOPPED_REASONS, candidateCaptureBlockReason, candidateCaptureBlockReasonIn, candidateCaptureReasonIn, isCandidateCaptureBlockReason } from "@agentx/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { blockReasonOfFailedRun, runEndedReason } from "../../packages/broker/src/core/build-step/results.js";
import { plainBlockReason } from "../../packages/broker/src/developer/workflow-messages.js";
import { CandidateSnapshotError, commitCandidateWorktree, readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";
import { GIT_CAUSES } from "../../packages/worker/src/git-failure-cause.js";
import { describeFailure } from "../../packages/worker/src/worker-log.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => {
  for (const root of roots) await execFile("chmod", ["-R", "u+rwX", root]).catch(() => undefined);
  await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function workspace(): Promise<{ directory: string; repositories: Array<{ repositoryId: string; directory: string }> }> {
  const root = await mkdtemp(join(tmpdir(), "agentx-capture-reason-"));
  roots.push(root);
  const directory = join(root, "api");
  await mkdir(join(directory, "src"), { recursive: true });
  await execFile("git", ["init", "--quiet", directory]);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  await writeFile(join(directory, "src/app.py"), "x = 1\n");
  await git(directory, "add", "-A");
  await git(directory, "commit", "--quiet", "-m", "baseline");
  return { directory, repositories: [{ repositoryId: "api", directory }] };
}

/** The error Node's exec raises for a failed `git` command. */
const gitFailure = (stderr: string, code = 128): Error => Object.assign(new Error(`Command failed: git -C /srv/secret-project add --all\n${stderr}`), { cmd: "git -C /srv/secret-project add --all", code, stderr });

describe("the reason a snapshot failed, as one plain phrase", () => {
  it("has a phrase for every Git cause label, `other` included, and none of them is Git's text, a path or a command", () => {
    expect(Object.keys(CANDIDATE_CAPTURE_REASONS).sort()).toEqual([...GIT_CAUSES].sort());
    for (const phrase of Object.values(CANDIDATE_CAPTURE_REASONS)) {
      expect(phrase).toMatch(/^[A-Za-z' ]{10,60}$/u);
      expect(phrase).not.toMatch(/\/|fatal|error|\.git/iu);
    }
  });

  it.each([
    ["paths are ignored by one of your .gitignore files:\nreports/junit.xml", 1, "a file Git ignores was in the way"],
    ["fatal: pathspec 'a/b' is beyond a symbolic link", 128, "a link points outside the workspace"],
    ["fatal: Unable to create '/srv/secret-project/.git/index.lock': File exists.", 128, "Git's index was locked"],
    ["error: unable to write file /srv/secret-project/x: No space left on device", 128, "the disk was full"],
    ["fatal: Not a valid object name 1234", 128, "part of the saved Git history was missing or damaged"],
    ["error: open(\"/srv/secret-project/x\"): Permission denied", 128, "Git was not allowed to read or write a file"],
  ])("names %j as one phrase, and carries nothing else of it", (stderr, code, phrase) => {
    const error = new CandidateSnapshotError("candidate repository api is not a readable Git worktree", gitFailure(stderr, code));
    expect(error.message).toBe(`candidate repository api is not a readable Git worktree: ${phrase}`);
    expect(error.cause).toBeInstanceOf(Error);
    for (const leak of ["srv", "secret-project", "Command failed", "junit", "fatal", "index.lock"]) expect(error.message).not.toContain(leak);
    // The same label is what the worker log carries.
    expect(describeFailure(error).gitCause).toBe(error.reason);
  });

  it("says the one fixed `other` phrase for a failure that is not from Git, or that Git words in a way no label covers (M7)", () => {
    const other = `candidate repository api could not be safely committed: ${CANDIDATE_CAPTURE_REASONS.other}`;
    expect(new CandidateSnapshotError("candidate repository api could not be safely committed", new Error("candidate HEAD moved while it was being updated")).message).toBe(other);
    const unknown = new CandidateSnapshotError("candidate repository api could not be safely committed", gitFailure("fatal: something new"));
    expect(unknown.message).toBe(other);
    expect(unknown.reason).toBe("other");
  });

  it("S1: a path that merely contains `index.lock` in the command line is not a held lock", () => {
    const error = new CandidateSnapshotError("candidate repository api is not a readable Git worktree", Object.assign(
      new Error("Command failed: git add -- docs/index.lock\nfatal: pathspec 'docs/index.lock' did not match any files"),
      { cmd: "git add -- docs/index.lock", code: 128, stderr: "fatal: pathspec 'docs/index.lock' did not match any files" }));
    expect(error.reason).toBe("pathspec-no-match");
    expect(describeFailure(error).gitCause).toBe("pathspec-no-match");
  });

  it("says why the ignore check failed, when that is what failed", () => {
    const wrapped = new Error("Rovara could not tell which hidden paths Git already ignores in the repository", { cause: gitFailure("fatal: bad config") });
    expect(new CandidateSnapshotError("candidate repository api is not a readable Git worktree", wrapped).message).toContain(CANDIDATE_CAPTURE_REASONS["ignore-check-failed"]);
  });
});

describe("a real Git failure in a real repository", () => {
  it("a read that cannot find Git's own object says the history was damaged, in the error and in the log", async () => {
    const { directory, repositories } = await workspace();
    const tree = await git(directory, "rev-parse", "HEAD^{tree}");
    // The baseline commit's tree object is gone: a real failed `read-tree` (the objects of a fresh commit are loose files).
    await rm(join(directory, ".git/objects", tree.slice(0, 2), tree.slice(2)), { force: true });
    const error = await readCandidateRepositories(repositories).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CandidateSnapshotError);
    expect((error as CandidateSnapshotError).message).toBe(`candidate repository api is not a readable Git worktree: ${CANDIDATE_CAPTURE_REASONS["bad-object"]}`);
    expect((error as Error).message).not.toContain(directory);
    expect(describeFailure(error)).toMatchObject({ errorClass: "git", gitCause: "bad-object" });
  });

  it.skipIf(process.getuid?.() === 0)("a file Git may not read says so (a read and a commit), without its name", async () => {
    const { directory, repositories } = await workspace();
    await writeFile(join(directory, "src/locked-customer-file.py"), "secret = 1\n");
    await chmod(join(directory, "src/locked-customer-file.py"), 0o000);
    for (const run of [() => readCandidateRepositories(repositories), () => commitCandidateWorktree(repositories)]) {
      const error = await run().catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(CandidateSnapshotError);
      const message = (error as Error).message;
      expect(message).toMatch(/^candidate repository api (?:is not a readable Git worktree|could not be safely committed): Git was not allowed to read or write a file$/u);
      expect(message).not.toContain("locked-customer-file");
      expect(message).not.toContain(directory);
    }
  });
});

describe("what the broker puts on the task page", () => {
  const workflow = {} as never;
  it("finds the phrase in the worker's error text and says it in one sentence", () => {
    for (const phrase of Object.values(CANDIDATE_CAPTURE_REASONS)) {
      const error = `candidate repository api is not a readable Git worktree: ${phrase}`;
      expect(candidateCaptureReasonIn(error)).toBe(phrase);
      expect(candidateCaptureBlockReasonIn(error)).toBe(`Rovara couldn't capture the changed code because ${phrase}. Retry, or close the task.`);
      expect(blockReasonOfFailedRun("IMPLEMENT", { status: "FAILED", error }, workflow)).toBe(candidateCaptureBlockReason(phrase));
      expect(blockReasonOfFailedRun("CHECKS", { status: "FAILED", error: `${error}` }, workflow)).toBe(candidateCaptureBlockReason(phrase));
    }
  });
  it("keeps today's generic words when the error names no cause", () => {
    for (const error of ["candidate repository api is not a readable Git worktree", "candidate repository api could not be safely committed", undefined]) {
      expect(blockReasonOfFailedRun("IMPLEMENT", { status: "FAILED", error }, workflow)).toBe("The build step failed.");
      expect(candidateCaptureBlockReasonIn(error)).toBeUndefined();
      expect(runEndedReason("REVIEW", "FAILED", error)).toBe("The review step failed.");
    }
  });
});

describe("where the reason travels on", () => {
  it("M1: Slack and Ask say the reason, for every phrase, instead of the generic words", () => {
    for (const phrase of Object.values(CANDIDATE_CAPTURE_REASONS)) {
      const reason = candidateCaptureBlockReason(phrase);
      expect(plainBlockReason(reason)).toBe(reason);
    }
    expect(plainBlockReason("implementation operation ended failed")).toBe("The run stopped unexpectedly.");
    expect(plainBlockReason("The build step failed.")).toBe("The run stopped unexpectedly.");
  });
  it("M1: free text that only starts like the reason is not passed on", () => {
    const lookalike = "Rovara couldn't capture the changed code because /srv/customer/secret.py was wrong. Retry, or close the task.";
    expect(isCandidateCaptureBlockReason(lookalike)).toBe(false);
    expect(plainBlockReason(lookalike)).not.toContain("secret.py");
  });
  it("M2: a run that was stopped keeps the stop's own words, whatever its error says", () => {
    const error = `candidate repository api could not be safely committed: ${CANDIDATE_CAPTURE_REASONS["index-lock"]}`;
    for (const status of ["INTERRUPTED", "CANCELLED"] as const) {
      const words = status === "INTERRUPTED" ? "The build step was stopped." : "The build step was cancelled.";
      expect(runEndedReason("IMPLEMENT", status, error)).toBe(words);
      expect(blockReasonOfFailedRun("IMPLEMENT", { status, error }, {} as never)).toBe(words);
    }
    expect(WORKFLOW_CODING_STOPPED_REASONS).toContain(runEndedReason("IMPLEMENT", "INTERRUPTED", error));
    expect(plainBlockReason(runEndedReason("IMPLEMENT", "INTERRUPTED", error))).toBe("Coding was stopped before it finished. Choose Retry to run it again.");
    expect(runEndedReason("IMPLEMENT", "FAILED", error)).toBe(candidateCaptureBlockReason(CANDIDATE_CAPTURE_REASONS["index-lock"]));
  });
});
