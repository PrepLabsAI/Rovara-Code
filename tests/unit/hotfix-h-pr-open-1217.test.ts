// Hotfix H (E2E-C r2, 2026-12-17): "Rovara couldn't open the pull request automatically" (F1-F4), Merge during a follow-up fix round, and the no-CI wait's own end.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MERGE_NOT_READY_MESSAGES, agentXError, createCandidateManifest, type ActionOffer, type WorkflowSnapshot } from "@agentx/contracts";
import { waitUntilGitAccepts, probeOutcomeOf, type GitHubTokenProbeEvent } from "../../packages/broker/src/github-token-readiness.js";
import { GitHubAppCredentialProvider } from "../../packages/broker/src/github-app.js";
import { pushedBranchHead } from "../../packages/broker/src/core/build-step/branch-visible.js";
import { startPublication, openPullRequest, recordPublished } from "../../packages/broker/src/core/build-step/publish.js";
import { stopRefOf } from "../../packages/broker/src/core/task-view/stop-ref.js";
import { projectTaskViewCore, standingFactsOf, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { toDocument, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { pushFailureCauseOf, pushWithFreshCredentialRetry, TRANSIENT_PUSH_CAUSES, type PushRetryEvent } from "../../packages/worker/src/push-retry.js";
import { describeFailure, logPushTryFailed } from "../../packages/worker/src/worker-log.js";
import { host, ORG } from "../support/service-host.js";
import { createGitHubAppCredentials } from "../../packages/broker/src/aws/github-credentials.js";

const TOKEN = "fake-repository-token-0001";
const at = "2026-11-09T10:00:00.000Z";

/** Node's exec error for a failed `git push`: the command line (no credential in it), Git's stderr and exit status. */
const gitPushError = (stderr: string, stdout = ""): Error => Object.assign(new Error(`Command failed: git --git-dir /tmp/r.git push --porcelain https://github.com/acme/web.git abc:refs/heads/rovara/x-1\n${stderr}`), { cmd: "git --git-dir /tmp/r.git push --porcelain https://github.com/acme/web.git abc:refs/heads/rovara/x-1", code: 128, stderr, stdout });

const AUTH_REFUSED = "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/acme/web.git/'\n";
const NOT_FOUND = "remote: Repository not found.\nfatal: repository 'https://github.com/acme/web.git/' not found\n";
const RESET = "fatal: unable to access 'https://github.com/acme/web.git/': Recv failure: Connection reset by peer\n";
const SERVER = "fatal: unable to access 'https://github.com/acme/web.git/': The requested URL returned error: 502\n";
const FORBIDDEN = "remote: Permission to acme/web.git denied to rovara[bot].\nfatal: unable to access 'https://github.com/acme/web.git/': The requested URL returned error: 403\n";
const PROTECTED = "remote: error: GH006: Protected branch update failed for refs/heads/rovara/x-1.\nTo https://github.com/acme/web.git\n ! [remote rejected] abc -> rovara/x-1 (protected branch hook declined)\nerror: failed to push some refs\n";
const NON_FAST_FORWARD = "error: failed to push some refs to 'https://github.com/acme/web.git'\nhint: Updates were rejected because the tip of your current branch is behind\n";

describe("F1: the wait for GitHub to accept a token it has just issued", () => {
  const probes = (statuses: number[]) => {
    const seen: Array<{ url: string; authorization: string | undefined }> = [];
    let index = 0;
    const fetchImplementation = (async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: String(url), authorization: (init?.headers as Record<string, string> | undefined)?.["authorization"] });
      const status = statuses[Math.min(index, statuses.length - 1)]!;
      index += 1;
      return new Response(null, { status });
    }) as typeof fetch;
    return { seen, fetchImplementation };
  };

  it("a push token GitHub answers 401 for at first is waited on, probe by probe, until it is accepted; every probe is reported and none carries the token", async () => {
    const { seen, fetchImplementation } = probes([401, 404, 200]);
    const events: GitHubTokenProbeEvent[] = [];
    const slept: number[] = [];
    await waitUntilGitAccepts({ readiness: { onProbe: (event) => events.push(event), sleep: async (ms) => { slept.push(ms); } }, fetchImplementation, now: () => 0, repository: { owner: "acme", name: "web" }, token: TOKEN, access: "push" });
    expect(seen.map((entry) => entry.url)).toEqual(Array(3).fill("https://github.com/acme/web.git/info/refs?service=git-receive-pack"));
    expect(events.map((event) => [event.attempt, event.status, event.outcome])).toEqual([[0, 401, "unauthorized"], [1, 404, "not_found"], [2, 200, "ready"]]);
    expect(slept).toEqual([150, 300]);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });

  it("is bounded: a token never accepted is handed over after the last probe (one more probe than delays)", async () => {
    const { seen, fetchImplementation } = probes([401]);
    await waitUntilGitAccepts({ readiness: { sleep: async () => undefined }, fetchImplementation, now: () => 0, repository: { owner: "acme", name: "web" }, token: TOKEN, access: "push" });
    expect(seen).toHaveLength(6);
  });

  it("a clone probe's 401 is a real answer (not waited on); a 404 is waited on for both", () => {
    expect(probeOutcomeOf(401, "clone")).toBe("other");
    expect(probeOutcomeOf(401, "push")).toBe("unauthorized");
    expect(probeOutcomeOf(404, "clone")).toBe("not_found");
    expect(probeOutcomeOf(403, "push")).toBe("other");
  });

  it("the broker's own minting (github-app.ts resolve) waits on the git endpoint before handing a push token over, when it is built with the wait", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const calls: string[] = [];
    let probe = 0;
    const fetchImplementation = (async (url: string | URL) => {
      const address = String(url);
      calls.push(address.replace(/\?.*$/u, ""));
      if (address.endsWith("/repos/acme/web/installation")) return Response.json({ id: 7, account: { login: "acme" } });
      if (address.endsWith("/app/installations/7/access_tokens")) return Response.json({ token: TOKEN, expires_at: "2026-11-09T11:00:00Z" }, { status: 201 });
      if (address.includes("/info/refs")) { probe += 1; return new Response(null, { status: probe === 1 ? 401 : 200 }); }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const events: GitHubTokenProbeEvent[] = [];
    const provider = new GitHubAppCredentialProvider({ credentialRef: "github-app", appId: "123", getPrivateKey: async () => key, fetchImplementation, tokenReadiness: { onProbe: (event) => events.push(event), sleep: async () => undefined } });
    const credential = await provider.resolve("github-app", "https://github.com/acme/web", "push");
    expect(credential).toEqual({ username: "x-access-token", password: TOKEN });
    expect(calls.filter((call) => call.includes("/info/refs"))).toHaveLength(2);
    expect(events.map((event) => event.outcome)).toEqual(["unauthorized", "ready"]);
  });
});

describe("F1 wiring: the broker's push and clone tokens are minted with the wait switched on", () => {
  it("createGitHubAppCredentials builds its provider with the wait, and each probe is one `github.token_probe` line with no token", () => {
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY_SECRET_ARN", "arn:aws:secretsmanager:us-east-1:123456789012:secret:agentx/beta/github-app-AbCdEf");
    vi.stubEnv("GITHUB_APP_CREDENTIAL_REF", "github-app");
    vi.stubEnv("GITHUB_APP_ID", "12345");
    try {
      const lines: Array<Record<string, unknown>> = [];
      const credentials = createGitHubAppCredentials({ send: async () => ({ SecretString: "{}" }) } as never, (entry) => { lines.push(entry); });
      const readiness = (credentials.provider as unknown as { options: { tokenReadiness?: { onProbe?: (event: GitHubTokenProbeEvent) => void } } }).options.tokenReadiness;
      expect(readiness?.onProbe).toBeTypeOf("function");
      readiness!.onProbe!({ repository: "acme/web", access: "push", attempt: 0, status: 401, outcome: "unauthorized", sinceIssuedMs: 140 });
      expect(lines).toEqual([{ component: "github", event: "github.token_probe", repository: "acme/web", access: "push", attempt: 0, status: 401, outcome: "unauthorized", sinceIssuedMs: 140 }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("F2: the worker's push is tried again, with a fresh credential, only when Git's answer can change", () => {
  const run = async (failures: string[]) => {
    let fetched = 0;
    const used: string[] = [];
    const events: PushRetryEvent[] = [];
    const slept: number[] = [];
    const outcome = await pushWithFreshCredentialRetry({
      credential: async () => { fetched += 1; return `token-${String(fetched)}`; },
      push: async (credential) => { used.push(credential); const failure = failures[used.length - 1]; if (failure !== undefined) throw gitPushError(failure); },
      sleep: async (ms) => { slept.push(ms); },
      onFailure: (event) => events.push(event),
    }).then(() => "pushed", (error: unknown) => error);
    return { outcome, used, events, slept };
  };

  it("a just-issued token GitHub refuses once is replaced by a fresh one and the push goes through", async () => {
    const { outcome, used, events, slept } = await run([AUTH_REFUSED]);
    expect(outcome).toBe("pushed");
    expect(used).toEqual(["token-1", "token-2"]);
    expect(events).toEqual([{ attempt: 1, cause: "auth-refused", retrying: true }]);
    expect(slept).toEqual([1_000]);
  });

  it("a repository GitHub does not show yet, its own fault and a reset connection are tried again too", async () => {
    for (const failure of [NOT_FOUND, SERVER, RESET]) expect((await run([failure])).outcome, failure).toBe("pushed");
    expect([...TRANSIENT_PUSH_CAUSES].sort()).toEqual(["auth-refused", "connection-failed", "remote-server-error", "repository-not-found"]);
  });

  it("a real refusal (no permission, a protected branch, not a fast-forward) is never tried again", async () => {
    for (const [failure, cause] of [[FORBIDDEN, "remote-permission-refused"], [PROTECTED, "remote-policy-refused"], [NON_FAST_FORWARD, "push-rejected"]] as const) {
      const { outcome, used, events } = await run([failure]);
      expect(outcome, cause).toBeInstanceOf(Error);
      expect(used, cause).toEqual(["token-1"]);
      expect(events, cause).toEqual([{ attempt: 1, cause, retrying: false }]);
    }
  });

  it("stops after two more tries: the third transient failure is thrown as it came", async () => {
    const { outcome, used, events, slept } = await run([AUTH_REFUSED, RESET, AUTH_REFUSED]);
    expect(outcome).toBeInstanceOf(Error);
    expect(used).toEqual(["token-1", "token-2", "token-3"]);
    expect(events.map((event) => event.retrying)).toEqual([true, true, false]);
    expect(slept).toEqual([1_000, 3_000]);
  });

  it("the porcelain stdout of a rejected ref counts as what Git said", () => {
    expect(pushFailureCauseOf(gitPushError("error: failed to push some refs\n", "To https://github.com/acme/web.git\n!\tabc:refs/heads/rovara/x-1\t[rejected] (non-fast-forward)\nDone\n"))).toBe("push-rejected");
  });

  it("the worker log names Git's answer as a label (gitCause, gitExitCode) under the wrapped error, and no line carries the token or Git's text", () => {
    const wrapped = Object.assign(agentXError("RUNTIME_UNAVAILABLE", "fatal: Authentication failed"), { cause: gitPushError(`${AUTH_REFUSED}https://x-access-token:${TOKEN}@github.com\n`) });
    const described = describeFailure(wrapped);
    expect(described).toMatchObject({ errorCode: "RUNTIME_UNAVAILABLE", gitCause: "auth-refused", gitExitCode: 128 });
    const lines: string[] = [];
    logPushTryFailed((_level, line) => lines.push(line), { operationId: "2907fd03-b067-415a-a00e-9d0a39761458", attempt: 1, cause: "auth-refused", retrying: true });
    expect(JSON.parse(lines[0]!)).toEqual({ component: "worker", event: "publish.push_try_failed", invocationId: "2907fd03-b067-415a-a00e-9d0a39761458", attempt: 1, gitCause: "auth-refused", retrying: true });
    expect(JSON.stringify([described, lines])).not.toContain(TOKEN);
    expect(JSON.stringify([described, lines])).not.toContain("Invalid username");
  });
});

describe("F3: the callback's read of the pushed branch", () => {
  const scope = { orgId: "org_x" } as never;
  it("a branch the host does not show yet (RUNTIME_UNAVAILABLE) is read again and found", async () => {
    let reads = 0;
    const retries: number[] = [];
    const head = await pushedBranchHead({ branchHead: async () => { reads += 1; if (reads < 3) throw agentXError("RUNTIME_UNAVAILABLE", "GitHub branch lookup failed with HTTP 404"); return "a".repeat(40); } }, { url: "https://github.com/acme/web" }, "rovara/x-1", scope, { sleep: async () => undefined, onRetry: (retry) => retries.push(retry.attempt) });
    expect(head).toBe("a".repeat(40));
    expect(retries).toEqual([1, 2]);
  });
  it("any other refusal is thrown at once, and a branch that never shows is given up after about 5 s of waits", async () => {
    let reads = 0;
    const refused = agentXError("GITHUB_NOT_CONNECTED", "GitHub disconnected");
    await expect(pushedBranchHead({ branchHead: async () => { reads += 1; throw refused; } }, { url: "https://github.com/acme/web" }, "rovara/x-1", scope, { sleep: async () => undefined })).rejects.toBe(refused);
    expect(reads).toBe(1);
    const slept: number[] = [];
    await expect(pushedBranchHead({ branchHead: async () => { throw agentXError("RUNTIME_UNAVAILABLE", "404"); } }, { url: "https://github.com/acme/web" }, "rovara/x-1", scope, { sleep: async (ms) => { slept.push(ms); } })).rejects.toThrow("404");
    expect(slept.reduce((total, ms) => total + ms, 0)).toBe(5_000);
  });
});

/** A task ready to publish one changed repository, through the real publication and callback (as core-publication-skip-unchanged.test.ts builds it). */
async function publishWorld() {
  const w = await host({ repositories: ["repo0"] });
  const task = (await readTask(w.h.deps, w.state.facts.taskId))!;
  const model = w.world.prs[0]!.model;
  const base = model.headOf("main");
  const commit = model.commit("candidate", { "src/a.ts": "export const a = 2;\n" });
  const tree = model.revision(commit).tree;
  const candidate = createCandidateManifest([{ repositoryId: "repo0", commitSha: commit, treeSha: tree, baseCommitSha: base }]);
  const planBytes = Buffer.from("# Approved plan\n");
  const planSha = createHash("sha256").update(planBytes).digest("hex");
  const workflow: WorkflowSnapshot = { ...task.workflow!, stage: "PULL_REQUEST", state: "READY", candidate, artifacts: [{ id: "plan", type: "plan", version: 1, objectKey: "plan.md", sha256: planSha, producer: "op-plan", createdAt: at }],
    decisions: [{ requestId: "11111111-1111-4111-8111-111111111111", workflowRevision: 2, decision: "APPROVE", actorId: task.developerId, actorRole: "TASK_OWNER", reason: "Approved", artifactDigest: planSha, at }],
    verification: { ...task.workflow!.verification!, candidateDigest: candidate.digest }, reviews: task.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: candidate.digest })),
    reviewBase: [{ repositoryId: "repo0", baseCommitSha: base }], pullRequests: [] };
  await w.h.store.put({ item: toDocument({ ...task, title: "Add retry", ownerKey: "owner", preparedBase: [{ repositoryId: "repo0", baseCommitSha: base }], workflow }) });
  const workspace: WorkspaceRecord = { ...workspaceKey(ORG, task.workspaceId), sk: "META", entityType: "WORKSPACE", companyId: ORG, orgId: ORG, id: task.workspaceId, ownerKey: "owner", projectName: "web", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1, workspaceProject: "web", workspaceCreatedAt: at, createdAt: at, updatedAt: at };
  await w.h.store.put({ item: toDocument(workspace) });
  await w.h.store.put({ item: { pk: workspace.pk, sk: "DEVELOPER_TASK", taskId: task.taskId } });
  w.h.deps.codeHosts = w.registry;
  w.h.deps.artifacts = { get: async () => planBytes };
  const lines: Array<Record<string, unknown>> = [];
  w.h.deps.log = (entry) => { lines.push(entry); };
  const current = async () => (await readTask(w.h.deps, task.taskId))!;
  expect(await startPublication(w.h.deps, { taskId: task.taskId, workflowRevision: (await current()).workflow!.revision })).toBe("STARTED");
  const operation = (await workspaceOperations(w.h.deps, task.workspaceId)).find((entry) => entry.kind === "publish")!;
  const callback = { repository: "repo0", repositoryUrl: "https://github.com/acme/repo0", headBranch: operation.publication!.headBranch, baseBranch: "main", title: operation.publication!.title, body: operation.publication!.body, commit };
  return { w, task, model, commit, operation, callback, lines, current };
}

describe("F3/F4 through the real publication", () => {
  it("the pull request opens when the pushed branch shows up a moment after the callback asked for it", async () => {
    const { model, commit, operation, callback, lines, w } = await publishWorld();
    setTimeout(() => { model.branches.set(operation.publication!.headBranch, commit); }, 100);
    const opened = await openPullRequest(w.h.deps, operation, callback);
    expect(opened.number).toBeGreaterThan(0);
    expect(lines.filter((line) => line["event"] === "build_step.pushed_branch_not_visible").length).toBeGreaterThanOrEqual(1);
    expect(lines.some((line) => line["event"] === "build_step.pull_request_callback_failed")).toBe(false);
  });

  it("a callback that fails says so in one line: the step it stopped at and the error's code", async () => {
    const { operation, callback, lines, w } = await publishWorld();
    await expect(openPullRequest(w.h.deps, operation, { ...callback, title: "something else" })).rejects.toThrow();
    expect(lines.find((line) => line["event"] === "build_step.pull_request_callback_failed")).toMatchObject({ operationId: operation.id, step: "scope", code: "CALLBACK_FORBIDDEN" });
  });

  it("a failed publication logs a typed reason and the incident ref the page shows for its stop, beside the task and the operation", async () => {
    const { operation, lines, w, current, task } = await publishWorld();
    await recordPublished(w.h.deps, await current(), operation, { status: "FAILED", error: "RUNTIME_UNAVAILABLE: fatal: Authentication failed" });
    const stopped = await current();
    expect(stopped.workflow).toMatchObject({ stage: "PULL_REQUEST", state: "BLOCKED" });
    const line = lines.find((entry) => entry["event"] === "build_step.publication_failed")!;
    expect(line).toMatchObject({ taskId: task.taskId, operationId: operation.id, failure: "worker_failed", code: "RUNTIME_UNAVAILABLE", workflowRevision: stopped.workflow!.revision });
    expect(line["incidentRef"]).toBe(stopRefOf(`${task.taskId}:${String(stopped.workflow!.revision)}`));
    expect(JSON.stringify(line)).not.toContain("Authentication failed");
    // The page: the same ref, the same Rovara-side stop, the block's own words.
    const facts = await standingFactsOf(w.h.deps, stopped);
    const retry = { id: "step.retry", label: "Retry opening the pull request", risk: "routine", needsDialog: false, binding: { revision: stopped.workflow!.revision } } as ActionOffer;
    const view = projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [retry], readerIsOwner: true, incidentSeed: task.taskId });
    expect(view.stop).toMatchObject({ code: "PLATFORM_ERROR", incidentRef: line["incidentRef"] });
    // The page's words and button are the publication's own, as before: no typed stop is stored over them.
    expect(stopped.workflow!.blockStop).toBeUndefined();
    expect(view.stop).toMatchObject({ cause: "Rovara couldn't open the pull request automatically. Use Retry opening the pull request to try again.", action: { id: "step.retry", label: "Retry opening the pull request" } });
  });
});

describe("Merge while Rovara changes an open pull request (W9 follow-up)", () => {
  const offer = (id: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as ActionOffer;
  const openPr = { repositoryId: "repo0", number: 7, url: "https://github.com/acme/repo0/pull/7", candidateDigest: `sha256:${"a".repeat(64)}`, required: true, state: "OPEN" } as const;
  const factsAt = (stage: string, extra: Partial<StandingWorkflow> = {}): StandingFacts => ({
    closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false,
    workflow: { stage, state: "RUNNING", path: "QUICK", definitionVersion: "1.1.0", revision: 20, pullRequests: [openPr], ...extra } as StandingWorkflow,
  });
  const viewOf = (facts: StandingFacts, reader: { readerIsOwner?: boolean; readerIsAdmin?: boolean } = { readerIsOwner: true }, actions = [offer("task.stop"), offer("task.close")]) =>
    projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions, ...reader });

  it.each(["IMPLEMENT", "VERIFY", "REVIEW", "PULL_REQUEST"])("at %s the card keeps a quiet Merge that cannot be pressed and says the merge core's own words, beside Stop and Close", (stage) => {
    const view = viewOf(factsAt(stage));
    expect(view.status).toBe("working");
    expect(view.action).toBeUndefined();
    const merge = view.secondary.find((action) => action.id === "task.merge");
    expect(merge).toEqual({ id: "task.merge", label: "Merge", allowed: false, whyNot: "I'm still changing this pull request.", kind: "secondary" });
    expect(merge?.whyNot).toBe(MERGE_NOT_READY_MESSAGES.changing);
    expect(view.secondary.map((action) => action.id)).toEqual(["task.stop", "task.merge", "task.close"]);
  });

  it("an admin sees it too; a reader who is neither owner nor admin does not", () => {
    expect(viewOf(factsAt("IMPLEMENT"), { readerIsAdmin: true }).secondary.some((action) => action.id === "task.merge")).toBe(true);
    expect(viewOf(factsAt("IMPLEMENT"), {}).secondary.some((action) => action.id === "task.merge")).toBe(false);
  });

  it("no pull request open (the first round, or one merged or closed): no Merge", () => {
    expect(viewOf(factsAt("IMPLEMENT", { pullRequests: [] })).secondary.some((action) => action.id === "task.merge")).toBe(false);
    expect(viewOf(factsAt("IMPLEMENT", { pullRequests: [{ ...openPr, state: "MERGED" }] })).secondary.some((action) => action.id === "task.merge")).toBe(false);
  });

  it("a blocked fix round is a stop, never a quiet Merge on top of it", () => {
    const facts = factsAt("IMPLEMENT", { state: "BLOCKED", blockReason: "The build step failed." });
    expect(viewOf(facts).secondary.some((action) => action.id === "task.merge")).toBe(false);
  });
});
