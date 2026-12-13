// FAKES-PROD (owner decision 12-13, integration check issue 3): the pending fakes a task's plan would use are approved WITH the plan, by any person who may approve that plan. The plan card shows them as the `fakes` group of
// `alsoApproving` (task-view/also-approving.ts); approving the plan approves exactly those sets through the fixture store's own lock (`verifiedFixtureDecision`, one use, this company, this project, this digest).
//   - Which sets: the PENDING sets of the task's project that were drafted by Rovara (origin `imported`, written from a recorded source) no later than the plan was stored (`before`, the plan artifact's own time). The card and
//     the approval read the same rule, so a set drafted after the plan was shown is never approved with it; it waits on the company card (the admins' second door, fixture-card-items.ts).
//   - Never blocks or fails the plan's approval: a set the store refuses (a scan that no longer passes, bytes that no longer hash) stays pending, and any fault is a log line.
import type { DocumentStore, OrgId } from "@agentx/contracts";
import { docsFakeFromOf, outsideDocsSourceOf } from "@agentx/contracts";
import { verifiedFixtureDecision, type FixtureStore } from "../core/test-env/fixture-store.js";
import type { PlanFakeLine } from "../core/task-view/also-approving.js";
import { pendingFixtureRecords } from "./fixture-card-items.js";

/** The most fakes one plan shows and approves (the card's group holds 8 lines). */
export const PLAN_FAKES_MAX = 8;

export interface PlanFakesDeps {
  store: Pick<DocumentStore, "query">;
  fixtures: Pick<FixtureStore, "review">;
}

export interface PlanFake extends PlanFakeLine { digest: string }

const hostOf = (url: string): string => { try { return new URL(url).hostname; } catch { return "its source"; } };
/** The service's name as a person knows it (the documentation table's, for an outside API), else the set's dependency id. */
const serviceOf = (dependency: { id: string; family: string }): string => (dependency.family.startsWith("http:") ? outsideDocsSourceOf(dependency.family.slice(5))?.name : undefined) ?? dependency.id;

/** The pending fakes a plan stored at `before` would use: drafted sets of this project, pending, drafted no later than the plan. Newest first, at most PLAN_FAKES_MAX. */
export async function planFakesOf(deps: PlanFakesDeps, orgId: OrgId, project: string, before: string): Promise<PlanFake[]> {
  const pending = (await pendingFixtureRecords(deps.store, orgId, project)).filter((record) => record.origin === "imported" && record.recordedFrom === "written" && record.submittedAt <= before);
  const found: PlanFake[] = [];
  for (const record of pending.slice(0, PLAN_FAKES_MAX)) {
    const reviewed = await deps.fixtures.review(orgId, project, record.digest).catch(() => undefined);
    if (reviewed?.ok !== true || reviewed.review.source === undefined) continue;
    found.push({ digest: record.digest, service: serviceOf(reviewed.review.dependency), from: docsFakeFromOf(reviewed.review.source.url), sourceHost: hostOf(reviewed.review.source.url), calls: reviewed.review.covers.length });
  }
  return found;
}

/**
 * After a plan was approved by `actor` (the person the plan rule let approve it): approve the fakes its card showed. Returns the digests approved. Never throws. The caller has ALREADY checked that this person may approve this
 * task's plan, and the decision is minted here only for that company, project and digest.
 */
export async function approvePlanFakes(deps: PlanFakesDeps & { fixtures: Pick<FixtureStore, "review" | "approve"> }, input: { orgId: OrgId; project: string; before: string; actor: string; log?: ((entry: Record<string, unknown>) => void) | undefined }): Promise<string[]> {
  const approved: string[] = [];
  try {
    for (const fake of await planFakesOf(deps, input.orgId, input.project, input.before)) {
      const decision = verifiedFixtureDecision({ orgId: input.orgId, project: input.project, actor: input.actor, role: "maintainer", action: "approve", digest: fake.digest, signedInAt: undefined, schemaSynth: false });
      if (decision === undefined) continue;
      const answer = await deps.fixtures.approve(input.orgId, input.project, fake.digest, decision).catch(() => undefined);
      if (answer?.ok === true) approved.push(fake.digest);
      else input.log?.({ event: "fixtures.plan_approval_left_pending", companyId: input.orgId, project: input.project, reason: answer?.ok === false ? answer.reason : "store_unavailable" });
    }
  } catch {
    input.log?.({ event: "fixtures.plan_approval_unreadable", companyId: input.orgId, project: input.project });
  }
  return approved;
}
