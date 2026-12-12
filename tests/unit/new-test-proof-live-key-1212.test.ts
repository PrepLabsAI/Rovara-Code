// Beta 1212 (ses_vrwmb4cupogzhl3i6na3, fx-db-app, GET /version with a NEW test file tests/test_version.py): after the 1211 proof fix every requirement still read "Not proven: it passed, but nothing shows it would fail
// without the change". The worker DID save its measurement (`test-proof.json`: readiness:0 `proves_change` / `assertion_failed_on_old`, bound to the right code), and the broker recorded it as an ARTIFACT row, under the
// core callback's key `workspaces/<workspace>/operations/<run>/test-proof.json` (services/callbacks.ts artifactObjectKey). The reader took only Cloud's owner-keyed `private/<owner>/<workspace>/...` shape, so it skipped the
// worker's real proof. The 1211 test only ever saved its proof under a `private/` key no writer produces. This test uses the live key, the live proof, the live plan's two checks and the hosted artifact reader.
import { describe, expect, it } from "vitest";
import { TEST_PROOF_ARTIFACT, type PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { keptTestProofOf } from "../../packages/broker/src/core/proof/kept-test-proof.js";
import { requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { proofWithKeptTestRules } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { createCompanyArtifactReader } from "../../packages/broker/src/core-host/company-artifact-reader.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { artifactObjectKey } from "../../packages/broker/src/services/callbacks.js";
import { ORG } from "../support/service-host.js";

const now = "2026-12-12T06:04:26.222Z";
const taskId = "e2830309-e73e-4a5a-a09b-7a372e195e37";
const WORKSPACE = "295b4773-271d-4a1b-acf3-8fa40674efc1";
const OTHER_WORKSPACE = "3a1c2f0e-0000-4000-8000-000000000001";
const OWNER = "9".repeat(64);
const BUILD_OP = "275a3ffc-a75f-411d-a721-866a98edb7c1";
const REPO = "fx-db-app";
const cwd = `repo/${REPO}`;
const CODE = createCandidateManifest([{ repositoryId: REPO, commitSha: "f56234f6ea08aa02722d8591e333fef469d0e7d5", treeSha: "99d4b7b04a14e63beb3a8ebab55356d0fe3f68e0", baseCommitSha: "6bfeea3dbe3f965dcc965e7c73b8063e137d3fe9" }]);
const GUARD = "p=\"$2\"; while [ \"$p\" != \"${p%/*}\" ]; do p=\"${p%/*}\"; test ! -L \"$p\" || exit 1; done; test ! -L \"$2\" && grep -qF -e \"$1\" -- \"$2\"";
const PROPOSED = [
  { id: "proposed-1", label: "The new version test passes", command: { executable: "uv", args: ["run", "pytest", "tests/test_version.py"], cwd, timeoutSeconds: 600 } },
  { id: "proposed-2", label: "The existing list test is still in place", command: { executable: "sh", args: ["-c", GUARD, "sh", "def test_list_items():", "tests/test_items.py"], cwd, timeoutSeconds: 600 } },
];
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Add a GET /version endpoint with a test", why: [{ author: "Rovara member", text: "Add a GET /version endpoint that answers 200 with JSON {\"version\":\"1\"}, and add a test for it in a new test file." }],
  claims: [
    { id: "1", text: "A client calling GET /version receives status 200 and the JSON {\"version\":\"1\"}.", children: [{ id: "1.1", text: "The answer is a fixed version string and needs no database.", children: [{ id: "1.1.1", text: "Add a get_version route to app/main.py on the existing app object." }] }] },
    { id: "2", text: "A new test file checks the /version status and body.", children: [{ id: "2.1", text: "The test calls the app without starting it, so no DB is needed.", children: [{ id: "2.1.1", text: "Create tests/test_version.py using TestClient(app)." }] }] },
  ],
  notChanging: ["The existing /items routes and tests/test_items.py stay as they are."], risks: ["None"], decisions: [], filesChanged: [`${cwd}/app/main.py`, `${cwd}/tests/test_version.py`],
  checks: { proposed: PROPOSED, expectOnBase: { "proposed-1": "fail", "proposed-2": "pass" }, proves: { "proposed-1": ["1", "2"], "proposed-2": ["nc1"] } },
};
const FILES = { files: [{ repository: REPO, path: "app/main.py", added: 5, removed: 0 }, { repository: REPO, path: "tests/test_version.py", added: 11, removed: 0 }], complete: true };
// The worker's test-proof.json for the Build run, byte for byte as beta stored it (with this test's code digest).
const LIVE_PROOF = {
  schemaVersion: 1, proofRules: 2, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 },
  items: [
    { checkId: "readiness:1", label: "tests/test_items.py contains \"def test_list_items():\"", granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" },
    { checkId: "readiness:0", label: "uv run pytest tests/test_version.py (in repo/fx-db-app)", granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" },
  ],
  weakeningNotCompared: [{ checkId: "readiness:0", reason: "no_report" }], durationMs: 1752,
};

function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: "5734376a-c200-488c-8c19-f28594f0a963", candidateDigest: CODE.digest, role, provider: "anthropic", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: OWNER, now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: PROPOSED },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: WORKSPACE, recordedAt: "2026-12-12T06:03:48.907Z", results: PROPOSED.map((check) => ({ checkId: check.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")],
  });
}
const PROOF: ProofContext = { plan: PLAN, planOnly: true };

/** The hosted world: the workspace record, the broker's ARTIFACT row for the run's test-proof.json (the callback's key), the object in storage, read through the company-bound reader the core engine uses. */
async function world(objectKey: string) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...workspaceKey(ORG, WORKSPACE), entityType: "WORKSPACE", id: WORKSPACE, companyId: ORG, orgId: ORG, ownerKey: OWNER, projectName: "fx-db-app-18l02o" } });
  const objects = new Map<string, Uint8Array>([[objectKey, new TextEncoder().encode(JSON.stringify(LIVE_PROOF))]]);
  const refusals: string[] = [];
  const artifacts = createCompanyArtifactReader({ blobs: { get: async (key: string) => objects.get(key) }, store, companyId: ORG, refused: (reason) => refusals.push(reason) });
  const deps = { store, companyId: ORG, now: () => new Date(now), log: () => undefined, artifacts };
  const location = await workspaceKeys(deps, WORKSPACE);
  await store.put({ item: { ...location.row(`ARTIFACT#${BUILD_OP}#${TEST_PROOF_ARTIFACT}`), entityType: "ARTIFACT", name: TEST_PROOF_ARTIFACT, objectKey, operationId: BUILD_OP, workspaceId: WORKSPACE, mediaType: "application/json", createdAt: "2026-12-12T06:03:46.148Z" } });
  return { deps: deps as never, task: { taskId, workspaceId: WORKSPACE } as never, location, refusals };
}

describe("beta 1212: the worker's test-proof.json under the callback's own key is read back", () => {
  const LIVE_KEY = artifactObjectKey(WORKSPACE, BUILD_OP, TEST_PROOF_ARTIFACT);

  it("the live key is the callback's shape, and the hosted reader returns the proof for this code", async () => {
    expect(LIVE_KEY).toBe(`workspaces/${WORKSPACE}/operations/${BUILD_OP}/test-proof.json`);
    const { deps, location, refusals } = await world(LIVE_KEY);
    const kept = await keptTestProofOf(deps, location.workspaceKey, WORKSPACE, CODE.digest);
    expect(kept?.items.find((item) => item.checkId === "readiness:0")).toMatchObject({ verdict: "proves_change", reason: "assertion_failed_on_old" });
    expect(refusals).toEqual([]);
  });

  it("the rows the new test carries read 'Couldn't check: nobody has reviewed Rovara's test yet', not 'nothing shows it would fail'", async () => {
    const { deps, task } = await world(LIVE_KEY);
    const proof = await proofWithKeptTestRules(deps, task, workflowOf(), PROOF);
    expect(proof?.testProof).toBeDefined();
    const rows = proofParts(workflowOf(), proof, FILES)!.table.rows;
    for (const id of ["1", "2"]) expect(rows.find((row) => row.claimId === id)!.ruleVerdict).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    const results = requirementSummaryOf(proofParts(workflowOf(), proof, FILES))!.results;
    expect(results.find((result) => result.id === "1")).toMatchObject({ reason: "Couldn't check: nobody has reviewed Rovara's test yet" });
  });

  it("still never read: another workspace's callback key, another run's file name, or a key with extra folders", async () => {
    for (const key of [artifactObjectKey(OTHER_WORKSPACE, BUILD_OP, TEST_PROOF_ARTIFACT), artifactObjectKey(WORKSPACE, "7702141e-d142-45fd-900a-bbb794697041", TEST_PROOF_ARTIFACT), `workspaces/${WORKSPACE}/operations/x/${BUILD_OP}/${TEST_PROOF_ARTIFACT}`]) {
      const { deps, location } = await world(key);
      expect(await keptTestProofOf(deps, location.workspaceKey, WORKSPACE, CODE.digest), key).toBeUndefined();
    }
  });
});
