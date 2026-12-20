import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentXError, type WorkerInvocation } from "@agentx/contracts";
import { describe, expect, it, vi } from "vitest";
import { OperationJournal, createWorkerServerState, handleWorkerRequest } from "../../packages/worker/src/index.js";
import { WorkerOperationCancelledError } from "../../packages/worker/src/cancel.js";
import { WORKER_ERROR_CLASSES, logBrowserRunnerStatus, logInvocationStarted, logWorkerStarted, readPiAiVersion, type WorkerLogSink } from "../../packages/worker/src/worker-log.js";

// The invocation settles through real journal file writes. vi.waitFor defaults to 1 s, which a loaded CI runner running the whole importer batch can exceed (the file took 17 s there instead of 8 s); a generous bound costs nothing when the work is quick.
const SETTLE_MS = { timeout: 20_000 };

interface Captured { level: "info" | "error"; line: string; json: Record<string, unknown> }

function capture(): { sink: WorkerLogSink; lines: Captured[] } {
  const lines: Captured[] = [];
  const sink: WorkerLogSink = (level, line) => { lines.push({ level, line, json: JSON.parse(line) as Record<string, unknown> }); };
  return { sink, lines };
}

// Built at run time, so the repository holds no literal token-shaped strings for a secret scanner to flag.
const SECRETS = [
  "gh" + "p_" + "x1".repeat(18),
  "s" + "k-" + "proj-" + "abcd1234".repeat(5),
  "s" + "k-" + "ant-api03-" + "abcd1234".repeat(5),
  "hunter2-" + "super-" + "secret",
  ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcdefghijklmnopqrstuvwxyz0123"].join("."),
  "AK" + "IA" + "IOSFODNN7" + "EXAMPLE",
];

describe("worker startup log line", () => {
  const readyRuntime = { status: "ready" } as never;
  const unavailableRuntime = { status: "unavailable", reason: "private-runtime-paths-unavailable" } as never;

  it("emits exactly one worker.started JSON line with the documented fields", () => {
    const { sink, lines } = capture();
    const workspaceId = randomUUID();
    logWorkerStarted(sink, {
      env: {
        AGENTX_WORKSPACE_ID: workspaceId,
        AGENTX_SESSION_GENERATION: "4",
        AGENTX_INSTANCE_ID: "i-02cc2105be1d957bb",
        AGENTX_WORKER_IMAGE: `123456789012.dkr.ecr.us-east-1.amazonaws.com/agentx-worker@sha256:${"a".repeat(64)}`,
      },
      containedRuntime: unavailableRuntime,
      invocationFeatures: ["task.readiness", "publish.mode"],
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe("info");
    expect(lines[0]!.line).not.toContain("\n");
    expect(lines[0]!.json).toEqual({
      component: "worker",
      event: "worker.started",
      workspaceId,
      generation: "4",
      instanceId: "i-02cc2105be1d957bb",
      workerVersion: (JSON.parse(readFileSync(join(import.meta.dirname, "../../packages/worker/package.json"), "utf8")) as { version: string }).version,
      imageDigest: `sha256:${"a".repeat(64)}`,
      containedRuntime: { status: "unavailable", reason: "private-runtime-paths-unavailable" },
      invocationFeatures: ["task.readiness", "publish.mode"],
      piAiVersion: readPiAiVersion(),
    });
  });

  it("still logs when nothing is configured and the runtime is ready (fields that are unknown are omitted, never invented)", () => {
    const { sink, lines } = capture();
    logWorkerStarted(sink, { env: {}, containedRuntime: readyRuntime, invocationFeatures: [] });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.json).toMatchObject({ component: "worker", event: "worker.started", containedRuntime: { status: "ready" }, invocationFeatures: [] });
    expect(lines[0]!.json).not.toHaveProperty("workspaceId");
    expect(lines[0]!.json).not.toHaveProperty("imageDigest");
    expect(lines[0]!.json).not.toHaveProperty("instanceId");
  });

  it("does not let a failing sink stop startup", () => {
    expect(() => logWorkerStarted(() => { throw new Error("stdout closed"); }, { env: {}, containedRuntime: readyRuntime, invocationFeatures: [] })).not.toThrow();
  });

  it("never echoes secret-shaped or free-text values placed in the environment or the runtime reason", () => {
    const { sink, lines } = capture();
    logWorkerStarted(sink, {
      env: {
        AGENTX_WORKSPACE_ID: `ws ${SECRETS[0]}`,
        AGENTX_SESSION_GENERATION: SECRETS[1],
        AGENTX_INSTANCE_ID: SECRETS[3],
        AGENTX_WORKER_IMAGE: `registry/${SECRETS[2]}`,
        OPENAI_API_KEY: SECRETS[1],
      },
      containedRuntime: { status: "unavailable", reason: `password=${SECRETS[3]} ${SECRETS[0]}` },
      invocationFeatures: [SECRETS[4]!, "task.readiness"],
    });
    for (const secret of SECRETS) expect(lines[0]!.line).not.toContain(secret);
    expect(lines[0]!.json.invocationFeatures).toEqual(["task.readiness"]);
  });

  // CS-1219: boot.sh's phase marks (AGENTX_BOOT_PHASES) reach CloudWatch on this line, so a cold start can be split into its phases from the logs alone.
  it("carries the boot's phase marks as numbers, in boot order", () => {
    const { sink, lines } = capture();
    logWorkerStarted(sink, { env: { AGENTX_BOOT_PHASES: "start:1766185285,mounted:1766185299,docker:1766185312,worker-image:1766185377,images:1766185403,worker:1766185458" }, containedRuntime: readyRuntime, invocationFeatures: [] });
    expect(lines[0]!.json.bootPhases).toEqual({ start: 1766185285, mounted: 1766185299, docker: 1766185312, "worker-image": 1766185377, images: 1766185403, worker: 1766185458 });
    expect(Object.keys(lines[0]!.json.bootPhases as object)).toEqual(["start", "mounted", "docker", "worker-image", "images", "worker"]);
  });

  it.each(["", "start", "start:17661852", "Start:1766185285", "start:1766185285,", `start:1766185285 ${"x"}`, `start:1766185285,${SECRETS[0]}:1766185286`, Array.from({ length: 21 }, (_, i) => `p:${String(1766185285 + i)}`).join(",")])(
    "leaves out phase marks of any other shape (%j)", (value) => {
      const { sink, lines } = capture();
      logWorkerStarted(sink, { env: { AGENTX_BOOT_PHASES: value }, containedRuntime: readyRuntime, invocationFeatures: [] });
      expect(lines[0]!.json).not.toHaveProperty("bootPhases");
      for (const secret of SECRETS) expect(lines[0]!.line).not.toContain(secret);
    });

  it("reads the installed pi-ai version", () => {
    const expected = (JSON.parse(readFileSync(join(import.meta.dirname, "../../node_modules/@earendil-works/pi-ai/package.json"), "utf8")) as { version: string }).version;
    expect(readPiAiVersion()).toBe(expected);
    expect(readPiAiVersion()).not.toBe("unknown");
  });
});

describe("browser runner status log line", () => {
  it("emits one worker.browser_runner line with fixed reason codes and nothing else", () => {
    const { sink, lines } = capture();
    logBrowserRunnerStatus(sink, { checks: { status: "unavailable", reason: "executor-image-not-configured" }, browser: { status: "ready" } });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe("info");
    expect(lines[0]!.json).toEqual({ component: "worker", event: "worker.browser_runner", applicationChecks: { status: "unavailable", reason: "executor-image-not-configured" }, browserEvidence: { status: "ready" } });
  });
  it("replaces a reason that is not a plain code instead of echoing it", () => {
    const { sink, lines } = capture();
    logBrowserRunnerStatus(sink, { checks: { status: "unavailable", reason: `has a space and ${SECRETS[1]}` }, browser: { status: "ready" } });
    expect(lines[0]!.line).not.toContain(SECRETS[1]!);
    expect((lines[0]!.json.applicationChecks as { reason: string }).reason).toBe("unspecified");
  });
});

describe("worker entry point", () => {
  it("prints the worker.started line on stdout when it boots, before any invocation", async () => {
    const workspaceId = randomUUID();
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const root = await mkdtemp(join(tmpdir(), "agentx-worker-main-"));
    const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "../../packages/worker/src/main.ts")], {
      env: {
        ...process.env,
        PORT: "0",
        AGENTX_WORKSPACE_ROOT: root,
        AGENTX_WORKSPACE_ID: workspaceId,
        AGENTX_SESSION_GENERATION: "7",
        AGENTX_INVOKE_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const line = await new Promise<string>((resolve, reject) => {
        let output = "";
        const timer = setTimeout(() => reject(new Error(`no worker.started line within 30s; saw: ${output}`)), 30_000);
        child.once("error", reject);
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const found = output.split("\n").find((candidate) => candidate.includes('"worker.started"'));
          if (found !== undefined) { clearTimeout(timer); resolve(found); }
        });
      });
      expect(JSON.parse(line)).toMatchObject({ component: "worker", event: "worker.started", workspaceId, generation: "7", piAiVersion: readPiAiVersion() });
      expect(JSON.parse(line)).toHaveProperty("containedRuntime.status");
      expect((JSON.parse(line) as { invocationFeatures: string[] }).invocationFeatures).toContain("task.readiness");
    } finally {
      child.kill();
    }
  }, 45_000);
});

describe("worker invocation log lines", () => {
  async function run(execute: (invocation: WorkerInvocation) => Promise<unknown>, invocation: WorkerInvocation = taskInvocation()) {
    const { sink, lines } = capture();
    const root = await mkdtemp(join(tmpdir(), "agentx-worker-log-"));
    const journal = new OperationJournal(root);
    const state = createWorkerServerState(journal, { execute }, { log: sink, retrySleep: () => Promise.resolve() });
    await handleWorkerRequest(invocationRequest(invocation), state);
    await vi.waitFor(() => expect(state.activeOperations.size).toBe(0), SETTLE_MS);
    return { lines, invocation };
  }

  it("logs a start and a finish line for a succeeded invocation, with the exact shapes", async () => {
    const { lines, invocation } = await run(async () => ({ done: true, text: "model output that must not appear" }));
    expect(lines.map((entry) => entry.json.event)).toEqual(["invocation.started", "invocation.finished"]);
    expect(lines[0]!.level).toBe("info");
    expect(lines[0]!.json).toEqual({
      component: "worker", event: "invocation.started", kind: "task", invocationId: invocation.operationId,
    });
    expect(lines[1]!.level).toBe("info");
    expect(Object.keys(lines[1]!.json).sort()).toEqual(["component", "durationMs", "event", "invocationId", "kind", "outcome"]);
    expect(lines[1]!.json).toMatchObject({ component: "worker", event: "invocation.finished", kind: "task", invocationId: invocation.operationId, outcome: "succeeded" });
    expect(Number.isInteger(lines[1]!.json.durationMs)).toBe(true);
    expect(lines[1]!.json.durationMs as number).toBeGreaterThanOrEqual(0);
    for (const entry of lines) {
      expect(entry.line).not.toContain("model output");
      expect(entry.line).not.toContain(invocation.callbackCapability);
    }
  });

  const ALLOWED_FAILURE_KEYS = ["component", "durationMs", "errorClass", "errorCode", "event", "exceptionName", "gitCause", "gitExitCode", "httpStatus", "invocationId", "kind", "outcome"];

  it("describes a failure by code, class, status and exception name only, with no message field", async () => {
    const error = agentXError("RUNTIME_UNAVAILABLE", "the model call failed: ThrottlingException: HTTP status 429");
    const { lines, invocation } = await run(async () => { throw error; });
    expect(lines.map((entry) => entry.json.event)).toEqual(["invocation.started", "invocation.failed"]);
    const failed = lines[1]!;
    expect(failed.level).toBe("error");
    expect(failed.json).toEqual({
      component: "worker", event: "invocation.failed", kind: "task", invocationId: invocation.operationId, outcome: "failed",
      durationMs: failed.json.durationMs, errorCode: "RUNTIME_UNAVAILABLE", errorClass: "model-call", httpStatus: 429, exceptionName: "ThrottlingException",
    });
    expect(Number.isInteger(failed.json.durationMs)).toBe(true);
    expect(failed.json).not.toHaveProperty("errorMessage");
    expect(failed.json).not.toHaveProperty("errorName");
  });

  it("takes an http status from the error object, and the exception name from a custom error class", async () => {
    class PushRejectedError extends Error { override name = "PushRejectedError"; status = 403; }
    const { lines } = await run(async () => { throw new PushRejectedError("denied"); });
    expect(lines[1]!.json).toMatchObject({ errorClass: "internal", httpStatus: 403, exceptionName: "PushRejectedError" });
    expect(lines[1]!.json).not.toHaveProperty("errorCode");
  });

  // What each message would leak if the line quoted it. Each case asserts the sensitive fragments are absent, then the key set.
  const LEAKY: { label: string; error: () => unknown; fragments: string[]; errorClass: string }[] = [
    {
      label: "a Bedrock ValidationException that echoes the prompt",
      error: () => agentXError("RUNTIME_UNAVAILABLE", 'the model call failed: ValidationException: messages.2.content.0.text: Input should be valid. Got: "Please rewrite our internal pricing algorithm in src/billing/margin.ts so that HTTP status 400'),
      fragments: ["pricing algorithm", "margin", "Please rewrite", "Input should be valid", "messages.2"],
      errorClass: "model-call",
    },
    {
      label: "a command-failure tail naming test files and values",
      error: () => new Error("setup step 1 (npm test in .) exited 1 Last lines: FAIL src/billing/margin.test.ts expected 'acme-internal-customer-list' to equal 'x'"),
      fragments: ["npm test", "margin.test", "acme-internal", "FAIL", "Last lines"],
      errorClass: "command",
    },
    {
      label: "a repository file path",
      error: () => agentXError("CONFIG_INVALID", "broken symlink is not allowed in workspace: customers/acme-secret-deal.txt"),
      fragments: ["customers", "acme-secret-deal", "symlink"],
      errorClass: "config",
    },
    {
      label: "a branch and an owner/repo name",
      error: () => new Error("fatal: unable to access 'https://github.com/acme/secret-repo.git/' repository default branch does not exist: feature/secret-launch"),
      fragments: ["acme", "secret-repo", "secret-launch", "github.com"],
      errorClass: "git",
    },
    {
      label: "a 40-hex token",
      error: () => new Error("authentication failed for token " + "0123456789abcdef".repeat(2) + "01234567"),
      fragments: ["0123456789abcdef", "authentication failed"],
      errorClass: "internal",
    },
    {
      label: "a bare AWS secret access key",
      error: () => new Error("signature mismatch for " + "wJalrXUtnFEMI/K7MDENG/" + "bPxRfiCY" + "EXAMPLEKEY"),
      fragments: ["wJalrXUtnFEMI", "bPxRfiCY", "signature mismatch"],
      errorClass: "internal",
    },
    {
      label: "a password in plain prose",
      error: () => new Error("my password is correct-horse-battery-staple, please keep it"),
      fragments: ["password", "correct-horse", "battery", "please keep"],
      errorClass: "internal",
    },
    {
      label: "vendor-shaped credentials",
      error: () => new Error(`push to https://x-access-token:${SECRETS[0]}@github.com failed; Authorization: Bearer ${SECRETS[4]}; OPENAI_API_KEY=${SECRETS[1]}; ${SECRETS[2]}; password=${SECRETS[3]}; ${SECRETS[5]}`),
      fragments: SECRETS,
      errorClass: "internal",
    },
  ];

  for (const leaky of LEAKY) {
    it(`never lets ${leaky.label} reach a log line`, async () => {
      const { lines } = await run(async () => { throw leaky.error(); });
      expect(lines.map((entry) => entry.json.event)).toEqual(["invocation.started", "invocation.failed"]);
      for (const entry of lines) for (const fragment of leaky.fragments) expect(entry.line).not.toContain(fragment);
      const failed = lines[1]!.json;
      expect(Object.keys(failed).every((key) => ALLOWED_FAILURE_KEYS.includes(key))).toBe(true);
      expect(failed.errorClass).toBe(leaky.errorClass);
      expect(WORKER_ERROR_CLASSES).toContain(failed.errorClass);
    });
  }

  // The candidate code wraps Git's own failure as `cause` ("not a readable Git worktree"). The line names the cause by a fixed label and the exit status, never by its text (the command line holds paths, the stderr a repository path).
  const gitFailure = (stderr: string, code: number): Error => Object.assign(new Error(`Command failed: git --git-dir=/srv/scratch/acme-secret/worker.git add --all -- .\n${stderr}`),
    { code, cmd: "git --git-dir=/srv/scratch/acme-secret/worker.git add --all -- .", stdout: "", stderr });

  const CAUSES: { label: string; stderr: string; code: number; gitCause: string }[] = [
    { label: "an exclude pathspec naming an ignored folder", stderr: "The following paths are ignored by one of your .gitignore files:\nacme-reports\nhint: Use -f if you really want to add them.\n", code: 1, gitCause: "ignored-path" },
    { label: "a pathspec beyond a link", stderr: "fatal: pathspec ':(top,exclude,literal)acme-reports/junit.xml' is beyond a symbolic link\n", code: 128, gitCause: "beyond-symlink" },
    { label: "a stale index lock", stderr: "fatal: Unable to create '/srv/work/acme-secret/.git/index.lock': File exists.\n", code: 128, gitCause: "index-lock" },
    { label: "a full disk", stderr: "error: unable to write file acme-secret/a.bin\nfatal: No space left on device\n", code: 128, gitCause: "no-space" },
    { label: "text no label covers", stderr: "fatal: something about acme-secret nobody foresaw\n", code: 128, gitCause: "other" },
  ];
  for (const cause of CAUSES) {
    it(`labels a candidate failure caused by ${cause.label}, without quoting it`, async () => {
      const { lines } = await run(async () => { throw new Error("candidate repository acme-api is not a readable Git worktree", { cause: gitFailure(cause.stderr, cause.code) }); });
      const failed = lines[1]!.json;
      expect(failed).toMatchObject({ event: "invocation.failed", errorClass: "git", gitCause: cause.gitCause, gitExitCode: cause.code });
      expect(Object.keys(failed).every((key) => ALLOWED_FAILURE_KEYS.includes(key))).toBe(true);
      for (const entry of lines) for (const fragment of ["acme", "/srv", "scratch", "junit", "Command failed"]) expect(entry.line).not.toContain(fragment);
    });
  }

  it("labels an ignore check that failed (the cause is two levels down) and ignores a cause that is not Git", async () => {
    const check = new Error("AgentX could not tell which hidden paths Git already ignores in the repository", { cause: gitFailure("fatal: bad config line 3 in file /srv/x/config\n", 128) });
    const { lines } = await run(async () => { throw new Error("candidate repository api could not be safely committed", { cause: check }); });
    expect(lines[1]!.json).toMatchObject({ errorClass: "git", gitCause: "ignore-check-failed", gitExitCode: 128 });
    const plain = await run(async () => { throw new Error("candidate repository api could not be safely committed", { cause: new Error("EACCES") }); });
    expect(plain.lines[1]!.json).toMatchObject({ errorClass: "internal" });
    expect(plain.lines[1]!.json).not.toHaveProperty("gitCause");
  });

  it("does not trust an attacker-shaped error name, error code or status", async () => {
    const { lines } = await run(async () => {
      const error = Object.assign(new Error("boom"), { code: SECRETS[1], status: 99999, $metadata: { httpStatusCode: "400 " + SECRETS[0] } });
      error.name = `Evil ${SECRETS[1]}\nnext line`;
      throw error;
    });
    expect(lines[1]!.json).toEqual({
      component: "worker", event: "invocation.failed", kind: "task", invocationId: lines[0]!.json.invocationId, outcome: "failed",
      durationMs: lines[1]!.json.durationMs, errorClass: "internal",
    });
    expect(lines[1]!.line).not.toContain(SECRETS[1]);
  });

  it("only names an exception from the provider list, never a word the prompt could have supplied", async () => {
    const { lines } = await run(async () => { throw agentXError("RUNTIME_UNAVAILABLE", "the model call failed: AcmeCustomerListException: bad input"); });
    expect(lines[1]!.json).toMatchObject({ errorClass: "model-call" });
    expect(lines[1]!.json).not.toHaveProperty("exceptionName");
    expect(lines[1]!.line).not.toContain("Acme");
  });

  it("logs a non-Error rejection without printing it", async () => {
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- the case under test is a thrown non-Error
    const { lines } = await run(async () => { throw { token: SECRETS[0], code: "RUNTIME_UNAVAILABLE" }; });
    expect(lines[1]!.json).toMatchObject({ event: "invocation.failed", errorClass: "internal", errorCode: "RUNTIME_UNAVAILABLE" });
    expect(lines[1]!.line).not.toContain(SECRETS[0]);
  });

  it("logs a cancelled invocation as a finish line with outcome cancelled", async () => {
    const { lines } = await run(async () => { throw new WorkerOperationCancelledError("cancelled by owner"); });
    expect(lines.map((entry) => entry.json.event)).toEqual(["invocation.started", "invocation.finished"]);
    expect(lines[1]!.json).toMatchObject({ outcome: "cancelled" });
    expect(lines[1]!.line).not.toContain("owner");
  });

  // STOP-SHOW review (item 3): the line is written once the end is decided, after the journal write, so it never says "failed" or "succeeded" for an end the journal turned into the cancel's CANCELLED.
  // A journal fault still leaves the line: the worker records the end without throwing, so the line is written whatever the journal did.
  it("logs a cancellation once its end is decided, and still logs it when the journal cannot take the end", async () => {
    const order: string[] = [];
    const root = await mkdtemp(join(tmpdir(), "agentx-worker-log-order-"));
    const journal = new OperationJournal(root);
    const transition = journal.transition.bind(journal);
    vi.spyOn(journal, "transition").mockImplementation((id, status, ...rest) => { order.push(`journal:${status}`); return transition(id, status, ...rest); });
    const state = createWorkerServerState(journal, { execute: async () => { throw new WorkerOperationCancelledError("c"); } }, {
      log: (_level, line) => { order.push(`log:${(JSON.parse(line) as { outcome?: string }).outcome ?? "started"}`); },
    });
    await handleWorkerRequest(invocationRequest(taskInvocation()), state);
    await vi.waitFor(() => expect(order).toContain("log:cancelled"), SETTLE_MS);
    expect(order.indexOf("journal:CANCELLED")).toBeGreaterThan(-1);
    expect(order.indexOf("journal:CANCELLED")).toBeLessThan(order.indexOf("log:cancelled"));

    const faulty: string[] = [];
    const faultyJournal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-worker-log-fault-")));
    const real = faultyJournal.transition.bind(faultyJournal);
    vi.spyOn(faultyJournal, "transition").mockImplementation((id, status, ...rest) => status === "CANCELLED" ? Promise.reject(new Error("disk full")) : real(id, status, ...rest));
    const faultyState = createWorkerServerState(faultyJournal, { execute: async () => { throw new WorkerOperationCancelledError("c"); } }, { log: (_level, line) => { faulty.push(line); } });
    await handleWorkerRequest(invocationRequest(taskInvocation()), faultyState);
    await vi.waitFor(() => expect(faulty.some((line) => line.includes("invocation.finished") && line.includes('"outcome":"cancelled"'))).toBe(true), SETTLE_MS);
  });

  it("cannot throw out of the start line, whatever the invocation looks like", () => {
    const hostile = new Proxy({}, { get() { throw new Error("hostile getter"); } }) as unknown as WorkerInvocation;
    const log = logInvocationStarted(() => undefined, hostile);
    expect(() => { log.finished("succeeded"); log.failed(new Error("x")); }).not.toThrow();
    expect(() => logInvocationStarted(() => { throw new Error("stdout closed"); }, taskInvocation())).not.toThrow();
  });

  it("names the task for a feedback review, where the invocation carries one", async () => {
    const taskId = randomUUID();
    const invocation = taskInvocation();
    if (invocation.kind !== "task") throw new Error("fixture");
    invocation.payload = { ...invocation.payload, workflowMode: "FEEDBACK_REVIEW", workflowFeedbackReview: { taskId, workflowRevision: 1, candidateDigest: "b".repeat(64) } };
    const { lines } = await run(async () => undefined, invocation);
    expect(lines[0]!.json).toMatchObject({ event: "invocation.started", taskId });
    expect(lines[1]!.json).toMatchObject({ event: "invocation.finished", taskId });
  });

  it("never logs the prompt, whatever the outcome", async () => {
    const invocation = taskInvocation();
    if (invocation.kind !== "task") throw new Error("fixture");
    invocation.payload = { ...invocation.payload, prompt: `please use ${SECRETS[1]} and my private text` };
    const { lines } = await run(async () => { throw new Error("nope"); }, invocation);
    for (const entry of lines) {
      expect(entry.line).not.toContain("private text");
      expect(entry.line).not.toContain(SECRETS[1]);
    }
  });

  it("keeps executing when the log sink throws", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-worker-log-throws-"));
    const journal = new OperationJournal(root);
    const state = createWorkerServerState(journal, { execute: async () => "ok" }, { log: () => { throw new Error("stdout closed"); } });
    const invocation = taskInvocation();
    await handleWorkerRequest(invocationRequest(invocation), state);
    await vi.waitFor(async () => expect((await journal.get(invocation.operationId))?.status).toBe("SUCCEEDED"), SETTLE_MS);
  });
});

describe("a terminal callback the worker could not deliver (gap C)", () => {
  async function delivering(onTerminal: () => Promise<void>, execute: () => Promise<unknown> = async () => ({ ok: true })) {
    const { sink, lines } = capture();
    const root = await mkdtemp(join(tmpdir(), "agentx-worker-terminal-"));
    const journal = new OperationJournal(root);
    const waits: number[] = [];
    let attempts = 0;
    const state = createWorkerServerState(journal, { execute }, { log: sink, onTerminal: async () => { attempts += 1; await onTerminal(); }, retrySleep: async (ms) => { waits.push(ms); } });
    const invocation = taskInvocation();
    await handleWorkerRequest(invocationRequest(invocation), state);
    await vi.waitFor(() => expect(state.activeOperations.size).toBe(0), SETTLE_MS);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { lines, invocation, waits, attempts: () => attempts };
  }

  it("logs one error line after the last retry, carrying ids, the end, the tries and the HTTP status, and nothing else", async () => {
    const { lines, invocation, waits, attempts } = await delivering(async () => { throw agentXError("RUNTIME_UNAVAILABLE", "worker callback result failed with HTTP 403"); }, async () => { throw new Error("prepare failed"); });
    expect(attempts()).toBe(4);
    expect(waits).toEqual([2_000, 8_000, 30_000]);
    const dropped = lines.filter((entry) => entry.json.event === "terminal_callback.failed");
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.level).toBe("error");
    expect(dropped[0]!.json).toEqual({
      component: "worker", event: "terminal_callback.failed", kind: "task", invocationId: invocation.operationId, outcome: "failed", attempts: 4,
      errorCode: "RUNTIME_UNAVAILABLE", errorClass: "internal", httpStatus: 403,
    });
    // It comes after the invocation's own failure line: the stream tells the whole story in order.
    expect(lines.map((entry) => entry.json.event)).toEqual(["invocation.started", "invocation.failed", "terminal_callback.failed"]);
  });

  it("counts every refusal as the failure, a 409 included (a 409 can be WORKSPACE_BUSY: a result the broker could not record)", async () => {
    for (const message of ["worker callback result failed with HTTP 409", "worker callback terminal failed with HTTP 409: STALE_FENCE", "worker callback result failed with HTTP 404", "worker callback result failed with HTTP 500", "worker callback result failed with HTTP 403"]) {
      const { lines, invocation } = await delivering(async () => { throw agentXError("RUNTIME_UNAVAILABLE", message); });
      const status = Number(/HTTP (\d{3})/u.exec(message)![1]);
      expect(lines.filter((entry) => entry.json.event === "terminal_callback.failed").map((entry) => [entry.level, entry.json.invocationId, entry.json.httpStatus]), message).toEqual([["error", invocation.operationId, status]]);
      expect(lines.some((entry) => entry.json.event === "terminal_callback.stale"), message).toBe(false);
    }
  });

  it("never prints the failure's message, the capability, the result or a secret", async () => {
    const message = `worker callback result failed with HTTP 502 ${SECRETS.join(" ")} callback-capability-xxxxxxxxxxxx the private result text`;
    const { lines, invocation } = await delivering(async () => { throw agentXError("RUNTIME_UNAVAILABLE", message); });
    const dropped = lines.find((entry) => entry.json.event === "terminal_callback.failed")!;
    expect(dropped.json).toMatchObject({ outcome: "succeeded", httpStatus: 502 });
    expect(dropped.json).not.toHaveProperty("errorMessage");
    for (const secret of [...SECRETS, invocation.callbackCapability, "private result text"]) expect(dropped.line).not.toContain(secret);
  });

  it("logs nothing when a retry gets through, or when the worker has no callback to make", async () => {
    let calls = 0;
    const retried = await delivering(async () => { calls += 1; if (calls < 3) throw new Error("ThrottlingException"); });
    expect(retried.attempts()).toBe(3);
    expect(retried.lines.map((entry) => entry.json.event)).toEqual(["invocation.started", "invocation.finished"]);
    const { sink, lines } = capture();
    const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-worker-terminal-none-")));
    const state = createWorkerServerState(journal, { execute: async () => "ok" }, { log: sink });
    await handleWorkerRequest(invocationRequest(taskInvocation()), state);
    await vi.waitFor(() => expect(state.activeOperations.size).toBe(0), SETTLE_MS);
    expect(lines.map((entry) => entry.json.event)).toEqual(["invocation.started", "invocation.finished"]);
  });

  it("a dropped callback still ends quietly for the worker when the log sink throws", async () => {
    const journal = new OperationJournal(await mkdtemp(join(tmpdir(), "agentx-worker-terminal-throws-")));
    const state = createWorkerServerState(journal, { execute: async () => "ok" }, { log: () => { throw new Error("stdout closed"); }, onTerminal: async () => { throw new Error("down"); }, retrySleep: () => Promise.resolve() });
    const invocation = taskInvocation();
    await handleWorkerRequest(invocationRequest(invocation), state);
    await vi.waitFor(async () => expect((await journal.get(invocation.operationId))?.status).toBe("SUCCEEDED"), SETTLE_MS);
    await vi.waitFor(() => expect(state.activeOperations.size).toBe(0), SETTLE_MS);
  });
});

function invocationRequest(invocation: WorkerInvocation): Request {
  return new Request("http://worker/invocations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(invocation) });
}

function taskInvocation(): WorkerInvocation {
  return {
    protocolVersion: 1,
    kind: "task",
    operationId: randomUUID(),
    workspaceId: randomUUID(),
    fence: 1,
    projectRevision: 1,
    callbackCapability: "callback-capability-".padEnd(32, "x"),
    payload: { conversationId: randomUUID(), prompt: "do the thing" },
  };
}
