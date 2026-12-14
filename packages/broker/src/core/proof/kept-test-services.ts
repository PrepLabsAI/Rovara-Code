// EMULATOR 1213 (beta smoke, fx-aws-small): a task whose checks ran against Rovara local AWS (S3, DynamoDB, SQS) had a pull request that said "Tested against: No outside services needed", and its test review did not know the emulator was
// there. The evidence pack carries the services of a run, but a coding run that takes no browser pictures keeps no raw evidence file (`evidence.not_captured: no_raw_file`), so nothing named the services at all.
//
// This reads back what the broker itself knows about the run that checked THIS code: the dependencies its dispatched plan pinned (the broker's own record, never the worker's word) and the usage record the worker saved after its
// rounds (`test-services-usage.json`, the newest post stands). The run is the operation that kept the code's test proof, so a later run with other services never stands in. The rows are built with `dependencyEvidenceOf`, the same
// function the evidence pack uses, so their labels and the fixed "not real AWS" words are the pack's.
//
// What it leaves out, on purpose: a fake (its label needs the fixture store's facts, which only the pack's build reads) and a run with no readable usage record (a service that is not shown as started was not seen to start).
// Never throws: any fault is "nothing kept", and the pull request reads as it did before.
import { TEST_SERVICES_USAGE_ARTIFACT, TestEnvTaskPlanSchema, TestServicesUsageRecordSchema, queryAll, type DocumentKey, type DocumentStore, type EvidenceDependency, type EvidenceNotTested, type TaskDependencyPlan, type TestServicesUsageRecord, type WorkflowSnapshot } from "@agentx/contracts";
import { operationKey } from "../task-flow/keys.js";
import type { ArtifactReader } from "../task-flow/deps.js";
import { dependencyEvidenceOf, type PinnedDependency } from "./dependency-evidence.js";
import { keptTestProofEntryOf } from "./kept-test-proof.js";
import type { ProofContext } from "./proof-section.js";

const ARTIFACT_PREFIX = "ARTIFACT#";
const USAGE_READ_BYTES = 256 * 1024;

/** What the proof context keeps of a run's test services: the broker's pins (the test review is told which services Rovara provides) and the evidence rows built from them and the worker's record (`Tested against`). */
export interface KeptTestServices {
  pinned: readonly PinnedDependency[];
  /** Absent when the worker's record could not be read: the rows are then not built (a service not seen to start is not shown as one that ran). */
  dependencies?: readonly EvidenceDependency[] | undefined;
  notTested?: readonly EvidenceNotTested[] | undefined;
}

/** A plan's dependency as the broker pins it for the evidence rows. A fake is left out (see the header): its label needs facts from the fixture store. */
function pinnedOf(plan: TaskDependencyPlan): PinnedDependency | undefined {
  if (plan.backing === "fake") return undefined;
  return {
    id: plan.id, name: plan.name, backing: plan.backing === "emulated" ? "emulated" : "local",
    ...(plan.backing === "company" ? { substituteImage: true as const } : {}),
    ...(plan.backing === "emulated" && plan.aws !== undefined ? { awsServices: [...plan.aws.services] } : {}),
  };
}

/** The dependencies the operation's dispatched plan pinned (the broker's own record of what it sent the worker), or none. */
export function pinnedDependenciesOf(dispatchPayload: unknown): PinnedDependency[] {
  const record = typeof dispatchPayload === "object" && dispatchPayload !== null ? (dispatchPayload as Record<string, unknown>) : undefined;
  const plan = TestEnvTaskPlanSchema.safeParse(record?.["testEnvironment"]);
  if (!plan.success) return [];
  return (plan.data.dependencies ?? []).flatMap((dependency) => pinnedOf(dependency) ?? []);
}

/** The AWS services Rovara local AWS provides in this run (the keys of the plan's emulated entries), in the plan's order, once each. */
export function providedAwsServicesOf(testServices: Pick<KeptTestServices, "pinned"> | undefined): string[] {
  return [...new Set((testServices?.pinned ?? []).flatMap((dependency) => (dependency.backing === "emulated" ? dependency.awsServices ?? [] : [])))];
}

async function usageOf(deps: { store: Pick<DocumentStore, "query">; artifacts: ArtifactReader }, workspace: DocumentKey, operationId: string): Promise<TestServicesUsageRecord | undefined> {
  const rows = await queryAll(deps.store, { pk: workspace.pk, sk: { op: "beginsWith", prefix: `${ARTIFACT_PREFIX}${operationId}#${TEST_SERVICES_USAGE_ARTIFACT}` } });
  const row = rows.find((entry) => entry["sk"] === `${ARTIFACT_PREFIX}${operationId}#${TEST_SERVICES_USAGE_ARTIFACT}`);
  const objectKey = row?.["objectKey"];
  if (typeof objectKey !== "string") return undefined;
  const bytes = await deps.artifacts.get(objectKey, USAGE_READ_BYTES);
  if (bytes === undefined) return undefined;
  const parsed = TestServicesUsageRecordSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
  return parsed.success ? parsed.data : undefined;
}

/** The test services of the run that checked the workflow's current code, or undefined (none planned, no proof kept for this code, or a fault). */
export async function keptTestServicesOf(
  deps: { store: Pick<DocumentStore, "query" | "get">; artifacts?: ArtifactReader | undefined; companyId: string },
  location: { workspace: DocumentKey; workspaceId: string },
  workflow: Pick<WorkflowSnapshot, "candidate">,
): Promise<KeptTestServices | undefined> {
  const digest = workflow.candidate?.digest;
  if (digest === undefined || deps.artifacts === undefined) return undefined;
  try {
    const kept = await keptTestProofEntryOf({ store: deps.store, artifacts: deps.artifacts }, location.workspace, location.workspaceId, digest);
    if (kept === undefined) return undefined;
    const operation = await deps.store.get(operationKey(deps.companyId, location.workspaceId, kept.operationId));
    const dispatch = operation?.["dispatch"];
    const pinned = pinnedDependenciesOf(typeof dispatch === "object" && dispatch !== null ? (dispatch as Record<string, unknown>)["payload"] : undefined);
    if (pinned.length === 0) return undefined;
    const usage = await usageOf({ store: deps.store, artifacts: deps.artifacts }, location.workspace, kept.operationId).catch(() => undefined);
    if (usage === undefined) return { pinned };
    const evidence = dependencyEvidenceOf(pinned, usage);
    return { pinned, dependencies: evidence.dependencies, notTested: evidence.notTested };
  } catch {
    return undefined;
  }
}

/** The proof context with the test services of the run that checked this code (`ProofContext.testServices`). A context that has them, or no current code, is unchanged. Never throws. */
export async function withKeptTestServices(
  deps: { store: Pick<DocumentStore, "query" | "get">; artifacts?: ArtifactReader | undefined; companyId: string },
  location: { workspace: DocumentKey; workspaceId: string },
  workflow: Pick<WorkflowSnapshot, "candidate">,
  proof: ProofContext | undefined,
): Promise<ProofContext | undefined> {
  if (proof === undefined || proof.testServices !== undefined) return proof;
  const kept = await keptTestServicesOf(deps, location, workflow);
  return kept === undefined ? proof : { ...proof, testServices: kept };
}
