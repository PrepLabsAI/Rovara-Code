// Owner DEC 254zzz104: the merge core's dependencies for ONE company's runtime on the hosted install, for the Merge button (core-host/hosted-merge-routes.ts). The same seams the company's merge
// tracking reads (aws/core-job-services.ts, services/merge-tracking.ts), so the press and tracking judge a task alike:
//   - the people as one hosted rule reads them (`createHostedMergePeople`: the requesters are the creator while a member and the People list's current owners), the same for the press and tracking;
//   - the task as the core reads it (`mergeTaskOf`; another company's task reads as absent), the project's pinned repository on the registry's code host (the company's own resolver; another company's asks
//     resolve nothing), the base branch from Rovara's own pull request record (never GitHub's word), the linked pull requests, the people's code-host accounts (identity), the project's merge rules, the
//     company's milestones and session lines, and the validated CI mode reader of the runtime;
//   - `requirePassingCi`: the checks must have passed; "no CI" shows the button only where Rovara's own checks and reviews passed on this code (owner, DEC 254zzz104, changed 2026-11-30: MARK-READY round 2);
//   - a branch the host needs up to date makes the tracking row due now (the sync slot), as tracking's own wake.
//   - `soloOwner` (owner 2026-12-05): who may be told "no second approval needed" (core/merge/solo-owner.ts); absent: the second approval is never waived;
//   - the second review's merge wait (the task's second opinion and the owner's acknowledgements), and the merge order from the task's own repository edges (the company-bound evidence store);
//   - while the install has a company rules service (the policy hook), nothing is built: that service is asked only at an approver's verdict, which a website press does not make, so a press there would
//     merge without the company's rules. The route then says merging from Rovara is not set up (the person merges on GitHub). Asking the service for a person's press is a follow-up.
// No CI mode reader on the runtime (an invalid or missing wiring): throws, and the route says merging is not set up.
import type { AdapterRegistry, ApprovalRequest, AuditSink, CodeSettings, OrgId, Principal } from "@agentx/contracts";
import { NO_PROOF_RECORD_STANDING, agentXError, mergeProofStandingOf } from "@agentx/contracts";
import type { CoreRuntime } from "../core-host/core-runtime.js";
import { mergeNoCiOf } from "../core/task-view/index.js";
import type { MergeDependencies } from "../core/merge/merge.js";
import type { MergeTask } from "../core/merge/seams.js";
import type { CodeSettingsReader } from "../core/merge/seams.js";
import { fixedCodeSettings } from "../core/merge/defaults.js";
import { storeLinkedChangeRequests } from "../core/merge/linked.js";
import { createHostedMergePeople, type HostedTaskPeopleSource } from "./hosted-merge-people.js";
import { readTask } from "../core/task-flow/reads.js";
import { repairWrongRelease } from "../core/task-flow/wrong-release-repair.js";
import { proofSummaryOfTask, taskHasProofRecord } from "../core/build-step/requirement-proof.js";
import { pullRequestRecordOf } from "../core/build-step/records.js";
import { askForSync } from "../core/branch-sync/human-activity.js";
import { createMilestoneService, createRepositoryResolver, mergeTaskOf, recordPressMerge, sessionTimeline, wakeMergeTrackingForPerson } from "../services/merge-tracking.js";
import { createTaskRepositoryEdgesSeam } from "../core/merge/repository-edges.js";
import { hostedEvidenceBlobs } from "../core-host/hosted-evidence.js";
import { personPressOf } from "../core/policy-hook/approvers.js";
import type { SoloOwnerReader } from "../core/merge/solo-owner.js";

export const HOSTED_MERGE_SETTINGS_REFUSED = "the project's merge rules could not be read";

export function hostedMergeDependencies(input: { runtime: CoreRuntime; registry: AdapterRegistry; settings: CodeSettingsReader | undefined; defaults: CodeSettings; now: () => number; policyHook: boolean; audit?: AuditSink | undefined; taskPeople: HostedTaskPeopleSource; soloOwner?: SoloOwnerReader | undefined }): MergeDependencies {
  const { runtime, registry, now } = input;
  const companyId: OrgId = runtime.companyId;
  const flow = runtime.flow.deps;
  const ciMode = runtime.ciReporting?.ciMode;
  if (ciMode === undefined) throw new Error("the company's CI mode reader is not wired");
  const store = flow.store;
  const resolve = createRepositoryResolver(flow, registry);
  const given = input.settings ?? fixedCodeSettings(input.defaults);
  const approvers = registry.require("approvers");
  const personPress = input.policyHook ? personPressOf(approvers) : undefined;
  if (input.policyHook && personPress === undefined) throw new Error("the company rules service is not asked for a website press yet");
  const identity = registry.require("identity");
  const milestones = flow.milestones ?? createMilestoneService({ store, now });
  const timeline = sessionTimeline();
  // Asked about another company, the settings refuse: a runtime never reads another company's merge rules.
  const settings: CodeSettingsReader = { read: async (orgId, project) => {
    if (orgId !== companyId) throw agentXError("RUNTIME_UNAVAILABLE", HOSTED_MERGE_SETTINGS_REFUSED);
    return given.read(orgId, project);
  } };
  return {
    store,
    host: {
      repository: (project, revision, repositoryId, orgId) => (orgId !== companyId ? Promise.resolve(undefined) : resolve(project, revision, repositoryId, companyId)),
      scope: (orgId) => ({ orgId }),
      loadTask: async (taskId) => { const record = await readTask(flow, taskId); return record === undefined ? undefined : mergeTaskOf(await repairWrongRelease(flow, record), companyId); },
      recordedBase: async (workspaceId, repositoryId, number) => (await pullRequestRecordOf(flow, workspaceId, repositoryId, number))?.baseBranch,
      // PR-SYNC-1: the press that found the branch behind is a person's ask: no automatic wait holds it, and "suggest" counts it as the go-ahead.
      requireSyncForMerge: async (task) => { await askForSync(store, task.taskId, now()); await wakeMergeTrackingForPerson(store, task.taskId, now()); },
      // G1205-249: a pull request GitHub just merged is recorded as merged in the same request (the same commit tracking's pass makes), so the next read and the card say Merged without waiting for the webhook or the sweep.
      recordMerged: async (task, pullRequest) => { await recordPressMerge({ flow, milestones, timeline, companyId, log: (entry) => runtime.flow.deps.log?.(entry) }, task.taskId, pullRequest, now); },
    },
    approvers,
    // The request's own sink when the route gives it (it names the client the press came through), else the flow's.
    audit: input.audit ?? flow.audit,
    people: createHostedMergePeople(identity, input.taskPeople),
    identity,
    ...(personPress === undefined ? {} : {
      requesterOf: async (task: MergeTask) => task.creatorId === undefined ? undefined : identity.getPrincipal(companyId, task.creatorId),
      personPress: (request: ApprovalRequest, presser: Principal) => personPress.decideForPerson(request, presser),
    }),
    settings,
    ...(input.soloOwner === undefined ? {} : { soloOwner: input.soloOwner }),
    milestones,
    timeline,
    links: storeLinkedChangeRequests(store),
    now,
    ciMode: (task) => ciMode(task),
    requirePassingCi: true,
    // The second review that did not run waits for the owner (the merge card's wait), as everywhere else.
    mergeWait: (task) => flow.secondReview?.mergeWait(task),
    // ONE-PLAN 1210 merge rules: the proof's requirements read fresh at the press ("Couldn't check", "Failed"). A task with no proof record (not a version 2 task, or no candidate) asks the person's tick for that (owner 2026-12-13, the merge gate:
    // `NO_PROOF_RECORD_STANDING`, never a merge on the confirm alone); a proof that cannot be read now refuses the press.
    proofStanding: async (task) => {
      const record = await readTask(flow, task.taskId);
      const workflow = record?.workflow;
      if (record === undefined || workflow === undefined || !taskHasProofRecord(workflow)) return NO_PROOF_RECORD_STANDING;
      const proof = await proofSummaryOfTask(flow, record, workflow);
      if (proof === undefined) throw new Error("the proof could not be read");
      // No CI: Rovara's own checks are the only testing, so a check that gave no verdict is named too (`mergeNoCiOf`: the same fact the task page reads). A read that fails throws, so the press refuses.
      return mergeProofStandingOf(proof, await mergeNoCiOf(store, companyId, record));
    },
    repositoryEdges: createTaskRepositoryEdgesSeam({ flow, blobs: hostedEvidenceBlobs({ blobs: registry.require("object-storage"), store, companyId }), companyId }),
  };
}
