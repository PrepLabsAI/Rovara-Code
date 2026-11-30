// L4-EVCI2: the setup card's "Eval check from your CI" on the hosted core. The setup run's route family (`/v1/app/projects/{project}/...`), served AS the signed-in person:
//
//   GET /v1/app/projects/{project}/ci-eval-check   { project, canManage, confirmed, proposals, explanation }: any role on the project reads the confirmed check; the people who manage the setup also get the
//                                                  proposals (the project's workflow files, read now, never run, no model)
//   PUT /v1/app/projects/{project}/ci-eval-check   { requestId, check } with `check` one of the proposals just read, or null for none: a live company owner or admin, or the project's administrator
//                                                  (the setup rule, `HostedSetupRunWiring.standing`'s "manage"); answers the view
//
// Rules (the upkeep switch's and the setup run's, reused):
//   - The company is the caller's LIVE membership (the dev routes' `companyOf`), never a header, query, body or token claim; a script token never reaches this route (the dev routes refuse it first). The row is
//     the project's own, keyed by that company AND the project.
//   - Anyone with no role on the project, another company's project, a missing one and a malformed name all answer the same 404 "project not found". A reader's change is 403 in fixed words.
//   - The audit record (naming the person and why they were allowed) is written BEFORE the row: nothing changes when it cannot be written. Refusals are fixed words; nothing a caller sent is echoed.
//   - Q1 (SETUP-AGENT-REMOVAL): `POST .../ci-eval-check/approve` is the one way left to approve an eval's spend (core/eval-plan/eval-check-approval.ts), in two steps: `approve: false` answers what the broker read and the dollars (writes nothing),
//     `approve: true` (echoing that digest and those dollars) is the audit record BEFORE anything is kept, then the existing confirm-and-approve act. Same manage standing for both. It exists only where the install wires `eval` (the approvers point, the bound reservation adapter's cap, the company's code host); otherwise 404.
//   - Advisory: the check only decides which result Rovara SAYS on its pull requests. It is never a gate, a fix or a payer, so it needs nothing more than the role rule.
import { ON_THE_WEBSITE_MESSAGE, routeNotServed, errorBody, AgentXError, agentXError, type AuditEvent, type AuditSink, type OrgId } from "@agentx/contracts";
import { createHash } from "node:crypto";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import type { TaskFlowDeps, TaskStartCaller } from "../core/task-flow/deps.js";
import type { CiDefinitionReader } from "@agentx/environment";
import type { EvalDiscoveryConfirmDeps } from "../core/eval-plan/eval-discovery.js";
import { approveEvalThroughCheck, parseEvalCheckApprove, previewEvalThroughCheck } from "../core/eval-plan/eval-check-approval.js";
import { approveEvalSpend, type HostedEvalApproval } from "./eval-approval.js";
import { EVAL_CHECK_WORDS, evalCheckView, setEvalCheck, type EvalCheckCardDeps, type EvalCheckRepository } from "../core/ci-evidence/eval-check-card.js";
import { EVAL_CHECK_PROJECT } from "../core/ci-evidence/eval-check-setting.js";
import type { SetupRunBasis, SetupRunStanding } from "./standing.js";
import { standingMay } from "./setup-run-standing.js";

export interface HostedEvalCheckWiring {
  /** The person's standing on the project in THIS company, read live (the setup run's own read). Throws when it cannot be read: the route then refuses in fixed words. */
  standing(personId: string, companyId: OrgId, project: string): Promise<SetupRunStanding>;
  /** A read-only view of a repository's workflow files on its default branch, through THIS company's own code host. Undefined (or a throw): this install cannot read them, so nothing can be proposed or confirmed. */
  readerFor(companyId: OrgId, repository: EvalCheckRepository): Promise<CiDefinitionReader | undefined>;
  /** Q1: what approving an eval's spend needs. Absent: this install cannot approve one (the approve path answers 404). */
  eval?: {
    /** The company's approval gate over the approvers point, and its live members. */
    approval: HostedEvalApproval;
    /** The monthly cap from the install's bound `eval-reservation` adapter (none: no eval is approved). */
    monthlyCap?: EvalDiscoveryConfirmDeps["monthlyCap"];
    /** The company's own code host's read of a whole file at a commit. */
    readFile?: EvalDiscoveryConfirmDeps["readFile"];
  } | undefined;
}

export interface HostedEvalCheckInput {
  request: BrokerRequest;
  path: string;
  principal: TaskStartCaller["principal"];
  companyId: OrgId;
  flow: TaskFlowDeps;
  wiring: HostedEvalCheckWiring;
  audit: AuditSink;
  now: () => number;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  /** The caller is the web app's own sign-in client (DEC 254zzz91): only it may approve an eval's spend. */
  webApp?: boolean | undefined;
}

const EVAL_CHECK_PATH = /^\/v1\/app\/projects\/([^/]+)\/ci-eval-check(\/approve)?$/u;
const EVAL_APPROVE_UNAVAILABLE = "Approving an eval's spend isn't available on this install yet.";

/** Whether this method and path is the eval check card's (or its approve act). */
export function isEvalCheckPath(path: string, method: string): boolean {
  const match = EVAL_CHECK_PATH.exec(path);
  return match !== null && (match[2] === undefined ? method === "GET" || method === "PUT" : method === "POST");
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));
const notFound = (): AgentXError => agentXError("NOT_FOUND", EVAL_CHECK_WORDS.projectNotFound);
const unavailable = (): AgentXError => agentXError("RUNTIME_UNAVAILABLE", EVAL_CHECK_WORDS.unreadable);

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", EVAL_CHECK_WORDS.invalid); }
}

/** What a choice is, for the audit record's id: none, or the check's name and reporting app. */
const auditChoice = (check: { name: string; source?: string | undefined } | undefined): string => (check === undefined ? "none" : `check\u0000${check.name}\u0000${check.source ?? ""}`);

const isManage = (standing: SetupRunStanding): standing is Extract<SetupRunStanding, { access: "manage" }> =>
  standingMay(standing, "project.manage");

async function recordAudit(input: HostedEvalCheckInput, event: { action: AuditEvent["action"]; eventId: string; project: string; details: NonNullable<AuditEvent["details"]> }): Promise<void> {
  const record: AuditEvent = {
    eventId: event.eventId, companyId: input.companyId, at: new Date(input.now()).toISOString(), actor: { type: "person", id: input.principal.personId },
    action: event.action, subject: { type: "project", id: event.project }, details: event.details,
  };
  await input.audit.record(record);
}

/** The project name in the path, or the one "project not found" for a name that does not decode or is not a project name. */
function projectOf(raw: string): string {
  let project: string;
  try { project = decodeURIComponent(raw); } catch { throw notFound(); }
  if (!EVAL_CHECK_PROJECT.test(project)) throw notFound();
  return project;
}

/**
 * Q1: the eval's cost preview (`approve: false`, a read: nothing is kept, no audit row) and the approval (`approve: true`). The request is parsed FIRST, so the audit row is written from validated fields only (a uuid
 * request id, the selection, how many files, the digest and dollars the person echoed, and a digest of the whole ask). The audit row is written before anything is kept; the confirm reads the person's live role again.
 */
async function approveEval(input: HostedEvalCheckInput, project: string, standing: SetupRunStanding): Promise<BrokerResponse> {
  const { flow, companyId, wiring } = input;
  const approval = wiring.eval;
  if (approval === undefined) throw agentXError("NOT_FOUND", EVAL_APPROVE_UNAVAILABLE);
  if (!isManage(standing)) throw agentXError("FORBIDDEN", EVAL_CHECK_WORDS.notAllowed);
  if (input.request.method !== "POST") throw routeNotServed();
  const body = parseEvalCheckApprove(bodyOf(input.request));
  const deps: EvalDiscoveryConfirmDeps = {
    store: flow.store, companyId, now: input.now, members: approval.approval.evalMembers, monthlyCap: approval.monthlyCap, readFile: approval.readFile,
    latest: async (name) => await flow.projects.latest(name),
    approve: (offer, principal) => approveEvalSpend(approval.approval, companyId, project, offer, principal),
    ...(input.log === undefined ? {} : { log: (entry) => input.log?.({ ...entry }) }),
  };
  // F3 (round 3 review): the same caller writes the report AND approves it, so an approval of spend is for a person at the web app only (like the company limits and the nightly switch); a preview is a read and stays open.
  if (body.approve && input.webApp !== true) throw agentXError("FORBIDDEN", ON_THE_WEBSITE_MESSAGE);
  if (!body.approve) return json(200, { project, preview: await previewEvalThroughCheck(deps, project, body, input.principal) });
  const personId = input.principal.personId;
  const ask = createHash("sha256").update(`${body.selection}\u0000${body.paths.join("\u0000")}\u0000${body.reportDigest}\u0000${String(body.seen.perCheckHighMicros)}\u0000${String(body.seen.monthlyCapMicros)}`, "utf8").digest("hex").slice(0, 16);
  await recordAudit(input, {
    action: "eval.approve_requested", eventId: `eval.approve:${companyId}:${project}:${personId}:${body.requestId}:${ask}`, project,
    details: { project, basis: standing.basis, requestId: body.requestId, selection: body.selection.slice(0, 200), files: body.paths.length, reportDigest: body.reportDigest, perCheckHighMicros: body.seen.perCheckHighMicros, monthlyCapMicros: body.seen.monthlyCapMicros, ask },
  });
  const answer = await approveEvalThroughCheck(deps, project, body, input.principal);
  return json(200, { project, state: answer.evalSpend?.state, ...(answer.evalSpend?.card === undefined ? {} : { perPr: answer.evalSpend.card.perPr, monthly: answer.evalSpend.card.monthly, carried: answer.evalSpend.card.carried === true }) });
}

/** One request on the hosted eval-check path (`isEvalCheckPath`), after the dev routes checked the company from membership. Always answers. */
export async function routeHostedEvalCheck(input: HostedEvalCheckInput): Promise<BrokerResponse> {
  try {
    const match = EVAL_CHECK_PATH.exec(input.path);
    if (match === null) throw routeNotServed();
    const project = projectOf(match[1]!);
    const { flow, companyId, wiring } = input;
    const personId = input.principal.personId;
    let standing: SetupRunStanding;
    try { standing = await wiring.standing(personId, companyId, project); } catch { throw unavailable(); }
    // Anything but the two answers is no answer: read as none (never as manage).
    if (!isManage(standing) && standing?.access !== "view") throw notFound();
    // The project is read in the caller's company only.
    let latest;
    try { latest = await flow.projects.latest(project); } catch { throw unavailable(); }
    if (latest === undefined) throw notFound();
    const repositories: EvalCheckRepository[] = latest.definition.repositories.map((repository) => ({ name: repository.name, url: repository.url, defaultBranch: repository.defaultBranch, ...(repository.host === undefined ? {} : { host: { kind: repository.host.kind } }) }));
    const deps: EvalCheckCardDeps = {
      store: flow.store, companyId, now: input.now,
      readerFor: async (repository) => { try { return await wiring.readerFor(companyId, repository); } catch { return undefined; } },
      ...(input.log === undefined ? {} : { log: (event, fields) => input.log?.({ event, ...fields }) }),
    };
    if (match[2] !== undefined) return await approveEval(input, project, standing);
    if (input.request.method === "GET") return json(200, await evalCheckView(deps, { project, canManage: isManage(standing), repositories }));
    if (input.request.method !== "PUT") throw routeNotServed();
    if (!isManage(standing)) throw agentXError("FORBIDDEN", EVAL_CHECK_WORDS.notAllowed);
    const basis: SetupRunBasis = standing.basis;
    const view = await setEvalCheck(deps, {
      project, canManage: true, repositories,
      async record(details) {
        const event: AuditEvent = {
          // The choice AND what it replaced (and the request that made it) are in the id: the same request id with another choice, or a replay of an old id after a later change, is another act and must not be deduped as a replay.
          eventId: `ci_eval_check.set:${companyId}:${project}:${personId}:${details.requestId}:${createHash("sha256").update(`${auditChoice(details.check)}\u0001${auditChoice(details.previous)}\u0001${details.previousRequestId ?? ""}`, "utf8").digest("hex").slice(0, 16)}`,
          companyId, at: new Date(input.now()).toISOString(), actor: { type: "person", id: personId },
          action: "ci_eval_check.set", subject: { type: "project", id: project },
          details: { project, basis, requestId: details.requestId, check: details.check?.name ?? "none", ...(details.check?.source === undefined ? {} : { source: details.check.source }), previous: details.previous?.name ?? "none" },
        };
        await input.audit.record(event);
      },
    }, bodyOf(input.request));
    return json(200, view);
  } catch (error) {
    if (error instanceof AgentXError) return errorAnswer(error);
    return errorAnswer(unavailable());
  }
}
