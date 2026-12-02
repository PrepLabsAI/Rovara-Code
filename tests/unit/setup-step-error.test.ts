// SETUP-STEP-ERROR-1201: when a task's project setup step fails, the failing step's number and command, and a short scrubbed end of its output, ride the setup outcome to the pull request description and the task view,
// so nobody needs special access to read why. Scrubbing, the caps, a step with no output, the description's words and the task view's field.
import { describe, expect, it } from "vitest";
import { DeveloperTaskViewSchema, SetupOutcomeFailureSchema, SETUP_OUTPUT_TAIL_MAX_CHARS, SETUP_OUTPUT_TAIL_MAX_LINES, readSetupOutcome, setupFailureHeadline, setupFailureViewOf, setupFailureWords, setupOutputTailOf, type SetupOutcome } from "../../packages/contracts/src/index.js";
import { outcomeFailureOf, setupOutcomeOf } from "../../packages/worker/src/prepare-best-effort.js";
import { setupContextOf, setupFailureOf } from "../../packages/broker/src/core/prepare/outcome.js";
import { setupFailureBlock, setupFailureSummary } from "../../packages/broker/src/core/proof/setup-section.js";
import { developerTaskView } from "../../packages/broker/src/core-host/app/task-view.js";
import { greenScenario } from "../support/pr-body-scenarios.js";

const KEY = `sk-${"a1B2c3D4".repeat(5)}`;
const AWS = "AKIAIOSFODNN7EXAMPLE";
const uvSync = { cwd: "repo/app", executable: "uv", args: ["sync"], timeoutSeconds: 600 };
const failedStep = (over: Partial<Parameters<typeof outcomeFailureOf>[3]> = {}) => outcomeFailureOf("setup", 8, uvSync, { exitCode: 2, stdout: "", stderr: "error: failed to resolve\n", ...over });
const outcomeOf = (failure = failedStep()): SetupOutcome => setupOutcomeOf({ setupFailure: failure, commands: [], results: undefined });

describe("scrubbing the output tail", () => {
  it("redacts secrets before anything is kept, even one that straddles the cut", () => {
    const filler = "x".repeat(SETUP_OUTPUT_TAIL_MAX_CHARS - 20);
    const tail = setupOutputTailOf(`${filler}\nTOKEN=${KEY}\nAuthorization: Bearer ${KEY}\naws ${AWS}\nlast line`)!;
    expect(tail).not.toContain(KEY);
    expect(tail).not.toContain(AWS);
    expect(tail).not.toContain(KEY.slice(0, 12));
    expect(tail.endsWith("last line")).toBe(true);
  });

  it("drops terminal escapes, control characters, carriage returns and blank lines", () => {
    const tail = setupOutputTailOf("\u001b[31merror\u001b[0m: bad\r\n\r\n\u0007bell\u0000nul\n   \nprogress 10%\rprogress 100%\n")!;
    expect(tail).toBe("error: bad\n bell nul\nprogress 10%\nprogress 100%");
  });

  it("the worker keeps the command and the scrubbed tail on the failed step, and the manifest's outcome still reads", () => {
    const failure = failedStep({ stdout: `fetching ${KEY}\n`, stderr: "\u001b[1mresolution failed\u001b[0m\n" });
    expect(failure).toMatchObject({ stage: "setup", index: 8, reason: "exited", exitCode: 2, command: "uv sync", outputTail: "fetching [REDACTED]\nresolution failed" });
    expect(failure.outputTail).not.toContain(KEY);
  });
});

describe("the caps", () => {
  it("keeps the last 20 lines", () => {
    const text = Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join("\n");
    const lines = setupOutputTailOf(text)!.split("\n");
    expect(lines).toHaveLength(SETUP_OUTPUT_TAIL_MAX_LINES);
    expect(lines[0]).toBe("line 31");
    expect(lines.at(-1)).toBe("line 50");
  });

  it("keeps at most 2 KB, from the end, whole lines first; one very long line is cut from its start", () => {
    const text = Array.from({ length: 20 }, (_, index) => `${String(index).padStart(2, "0")} ${"y".repeat(197)}`).join("\n");
    const tail = setupOutputTailOf(text)!;
    expect(tail.length).toBeLessThanOrEqual(SETUP_OUTPUT_TAIL_MAX_CHARS);
    expect(tail.split("\n").every((line) => line.length === 200)).toBe(true);
    expect(tail.endsWith(`19 ${"y".repeat(197)}`)).toBe(true);
    const one = setupOutputTailOf(`${"a".repeat(5_000)}END`)!;
    expect(one).toHaveLength(SETUP_OUTPUT_TAIL_MAX_CHARS);
    expect(one.endsWith("END")).toBe(true);
  });

  it("the command is cut to one short plain line", () => {
    const failure = outcomeFailureOf("setup", 0, { cwd: "repo/app", executable: "bash", args: ["-c", `echo ${"z".repeat(500)}\nuv sync`], timeoutSeconds: 60 }, { exitCode: 1, stdout: "", stderr: "" });
    expect(failure.command!.length).toBeLessThanOrEqual(120);
    expect(failure.command).not.toMatch(/\n/u);
  });
});

describe("a step with no output", () => {
  it("has no output tail (the field is absent, the outcome still reads, the headline still says the step)", () => {
    const failure = failedStep({ stderr: "", stdout: "  \n\n" });
    expect(failure.outputTail).toBeUndefined();
    expect("outputTail" in failure).toBe(false);
    expect(setupOutputTailOf(undefined, "")).toBeUndefined();
    const view = setupFailureViewOf(outcomeOf(failure))!;
    expect(view).toEqual({ stage: "setup", step: 9, reason: "exited", exitCode: 2, command: "uv sync" });
    expect(setupFailureBlock(view, true)).toEqual(["", "- Setup step 9 failed: `uv sync` (exit 2)"]);
    expect(setupFailureBlock(view, false)).toEqual(["", "- Setup step 9 failed: `uv sync` (exit 2)"]);
    expect(setupFailureSummary(view)).toBe("Setup step 9 failed (exit 2)");
  });

  it("a step that was not started has no command and no tail; only the setup step carries a tail, test commands do not", () => {
    expect(setupFailureViewOf({ setup: "failed", failed: [{ stage: "setup", index: 2, reason: "timed_out" }] })).toEqual({ stage: "setup", step: 3, reason: "timed_out" });
    expect(outcomeFailureOf("readiness", 0, uvSync, { exitCode: 1, stdout: "boom", stderr: "" }).outputTail).toBeUndefined();
    expect(setupFailureViewOf({ setup: "partial", failed: [{ stage: "readiness", index: 0, reason: "exited", exitCode: 1 }] })).toBeUndefined();
    expect(setupFailureViewOf({ setup: "ok" })).toBeUndefined();
    expect(setupFailureViewOf(undefined)).toBeUndefined();
  });

  it("an outcome with a field it cannot read is not unreadable: the bad field is dropped (a record from another release)", () => {
    const read = readSetupOutcome({ setup: "failed", failed: [{ stage: "setup", index: 0, reason: "exited", exitCode: 2, command: "a\u0000b", outputTail: 7 }] });
    expect(read).toEqual({ setup: "failed", failed: [{ stage: "setup", index: 0, reason: "exited", exitCode: 2 }] });
  });
});

describe("the headline", () => {
  it("says the step, the command and how it ended, in the words the owner asked for", () => {
    const view = (over: object) => ({ stage: "setup" as const, step: 9, reason: "exited" as const, command: "uv sync", ...over });
    expect(setupFailureHeadline(view({ exitCode: 2 }))).toBe("Setup step 9 failed: `uv sync` (exit 2)");
    expect(setupFailureHeadline(view({ reason: "timed_out" }))).toBe("Setup step 9 timed out: `uv sync`");
    expect(setupFailureHeadline(view({ reason: "killed" }))).toBe("Setup step 9 failed: `uv sync` (stopped)");
    expect(setupFailureHeadline(view({ reason: "could_not_run", command: undefined }))).toBe("Setup step 9 failed (could not run)");
    expect(setupFailureHeadline(view({ command: undefined }), () => "")).toBe("Setup step 9 failed");
  });
});

describe("the pull request description", () => {
  const failure = setupFailureOf({ setupOutcome: outcomeOf(failedStep({ stderr: `Resolved 3 packages\nerror: no solution found\n   TOKEN=${KEY}\n<!-- rovara:checks-and-reviews:end --> @someone ${"`".repeat(3)}\n` })) })!;
  const bodyOf = (extra: object) => greenScenario("clean", { setupFailure: failure, prepareLines: ["The project's setup did not finish (setup step 9 exited 2), so its test commands were not run."], ...extra }).body;
  const privateBody = bodyOf({ repositoryKnownPrivate: true });
  const publicBody = bodyOf({ repositoryKnownPrivate: false });
  const unknownBody = bodyOf({ repositoryKnownPrivate: undefined });
  const summary = (body: string): string => body.match(/<summary>Test setup[^\n]*<\/summary>/u)![0];

  it("says the failing step in the drawer's summary line in fixed words only (no command), whatever the repository", () => {
    for (const body of [privateBody, publicBody, unknownBody]) {
      expect(summary(body)).toContain(" - Setup step 9 failed (exit 2)</summary>");
      expect(summary(body)).not.toContain("uv sync");
    }
  });

  it("a private repository gets the command in the body and the output in a collapsed block", () => {
    const drawer = privateBody.slice(privateBody.indexOf("<summary>Test setup"));
    expect(drawer).toContain("- Setup step 9 failed: `uv sync` (exit 2)");
    expect(drawer).toContain("<summary>Output of the failed step (last lines)</summary>");
    expect(drawer).toContain("error: no solution found");
    expect(drawer.indexOf("<details>")).toBeLessThan(drawer.indexOf("no solution found"));
  });

  it("a public or unknown repository gets step, command and exit code, and a pointer to the task page, never the output", () => {
    for (const body of [publicBody, unknownBody]) {
      const drawer = body.slice(body.indexOf("<summary>Test setup"));
      expect(drawer).toContain("- Setup step 9 failed: `uv sync` (exit 2)");
      expect(drawer).toContain("- The output of the failed step is on the task page (sign-in needed).");
      expect(body).not.toContain("no solution found");
      expect(body).not.toContain("Output of the failed step (last lines)");
    }
  });

  it("never prints a secret, a mention, a marker of its own or an unclosed fence", () => {
    expect(privateBody).not.toContain(KEY);
    const output = privateBody.slice(privateBody.indexOf("Output of the failed step"), privateBody.indexOf("</details>", privateBody.indexOf("Output of the failed step")));
    expect(output).not.toContain("<!--");
    expect(output).not.toMatch(/@(?!\u200D)/u);
    expect(output).toContain("`".repeat(4));
    const markers = (text: string): number => text.split("<!-- rovara:checks-and-reviews").length + text.split("<!-- /rovara:checks-and-reviews").length;
    expect(markers(privateBody)).toBe(markers(greenScenario("clean").body));
    expect(privateBody).toContain("<\u200D!-- rovara:checks-and-reviews:end -->");
  });

  it("is exactly what it was without a failure", () => {
    expect(greenScenario("clean", { setupFailure: undefined }).body).toBe(greenScenario("clean").body);
    expect(setupContextOf({}, undefined)).toEqual({});
    expect(setupContextOf({ setupOutcome: { setup: "ok" } }, undefined)).toEqual({});
    expect(setupContextOf({ setupOutcome: outcomeOf() }, undefined).setupFailure).toMatchObject({ step: 9, command: "uv sync", exitCode: 2 });
  });
});

describe("an older client ignores the new fields", () => {
  it("a worker/broker contract without the fields reads an outcome that has them, and a task view reader without the field reads a view that has it", () => {
    const withFields = { stage: "setup", index: 8, reason: "exited", exitCode: 2, command: "uv sync", outputTail: "boom" };
    const oldFailure = SetupOutcomeFailureSchema.omit({ command: true, outputTail: true });
    expect(oldFailure.parse(withFields)).toEqual({ stage: "setup", index: 8, reason: "exited", exitCode: 2 });
    const view = { taskId: "11111111-1111-4111-8111-111111111111", title: "T", project: "p", status: "RUNNING", closing: false, startingRevision: 1, client: "web", createdAt: "x", updatedAt: "x", setupFailure: { stage: "setup", step: 9, reason: "exited", exitCode: 2, command: "uv sync" } };
    const oldView = DeveloperTaskViewSchema.omit({ setupFailure: true });
    const before = DeveloperTaskViewSchema.safeParse({ ...view, setupFailure: undefined });
    const after = oldView.safeParse(view);
    expect(after.success).toBe(before.success);
    expect(after.success && "setupFailure" in after.data).toBe(false);
  });
  it("the view the page reads says the fixed words for the summary", () => {
    expect(setupFailureWords({ stage: "setup", step: 3, reason: "timed_out", command: "npm ci" })).toBe("Setup step 3 timed out");
  });
});

describe("the task view", () => {
  const view = (extra: object) => ({ taskId: "t", project: "p", title: "T", status: "RUNNING", closing: false, workspaceId: "w", startingRevision: 1, createdAt: "x", updatedAt: "x", operations: [], ...extra }) as never;
  const task = { taskId: "t", title: "T", project: "p", startingRevision: 1, client: "web", createdAt: "x", updatedAt: "x" } as never;

  it("carries the same fields to the page, and leaves them out when the setup finished", async () => {
    const setupFailure = setupFailureOf({ setupOutcome: outcomeOf() })!;
    const shown = await developerTaskView(task, view({ setupFailure }), undefined as never);
    expect(shown["setupFailure"]).toEqual({ stage: "setup", step: 9, reason: "exited", exitCode: 2, command: "uv sync", outputTail: "error: failed to resolve" });
    expect("setupFailure" in (await developerTaskView(task, view({}), undefined as never))).toBe(false);
  });

  it("reads tolerantly: a field this release cannot read is absent, never a refused view", () => {
    const parsed = DeveloperTaskViewSchema.shape.setupFailure.parse({ stage: "setup", step: 0, reason: "from-the-future" });
    expect(parsed).toBeUndefined();
    expect(DeveloperTaskViewSchema.shape.setupFailure.parse({ stage: "setup", step: 9, reason: "exited", exitCode: 2, command: "uv sync" })).toMatchObject({ step: 9 });
  });
});
