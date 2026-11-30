// SETUP-AGENT-REMOVAL Q1 (owner decision): the ONE eval-approval writer that is left once the setup agent is gone, reached from the project's CI eval check (`core-host/eval-check-routes.ts`).
// Before, a setup run reported the eval it found (`eval_discovery` callback) and a person confirmed and approved it on the setup page. Nothing reports now, so the person's request carries the report
// itself: the same report the run used to send, with the same strict schema (bounded, the models must go through the eval's product row).
//
// TWO STEPS, the second only after the first (round 3 of the pre-review: the person must see the cost BEFORE approving, and nothing they send may vouch for itself):
//   PREVIEW  `{ requestId, approve: false, report, selection, paths }`: writes NOTHING. The broker derives everything from what IT reads: the commits (the project's latest Get ready run's `preparedBase`), the
//            command fingerprint (a fingerprint the caller sent is only COMPARED with it), every question file and the scoring file read from the company's own code host (path, size, hash), the plan, its digest, the
//            report's digest and the dollars. The answer is that view.
//   APPROVE  `{ requestId, approve: true, report, selection, paths, reportDigest, seen }`: `reportDigest` must be the one the broker derives now (what the preview showed) and `seen` must equal the dollars the broker works
//            out now, or nothing happens (409). Only then is the report kept against the run and confirmed and approved in one act (`confirmEvalDiscovery`: live role, the install's bound cap, the approvers point's proof,
//            the gate). An attempt that is refused after the report was kept takes it back, so a typo cannot pin the run's one report for everyone else.
import { EVAL_DISCOVERY_FILES_MAX, EvalPlanQuestionSchema, agentXError, evalCommandFingerprintOf, SetupEvalDiscoveryReportSchema, type OrgId, type Principal, type SetupEvalDiscoveryReport } from "@agentx/contracts";
import { z } from "zod";
import { roleFor } from "./eval-spend.js";
import { developerIdOf } from "../sessions/create.js";
import { setupAgentKey } from "../environment/keys.js";
import { commitsOfRun, confirmEvalDiscovery, evalDiscoveryDigest, forgetEvalDiscovery, planEval, recordEvalDiscovery, type EvalDiscoveryConfirmDeps } from "./eval-discovery.js";

export const EVAL_CHECK_APPROVE_WORDS = {
  invalid: "That eval approval was not understood.",
  notAllowed: "Only a company owner, admin or project maintainer approves an eval.",
  noRun: "This project has no Get ready run yet, so there is no commit to read the eval at. Run Get ready first.",
  unavailable: "Approving an eval's spend isn't available on this install yet.",
  noCap: "This install has no eval budget, so an eval can't be approved here.",
  changed: "The eval report changed since you looked. Read the preview again.",
} as const;

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const base = { requestId: z.string().uuid(), report: z.unknown(), selection: z.string().min(1).max(512), // The confirm body's own rules (contracts `EvalDiscoveryConfirmBodySchema`), applied HERE, before any file is read: the plan's path rule, each file once, at most the discovery limit.
  paths: z.array(EvalPlanQuestionSchema.shape.path).min(1).max(EVAL_DISCOVERY_FILES_MAX).refine((paths) => new Set(paths).size === paths.length, "each file once") };
export const EvalCheckApproveBodySchema = z.discriminatedUnion("approve", [
  z.object({ ...base, approve: z.literal(false) }).strict(),
  z.object({ ...base, approve: z.literal(true), reportDigest: hash, seen: z.object({ perCheckHighMicros: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), monthlyCapMicros: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }).strict() }).strict(),
]);
export type EvalCheckApproveBody = z.infer<typeof EvalCheckApproveBodySchema>;

/** Reads the request, before anything else (the route writes its audit row from this, never from the raw text). */
export function parseEvalCheckApprove(raw: unknown): EvalCheckApproveBody {
  const parsed = EvalCheckApproveBodySchema.safeParse(raw);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", EVAL_CHECK_APPROVE_WORDS.invalid);
  return parsed.data;
}

/** The report as the broker reads it: a command fingerprint the caller left out is derived here, one the caller sent is compared with the derived one by the schema (a mismatch is refused). */
function reportOf(raw: unknown): SetupEvalDiscoveryReport {
  const suites = (raw as { suites?: unknown } | null)?.suites;
  const filled = Array.isArray(suites)
    ? { ...(raw as object), suites: suites.map((suite: unknown) => {
      const entry = suite as { command?: never; report?: never; commandFingerprint?: unknown } | null;
      if (entry === null || typeof entry !== "object" || entry.commandFingerprint !== undefined) return suite;
      try { return { ...entry, commandFingerprint: evalCommandFingerprintOf(entry.command as never, entry.report as never) }; } catch { return suite; }
    }) }
    : raw;
  const parsed = SetupEvalDiscoveryReportSchema.safeParse(filled);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "the eval report is not readable");
  return parsed.data;
}

/** What a person sees before approving: all of it the broker's own. */
export interface EvalCheckPreview {
  taskId: string;
  /** The digest the approval must echo. */
  reportDigest: string;
  commit: { repository: string; commit: string };
  selection: string;
  command: { executable: string; args: readonly string[]; cwd: string };
  image: string | undefined;
  route: string;
  model: string;
  modelVersion: string;
  /** Every file the broker read at the commit: the selected questions and the scoring file, with the size and hash it computed. */
  files: Array<{ path: string; bytes: number; sha256: string }>;
  questions: number;
  estimate: { calls: number; costMicros: number };
  /** The dollars the approval must name as `seen`. */
  dollars: { perCheckLowMicros: number; perCheckHighMicros: number; monthlyCapMicros: number };
  wrapped: boolean;
}

interface Prepared { taskId: string; commits: Awaited<ReturnType<typeof commitsOfRun>>; report: SetupEvalDiscoveryReport; reportDigest: string; run: { orgId: OrgId; project: string; taskId: string }; preview: EvalCheckPreview }

/** The shared first half: role, cap, the latest Get ready run, the report, and the broker's own plan. Writes nothing. */
async function prepare(deps: EvalDiscoveryConfirmDeps, project: string, body: EvalCheckApproveBody, principal: Principal): Promise<Prepared> {
  const company: OrgId = deps.companyId;
  if (principal?.companyId !== company || await roleFor(deps.members === undefined ? {} : { members: deps.members }, project, { companyId: company, developerId: developerIdOf(principal), principal }) === undefined) {
    throw agentXError("FORBIDDEN", EVAL_CHECK_APPROVE_WORDS.notAllowed);
  }
  const cap = deps.monthlyCap === undefined ? undefined : await deps.monthlyCap({ company, project }).catch(() => undefined);
  if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) throw agentXError("CONFIG_INVALID", EVAL_CHECK_APPROVE_WORDS.noCap);
  const pointer = await deps.store.get(setupAgentKey(company, project));
  const taskId = pointer?.["taskId"];
  if (typeof taskId !== "string") throw agentXError("CONFIG_INVALID", EVAL_CHECK_APPROVE_WORDS.noRun);
  const report = reportOf(body.report);
  const run = { orgId: company, project, taskId };
  const commits = await commitsOfRun(deps, run, report);
  const reportDigest = evalDiscoveryDigest({ company, project, taskId, commits, report });
  const planned = await planEval(deps, project, { report, commits }, body, cap);
  const { suite, plan, files, dollars, estimate, commit, wrapped } = planned;
  const preview: EvalCheckPreview = {
    taskId, reportDigest, commit, selection: suite.selection, command: plan.command as EvalCheckPreview["command"], image: plan.settings.imageDigest, route: plan.settings.route, model: suite.model, modelVersion: suite.modelVersion,
    files, questions: plan.questions.length, estimate, dollars, wrapped: wrapped !== undefined,
  };
  return { taskId, commits, report, reportDigest, run, preview };
}

/** The preview: what the broker read and what it would cost. Writes nothing. */
export async function previewEvalThroughCheck(deps: EvalDiscoveryConfirmDeps, project: string, body: Extract<EvalCheckApproveBody, { approve: false }>, principal: Principal): Promise<EvalCheckPreview> {
  return (await prepare(deps, project, body, principal)).preview;
}

/**
 * The approval. The digest and the dollars the person echoes are compared with the broker's own now; the report is kept only then, and taken back if the confirm is refused before anything is confirmed.
 * Throws an `AgentXError` for every refusal; nothing is approved then.
 */
export async function approveEvalThroughCheck(deps: EvalDiscoveryConfirmDeps, project: string, body: Extract<EvalCheckApproveBody, { approve: true }>, principal: Principal): Promise<Awaited<ReturnType<typeof confirmEvalDiscovery>>> {
  if (deps.approve === undefined) throw agentXError("NOT_FOUND", EVAL_CHECK_APPROVE_WORDS.unavailable);
  const prepared = await prepare(deps, project, body, principal);
  if (prepared.reportDigest !== body.reportDigest) throw agentXError("CHANGE_STALE", EVAL_CHECK_APPROVE_WORDS.changed);
  const { dollars } = prepared.preview;
  if (body.seen.perCheckHighMicros !== dollars.perCheckHighMicros || body.seen.monthlyCapMicros !== dollars.monthlyCapMicros) throw agentXError("CHANGE_STALE", "The eval's cost changed since you looked. Read the preview again.");
  const kept = await recordEvalDiscovery({ store: deps.store, now: deps.now, ...(deps.log === undefined ? {} : { log: deps.log }) }, prepared.run, prepared.report);
  try {
    return await confirmEvalDiscovery(deps, project, { taskId: prepared.taskId, reportDigest: prepared.reportDigest, selection: body.selection, paths: body.paths, approve: true, seen: body.seen }, principal);
  } catch (error) {
    // Refused before anything was confirmed (the confirm puts its own mark back): a report THIS attempt kept is taken back, so it cannot pin the run for the next person.
    if (kept.recorded === "new") await forgetEvalDiscovery({ store: deps.store }, prepared.run, prepared.reportDigest);
    throw error;
  }
}
