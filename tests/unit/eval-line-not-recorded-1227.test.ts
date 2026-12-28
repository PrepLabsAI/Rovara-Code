// When the store fails before the eval line is recorded, the line is not told: the entry is kept as it was and the next pass tries again, and the rest of the pass goes on. A host that refuses once the line is recorded stays as it was (owed, finished by
// the next pass that brings the description in step). Also: the word "no eval check named" is said only by settings that were read and parse.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CI_EVIDENCE_SETTINGS, EVAL_CI_LABEL, GITHUB_ACTIONS_APP_ID, createCandidateManifest,
  type Check, type CheckRunner, type CiEvidenceSettings,
} from "@agentx/contracts";
import { registerMergeActionDecider, trackTask, type MergeTrackingDependencies } from "../../packages/broker/src/core/merge/merge-tracking.js";
import { installCiFixDecider, uninstallCiFixDecider } from "../../packages/broker/src/core/ci-fix/ci-fix.js";
import { ROVARA_STATUS_END, ROVARA_STATUS_START } from "../../packages/broker/src/core/proof/pull-request-body.js";
import { bodyWithKeptLines, bodyWithRecordedEvalLine, evalWantedOf } from "../../packages/broker/src/core/build-step/description-text.js";
import { pullRequestRecordKey, pullRequestRecordOf } from "../../packages/broker/src/core/build-step/records.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { CLOCK, ORG, TASK_ID, mergeWorld, type MergeWorld } from "../support/merge-world.js";

const MIN = 60_000;
const ACTIONS = String(GITHUB_ACTIONS_APP_ID);
const URL_OF = (run: string): string => `https://github.com/acme/app/actions/runs/5/job/${run}`;
const named: CiEvidenceSettings = { ...DEFAULT_CI_EVIDENCE_SETTINGS, evalCheck: { name: "evals", source: ACTIONS } };
const unit: Check = { name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: "11" };
const evals = (conclusion: "success" | "failure" = "success", run = "77"): Check => ({ name: "evals", state: "completed", conclusion, required: false, url: URL_OF(run), runId: run, source: ACTIONS });
const running: Check = { name: "evals", state: "pending", required: false, url: URL_OF("78"), runId: "78", source: ACTIONS };
const PROVEN = "**Proven** 2 of 2 requirements proven. Improved on eval.";
const BODY = ["Add a.", "", ROVARA_STATUS_START, "## Verified · Low risk · nothing extra to check", "", "**Changed** 1 file, +1 -0.", PROVEN, "**Tested against** Rovara has no record of which services the checks used.", "**Risk** Low.", ROVARA_STATUS_END, "", "Closing."].join("\n");

async function world() {
  const w = await mergeWorld();
  const at = new Date(CLOCK).toISOString();
  const candidate = createCandidateManifest([{ repositoryId: "app", commitSha: w.prs[0]!.head, treeSha: "b".repeat(40), baseCommitSha: "e".repeat(40) }]);
  const current = (await w.task()).workflow;
  await w.setWorkflow({
    ownerId: "a".repeat(64), createdAt: at, artifacts: [], decisions: [], candidate,
    verification: { candidateDigest: candidate.digest, producer: "broker", environmentId: "test", recordedAt: at, results: [{ checkId: "unit", status: "PASS" }] },
    reviews: ["CRITIC", "SECURITY"].map((role) => ({ operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: candidate.digest, role, provider: "scripted", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: at })),
    pullRequests: (current.pullRequests ?? []).map((pr) => ({ ...pr, candidateDigest: candidate.digest })),
  });
  w.prs[0]!.model.update(w.prs[0]!.model.changeRequests[0]!.id, { body: BODY });
  const at2 = { store: w.store, companyId: ORG };
  const key = pullRequestRecordKey((await workspaceKeys(at2, "ws-1")).workspaceKey, "app", 1);
  await w.store.put({ item: { ...key, entityType: "PULL_REQUEST", repository: "app", repositoryId: "app", number: 1, body: BODY, state: "open" } });
  const runner: Partial<CheckRunner> = {
    kind: "github-actions", capabilities: { listByChangeRequest: true, listByRevision: false, logTail: true, start: false, rerun: false },
    listChecks: async () => [], logTail: async () => "",
    runFacts: async (_target, check) => ({ attempt: 1, workflowRunId: `${check.runId ?? "0"}00`, startedAt: new Date(CLOCK).toISOString(), completedAt: new Date(CLOCK + 20 * MIN).toISOString() }),
    latestCheck: async () => undefined, reportFiles: async () => ({ kind: "none" }),
  };
  const say = { settings: named as unknown, logs: [] as string[] };
  const deps: MergeTrackingDependencies = {
    ...w.tracking, autonomy: () => "run", log: (event) => { say.logs.push(event); }, ciEvidence: () => say.settings,
    repository: async (...args) => { const home = await w.tracking.repository(...args); return home === undefined ? undefined : { ...home, checkRunner: runner as CheckRunner }; },
  };
  /** While `down.on`, every update of the pull request's record fails (the store has no answer), whatever else the pass writes. */
  const down = { on: false };
  const real = w.store.update.bind(w.store);
  w.store.update = async (request: Parameters<typeof real>[0]) => {
    if (down.on && request.key.sk.startsWith("PULL_REQUEST#")) throw new Error("the store has no answer");
    return real(request);
  };
  const record = async () => (await pullRequestRecordOf(at2, "ws-1", "app", 1))!;
  const pass = async (): Promise<void> => { w.now.value += 2 * MIN; await trackTask(deps, TASK_ID); };
  return { w, deps, say, down, record, pass };
}
const setChecks = (w: MergeWorld, checks: Check[]) => w.prs[0]!.model.setChecks(w.prs[0]!.head, checks);
const item = async (w: MergeWorld) => (await w.trackingOf(w.prs[0]!)) as Record<string, unknown> & { ciEval?: Record<string, unknown>; ciEvalSince?: string };
const hostBody = (w: MergeWorld): string => w.prs[0]!.model.changeRequests[0]!.body ?? "";
const evalLines = (text: string): string[] => text.split("\n").filter((line) => line.includes(EVAL_CI_LABEL));

beforeEach(() => installCiFixDecider(registerMergeActionDecider));
afterEach(() => uninstallCiFixDecider());

describe("the line could not be recorded for one pass", () => {
  it("first result: not marked told, the pass goes on, and the next pass says it", async () => {
    const t = await world();
    setChecks(t.w, [unit, evals()]);
    t.down.on = true;
    await t.pass();
    expect((await item(t.w)).ciEval).toMatchObject({ name: "evals", state: "passed" });
    expect((await item(t.w)).ciEval).not.toHaveProperty("announced");
    expect(evalLines(hostBody(t.w))).toEqual([]);
    expect(t.say.logs).toContain("eval_ci.description_not_recorded");
    t.down.on = false;
    await t.pass();
    expect(evalLines(hostBody(t.w))).toEqual([`  - Eval (reported by your CI): passed, ${URL_OF("77")}`]);
    expect((await item(t.w)).ciEval).toMatchObject({ state: "passed", announced: true });
  });

  it("now failed: the entry of the passed result is kept, and the next pass says failed", async () => {
    const t = await world();
    setChecks(t.w, [unit, evals()]);
    await t.pass();
    expect(evalLines(hostBody(t.w))).toEqual([`  - Eval (reported by your CI): passed, ${URL_OF("77")}`]);
    setChecks(t.w, [unit, evals("failure")]);
    t.down.on = true;
    await t.pass();
    expect((await item(t.w)).ciEval).toMatchObject({ state: "passed", announced: true });
    expect(evalLines(hostBody(t.w))[0]).toContain("passed");
    t.down.on = false;
    await t.pass();
    expect(evalLines(hostBody(t.w))).toEqual([`  - Eval (reported by your CI): failed, ${URL_OF("77")}`]);
    expect((await item(t.w)).ciEval).toMatchObject({ state: "failed", announced: true });
  });

  it("a new run in progress: the old line is still owed to be taken out, and the next pass takes it out", async () => {
    const t = await world();
    setChecks(t.w, [unit, evals()]);
    await t.pass();
    setChecks(t.w, [unit, running]);
    t.down.on = true;
    await t.pass();
    expect((await item(t.w)).ciEval).toMatchObject({ state: "passed", announced: true });
    expect(evalLines(hostBody(t.w))).toHaveLength(1);
    t.down.on = false;
    await t.pass();
    expect(evalLines(hostBody(t.w))).toEqual([]);
    expect((await item(t.w)).ciEval).not.toHaveProperty("announced");
  });

  it("no longer named in the settings: the entry stays and the line stays until the pass that can record taking it out", async () => {
    const t = await world();
    setChecks(t.w, [unit, evals()]);
    await t.pass();
    const since = (await item(t.w)).ciEvalSince;
    t.say.settings = DEFAULT_CI_EVIDENCE_SETTINGS;
    t.down.on = true;
    await t.pass();
    expect((await item(t.w)).ciEval).toMatchObject({ state: "passed", announced: true });
    expect((await item(t.w)).ciEvalSince).toBe(since);
    expect(evalLines(hostBody(t.w))).toHaveLength(1);
    t.down.on = false;
    await t.pass();
    expect(evalLines(hostBody(t.w))).toEqual([]);
    expect((await item(t.w)).ciEval).toBeUndefined();
    expect((await t.record()).evalCiLine).toBe("");
    const patches = hostBody(t.w);
    await t.pass();
    expect(hostBody(t.w)).toBe(patches);
  });
});

describe("the settings that name no eval check, and the ones that cannot be told so", () => {
  it("settings that were never named leave the record's line alone (the withdrawal is only for an item that holds an entry)", async () => {
    const t = await world();
    t.say.settings = DEFAULT_CI_EVIDENCE_SETTINGS;
    setChecks(t.w, [unit, evals()]);
    await t.pass();
    await t.pass();
    expect((await t.record()).evalCiLine).toBeUndefined();
    expect(hostBody(t.w)).toBe(BODY);
  });

  it("settings that do not parse are not a word that the check was dropped: the line and the entry stay", async () => {
    const t = await world();
    setChecks(t.w, [unit, evals()]);
    await t.pass();
    const entry = (await item(t.w)).ciEval;
    t.say.settings = { ...named, evalCheck: { name: "", secret: "x" } };
    await t.pass();
    await t.pass();
    expect((await item(t.w)).ciEval).toEqual(entry);
    expect(evalLines(hostBody(t.w))).toHaveLength(1);
    expect(t.say.logs).toContain("ci_evidence.settings_unreadable");
  });
});

describe("a record with no marked block whose line was taken out on purpose", () => {
  it("is left as it is by a rewrite, whatever the line says", () => {
    const plain = "A description Rovara wrote without its block.";
    const record = { body: plain, evalCiLine: "" };
    expect(evalWantedOf(record)).toEqual({ kind: "none" });
    expect(bodyWithRecordedEvalLine(plain, record)).toBe(plain);
    expect(bodyWithKeptLines("A new text.", record)).toBe("A new text.");
  });
});
