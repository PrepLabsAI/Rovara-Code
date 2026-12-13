// AI behaviour checks on a hosted install: the broker's `promptChecksAccess` (task-flow/deps.ts; read at build-step/prompt-checks-part.ts). It learns the project's OWN AI source from the model gateway, the way `eval-authority-http.ts` does,
// and builds what a CHECKS dispatch carries as `promptChecks.access`: the product row the app's calls go to, the "Runs on" word, the whole-stage hold keyed to the approved plan, and the judges.
//
//   1. POST <gateway>/v1/product/eval/cap   (the eval authority adapter's cap read: same service token, aud "rovara-model-gateway-eval-cap", cid = the company asked about)
//        body exactly {"company", "project"}
//        200 {"company", "project", "monthlyCapMicros", "connected"?, "access"?: {"row", "budget": {"calls", "costMicros"}}}
//      `connected: false` is "no key" (the project has no AI source connected: "Couldn't check: no AI key is connected"). A source that is connected carries `access` (the gateway's product-key row and the project's eval budget,
//      `ProductKeyStore.evalFor`). Anything else (a non-200, a redirect, an oversized or unparseable body, another company's or project's answer, a fault, the timeout, a gateway too old to say `access`) is undefined: "not connected".
//
//   2. The hold. `selection: "plan:<digest>"`, `inputsDigest: <digest>`, and the caps: the project's eval budget, never more than what is LEFT of the task's prompt-check cap (400 calls, $4 across its runs: PROMPT_CHECK_LIMITS, less the
//      `spentMicros` of its earlier runs, review 2134). The cap is also what the claim says.
//
//   3. The claim (PLAN-APPROVAL-CLAIM). The gateway holds no plan or task record, and the stored spend approval is Cloud's and the project's, so a plan-keyed hold is approved by what THIS broker says: a signed, short-lived claim with the
//      company, the project, the task, the plan's digest, the cap and an expiry about the checks step's time cap. It is signed with the install's task key through the same signer every broker-to-gateway call uses (`signServiceToken`, a
//      token kind of its own: typ "rovara-plan-approval+jwt", aud "rovara-model-gateway-plan-approval"), travels in the dispatch beside the hold, and is sent by the worker with the hold. The gateway (`plan-approval-claim.ts`) grants a hold no larger
//      than the claim's cap and no longer than its expiry, and refuses a bad signature, an expired claim, another company, project, task or digest.
//
//   4. The judges: the task's own model route (the one every step of the task is dispatched with, `modelAccess.route()`), as one candidate with no key slot of its own (it is called with the checks step's own model key). It is the customer's chosen
//      Coding AI source, so the judge's call is the task's own paid call. The worker prefers another vendor family when it is offered more than one; offered one, it says so (the same-family note) and the run cannot be Proven.
//
// Never throws: any fault is "not connected" (a run that cannot happen says why; it never blocks a task).
import { OrgIdSchema, PRODUCT_FAMILIES, PRODUCT_ROWS, PROMPT_CHECK_LIMITS, type InvocationModelRoute, type ProductRow } from "@agentx/contracts";
import { z } from "zod";
import type { PromptChecksAccess, TaskFlowDeps } from "../core/task-flow/deps.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import type { TokenSigner } from "../developer/tokens.js";
import { EVAL_AUTHORITY_BODY_MAX_BYTES } from "./eval-authority-http.js";
import { readGatewayModelAccess } from "./gateway-model-access.js";
import { boundedText, signServiceToken } from "./offered-models-http.js";

/** The cap route (the eval authority adapter's own read; the audience is the gateway's). */
export const PROMPT_ACCESS_CAP_PATH = "/v1/product/eval/cap";
export const PROMPT_ACCESS_CAP_AUDIENCE = "rovara-model-gateway-eval-cap";
/** The plan-approval claim's token kind (the gateway's `PLAN_APPROVAL_TOKEN_TYPE` and `PLAN_APPROVAL_AUDIENCE`; a test holds them equal). */
export const PLAN_APPROVAL_TOKEN_TYPE = "rovara-plan-approval+jwt";
export const PLAN_APPROVAL_AUDIENCE = "rovara-model-gateway-plan-approval";
/** The selection a plan-keyed hold names (the gateway's `PLAN_SELECTION_PREFIX`). */
export const PLAN_SELECTION_PREFIX = "plan:";
/** How long a claim lives: about the checks step's time cap, and never past the gateway's longest (`PLAN_APPROVAL_MAX_SECONDS`). The stage the gateway holds ends with it. */
export const PLAN_CLAIM_SECONDS = 60 * 60;
/** The whole ask (signing, request and body) in at most this long. */
export const PROMPT_ACCESS_HTTP_TIMEOUT_MS = 3_000;

const ProjectSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u);
const CapAnswerSchema = z.object({
  company: OrgIdSchema, project: ProjectSchema, monthlyCapMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), connected: z.boolean().optional(),
  access: z.object({ row: z.enum(PRODUCT_ROWS), budget: z.object({ calls: z.number().int().min(1).max(100_000), costMicros: z.number().int().min(1).max(100_000_000_000) }).strict() }).strict().optional(),
}).strict();

export interface PromptChecksAccessInputs {
  /** The gateway's https origin (ROVARA_CORE_MODEL_GATEWAY_URL, already checked). */
  gatewayUrl: string;
  /** The install's sign-in issuer (DEVELOPER_TOKEN_ISSUER), whose JWKS publishes the task key. */
  issuer: string;
  /** The task key's signer (`taskKeySigner`). */
  signer: TokenSigner;
  /** The company this broker serves. */
  companyId: string;
  /** The task's own model route (the flow's `modelAccess.route()`): the judge. Undefined or a fault: no judge is offered (an exact-rule run needs none). */
  judgeRoute?: () => Promise<InvocationModelRoute | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

/** The project's connection and budget, from the gateway: "no_key" for a project with no AI source, undefined for anything not answered. */
async function askGateway(input: PromptChecksAccessInputs, company: string, project: string): Promise<{ row: ProductRow; budget: { calls: number; costMicros: number } } | "no_key" | undefined> {
  const asked = { company, project };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(undefined); }, input.timeoutMs ?? PROMPT_ACCESS_HTTP_TIMEOUT_MS); });
  const ask = async (): Promise<{ row: ProductRow; budget: { calls: number; costMicros: number } } | "no_key" | undefined> => {
    const token = await signServiceToken(input, company, PROMPT_ACCESS_CAP_AUDIENCE);
    const response = await (input.fetch ?? fetch)(`${input.gatewayUrl.replace(/\/+$/u, "")}${PROMPT_ACCESS_CAP_PATH}`, {
      method: "POST", redirect: "error", signal: controller.signal, body: JSON.stringify(asked),
      headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${token}` },
    });
    if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); return undefined; }
    const parsed = CapAnswerSchema.safeParse(JSON.parse(await boundedText(response, EVAL_AUTHORITY_BODY_MAX_BYTES)));
    if (!parsed.success || parsed.data.company !== company || parsed.data.project !== project) return undefined;
    if (parsed.data.connected === false) return "no_key";
    return parsed.data.connected === true && parsed.data.access !== undefined ? { row: parsed.data.access.row, budget: parsed.data.access.budget } : undefined;
  };
  try { return await Promise.race([ask(), deadline]); } catch { return undefined; }
  finally { clearTimeout(timer); }
}

/**
 * The plan-approval claim for one task's checks: a token of its own kind signed with the task key. Throws (fixed words) for anything the signer refuses; the caller reads that as "not connected".
 */
export async function signPlanApprovalClaim(input: Pick<PromptChecksAccessInputs, "issuer" | "signer" | "now">, claim: { company: string; project: string; taskId: string; digest: string; maxCalls: number; maxCostMicros: number }): Promise<string> {
  return signServiceToken(input, claim.company, PLAN_APPROVAL_AUDIENCE, {
    typ: PLAN_APPROVAL_TOKEN_TYPE, lifetimeSeconds: PLAN_CLAIM_SECONDS,
    claims: { pid: claim.project, tid: claim.taskId, dig: claim.digest, calls: claim.maxCalls, cost: claim.maxCostMicros },
  });
}

/** The words a row is known by in the "Runs on" line (the row's own label). */
const runsOnOf = (row: ProductRow): string => PRODUCT_FAMILIES[row].label;

/** The flow's `promptChecksAccess` for one company, over the gateway. */
export function promptChecksAccessOver(input: PromptChecksAccessInputs): (task: TaskRecord, ask: { digest: string; spentMicros?: number }) => Promise<PromptChecksAccess | "no_key" | undefined> {
  return async (task, ask) => {
    try {
      const company = OrgIdSchema.safeParse(input.companyId);
      const project = ProjectSchema.safeParse(task?.project);
      if (!company.success || !project.success || typeof ask?.digest !== "string" || !/^[a-f0-9]{64}$/u.test(ask.digest) || typeof task.taskId !== "string" || task.taskId === "") return undefined;
      // Review 2134: what is LEFT of the task's prompt-check cap after its earlier runs (a spend that is not a whole, non-negative number is no answer). Nothing left: no claim is minted.
      const spent = ask.spentMicros ?? 0;
      if (!Number.isSafeInteger(spent) || spent < 0) return undefined;
      const room = PROMPT_CHECK_LIMITS.appCostMicros - spent;
      if (room < 1) return undefined;
      const found = await askGateway(input, company.data, project.data);
      if (found === undefined || found === "no_key") return found;
      // The caps: the project's own budget, and never more than what is left of a task's AI behaviour checks spend. The claim says the same two numbers, so the gateway holds no more than that.
      const maxCalls = Math.min(found.budget.calls, PROMPT_CHECK_LIMITS.appCalls);
      const maxCostMicros = Math.min(found.budget.costMicros, room);
      const claim = await signPlanApprovalClaim(input, { company: company.data, project: project.data, taskId: task.taskId, digest: ask.digest, maxCalls, maxCostMicros });
      const route = await input.judgeRoute?.().catch(() => undefined);
      const judges: PromptChecksAccess["judges"] = [];
      const model = route?.catalog;
      if (route !== undefined && typeof model === "string" && model.length >= 1 && model.length <= 128) judges.push({ model, modelRoute: route });
      return {
        row: found.row, runsOn: runsOnOf(found.row),
        hold: { company: company.data, project: project.data, selection: `${PLAN_SELECTION_PREFIX}${ask.digest}`, inputsDigest: ask.digest, maxCalls, maxCostMicros, claim },
        judges,
      };
    } catch { return undefined; }
  };
}

export interface HostedPromptChecksOptions {
  env: NodeJS.ProcessEnv;
  /** The install's task-key signer and issuer (the same reader every gateway call of this root signs with). */
  taskTokens: (() => { signer: TokenSigner; issuer: string } | undefined) | undefined;
  /** The flow's deps: `promptChecksAccess` is set on them, and the judge is `modelAccess.route()`. */
  flow: Pick<TaskFlowDeps, "modelAccess"> & { promptChecksAccess?: TaskFlowDeps["promptChecksAccess"] };
  companyId: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * The hosted composition root's wiring: `flow.promptChecksAccess` where the model gateway is configured (ROVARA_CORE_MODEL_GATEWAY_URL with its agent model, checked) and the broker can sign with its task key; otherwise nothing is set and the
 * checks read "not connected" exactly as before. The signer is asked at each use, like every other gateway call of the root.
 */
export function wireHostedPromptChecks(options: HostedPromptChecksOptions): void {
  const settings = readGatewayModelAccess(options.env);
  if (settings === undefined || "problem" in settings) return;
  options.flow.promptChecksAccess = async (task, ask) => {
    const tokens = options.taskTokens?.();
    if (tokens === undefined || typeof tokens.issuer !== "string" || tokens.issuer === "" || typeof tokens.signer?.sign !== "function" || typeof tokens.signer.publicJwk !== "function") return undefined;
    const access = promptChecksAccessOver({
      gatewayUrl: settings.gatewayUrl, issuer: tokens.issuer, signer: tokens.signer, companyId: options.companyId,
      judgeRoute: async () => options.flow.modelAccess?.route(),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(options.now === undefined ? {} : { now: options.now }),
    });
    return access(task, ask);
  };
}
