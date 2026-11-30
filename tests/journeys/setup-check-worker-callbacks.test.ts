// journey-gate: setup-check-worker-callbacks
// PREP-GATE: a project's setup check is a workspace with no task. The worker that prepares it must be heard by the broker (its clone credential and its result), or the check never ends. The engine boundary admits
// such a workspace only when it is a genuine check of its own company (company pointer, scoped record and that company's own SETUP_CHECK record); every other task-less workspace is refused with the same words as ever.
//   the contract   a check's own worker callbacks are accepted; a task-less workspace of another company, one with no check record and one with a forged or missing company pointer are refused with identical bodies.
//   the journey    a check on a repository whose setup passes ends `ready` through the real worker preparation and the real callback routes (it never ended before: the result was refused with 404).
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { afterEach, describe, expect, it } from "vitest";
import { WorkerInvocationSchema, type ProjectDefinition } from "@agentx/contracts";
import { prepareWorkspace } from "../../packages/worker/src/prepare.js";
import { takeCoreInvocation } from "../support/core-browser-journey.js";
import { workspacePartition } from "../../packages/broker/src/core/task-flow/keys.js";
import { setupStateOf, startProjectSetupCheck } from "../../packages/broker/src/core/workspace/task-less-check.js";
import { call } from "../support/slack-broker.js";
import { createJourneyWorld, type JourneyWorld, type Reply } from "./harness/hosted-core.js";

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

const PASSING: ProjectDefinition = {
  name: "payments", revision: 1, orchestratorInstructions: "Implement the approved plan.",
  setup: [{ cwd: "repo/demo", executable: "node", args: ["-e", "process.exit(0)"], timeoutSeconds: 60 }],
  readiness: [{ cwd: "repo/demo", executable: "node", args: ["-e", "process.exit(0)"], timeoutSeconds: 60 }],
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};

const STRANGER = "org_corehost00000000000b";

async function startCheck(w: JourneyWorld) {
  // SETUP-AGENT-REMOVAL: the route that started a check is gone (a check starts from the nightly system run or a saved-image rebuild), so the journey starts it the way those do: the core's own start.
  // An admin's own request to the core (the check's start used to be one; the journey proof wants a person-facing request answered by the core).
  const admin = w.addWebPerson({ name: "Ada Admin", subject: "ada", role: "admin", grant: "administrator" });
  const sessions = await admin.ask("GET", "/v1/app/sessions");
  expect(sessions.status, JSON.stringify(sessions.body)).toBeLessThan(300);
  await startProjectSetupCheck(w.harness.runtime.flow.deps, { project: "payments", requestId: randomUUID(), startedBy: "ada" });
  const record = w.harness.db.find((row) => row.entityType === "SETUP_CHECK")[0] as { workspaceId: string; companyId: string };
  const delivered = await takeCoreInvocation(w.harness, record.workspaceId, "prepare");
  const invocation = WorkerInvocationSchema.parse(delivered.invocation);
  if (invocation.kind !== "prepare") throw new Error("the core did not deliver a preparation");
  return { workspaceId: record.workspaceId, companyId: record.companyId, invocation, machineId: delivered.machineId, grant: String((invocation.payload as Record<string, unknown>)["repositoryGrant"]) };
}

describe("a setup check's worker callbacks (a workspace with no task)", () => {
  it("are accepted for a genuine check, and refused with one and the same answer for every other task-less workspace", async () => {
    world = await createJourneyWorld({ definition: PASSING, members: true });
    const w = world;
    const check = await startCheck(w);
    const { workspaceId, companyId, invocation } = check;
    const db = w.harness.db;
    const same = JSON.stringify;
    // The journey table is a wire-level fake: a row is removed through its own client, as the broker would.
    const remove = (pk: string, sk: string) => db.send(new DeleteCommand({ TableName: "state", Key: { pk, sk } }));
    const path = (action: string) => `/v1/internal/workspaces/${workspaceId}/operations/${invocation.operationId}/${action}`;
    // The refused probes go to the broker's front directly, outside the journey's real-core record: the old route answers them on purpose, and the record is for the genuine check's own requests.
    const asked = async (): Promise<Reply[]> => [
      await call(w.harness.handler, { method: "POST", path: path("repository-credentials"), headers: { "x-agentx-repository-grant": check.grant }, body: { credentialRef: "host-app", repositoryUrl: "https://github.com/example/demo.git", access: "clone" } }),
      await call(w.harness.handler, { method: "POST", path: path("result"), headers: { "x-agentx-callback-capability": invocation.callbackCapability }, body: { operationId: invocation.operationId, status: "FAILED", error: "probe" } }),
    ];
    const probe = async (): Promise<Reply[]> => [
      await w.exchangeGrant(workspaceId, invocation.operationId, check.grant, "clone"),
      await w.postWorkerCallback(workspaceId, invocation.operationId, "result", invocation.callbackCapability, { operationId: invocation.operationId, status: "FAILED", error: "probe" }),
    ];

    // The rows a genuine check has, so each refused case below changes exactly one fact.
    const pointer = db.get(`WORKSPACE#${workspaceId}`, "META")!;
    const scopedKey = { pk: workspacePartition(companyId, workspaceId), sk: "META" };
    const scoped = db.get(scopedKey.pk, scopedKey.sk)!;
    const record = db.get(scopedKey.pk, "SETUP_CHECK")!;
    expect(pointer["entityType"]).toBe("WORKSPACE_COMPANY_POINTER");
    expect(db.get(scopedKey.pk, "DEVELOPER_TASK"), "a check has no task pointer").toBeUndefined();

    // (c) no check record: the workspace is no check of anyone's.
    await remove(scopedKey.pk, "SETUP_CHECK");
    const noRecord = await asked();
    db.set(record);
    // (d) a forged company pointer (names a company that has no such workspace) and a missing one.
    db.set({ ...pointer, companyId: STRANGER });
    const forged = await asked();
    db.set(pointer);
    await remove(`WORKSPACE#${workspaceId}`, "META");
    const missing = await asked();
    db.set(pointer);
    // (b) another company's task-less workspace: the pointer, the scoped record and the partition are another company's, and no check record of that company names it.
    const otherPk = workspacePartition(STRANGER, workspaceId);
    db.set({ ...pointer, companyId: STRANGER });
    db.set({ ...scoped, pk: otherPk, companyId: STRANGER, orgId: STRANGER });
    const otherCompany = await asked();
    // ... and its record claims another company than the partition holds it for.
    db.set({ ...record, pk: otherPk });
    const recordOfAnother = await asked();
    await remove(otherPk, "META"); await remove(otherPk, "SETUP_CHECK");
    db.set(pointer);

    const refused = { noRecord, forged, missing, otherCompany, recordOfAnother };
    for (const [why, answers] of Object.entries(refused)) for (const answer of answers) expect(answer.status, `${why}: ${same(answer.body)}`).toBe(404);
    // The refusal is the one these workspaces always got (measured on the code before this change), byte for byte but for the request id. A missing pointer never reaches the core's gate: the old route answers it as an unknown operation.
    const expectedWords = (why: string) => why === "missing" ? "operation not found" : "workspace unavailable";
    for (const [why, answers] of Object.entries(refused)) for (const answer of answers) expect(same({ status: answer.status, error: answer.body["error"] }), why).toBe(same({ status: 404, error: { code: "NOT_FOUND", message: expectedWords(why) } }));

    // A genuine check's worker is heard: its clone credential is issued and its terminal result lands.
    const [credential, result] = await probe();
    expect({ status: credential!.status, credential: Boolean(credential!.body["credential"]) }, same(credential!.body)).toEqual({ status: 200, credential: true });
    expect(result!.status, same(result!.body)).toBe(200);
    // The check's own requests were all answered by the core (the refused probes above were made outside the record).
    w.proof.assertAllCore({ callbacks: false });
  }, 180_000);

  it("journey: a check of a project whose setup passes ends ready, through the real worker preparation and the real callback routes", async () => {
    world = await createJourneyWorld({ definition: PASSING, members: true });
    const w = world;
    const check = await startCheck(w);
    const { invocation } = check;
    const credential = await w.exchangeGrant(check.workspaceId, invocation.operationId, check.grant, "clone");
    expect(credential.status, JSON.stringify(credential.body)).toBe(200);
    const manifest = await prepareWorkspace({
      rootPath: await mkdtemp(join(w.root, "check-")), project: invocation.payload.project, creationIdentity: invocation.workspaceId, taskShell: { kind: "local" },
      materializer: async (_repository, destination) => { const { execFileSync } = await import("node:child_process"); execFileSync("git", ["clone", "--quiet", w.repository, destination]); },
    });
    const posted = await w.postWorkerCallback(check.workspaceId, invocation.operationId, "result", invocation.callbackCapability, {
      operationId: invocation.operationId, status: "SUCCEEDED", result: { manifestPath: ".agentx/preparation-manifest.json", projectName: manifest.projectName, projectRevision: manifest.projectRevision },
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(await setupStateOf(w.harness.runtime.flow.deps, "payments", PASSING)).toMatchObject({ status: "ready" });
    w.proof.assertAllCore();
  }, 180_000);
});
