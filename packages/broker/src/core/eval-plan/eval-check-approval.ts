// SETUP-AGENT-REMOVAL Q1 (owner decision): the ONE eval-approval writer that is left once the setup agent is gone, reached from the project's CI eval check (`core-host/eval-check-routes.ts`).
// Before, a setup run reported the eval it found (`eval_discovery` callback) and a person confirmed and approved it on the setup page. Nothing reports now, so the person's request carries the report
// itself. It is the same report the run used to send, with the same schema (strict, bounded, the command fingerprint must be the broker's own, the models must go through the eval's product row), and
// it is trusted no further than the run's was: the broker recomputes the commit it reads at (the project's latest Get ready run's `preparedBase`), reads and hashes every question file and the scoring file
// from the company's own code host, works the dollars out itself, and holds them against the `seen` the person sent. The approval is the existing one (`confirmEvalDiscovery`): the live role (a company
// owner or admin, or the project's maintainer), the monthly cap from the install's bound reservation adapter (none: refused), the approvers point's proof for this one act, then the spend item.
import { agentXError, type OrgId, type Principal } from "@agentx/contracts";
import { z } from "zod";
import { roleFor } from "./eval-spend.js";
import { developerIdOf } from "../sessions/create.js";
import { setupAgentKey } from "../environment/keys.js";
import { confirmEvalDiscovery, readEvalDiscovery, recordEvalDiscovery, type EvalDiscoveryConfirmDeps } from "./eval-discovery.js";

export const EVAL_CHECK_APPROVE_WORDS = {
  invalid: "That eval approval was not understood.",
  notAllowed: "Only a company owner, admin or project maintainer approves an eval.",
  noRun: "This project has no Get ready run yet, so there is no commit to read the eval at. Run Get ready first.",
  unavailable: "Approving an eval's spend isn't available on this install yet.",
} as const;

/** The person's request: the report of the eval they mean (the run's old report), which suite and files of it, and the dollars they were shown. Nothing else is taken from the request. */
export const EvalCheckApproveBodySchema = z.object({
  requestId: z.string().uuid(),
  report: z.unknown(),
  selection: z.string().min(1).max(512),
  paths: z.array(z.string().min(1).max(512)).min(1).max(5_000),
  seen: z.object({ perCheckHighMicros: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), monthlyCapMicros: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }).strict(),
}).strict();
export type EvalCheckApproveBody = z.infer<typeof EvalCheckApproveBodySchema>;

/**
 * Keeps the person's report against the project's latest Get ready run (once; the same report again is the same, a different report for that run is refused) and then confirms and approves it in one act.
 * Throws an `AgentXError` for every refusal; nothing is approved then. `deps.approve` is required (the host's own decision path).
 */
export async function approveEvalThroughCheck(deps: EvalDiscoveryConfirmDeps, project: string, rawBody: unknown, principal: Principal): Promise<Awaited<ReturnType<typeof confirmEvalDiscovery>>> {
  const parsed = EvalCheckApproveBodySchema.safeParse(rawBody);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", EVAL_CHECK_APPROVE_WORDS.invalid);
  const body = parsed.data;
  if (deps.approve === undefined) throw agentXError("NOT_FOUND", EVAL_CHECK_APPROVE_WORDS.unavailable);
  const company: OrgId = deps.companyId;
  // The live role first: a report is kept only for a person who may approve it (the confirm reads it again).
  if (principal?.companyId !== company || await roleFor(deps.members === undefined ? {} : { members: deps.members }, project, { companyId: company, developerId: developerIdOf(principal), principal }) === undefined) {
    throw agentXError("FORBIDDEN", EVAL_CHECK_APPROVE_WORDS.notAllowed);
  }
  const pointer = await deps.store.get(setupAgentKey(company, project));
  const taskId = pointer?.["taskId"];
  if (typeof taskId !== "string") throw agentXError("CONFIG_INVALID", EVAL_CHECK_APPROVE_WORDS.noRun);
  await recordEvalDiscovery({ store: deps.store, now: deps.now, ...(deps.log === undefined ? {} : { log: deps.log }) }, { orgId: company, project, taskId }, body.report);
  const kept = await readEvalDiscovery({ store: deps.store, companyId: company, ...(deps.log === undefined ? {} : { log: deps.log }) }, project);
  if (kept === undefined || kept.taskId !== taskId) throw agentXError("CHANGE_STALE", "The eval report changed. Try again.");
  return await confirmEvalDiscovery(deps, project, { taskId, reportDigest: kept.reportDigest, selection: body.selection, paths: body.paths, approve: true, seen: body.seen }, principal);
}
