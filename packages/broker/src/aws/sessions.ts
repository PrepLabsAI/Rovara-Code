import { isPublicCompany, PUBLIC_PAUSED } from "../core/public-compute.js";
import { checkPublicMachine, publicGenerationItems, type PublicMachine } from "./public-machines.js";
import { readWorkspaceMeta } from "./worker-machines/workspace-company.js";
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
  type UpdateCommandInput,
} from "@aws-sdk/lib-dynamodb";
import {
  Ec2RuntimeBindingSchema,
  redactBlockReason,
  ProjectSetupSessionSchema,
  WORKSPACE_SESSION_STATE_INDEX,
  WorkspaceSessionSchema,
  agentXError,
  canonicalJson,
  sessionDeletionName,
  sessionProvisioningName,
  workspaceSessionKey,
  projectSetupSessionKey,
  type Ec2RuntimeBinding,
  type WorkspaceSession,
  type WorkspaceSessionState,
  type ProjectSetupSession,
  type MachineFallback,
  type MachineLaunch,
  type MachineShortage,
  machineShortageOf,
} from "@agentx/contracts";
import { createHash } from "node:crypto";
import { emitMachineShortage } from "./capacity-metrics.js";
import type { DurableOutboxRecord } from "./lambda.js";
import { failOutboxOperation } from "./outbox-failure.js";
import type { MachinePick } from "./worker-machines/machine-size-pick.js";

/** What the provisioner state machine starts from. Deterministic for one generation, so a retried start is idempotent. */
export interface ProvisioningInput {
  workspaceId: string;
  generation: number;
  availabilityZone: string;
  subnetId: string;
  launchTemplateId: string;
  /** Absent on the generation that creates the volume. */
  volumeId: string | null;
  volumeSizeGiB: number;
  volumeType: Ec2RuntimeBinding["volumeType"];
  /** MEASURE: the machine size picked for this launch (the size picker's answer). */
  machine?: MachineLaunch;
}

export interface DeletionInput {
  workspaceId: string;
  instanceId: string | null;
  volumeId: string | null;
}

export type EnsureSessionResult =
  /** `machineFallback`: this generation runs on the default size instead of the project's choice, for that fixed reason (the task is told). */
  | { ready: true; generation: number; privateIp: string; /** The READY row's instance: the dispatcher asks EC2 about it before any POST (machine-check.ts). */ instanceId?: string | undefined; /** The subnet it was placed in (the check holds the instance to it). */ subnetId?: string | undefined; /** The type it launched as (the fallback note names its size). */ instanceType?: string | undefined; machineFallback?: MachineFallback }
  /** `shortage`: the last generation failed because EC2 had no machine to give (quota or capacity) a moment ago, so no new generation was started; the caller keeps its work in line and asks again later. */
  | { ready: false; generation: number; state: WorkspaceSessionState; shortage?: MachineShortage };

export interface SessionExecutions {
  provisionerArn: string;
  deleterArn: string;
  /** StepFunctions StartExecution; returns the execution ARN. */
  start: (input: { stateMachineArn: string; name: string; input: string }) => Promise<string>;
}

export interface SessionManagerDependencies {
  documentClient: Pick<DynamoDBDocumentClient, "send">;
  tableName: string;
  /**
   * Needed by ensureSession and deleteSession. The state machines' own step Lambda has none: it
   * only records their progress, and the state machines refer to it, not the other way round.
   */
  executions?: SessionExecutions;
  now?: () => Date;
  /** Picks the first availability zone of a workspace; random by default. */
  chooseSubnet?: (subnets: Ec2RuntimeBinding["subnets"]) => Ec2RuntimeBinding["subnets"][number];
  /** MEASURE: the size the workspace's next worker launches as (machine-size-pick.ts), asked once per provisioning. Always present; a fault in it gives the default size. */
  pickMachine: (workspaceId: string) => Promise<MachinePick>;
  /** The PublicRuns switch (publicRunsOn of the function's environment). Absent is off: a public generation or lease check is then refused. */
  publicRuns?: boolean;
}

const MAX_ATTEMPTS = 5;
const SESSION_ENTITY = "SESSION";
/** After a generation failed for want of a machine (EC2's quota or capacity), no new generation starts for this long: each one would only call RunInstances again and be refused again. */
export const SHORTAGE_HOLD_MS = 120_000;

/**
 * Owns every SESSION state transition of an ec2-ebs workspace (design in #76). Each write is
 * conditional on the state and generation it was read in, so concurrent callers (the dispatcher,
 * the provisioner, the idle reaper, the reconciler) can only ever apply one transition.
 */
export class SessionManager {
  constructor(private readonly dependencies: SessionManagerDependencies) {}

  async get(workspaceId: string): Promise<WorkspaceSession | undefined> {
    const response = await this.dependencies.documentClient.send(new GetCommand({
      TableName: this.dependencies.tableName,
      Key: workspaceSessionKey(workspaceId),
      ConsistentRead: true,
    }));
    return response.Item === undefined ? undefined : sessionFromItem(response.Item);
  }

  private async publicOwner(workspaceId: string, admittedPublicCompany?: string, waitingOutboxId?: string): Promise<string | undefined> {
    const meta = await readWorkspaceMeta(this.dependencies.documentClient, this.dependencies.tableName, workspaceId);
    const owner = meta?.item["companyId"];
    const publicCompany = typeof owner === "string" && isPublicCompany(owner) ? owner : undefined;
    if (admittedPublicCompany !== publicCompany) throw agentXError("FORBIDDEN", PUBLIC_PAUSED);
    if (publicCompany === undefined) return undefined;
    if (waitingOutboxId !== undefined || meta?.item["id"] !== workspaceId || meta.item["orgId"] !== publicCompany ||
        typeof meta.item["activeOperationId"] !== "string" || (meta.item["publicStart"] !== "task" && meta.item["publicStart"] !== "setup")) {
      throw agentXError("FORBIDDEN", PUBLIC_PAUSED);
    }
    return publicCompany;
  }

  private async checkResumedMachine(companyId: string | undefined, workspaceId: string, session: WorkspaceSession | undefined): Promise<void> {
    if (companyId === undefined || session === undefined) return;
    if (session.workspaceId !== workspaceId) throw agentXError("FORBIDDEN", PUBLIC_PAUSED);
    if (session.state === "READY" || session.state === "PROVISIONING") {
      await this.assertPublicLease({ companyId, workspaceId: session.workspaceId, generation: session.generation });
    }
  }

  async assertPublicLease(machine: PublicMachine): Promise<void> {
    await checkPublicMachine(this.dependencies, machine, Date.parse(this.now()), this.dependencies.publicRuns === true);
  }

  /**
   * Returns the worker's address when the session is READY. Otherwise starts provisioning when
   * nothing is starting it yet, parks `waitingOutboxId` (when given) until markReady or markFailed,
   * and returns NOT_READY: the caller acknowledges its message without using a retry.
   */
  async ensureSession(input: { workspaceId: string; binding: Ec2RuntimeBinding; waitingOutboxId?: string; admittedPublicCompany?: string }): Promise<EnsureSessionResult> {
    const { workspaceId, binding, waitingOutboxId } = input;
    const publicCompany = await this.publicOwner(workspaceId, input.admittedPublicCompany, waitingOutboxId);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const session = await this.get(workspaceId);
      const state = session?.state ?? "NONE";
      await this.checkResumedMachine(publicCompany, workspaceId, session);
      refuseClosedSession(session);
      switch (state) {
        case "READY": {
          const ready = session!;
          if (!(await this.conditional(this.update(workspaceId, {
            set: { lastActivityAt: this.now() },
            when: { state: "READY", generation: ready.generation },
          })))) continue;
          return readyAnswer(ready);
        }
        case "DELETED":
        case "NONE":
        case "STOPPED":
        case "FAILED": {
          // A start that EC2 just refused for want of a machine is not started again at once; a parked record (the legacy dispatcher's) still starts the next generation, which fails its operation as before.
          const shortage = waitingOutboxId === undefined ? this.shortageHolding(session) : undefined;
          if (shortage !== undefined) return { ready: false, generation: session!.generation, state: "FAILED", shortage };
          const started = await this.startNextGeneration({ workspaceId, binding, waitingOutboxId }, session, publicCompany);
          if (started === undefined) continue;
          return started;
        }
        case "PROVISIONING":
        case "STOPPING": {
          const current = session!;
          if (waitingOutboxId !== undefined) {
            // Nothing changes on the session unless the record is parked.
            const parked = await this.writeWithOutbox((park) => (park ? { Update: this.update(workspaceId, {
              addWaiting: waitingOutboxId,
              when: { state, generation: current.generation },
            }) } : undefined), waitingOutboxId);
            if (!parked) continue;
          }
          // A provisioning whose start failed before its execution was recorded is started again;
          // the execution name makes that idempotent.
          if (state === "PROVISIONING" && current.executionArn === undefined) await this.startProvisioning(current, binding);
          return { ready: false, generation: current.generation, state };
        }
        case "DELETING":
          throw deletingRefusal(session!);
        default:
          return unhandledState(state);
      }
    }
    throw agentXError("RUNTIME_UNAVAILABLE", "workspace session kept changing; retry the request");
  }

  /** Records the volume the provisioner created; the volume's zone was fixed when provisioning began. */
  async markVolume(workspaceId: string, generation: number, volumeId: string): Promise<void> {
    await this.dependencies.documentClient.send(new UpdateCommand({
      ...this.update(workspaceId, { set: { volumeId }, when: { state: "PROVISIONING", generation } }),
      ConditionExpression: "#state = :whenState AND #generation = :whenGeneration AND (attribute_not_exists(volumeId) OR volumeId = :volumeId)",
    }));
  }

  /**
   * Records the launched instance. DEC 254zb: `launched.instanceType` is the type it launched as (kept, like `launchedAt`, for the machine time it used), and
   * `launched.machineFallback` the fixed reason when the chosen size fell back to the default. An earlier generation's reason is cleared when provisioning starts.
   */
  async markInstance(workspaceId: string, generation: number, instanceId: string, privateIp: string, launched: { instanceType?: string; machineFallback?: "size-unavailable" } = {}): Promise<void> {
    await this.dependencies.documentClient.send(new UpdateCommand(this.update(workspaceId, {
      set: { instanceId, privateIp, launchedAt: this.now(), ...(launched.instanceType === undefined ? {} : { instanceType: launched.instanceType }), ...(launched.machineFallback === undefined ? {} : { machineFallback: launched.machineFallback }) },
      when: { state: "PROVISIONING", generation },
    })));
  }

  /** PROVISIONING → READY once the worker answered its health probe, then re-sends the parked work. */
  async markReady(workspaceId: string, generation: number): Promise<{ requeued: string[] }> {
    const now = this.now();
    const moved = await this.conditional(this.update(workspaceId, {
      set: { state: "READY", readyAt: now, lastActivityAt: now },
      setOnce: { firstReadyAt: now },
      when: { state: "PROVISIONING", generation },
      require: ["instanceId", "privateIp", "volumeId"],
    }));
    const session = await this.get(workspaceId);
    if (!moved && !(session?.state === "READY" && session.generation === generation)) {
      throw agentXError("STALE_FENCE", `session ${workspaceId} generation ${generation} is no longer provisioning`);
    }
    return this.requeueParked(workspaceId, session);
  }

  /** Sends a READY session's parked outbox records back to PENDING; the publisher re-queues them. */
  async requeueParked(workspaceId: string, current?: WorkspaceSession): Promise<{ requeued: string[] }> {
    const session = current ?? await this.get(workspaceId);
    const requeued: string[] = [];
    for (const outboxId of session?.waitingOutboxIds ?? []) {
      // PENDING again: the outbox publisher re-queues a record on its MODIFY event.
      const sent = await this.conditional({ transaction: [
        { Update: {
          TableName: this.dependencies.tableName,
          Key: outboxKey(outboxId),
          UpdateExpression: "SET #status = :pending",
          ConditionExpression: "#status = :waiting",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":pending": "PENDING", ":waiting": "WAITING_FOR_SESSION" },
        } },
        { Update: this.unpark(workspaceId, outboxId) },
      ] });
      if (sent) requeued.push(outboxId);
      else await this.dependencies.documentClient.send(new UpdateCommand(this.unpark(workspaceId, outboxId)));
    }
    return { requeued };
  }

  /**
   * PROVISIONING → FAILED after the provisioner terminated any instance it launched. The volume is
   * kept. Parked work fails with its operation, so a broken start never loops through new
   * generations; the next request starts a fresh one.
   */
  async markFailed(workspaceId: string, generation: number, error: string): Promise<{ failed: string[] }> {
    // Quota or capacity: EC2 had no machine to give. Recorded so the next start waits instead of calling RunInstances again (`shortageHolding`).
    const shortage = machineShortageOf(error);
    emitMachineShortage(shortage);
    const moved = await this.conditional(this.update(workspaceId, {
      set: { state: "FAILED", failedAt: this.now(), ...(shortage === undefined ? {} : { failureKind: shortage }) },
      remove: ["instanceId", "privateIp"],
      when: { state: "PROVISIONING", generation },
    }));
    const session = await this.get(workspaceId);
    if (!moved && !(session?.state === "FAILED" && session.generation === generation)) {
      throw agentXError("STALE_FENCE", `session ${workspaceId} generation ${generation} is no longer provisioning`);
    }
    // The provisioner's own error text (a boot failure can quote command output): redacted when it is written, before it is cut, because the operation error is shown to everyone who can open the task.
    const message = redactBlockReason(`RUNTIME_UNAVAILABLE: workspace compute failed to start: ${error}`, 16_384);
    const failed: string[] = [];
    for (const outboxId of session?.waitingOutboxIds ?? []) {
      const response = await this.dependencies.documentClient.send(new GetCommand({ TableName: this.dependencies.tableName, Key: outboxKey(outboxId) }));
      const record = response.Item as DurableOutboxRecord | undefined;
      if (record?.status === "WAITING_FOR_SESSION") {
        try {
          await failOutboxOperation(this.dependencies.documentClient, this.dependencies.tableName, record, message, { status: "WAITING_FOR_SESSION" });
          failed.push(outboxId);
        } catch (failure) {
          if (!isConditionalFailure(failure)) throw failure;
        }
      }
      await this.dependencies.documentClient.send(new UpdateCommand(this.unpark(workspaceId, outboxId)));
    }
    return { failed };
  }

  /**
   * Starts deleting the workspace's instance and volume when it closes. A session that never
   * provisioned has nothing to delete. Refuses while compute is starting. A STOPPING session (a person's Stop,
   * or the reaper's) moves straight to DELETING: the deleter ends the instance itself and waits for the volume
   * to detach before it deletes it, so a Close inside the stop's window still removes the volume (it would
   * otherwise be marked STOPPED by the reaper and kept for ever, after the task closed).
   */
  async deleteSession(workspaceId: string): Promise<{ state: "DELETING" | "DELETED" }> {
    return this.removeCompute(workspaceId, false);
  }

  /**
   * Releases the workspace's instance and volume while the workspace STAYS OPEN (a task parked on a person, all its work published): the same deletion as a Close, with the session marked `resumable`, so the next
   * `ensureSession` provisions a new instance with a new, empty volume. A session already released for good (a Close) is left as it is: it is never made resumable. Idempotent.
   */
  async releaseForResume(workspaceId: string): Promise<{ state: "DELETING" | "DELETED" }> {
    return this.removeCompute(workspaceId, true);
  }

  private async removeCompute(workspaceId: string, resumable: boolean): Promise<{ state: "DELETING" | "DELETED" }> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const session = await this.get(workspaceId);
      if (session === undefined) return { state: "DELETED" };
      const settled = await this.removeFrom(workspaceId, session, resumable);
      if (settled !== undefined) return settled;
    }
    throw agentXError("RUNTIME_UNAVAILABLE", "workspace session kept changing; retry the close");
  }

  /** One pass of `removeCompute` over the session as read: the answer, or undefined when the session changed under the write and must be read again. */
  private async removeFrom(workspaceId: string, session: WorkspaceSession, resumable: boolean): Promise<{ state: "DELETING" | "DELETED" } | undefined> {
    switch (session.state) {
      case "DELETED":
        return (await this.closeMakesFinal(workspaceId, session, resumable)) ? { state: "DELETED" } : undefined;
      case "NONE":
        return this.removeNeverProvisioned(workspaceId, session, resumable);
      case "READY":
      case "STOPPING":
      case "STOPPED":
      case "FAILED":
        return this.startRemoval(workspaceId, session, resumable);
      case "DELETING": {
        if (!(await this.closeMakesFinal(workspaceId, session, resumable))) return undefined;
        if (session.executionArn === undefined) await this.startDeletion(session);
        return { state: "DELETING" };
      }
      case "PROVISIONING":
        throw agentXError("WORKSPACE_BUSY", "workspace compute is starting; retry the close");
      default:
        return unhandledState(session.state);
    }
  }

  /** A Close (not a release) of a session released for an open workspace makes the deletion final: the session is no longer resumable. False when the session changed under the write. */
  private async closeMakesFinal(workspaceId: string, session: WorkspaceSession, resumable: boolean): Promise<boolean> {
    if (resumable || session.resumable !== true) return true;
    return this.conditional(this.update(workspaceId, { remove: ["resumable"], when: { state: session.state, generation: session.generation } }));
  }

  /** Nothing was ever provisioned: a release has nothing to remove (the session stays as it is for the next start to provision); a Close records DELETED. */
  private async removeNeverProvisioned(workspaceId: string, session: WorkspaceSession, resumable: boolean): Promise<{ state: "DELETED" } | undefined> {
    if (resumable) return { state: "DELETED" };
    return (await this.conditional(this.update(workspaceId, { set: { state: "DELETED" }, when: { state: "NONE", generation: session.generation } }))) ? { state: "DELETED" } : undefined;
  }

  private async startRemoval(workspaceId: string, session: WorkspaceSession, resumable: boolean): Promise<{ state: "DELETING" } | undefined> {
    const marks = resumable ? { resumable: true as const } : {};
    const claimed = await this.conditional(this.update(workspaceId, {
      set: { state: "DELETING", ...marks },
      remove: ["executionArn"],
      when: { state: session.state, generation: session.generation },
    }));
    if (!claimed) return undefined;
    await this.startDeletion({ ...session, state: "DELETING", ...marks });
    return { state: "DELETING" };
  }

  /**
   * READY -> STOPPING for a person's (or the flow's) Stop of a running step: the instance is ended by the reaper's STOPPING pass and the volume is KEPT (a Close deletes it, nothing
   * else does). Unlike `claimStop` it does not wait for the workspace to be idle: the caller holds the operation it is cancelling. So the write is fenced in the same transaction on
   * the workspace's active operation: it must still be the operation read a moment ago, so a step dispatched in the gap is never ended by a Stop meant for the one before it.
   * Returns whether this call made the claim. A no-op (false), never a throw, for a session that is already STOPPING, STOPPED, FAILED, DELETING, NONE, DELETED or absent, and for
   * a workspace with no running operation (the idle rule takes that instance). A PROVISIONING session throws WORKSPACE_BUSY: its instance is not up yet.
   * (A session in the middle of a retention hold is never claimed here once the retention lane lands: it must add its lifecycle guard to this method and to the STOPPING arm of deleteSession.)
   */
  async requestStop(workspaceId: string): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const target = await this.stopTarget(workspaceId);
      if (target === undefined) return false;
      const claim = this.update(workspaceId, { set: { state: "STOPPING" }, when: { state: "READY", generation: target.generation } });
      try {
        await this.dependencies.documentClient.send(new TransactWriteCommand({ TransactItems: [
          { Update: claim },
          { ConditionCheck: {
            TableName: this.dependencies.tableName,
            Key: target.workspaceKey,
            ConditionExpression: "activeOperationId = :seenOperation",
            ExpressionAttributeValues: { ":seenOperation": target.operationId },
          } },
        ] }));
        return true;
      } catch (error) {
        if (!isConditionalFailure(error)) throw error;
        // The operation moved on (a result cleared it, or the next step took the workspace): not this Stop's to carry out. Anything else (the session changed, a transaction conflict): read again.
        if (cancelledBy(error, 1)) return false;
      }
    }
    throw agentXError("RUNTIME_UNAVAILABLE", "workspace session kept changing; retry the stop");
  }

  /** The READY session a Stop may claim and the operation the workspace runs now; undefined when there is nothing to stop (see `requestStop`). Throws WORKSPACE_BUSY while PROVISIONING. */
  private async stopTarget(workspaceId: string): Promise<{ generation: number; operationId: string; workspaceKey: { pk: string; sk: string } } | undefined> {
    const session = await this.get(workspaceId);
    if (session?.state === "PROVISIONING") throw agentXError("WORKSPACE_BUSY", "workspace compute is starting; stop it once it is ready");
    if (session?.state !== "READY") return undefined;
    const workspace = await readWorkspaceMeta(this.dependencies.documentClient, this.dependencies.tableName, workspaceId);
    const operationId = workspace?.item.activeOperationId;
    if (workspace === undefined || typeof operationId !== "string" || operationId === "") return undefined;
    return { generation: session.generation, operationId, workspaceKey: workspace.key };
  }

  /** Every session in `state`, from the sparse state index. */
  async listByState(state: WorkspaceSessionState): Promise<WorkspaceSession[]> {
    const sessions: WorkspaceSession[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dependencies.documentClient.send(new QueryCommand({
        TableName: this.dependencies.tableName,
        IndexName: WORKSPACE_SESSION_STATE_INDEX.name,
        KeyConditionExpression: "#index = :state",
        ExpressionAttributeNames: { "#index": WORKSPACE_SESSION_STATE_INDEX.partitionKey },
        ExpressionAttributeValues: { ":state": state },
        ...(exclusiveStartKey === undefined ? {} : { ExclusiveStartKey: exclusiveStartKey }),
      }));
      sessions.push(...(page.Items ?? []).map(sessionFromItem));
      exclusiveStartKey = page.LastEvaluatedKey;
    } while (exclusiveStartKey !== undefined);
    return sessions;
  }

  /**
   * READY → STOPPING for the idle reaper. Holds only if nothing touched the session since `seen`
   * was read (a dispatch touches lastActivityAt) and the workspace has no active operation, both
   * checked in one transaction, so a dispatch racing the reap always wins.
   */
  async claimStop(seen: WorkspaceSession): Promise<boolean> {
    const workspace = await readWorkspaceMeta(this.dependencies.documentClient, this.dependencies.tableName, seen.workspaceId);
    const claim = this.update(seen.workspaceId, { set: { state: "STOPPING" }, when: { state: "READY", generation: seen.generation } });
    return this.conditional({ transaction: [
      { Update: {
        ...claim,
        ConditionExpression: `${claim.ConditionExpression} AND lastActivityAt = :seenActivity`,
        ExpressionAttributeValues: { ...claim.ExpressionAttributeValues, ":seenActivity": seen.lastActivityAt },
      } },
      { ConditionCheck: {
        TableName: this.dependencies.tableName,
        Key: workspace?.key ?? { pk: `WORKSPACE#${seen.workspaceId}`, sk: "META" },
        // Terminal transitions remove activeOperationId; some records store it as null instead.
        ConditionExpression: "attribute_not_exists(activeOperationId) OR attribute_type(activeOperationId, :null)",
        ExpressionAttributeValues: { ":null": "NULL" },
      } },
    ] });
  }

  /**
   * READY → STOPPED when the reconciler finds the READY session's instance gone. Holds only for the
   * instance it saw, so a session that moved on (a new generation, a claim) is left alone.
   */
  async markLost(seen: Pick<WorkspaceSession, "workspaceId" | "generation" | "instanceId">): Promise<boolean> {
    const lost = this.update(seen.workspaceId, {
      set: { state: "STOPPED" },
      remove: ["instanceId", "privateIp", "pingFailures"],
      when: { state: "READY", generation: seen.generation },
    });
    return this.conditional({
      ...lost,
      ConditionExpression: `${lost.ConditionExpression} AND instanceId = :seenInstance`,
      ExpressionAttributeValues: { ...lost.ExpressionAttributeValues, ":seenInstance": seen.instanceId },
    });
  }

  /**
   * The READY session that holds `instanceId`, or undefined (the instance never had a session here, or its session moved on: STOPPING after a stop, a new generation). Read from the sparse
   * state index, as the reconciler reads it every run; the instance state-change handler (instance-state-change.ts) uses it to find the row of an instance that just ended.
   * COST: there is no key on the instance id, so each call reads the whole READY index (read capacity for every READY session, once per state-change event, three events per instance in the
   * account and region); the filter only keeps the transfer and parsing to the one match. Fine while READY sessions number in the tens or low hundreds; a GSI on instanceId (a table change) is the
   * keyed lookup if that grows.
   */
  async findReadyByInstance(instanceId: string): Promise<WorkspaceSession | undefined> {
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dependencies.documentClient.send(new QueryCommand({
        TableName: this.dependencies.tableName,
        IndexName: WORKSPACE_SESSION_STATE_INDEX.name,
        KeyConditionExpression: "#index = :state",
        FilterExpression: "instanceId = :instance",
        ExpressionAttributeNames: { "#index": WORKSPACE_SESSION_STATE_INDEX.partitionKey },
        ExpressionAttributeValues: { ":state": "READY", ":instance": instanceId },
        ...(exclusiveStartKey === undefined ? {} : { ExclusiveStartKey: exclusiveStartKey }),
      }));
      const found = (page.Items ?? []).map(sessionFromItem).find((session) => session.instanceId === instanceId);
      if (found !== undefined) return found;
      exclusiveStartKey = page.LastEvaluatedKey;
    } while (exclusiveStartKey !== undefined);
    return undefined;
  }

  /** Counts one more failed health probe of a READY session; returns the new count, or 0 if it moved on. */
  async recordPingFailure(seen: WorkspaceSession): Promise<number> {
    const counted = await this.conditional(this.update(seen.workspaceId, {
      addPingFailure: true,
      when: { state: "READY", generation: seen.generation },
    }));
    return counted ? (await this.get(seen.workspaceId))?.pingFailures ?? 0 : 0;
  }

  async clearPingFailures(seen: WorkspaceSession): Promise<void> {
    await this.conditional(this.update(seen.workspaceId, { remove: ["pingFailures"], when: { state: "READY", generation: seen.generation } }));
  }

  /** STOPPING → STOPPED once the instance is gone and the volume detached. Returns the session after. */
  async markStopped(workspaceId: string, generation: number): Promise<WorkspaceSession> {
    const moved = await this.conditional(this.update(workspaceId, {
      set: { state: "STOPPED" },
      remove: ["instanceId", "privateIp"],
      when: { state: "STOPPING", generation },
    }));
    const session = await this.get(workspaceId);
    if (!moved && !(session?.state === "STOPPED" && session.generation === generation)) {
      throw agentXError("STALE_FENCE", `session ${workspaceId} generation ${generation} is no longer stopping`);
    }
    return session!;
  }

  /** DELETING → DELETED once the instance is gone and the volume is deleted. */
  async markDeleted(workspaceId: string): Promise<void> {
    const moved = await this.conditional({ update: {
      TableName: this.dependencies.tableName,
      Key: workspaceSessionKey(workspaceId),
      UpdateExpression: "SET #state = :deleted REMOVE instanceId, privateIp, waitingOutboxIds, #index",
      ConditionExpression: "#state = :deleting",
      ExpressionAttributeNames: { "#state": "state", "#index": WORKSPACE_SESSION_STATE_INDEX.partitionKey },
      ExpressionAttributeValues: { ":deleted": "DELETED", ":deleting": "DELETING" },
    } });
    if (!moved && (await this.get(workspaceId))?.state !== "DELETED") {
      throw agentXError("STALE_FENCE", `session ${workspaceId} is not being deleted`);
    }
  }

  /** Starts the next generation of a session that is not running (none, stopped, failed, or released): its write, parking the waiting record with it, then the provisioner. Undefined when the session changed under the write and must be read again. */
  private async startNextGeneration(input: { workspaceId: string; binding: Ec2RuntimeBinding; waitingOutboxId: string | undefined }, session: WorkspaceSession | undefined, publicCompany?: string): Promise<EnsureSessionResult | undefined> {
    const { workspaceId, binding, waitingOutboxId } = input;
    const placement = placementFor(session, binding, this.dependencies.chooseSubnet ?? randomSubnet);
    const generation = (session?.generation ?? 0) + 1;
    const provisioning = {
      state: "PROVISIONING" as const,
      generation,
      availabilityZone: placement.availabilityZone,
      subnetId: placement.subnetId,
    };
    const sessionWrite = (park: boolean) => session === undefined
      ? { Put: {
          TableName: this.dependencies.tableName,
          Item: {
            ...workspaceSessionKey(workspaceId),
            entityType: SESSION_ENTITY,
            workspaceId,
            ...provisioning,
            [WORKSPACE_SESSION_STATE_INDEX.partitionKey]: provisioning.state,
            ...(park ? { waitingOutboxIds: new Set([waitingOutboxId]) } : {}),
          },
          ConditionExpression: "attribute_not_exists(pk)",
        } }
      : { Update: this.update(workspaceId, {
          set: { ...provisioning },
          // DEC 254zb: a new generation starts with no fallback reason; this one's is recorded when it is picked or launched. A shortage's mark goes with the failed generation it belongs to.
          remove: ["instanceId", "privateIp", "launchedAt", "readyAt", "executionArn", "machineFallback", "failureKind", "failedAt", ...releasedFields(session.state)],
          ...(park ? { addWaiting: waitingOutboxId! } : {}),
          when: { state: session.state, generation: session.generation },
        }) };
    if (publicCompany === undefined) {
      if (!(await this.writeWithOutbox(sessionWrite, waitingOutboxId))) return undefined;
    } else {
      const items = await publicGenerationItems(this.dependencies, { companyId: publicCompany, workspaceId, generation }, Date.parse(this.now()), this.dependencies.publicRuns === true);
      if (!await this.conditional({ transaction: [sessionWrite(false), ...items] })) return undefined;
    }
    const started = await this.get(workspaceId);
    if (started?.state === "PROVISIONING" && started.generation === generation) await this.startProvisioning(started, binding);
    return { ready: false, generation, state: "PROVISIONING" };
  }

  /** The shortage that failed this FAILED session a moment ago (within `SHORTAGE_HOLD_MS`), or undefined: any other session, any other failure, or a failure old enough to try again. */
  private shortageHolding(session: WorkspaceSession | undefined): MachineShortage | undefined {
    if (session?.state !== "FAILED" || session.failureKind === undefined || session.failedAt === undefined) return undefined;
    return Date.parse(session.failedAt) + SHORTAGE_HOLD_MS > Date.parse(this.now()) ? session.failureKind : undefined;
  }

  private async startProvisioning(session: WorkspaceSession, binding: Ec2RuntimeBinding): Promise<void> {
    const pick = await this.dependencies.pickMachine(session.workspaceId);
    const input: ProvisioningInput = {
      workspaceId: session.workspaceId,
      generation: session.generation,
      availabilityZone: session.availabilityZone!,
      subnetId: session.subnetId!,
      launchTemplateId: binding.launchTemplateId,
      volumeId: session.volumeId ?? null,
      volumeSizeGiB: binding.volumeSizeGiB,
      volumeType: binding.volumeType,
      machine: { instanceType: pick.machine.instanceType },
    };
    const executionArn = await this.start("provisioner", sessionProvisioningName(session.workspaceId, session.generation), input);
    await this.conditional(this.update(session.workspaceId, {
      set: { executionArn },
      when: { state: "PROVISIONING", generation: session.generation },
    }));
  }

  private async startDeletion(session: WorkspaceSession): Promise<void> {
    const input: DeletionInput = {
      workspaceId: session.workspaceId,
      instanceId: session.instanceId ?? null,
      volumeId: session.volumeId ?? null,
    };
    const executionArn = await this.start("deleter", sessionDeletionName(session.workspaceId, session.generation), input);
    await this.conditional(this.update(session.workspaceId, {
      set: { executionArn },
      when: { state: "DELETING", generation: session.generation },
    }));
  }

  /** An execution that already exists under this name is the one this call would have started. */
  private async start(machine: "provisioner" | "deleter", name: string, input: object): Promise<string> {
    const executions = this.dependencies.executions;
    if (executions === undefined) throw agentXError("CONFIG_INVALID", "this session manager cannot start state machines");
    const stateMachineArn = machine === "provisioner" ? executions.provisionerArn : executions.deleterArn;
    try {
      return await executions.start({ stateMachineArn, name, input: JSON.stringify(input) });
    } catch (error) {
      if (error instanceof Error && error.name === "ExecutionAlreadyExists") return executionArnFor(stateMachineArn, name);
      throw error;
    }
  }

  /**
   * Writes the session change and, when given, parks the outbox record, in one transaction.
   * `sessionWrite(park)` builds the change with or without the record in the session's parked set;
   * undefined means there is nothing to write.
   */
  private async writeWithOutbox(
    sessionWrite: (park: boolean) => Record<string, unknown> | undefined,
    waitingOutboxId: string | undefined,
  ): Promise<boolean> {
    const alone = async () => {
      const write = sessionWrite(false);
      return write === undefined ? true : this.conditional({ transaction: [write] });
    };
    if (waitingOutboxId === undefined) return alone();
    const parked = await this.conditional({ transaction: [
      sessionWrite(true)!,
      { Update: {
        TableName: this.dependencies.tableName,
        Key: outboxKey(waitingOutboxId),
        UpdateExpression: "SET #status = :waiting",
        // PENDING too: the dispatcher can receive a record before the publisher marks it QUEUED.
        ConditionExpression: "#status = :queued OR #status = :pending",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":waiting": "WAITING_FOR_SESSION", ":queued": "QUEUED", ":pending": "PENDING" },
      } },
    ] });
    if (parked) return true;
    // A record that is no longer PENDING or QUEUED is a duplicate delivery; it is not parked again.
    const outbox = await this.dependencies.documentClient.send(new GetCommand({ TableName: this.dependencies.tableName, Key: outboxKey(waitingOutboxId) }));
    const status = (outbox.Item as { status?: string } | undefined)?.status;
    if (status !== "PENDING" && status !== "QUEUED") return alone();
    return false;
  }

  private update(workspaceId: string, change: {
    set?: Partial<Record<keyof WorkspaceSession, unknown>>;
    /** Set only when the attribute is not there yet (`if_not_exists`): a value that is kept from the first time. */
    setOnce?: Partial<Record<keyof WorkspaceSession, unknown>>;
    remove?: Array<keyof WorkspaceSession>;
    addWaiting?: string;
    addPingFailure?: boolean;
    when: { state: WorkspaceSessionState; generation: number };
    require?: Array<keyof WorkspaceSession>;
  }): UpdateCommandInput & { UpdateExpression: string } {
    const names: Record<string, string> = { "#state": "state", "#generation": "generation" };
    const values: Record<string, unknown> = { ":whenState": change.when.state, ":whenGeneration": change.when.generation };
    const sets: string[] = [];
    for (const [field, value] of Object.entries(change.set ?? {})) {
      names[`#${field}`] = field;
      values[`:${field}`] = value;
      sets.push(`#${field} = :${field}`);
    }
    sets.push(...onceClauses(change.setOnce, names, values));
    // The index attribute follows the state, so the reaper and reconciler can query by it.
    if (change.set?.state !== undefined) {
      names["#index"] = WORKSPACE_SESSION_STATE_INDEX.partitionKey;
      sets.push("#index = :state");
    }
    const clauses = [
      ...(sets.length === 0 ? [] : [`SET ${sets.join(", ")}`]),
      ...(change.remove === undefined || change.remove.length === 0 ? [] : [`REMOVE ${change.remove.join(", ")}`]),
      ...(change.addWaiting === undefined && !change.addPingFailure ? [] : [
        `ADD ${[...(change.addWaiting === undefined ? [] : ["waitingOutboxIds :waiting"]), ...(change.addPingFailure ? ["pingFailures :one"] : [])].join(", ")}`,
      ]),
    ];
    if (change.addPingFailure) values[":one"] = 1;
    if (change.addWaiting !== undefined) values[":waiting"] = new Set([change.addWaiting]);
    const required = (change.require ?? []).map((field) => ` AND attribute_exists(${field})`).join("");
    return {
      TableName: this.dependencies.tableName,
      Key: workspaceSessionKey(workspaceId),
      UpdateExpression: clauses.join(" "),
      ConditionExpression: `#state = :whenState AND #generation = :whenGeneration${required}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    };
  }

  private unpark(workspaceId: string, outboxId: string): UpdateCommandInput {
    return {
      TableName: this.dependencies.tableName,
      Key: workspaceSessionKey(workspaceId),
      UpdateExpression: "DELETE waitingOutboxIds :id",
      ExpressionAttributeValues: { ":id": new Set([outboxId]) },
    };
  }

  /** The dispatcher can still record its execution after a reaper read.
   * Only a generation that still has no launch may be abandoned. */
  async abandonPublicStart(machine: PublicMachine): Promise<void> {
    const change = this.update(machine.workspaceId, {
      set: { state: "FAILED", failedAt: this.now() },
      when: { state: "PROVISIONING", generation: machine.generation },
    });
    await this.conditional({
      ...change,
      ConditionExpression: `${change.ConditionExpression} AND attribute_not_exists(executionArn) AND attribute_not_exists(instanceId)`,
    });
  }

  /** A public lease outranks activity. Keep the volume for a later retry. */
  async claimPublicCutoff(seen: WorkspaceSession): Promise<boolean> {
    return this.conditional(this.update(seen.workspaceId, { set: { state: "STOPPING" }, when: { state: "READY", generation: seen.generation } }));
  }

  /** Runs a conditional update or transaction; false when its condition did not hold. */
  private async conditional(write: UpdateCommandInput | { update: UpdateCommandInput } | { transaction: Array<Record<string, unknown>> }): Promise<boolean> {
    try {
      if ("transaction" in write) {
        await this.dependencies.documentClient.send(new TransactWriteCommand({ TransactItems: write.transaction }));
      } else if ("update" in write) {
        await this.dependencies.documentClient.send(new UpdateCommand(write.update));
      } else {
        await this.dependencies.documentClient.send(new UpdateCommand(write));
      }
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  private now(): string {
    return (this.dependencies.now?.() ?? new Date()).toISOString();
  }
}

/** Reads only an already-authorized PROJECT_SETUP session; it never creates a workspace or provisions compute. */
export class ProjectSetupSessionManager {
  constructor(private readonly dependencies: Pick<SessionManagerDependencies, "documentClient" | "tableName">) {}

  async get(setupExecutionId: string): Promise<ProjectSetupSession | undefined> {
    const key = projectSetupSessionKey(setupExecutionId);
    const response = await this.dependencies.documentClient.send(new GetCommand({
      TableName: this.dependencies.tableName,
      Key: key,
      ConsistentRead: true,
    }));
    if (response.Item === undefined) return undefined;
    if (response.Item.pk !== key.pk || response.Item.sk !== key.sk || response.Item.entityType !== "PROJECT_SETUP_SESSION") {
      throw agentXError("RUNTIME_UNAVAILABLE", "stored project setup session identity is invalid");
    }
    const { pk: _pk, sk: _sk, entityType: _entityType, ...domain } = response.Item;
    void _pk; void _sk; void _entityType;
    return ProjectSetupSessionSchema.parse(domain);
  }

  async ensureSession(input: {
    setupExecutionId: string; subjectId: string; approvalRevision: number; transportCorrelationId: string;
    binding: Ec2RuntimeBinding; waitingOutboxId: string;
  }): Promise<{ ready: true; generation: number; privateIp: string; instanceId?: string | undefined } | { ready: false; generation: number; state: string }> {
    const binding = Ec2RuntimeBindingSchema.parse(input.binding);
    const session = await this.get(input.setupExecutionId);
    if (session === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "an authorized project setup worker session is not available; no workspace session or compute was created");
    const bindingDigest = createHash("sha256").update(canonicalJson(binding)).digest("hex");
    if (session.setupExecutionId !== input.setupExecutionId || session.subjectId !== input.subjectId
      || session.approvalRevision !== input.approvalRevision || session.transportCorrelationId !== input.transportCorrelationId
      || session.bindingDigest !== bindingDigest) {
      throw agentXError("STALE_FENCE", "project setup session does not match the current approved setup execution");
    }
    if (session.state === "READY") return { ready: true, generation: session.generation, privateIp: session.privateIp!, instanceId: session.instanceId };
    if (session.state === "PROVISIONING") return { ready: false, generation: session.generation, state: session.state };
    throw agentXError("RUNTIME_UNAVAILABLE", `project setup session is ${session.state}; explicit setup retry is required`);
  }
}

/**
 * READY to STOPPED for a project setup session whose machine is gone (WDI-SETUP): the address and instance are removed, so nothing is sent to it again. Conditional on the state, the generation and the
 * instance the dispatcher's check asked EC2 about, so a session that moved on is left alone. The setup runtime is shared and its rows are not in the sparse state index, so this is reached only from
 * that check (the instance state-change handler finds workspace sessions only).
 */
export async function markProjectSetupSessionLost(
  documentClient: Pick<DynamoDBDocumentClient, "send">,
  tableName: string,
  seen: { setupExecutionId: string; generation: number; instanceId: string },
): Promise<boolean> {
  try {
    await documentClient.send(new UpdateCommand({
      TableName: tableName,
      Key: projectSetupSessionKey(seen.setupExecutionId),
      UpdateExpression: "SET #state = :stopped REMOVE privateIp, instanceId",
      ConditionExpression: "#state = :ready AND generation = :generation AND instanceId = :instance",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":stopped": "STOPPED", ":ready": "READY", ":generation": seen.generation, ":instance": seen.instanceId },
    }));
    return true;
  } catch (error) {
    if (isConditionalFailure(error)) return false;
    throw error;
  }
}

/**
 * The ec2-ebs runtime binding of a workspace's pinned project revision, or undefined when the
 * workspace does not exist or is not ec2-ebs.
 */
export async function workspaceBinding(
  documentClient: Pick<DynamoDBDocumentClient, "send">,
  tableName: string,
  workspaceId: string,
): Promise<Ec2RuntimeBinding | undefined> {
  // Strongly consistent: a lazy Slack thread's first preparation moves the record to the latest
  // revision (#12) just before this runs, and a stale read would size and place compute from the old one.
  // #1650: the binding was read from the project revision found by name alone (`PROJECT#<name>`), which no company holds, so there is none (the read is gone, the answer
  // is the one it always gave on a company install). #1662 removes the old engine's callers.
  void documentClient; void tableName; void workspaceId;
  return undefined;
}

/** A stored SESSION item without its keys and index attribute, its waiting set as a sorted list. */
/** What `ensureSession` answers for a READY session: where it is, the type it launched as (a fallback note names its size) and, when it fell back to the default size, why. */
function readyAnswer(ready: WorkspaceSession): Extract<EnsureSessionResult, { ready: true }> {
  return { ready: true, generation: ready.generation, privateIp: ready.privateIp!, instanceId: ready.instanceId, subnetId: ready.subnetId,
    ...(ready.instanceType === undefined ? {} : { instanceType: ready.instanceType }), ...(ready.machineFallback === undefined ? {} : { machineFallback: ready.machineFallback }) };
}

export function sessionFromItem(item: Record<string, unknown>): WorkspaceSession {
  const storageKeys = new Set(["pk", "sk", "entityType", WORKSPACE_SESSION_STATE_INDEX.partitionKey]);
  const session = Object.fromEntries(Object.entries(item).filter(([key]) => !storageKeys.has(key)));
  if (session.waitingOutboxIds instanceof Set) session.waitingOutboxIds = [...(session.waitingOutboxIds as Set<string>)].sort();
  return WorkspaceSessionSchema.parse(session);
}

/** The zone and subnet a generation launches in: the volume's zone once there is one. */
function placementFor(
  session: WorkspaceSession | undefined,
  binding: Ec2RuntimeBinding,
  choose: NonNullable<SessionManagerDependencies["chooseSubnet"]>,
): { availabilityZone: string; subnetId: string } {
  if (session?.availabilityZone === undefined) return choose(binding.subnets);
  const subnet = binding.subnets.find((candidate) => candidate.availabilityZone === session.availabilityZone);
  if (subnet === undefined) {
    throw agentXError("CONFIG_INVALID", `the runtime binding has no subnet in ${session.availabilityZone}, where the workspace volume is`);
  }
  return subnet;
}

function randomSubnet(subnets: Ec2RuntimeBinding["subnets"]): Ec2RuntimeBinding["subnets"][number] {
  return subnets[Math.floor(Math.random() * subnets.length)]!;
}

function executionArnFor(stateMachineArn: string, name: string): string {
  return `${stateMachineArn.replace(":stateMachine:", ":execution:")}:${name}`;
}

function outboxKey(outboxId: string): { pk: string; sk: string } {
  return { pk: `OUTBOX#${outboxId}`, sk: "OUTBOX" };
}

/** Whether the cancelled transaction reports that its step `index` failed its own condition. */
function cancelledBy(error: unknown, index: number): boolean {
  const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
  return reasons?.[index]?.Code === "ConditionalCheckFailed";
}

function isConditionalFailure(error: unknown): boolean {
  return error instanceof Error && (error.name === "ConditionalCheckFailedException" || error.name === "TransactionCanceledException");
}

/** A session a Close deleted for good is refused a start; one released for an open workspace (`releaseForResume`, marked `resumable`) is provisioned again by the start. */
function refuseClosedSession(session: WorkspaceSession | undefined): void {
  if (session?.state === "DELETED" && session.resumable !== true) throw agentXError("WORKSPACE_NOT_READY", "workspace compute has been deleted");
}

/**
 * The fields of a released session that a new generation drops: its old volume, the mark that let it be provisioned again, and the marks that its old volume once held a workspace (`firstReadyAt`, and `lastActivityAt` for a
 * session READY before `firstReadyAt` was recorded): the new generation makes a new, blank volume, which its later generations may still have to format.
 */
const releasedFields = (state: string): ReadonlyArray<"volumeId" | "resumable" | "firstReadyAt" | "lastActivityAt"> => (state === "DELETED" ? ["volumeId", "resumable", "firstReadyAt", "lastActivityAt"] : []);

/** A session being deleted: a release says try again (it is made again once the deletion ends), a Close says the compute is gone. */
const deletingRefusal = (session: WorkspaceSession) => (session.resumable === true
  ? agentXError("WORKSPACE_BUSY", "workspace compute is being released; try again")
  : agentXError("WORKSPACE_NOT_READY", "workspace compute has been deleted"));

/** The `SET` clauses of attributes written only when they are not there yet (`if_not_exists`); adds their names and values. */
function onceClauses(setOnce: Partial<Record<string, unknown>> = {}, names: Record<string, string>, values: Record<string, unknown>): string[] {
  return Object.entries(setOnce).map(([field, value]) => {
    names[`#${field}`] = field;
    values[`:${field}`] = value;
    return `#${field} = if_not_exists(#${field}, :${field})`;
  });
}

function unhandledState(state: never): never {
  throw agentXError("CONFIG_INVALID", `unsupported session state ${String(state)}`);
}
