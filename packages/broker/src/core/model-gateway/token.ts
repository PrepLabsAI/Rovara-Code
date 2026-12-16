import { agentXError, type Payer, type WorkOrigin, type RunPrice, type TaskTokenClaims, type GatewayModelIdentity } from "@agentx/contracts";
import type { TokenSigner } from "../../developer/tokens.js";
import type { TaskTokenRecords } from "./records.js";
import type { TaskTokenDeadline } from "./deadline.js";
import { invalidModelAccess } from "./cx-a/access-error.js";
import { taskRunPrice, type RunPriceMiss } from "./cx-a/run-price.js";
import { signTaskToken } from "./cx-a/sign-token.js";
import type { ModelKeyIssueRecorder } from "./key-issues.js";

export type TaskTokenSigner = TokenSigner;
export interface TaskTokenOperation { workspaceId: string; operationId: string; fence: number; reviewerSlot?: string }
export interface TaskTokenDescription { companyId: string; project: string; person?: string; payer: Payer; taskId: string; step: string; origin?: WorkOrigin; models: string[]; identity?: GatewayModelIdentity; reviewer?: TaskTokenClaims["reviewer"]; /** The task's own limit in whole micro-dollars (its plan's stored limit), signed into the token so the gateway's task row enforces it. Absent before the plan has one. */ taskLimitMicros?: number; /** Server-side first issuance, never request input. */ reviewerGrant?: TaskTokenClaims }
export interface TaskTokenDescriber {
  /** The route passes its checked records so the default describer reads each record only once per request. */
  describe(operation: TaskTokenOperation, records?: TaskTokenRecords): Promise<TaskTokenDescription | undefined>;
  /** Only a hosted root installs this. Generic slot requests remain refused. */
  describeReviewer?(operation: TaskTokenOperation, records: TaskTokenRecords, slot: string): Promise<TaskTokenDescription | undefined>;
  reviewerMinted?(operation: TaskTokenOperation, description: TaskTokenDescription, token: string, expiresAt: number): Promise<void>;
}
/**
 * SOURCE-PIN: the AI sources the company's "Use AI from" choice allows, signed into the token as `srcs` so the gateway never serves a call from another source. Undefined: the legacy behaviour (no saved setup, or "everything"; nothing is signed).
 * A throw is a refused token (a pin that cannot be read is never read as "no pin"). A pinned company's reader also throws where the live gateway is not confirmed to carry the claim (`gateway-capabilities.ts`, `gateway-source-pin.ts`): an older
 * gateway refuses a token with a claim it does not know, and a pinned call is never sent without it (rollout order: the gateway first, then Code).
 */
export type SourcePinReader = (companyId: string) => Promise<readonly string[] | undefined>;
export interface TaskTokenDeps {
  signer: TaskTokenSigner; issuer: string; describer: TaskTokenDescriber; now?: () => number; runPrice?: ((model: string) => Promise<RunPrice | RunPriceMiss | undefined>) | undefined; sourcePin?: SourcePinReader | undefined;
  /** RUN-KEY-RECORD: flips the run's key record (written "no key yet" when the run was created) to "issued", before the key is signed (`key-issues.ts`). A throw refuses the key. Absent: nothing is recorded (an install whose runs are never settled at $0 for want of a key). */
  recordKeyIssued?: ModelKeyIssueRecorder | undefined;
}
export { MODEL_ACCESS_INVALID, invalidModelAccess } from "./cx-a/access-error.js";

export async function mintTaskToken(deps: TaskTokenDeps, operation: TaskTokenOperation, records?: TaskTokenRecords, deadline?: TaskTokenDeadline): Promise<{ token: string; expiresAt: number; companyId: string; models: string[]; runPrice?: RunPrice }> {
  deadline?.check();
  const description = operation.reviewerSlot === undefined ? await deps.describer.describe(operation, records)
    : records === undefined ? undefined : await deps.describer.describeReviewer?.(operation, records, operation.reviewerSlot);
  deadline?.check();
  if (description === undefined) throw operation.reviewerSlot === undefined ? agentXError("CALLBACK_FORBIDDEN", "this operation has no model access") : invalidModelAccess();
  if ((operation.reviewerSlot === undefined) !== (description.reviewer === undefined) || (description.reviewer !== undefined && (description.reviewer.slot !== operation.reviewerSlot || deps.describer.reviewerMinted === undefined))) throw invalidModelAccess();
  // A description never changes the tenant, task or project the route checked.
  if (records !== undefined && (description.companyId !== records.operation.companyId || description.project !== records.workspace.projectName || description.taskId !== records.task.taskId)) throw invalidModelAccess();
  const runPrice = await taskRunPrice(deps, operation, description, deadline);
  // The pin is read for the company the description was checked to bind (above), never from the request; a read that fails refuses the token.
  const pin = await deps.sourcePin?.(description.companyId);
  deadline?.check();
  // RUN-KEY-RECORD: the flip goes first, so a key never exists while its run reads "no key" (a flip left by a key that was then not signed only keeps the run's conservative settlement).
  await deps.recordKeyIssued?.({ companyId: description.companyId, taskId: description.taskId, operationId: operation.operationId });
  deadline?.check();
  return signTaskToken(deps, operation, description, runPrice, deadline, pin);
}
