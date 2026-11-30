// NETWORK-B / L4-SF (d): the two routes the project page's address list needs, served on the deployed developer API AS the signed-in person (moved out of the deleted setup-run-routes.ts by
// SETUP-AGENT-REMOVAL; the rules and the words are unchanged):
//
//   GET  /v1/app/projects/{project}/setup-agent/journal       the run's journal (`?after=<n>`) and the addresses it asked for; each open ask carries `canDecide` (may THIS person decide it, read now) and the
//                                                            `approval` (request id, revision and digest of the ask as it stands) the person decides it on
//   POST /v1/app/projects/{project}/setup-agent/host-decide   allow or refuse an address a run asked for: a company owner or admin, or the project's own administrator (`project.addresses.change`; either answer),
//                                                            through the approval gate, bound to the exact ask (its host and when it was asked). Allow puts the address on the project's allowed addresses in the same decision.
//
// Rules: the company is the caller's LIVE membership (the dev routes' `companyOf`); the project is read in that company only (another company's project of the same name is "project not found"); the standing is read live
// on every request, and again inside the decision. A person with no role on the project gets the same 404; a reader reads the journal; a change by a reader is 403 in fixed words.
import { AgentXError, agentXError, errorBody, routeNotServed, SetupHostSchema } from "@agentx/contracts";
import { z } from "zod";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import type { GateResult } from "../core/decisions/approval-gate.js";
import { readSetupJournal } from "../core/environment/journal.js";
import { addressesChangeAllows } from "../core/environment/host-approver.js";
import { HOST_ASK_REVISION, SETUP_HOST_KIND, hostAskDigest, hostAskSubjectId, hostDecisionRequestId, listHostAsks, readOpenHostAsk } from "../core/environment/host-ask.js";
import { readState } from "../core/environment/run-state.js";
import { SETUP_HOST_NEEDS_ADMIN, setupHostCardOf } from "./host-approval.js";
import { SETUP_RUN_NOT_ALLOWED, SETUP_RUN_PROJECT_NOT_FOUND, SETUP_RUN_UNREADABLE, standingOf, type HostedSetupRunInput } from "./standing.js";

export const SETUP_NO_HOST_WAITING = "That address is not waiting for a decision any more. Open the project's setup again.";
export const SETUP_PROOF_UNAVAILABLE = "Your approval could not be proved just now, so nothing was decided. Try again.";
export const SETUP_APPROVAL_UNAVAILABLE = "Approving an address isn't available on this install yet.";

const HostDecideBodySchema = z.object({
  /** The id the page was offered for this ask (`host-<hash>`, host-ask.ts `hostDecisionRequestId`): its own namespace, apart from task decisions' ids. */
  requestId: z.string().regex(/^host-[A-Za-z0-9_-]{2,122}$/u),
  host: SetupHostSchema,
  outcome: z.enum(["approve", "reject"]),
  /** The ask as the person saw it: its one revision and digest (the host and when it was asked). */
  seen: z.object({ revision: z.number().int().min(1), artifactDigest: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
  reason: z.string().max(500).optional(),
}).strict();

const PATH = /^\/v1\/app\/projects\/([^/]+)\/setup-agent\/(journal|host-decide)$/u;
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;

/** Whether this method and path is one of the two address-ask routes. */
export function isHostDecidePath(path: string, method: string): boolean {
  const match = PATH.exec(path);
  if (match === null) return false;
  return (method === "GET" && match[2] === "journal") || (method === "POST" && match[2] === "host-decide");
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));
const notFound = (): AgentXError => agentXError("NOT_FOUND", SETUP_RUN_PROJECT_NOT_FOUND);

function projectOf(raw: string): string {
  let project: string;
  try { project = decodeURIComponent(raw); } catch { throw notFound(); }
  if (!PROJECT_NAME.test(project)) throw notFound();
  return project;
}

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", "the request body is not JSON"); }
}

/** A gate's refusal as the route answers it: fixed words (the gate's own), the status by reason. */
function gateRefusal(result: Extract<GateResult, { status: "refused" }>): AgentXError {
  switch (result.reason) {
    case "stale": case "not_waiting": case "not_found": case "link_gone": return agentXError("CHANGE_STALE", result.detail);
    case "expired": return agentXError("REAUTH_REQUIRED", result.detail);
    case "proof_already_used": case "request_id_reused": return agentXError("IDEMPOTENCY_CONFLICT", result.detail);
    case "invalid": case "unsupported": case "invalid_outcome": return agentXError("CONFIG_INVALID", result.detail);
    default: return agentXError("FORBIDDEN", result.detail);
  }
}

/**
 * Allow or refuse an address the run asked for (L4-SF d, NETWORK-B): the person's live standing (a company owner or admin, or the project's administrator: `project.addresses.change`; either answer), the point's proof bound
 * to the exact ask, then the gate (which loads the ask again, re-checks the rule and the host's own refusal list on approval). The ask is found by the project and host the person named, in THIS company only.
 */
async function decideHost(input: HostedSetupRunInput, project: string, raw: unknown): Promise<BrokerResponse> {
  const approval = input.wiring.hostApproval;
  if (approval === undefined) throw agentXError("NOT_FOUND", SETUP_APPROVAL_UNAVAILABLE);
  const parsedBody = HostDecideBodySchema.safeParse(raw);
  if (!parsedBody.success) { const issue = parsedBody.error.issues[0]; throw agentXError("CONFIG_INVALID", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`); }
  const body = parsedBody.data;
  const { flow, companyId } = input;
  const personId = input.principal.personId;
  let who: Awaited<ReturnType<typeof approval.standing>>;
  try { who = await approval.standing(personId, project); } catch { throw agentXError("RUNTIME_UNAVAILABLE", SETUP_RUN_UNREADABLE); }
  if (!addressesChangeAllows(who)) throw agentXError("FORBIDDEN", SETUP_HOST_NEEDS_ADMIN);
  const host = body.host.toLowerCase();
  const ask = await readOpenHostAsk({ store: flow.store, now: input.now }, companyId, project, host);
  if (ask === undefined) throw agentXError("CHANGE_STALE", SETUP_NO_HOST_WAITING);
  // The decision is made on THIS ask as it stands: the id and the digest are the ones the broker derives from it, so a person's earlier look at another ask of the same host (an older one) decides nothing.
  if (body.requestId !== hostDecisionRequestId(ask) || body.seen.revision !== HOST_ASK_REVISION || body.seen.artifactDigest !== hostAskDigest(ask)) throw agentXError("CHANGE_STALE", SETUP_NO_HOST_WAITING);
  const subjectId = hostAskSubjectId(companyId, project, ask.host);
  const card = setupHostCardOf(subjectId, body.seen.artifactDigest);
  let credential: { method: string; token: string };
  try {
    credential = await approval.issueHost({ companyId, personId, requestId: body.requestId, kind: "setup_host", subjectId, revision: body.seen.revision, artifactDigest: body.seen.artifactDigest, outcome: body.outcome, card });
  } catch {
    throw agentXError("FORBIDDEN", SETUP_PROOF_UNAVAILABLE);
  }
  const result = await approval.gate.decide({
    companyId, kind: SETUP_HOST_KIND, subjectId, requestId: body.requestId, outcome: body.outcome, seen: body.seen,
    credentials: [{ method: credential.method, token: credential.token }], card, ...(body.reason === undefined ? {} : { reason: body.reason }),
  });
  if (result.status === "refused") throw gateRefusal(result);
  return json(200, { project, host: ask.host, decision: body.outcome === "approve" ? "approved" : "refused", replayed: result.status === "replayed" });
}

/** The run's journal and the addresses it asked for (an open ask carries what the person decides it on). */
async function journalOf(input: HostedSetupRunInput, project: string, latestRevision: number): Promise<BrokerResponse> {
  const { flow, companyId } = input;
  const after = Number(new URL(input.request.path, "http://core").searchParams.get("after") ?? "0");
  if (!Number.isInteger(after) || after < 0 || after > 400) throw agentXError("CONFIG_INVALID", "after: a journal position");
  const state = await readState({ store: flow.store, companyId, now: input.now, stopperName: async (by) => input.wiring.displayName?.(by) }, project, latestRevision);
  // An open ask carries what the person decides it on (L4-SF d): the id and digest of the ask as it stands, and whether THIS person may (a company owner or admin or the project's administrator, read now).
  const approval = input.wiring.hostApproval;
  let mayDecide = false;
  if (approval !== undefined) {
    try { mayDecide = addressesChangeAllows(await approval.standing(input.principal.personId, project)); } catch { mayDecide = false; }
  }
  const asks = (await listHostAsks({ store: flow.store, now: input.now }, companyId, project, ["open", "approved", "refused"])).slice(0, 50)
    .map((ask) => ({
      host: ask.host, status: ask.state, ...(ask.journalN === undefined ? {} : { journalN: ask.journalN }), ...(ask.from === undefined ? {} : { from: ask.from }),
      ...(ask.state === "open" && approval !== undefined ? { canDecide: mayDecide, approval: { requestId: hostDecisionRequestId(ask), revision: HOST_ASK_REVISION, artifactDigest: hostAskDigest(ask), kind: "setup_host", risk: "high" } } : {}),
    }));
  if (state.pointer === undefined) return json(200, { status: state.view.status, entries: [], hostAsks: asks });
  return json(200, { status: state.view.status, entries: await readSetupJournal({ store: flow.store }, { orgId: companyId, project, taskId: state.pointer.taskId }, after), hostAsks: asks });
}

/** One request on an address-ask path (`isHostDecidePath`), after the dev routes checked the company from membership. Always answers. */
export async function routeHostedHostDecide(input: HostedSetupRunInput): Promise<BrokerResponse> {
  try {
    const match = PATH.exec(input.path);
    if (match === null) throw routeNotServed();
    const project = projectOf(match[1]!);
    const standing = await standingOf(input, project);
    if (standing.access === "none") throw notFound();
    // The project is read in the caller's company only: another company's project of the same name is never this one.
    const latest = await input.flow.projects.latest(project);
    if (latest === undefined) throw notFound();
    if (input.request.method === "GET" && match[2] === "journal") return await journalOf(input, project, latest.definition.revision);
    if (input.request.method !== "POST" || match[2] !== "host-decide") throw routeNotServed();
    // A change: only a person who manages the project (a company owner or admin, or the project's administrator); a reader is refused in fixed words.
    if (standing.access !== "manage") throw agentXError("FORBIDDEN", SETUP_RUN_NOT_ALLOWED);
    return await decideHost(input, project, bodyOf(input.request));
  } catch (error) {
    if (error instanceof AgentXError) return errorAnswer(error);
    throw error;
  }
}
