// Beta 1211 (fx-db-app, GET /health with a NEW test file): "0 of 6 requirements proven" although the new test failed on the original code and passed on the change. The worker measures that ("fail before, pass after",
// TESTPROOF) and keeps it as `test-proof.json` beside the run, but nothing in the core flow read it back: the reader that put it in the proof context (`loadProofContext`, `test-proof-reader.ts`) was deleted with the spec
// write-back (train 31, ARCH-D4b), so every read of the proof had no test proof, no test could ever prove a requirement, and the reviews of Rovara's own tests (rung 1) were never asked.
//
// This reads it back, for the current code only: the newest `test-proof.json` the broker recorded for the task's workspace (an artifact row the broker's own callback wrote, under the workspace's own object prefix) that parses and
// is bound to the candidate digest. The labels that keep a check out of Proven travel with it (scripted replies the real model did not confirm, a Rovara-made fake that answered a check); a fact that names no recorded check drops
// the whole proof (fail closed). A recorded result a Rovara-made fake answered is never Proven, with or without a proof. Any fault gives no proof: the proof context is then exactly what it was.
import { TEST_PROOF_ARTIFACT, TestProofSchema, docsFakeOf, queryAll, type DocumentKey, type DocumentStore, type TestProof, type WorkflowSnapshot } from "@agentx/contracts";
import type { ArtifactReader } from "../task-flow/deps.js";
import { checkIdOfProofItem } from "./proof-table.js";
import { recordedCheckIdsOf, type ProofContext } from "./proof-section.js";

/** The most proofs looked at (newest first): a task's runs keep one each. */
const PROOFS_READ = 10;
const PROOF_READ_BYTES = 256 * 1024;
const ARTIFACT_PREFIX = "ARTIFACT#";

type Dependency = NonNullable<ProofContext["checkDependencies"]> extends ReadonlyMap<string, infer Value> ? Value extends readonly (infer Item)[] ? Item : never : never;

/** The newest kept test proof bound to `candidateDigest`, or undefined. A proof that does not read but carries reply or fake facts stops the search: an older proof must never stand in for it. */
export async function keptTestProofOf(deps: { store: Pick<DocumentStore, "query">; artifacts?: ArtifactReader | undefined }, workspace: DocumentKey, workspaceId: string, candidateDigest: string): Promise<TestProof | undefined> {
  return (await keptTestProofEntryOf(deps, workspace, workspaceId, candidateDigest))?.proof;
}

/**
 * The same proof with the operation that wrote it. EMULATOR 1213: the operation is what ties the test services of a run to the code they checked (its dispatched plan and its usage record are both the operation's), so a later
 * run with other services never stands in for this code's.
 */
export async function keptTestProofEntryOf(deps: { store: Pick<DocumentStore, "query">; artifacts?: ArtifactReader | undefined }, workspace: DocumentKey, workspaceId: string, candidateDigest: string): Promise<{ proof: TestProof; operationId: string } | undefined> {
  if (deps.artifacts === undefined) return undefined;
  const rows = await queryAll(deps.store, { pk: workspace.pk, sk: { op: "beginsWith", prefix: ARTIFACT_PREFIX } });
  const kept = rows.flatMap((row) => {
    const sk = typeof row["sk"] === "string" ? row["sk"] : "";
    const objectKey = row["objectKey"];
    const parts = sk.slice(ARTIFACT_PREFIX.length).split("#");
    const [operationId, name] = parts;
    if (parts.length !== 2 || name !== TEST_PROOF_ARTIFACT || operationId === undefined || operationId === "" || typeof objectKey !== "string") return [];
    // Only an object under this workspace's own prefix, named for the run the row is for: the core callback's key (`workspaces/<workspace>/operations/<run>/test-proof.json`, services/callbacks.ts artifactObjectKey; what
    // every worker run writes, beta 1212) or Cloud's owner-keyed one. Beta 1212: only the owner-keyed shape was taken, so the worker's real proof was skipped and every row stayed "nothing shows it would fail".
    const callbackKey = objectKey === `workspaces/${workspaceId}/operations/${operationId}/${TEST_PROOF_ARTIFACT}`;
    const ownerKeyed = objectKey.startsWith("private/") && objectKey.includes(`/${workspaceId}/`) && objectKey.endsWith(`/${operationId}/${TEST_PROOF_ARTIFACT}`);
    if (!callbackKey && !ownerKeyed) return [];
    return [{ objectKey, operationId, createdAt: typeof row["createdAt"] === "string" ? row["createdAt"] : "" }];
  }).sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, PROOFS_READ);
  for (const entry of kept) {
    const bytes = await deps.artifacts.get(entry.objectKey, PROOF_READ_BYTES);
    if (bytes === undefined) continue;
    const raw: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const parsed = TestProofSchema.safeParse(raw);
    if (!parsed.success && typeof raw === "object" && raw !== null && ("scriptedReplies" in raw || "madeByRovara" in raw)) return undefined;
    if (parsed.success && parsed.data.candidateDigest === candidateDigest) return { proof: parsed.data, operationId: entry.operationId };
  }
  return undefined;
}

const addTo = (map: Map<string, Dependency[]>, checkId: string, dependency: Dependency): void => { map.set(checkId, [...(map.get(checkId) ?? []), dependency]); };

/** The labels a kept test proof carries, by check. A fact that names no recorded check drops the whole proof (`testProof` comes back undefined, fail closed). */
function dependenciesOfProof(testProof: TestProof | undefined, recorded: readonly string[]): { testProof: TestProof | undefined; fromProof: Map<string, Dependency[]> } {
  const fromProof = new Map<string, Dependency[]>();
  for (const facts of testProof?.scriptedReplies ?? []) {
    const checkId = checkIdOfProofItem(facts.checkId, recorded);
    if (checkId === undefined) return { testProof: undefined, fromProof };
    if (facts.taskMade > 0) addTo(fromProof, checkId, { dependencyId: "scripted_replies", trust: "simulated", replies: "task_made" });
    if ((facts.independent ?? 0) > 0) addTo(fromProof, checkId, { dependencyId: "scripted_replies", trust: "simulated", replies: "independent" });
  }
  for (const facts of testProof?.madeByRovara ?? []) {
    const checkId = checkIdOfProofItem(facts.checkId, recorded);
    if (checkId === undefined) return { testProof: undefined, fromProof };
    addTo(fromProof, checkId, { dependencyId: "general_fake", trust: "made_by_rovara" });
  }
  return { testProof, fromProof };
}

/** The labels already on the context, the kept proof's labels, and `made_by_rovara` for every recorded result a Rovara-made fake answered that has none yet. */
function mergedDependencies(proof: ProofContext, fromProof: ReadonlyMap<string, readonly Dependency[]>, workflow: Pick<WorkflowSnapshot, "verification">): Map<string, Dependency[]> {
  const dependencies = new Map<string, Dependency[]>([...(proof.checkDependencies ?? new Map<string, readonly Dependency[]>())].map(([checkId, list]) => [checkId, [...list]]));
  for (const [checkId, list] of fromProof) for (const dependency of list) addTo(dependencies, checkId, dependency);
  for (const result of workflow.verification?.results ?? []) {
    if (result.madeByRovara !== true) continue;
    // Owner decision 12-13: a result an approved fake drafted from public API docs answered carries the service, so the table reads it as added evidence. A check some OTHER Rovara-made fake also answered keeps its strict label
    // (a kept-proof fact for it is already on the map, and the table needs every Rovara-made fake of a check to be a docs fake).
    const docsFake = docsFakeOf(result);
    if (docsFake !== undefined && !(dependencies.get(result.checkId) ?? []).some((dependency) => dependency.trust === "made_by_rovara")) { addTo(dependencies, result.checkId, { dependencyId: "docs_fake", trust: "made_by_rovara", docsFake }); continue; }
    if (dependencies.get(result.checkId)?.some((dependency) => dependency.trust === "made_by_rovara") === true) continue;
    addTo(dependencies, result.checkId, { dependencyId: "general_fake", trust: "made_by_rovara" });
  }
  return dependencies;
}

/**
 * The proof context with the kept test proof and the labels that travel with it (`checkDependencies`). A context that already has a test proof, or no current code, is unchanged; so is one for code whose checks were not recorded
 * (the proof is written with a checks run). Never throws.
 */
export async function withKeptTestProof(deps: { store: Pick<DocumentStore, "query">; artifacts?: ArtifactReader | undefined }, location: { workspace: DocumentKey; workspaceId: string }, workflow: Pick<WorkflowSnapshot, "candidate" | "verification">, proof: ProofContext | undefined): Promise<ProofContext | undefined> {
  const digest = workflow.candidate?.digest;
  if (proof === undefined || digest === undefined || proof.testProof !== undefined || workflow.verification?.candidateDigest !== digest) return proof;
  let testProof: TestProof | undefined;
  try {
    testProof = await keptTestProofOf(deps, location.workspace, location.workspaceId, digest);
  } catch {
    testProof = undefined;
  }
  const recorded = recordedCheckIdsOf(workflow as WorkflowSnapshot);
  const facts = dependenciesOfProof(testProof, recorded);
  testProof = facts.testProof;
  const fromProof = facts.fromProof;
  // A proof dropped for a fact that names no check takes none of its facts with it; the labels on the recorded results stand on their own.
  const dependencies = mergedDependencies(proof, testProof === undefined ? new Map() : fromProof, workflow);
  return { ...proof, ...(testProof === undefined ? {} : { testProof }), ...(dependencies.size === 0 ? {} : { checkDependencies: dependencies }) };
}
