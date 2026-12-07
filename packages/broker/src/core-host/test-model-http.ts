// The broker's caller of the gateway's "Test this model" route (model-gateway test-model-route.ts: `POST /v1/service/companies/<companyId>/test-model`). The broker is the route's ONLY caller: it signs a
// service token for the company with the install's task key (the same signer and claims as the offered-models read, `signServiceToken`), with the test route's own audience, fresh for every call (a new
// `jti`, which the gateway spends once on a confirm). Who may ask (a company owner or admin, read live) and the single use of a confirmed preview are decided by the broker route before this is called
// (aws/company-test-model-routes.ts); the gateway re-prices, spends the token's one use and audits the request and its result.
//
// The answer is the gateway's status and JSON body, read within a size limit and a time limit. Anything else (no answer in time, too large, not JSON) throws fixed words: never the gateway's text, a
// URL, a token or a cause.
import { OrgIdSchema } from "@agentx/contracts";
import type { TokenSigner } from "../developer/tokens.js";
import { readGatewayUrl } from "./gateway-model-access.js";
import { adminOfferedModelsFromEnvironment, boundedText, signServiceToken, type TaskKeyTokens } from "./offered-models-http.js";
import type { SourcePinReader } from "../core/model-gateway/token.js";

/** The gateway's audience for the test route (model-gateway test-model-route.ts TEST_MODEL_AUDIENCE; a contract test holds the two equal). */
export const TEST_MODEL_AUDIENCE = "rovara-model-gateway-test-model";
/** The most of an answer that is read (the gateway's answers are a few hundred bytes). */
export const TEST_MODEL_BODY_MAX_BYTES = 4_096;
/** The longest the broker waits. Under the API's own limit; the gateway's provider call has its own (30 s), and its audit rows stand whether or not the broker heard the answer. */
export const TEST_MODEL_HTTP_TIMEOUT_MS = 25_000;
export const TEST_MODEL_CALL_FAILED = "the model test could not be run just now";

export const TEST_MODEL_PROVIDERS = ["openai", "anthropic", "openrouter"] as const;
export type TestModelProvider = (typeof TEST_MODEL_PROVIDERS)[number];
/** What the gateway is asked: a preview (no `confirm`), or the confirmed call with the cost the person was shown. */
export interface TestModelAsk { provider: TestModelProvider; model: string; confirm?: true; costMicros?: number }
export type GatewayTestModel = (companyId: string, ask: TestModelAsk) => Promise<{ status: number; body: unknown }>;

const failed = (): Error => new Error(TEST_MODEL_CALL_FAILED);

/** The company's "Use AI from" source each test provider stands for (the gateway's own source names). */
const SOURCE_OF_PROVIDER: Readonly<Record<TestModelProvider, string>> = { openai: "openai_key", anthropic: "anthropic_key", openrouter: "openrouter_key" };
/** What a pinned company is told when its choice leaves the tested provider's key out (the route turns it into its refused view). */
export const TEST_MODEL_SOURCE_NOT_ALLOWED = { status: 403, body: { state: "refused", reason: "source_not_allowed" } } as const;

export interface TestModelHttpInputs { gatewayUrl: string; issuer: string; signer: TokenSigner;
  /** SOURCE-PIN: the company's allowed AI sources. The test sends one small request on the company's own key, so for a pinned company whose list leaves that provider's key out nothing is signed or sent (a pin that cannot be read fails the call, never reads as "no pin"). */
  sourcePin?: SourcePinReader | undefined; fetch?: typeof fetch; now?: () => number; timeoutMs?: number }

export function gatewayTestModel(input: TestModelHttpInputs): GatewayTestModel {
  const origin = input.gatewayUrl.replace(/\/+$/u, "");
  return async (companyId, ask) => {
    // The company is checked before anything is signed or sent: the path and the token can only ever name a well-formed company id.
    const checked = OrgIdSchema.safeParse(companyId);
    if (!checked.success) throw failed();
    const company: string = checked.data;
    if (input.sourcePin !== undefined) {
      let pin: readonly string[] | undefined;
      try { pin = await input.sourcePin(company); } catch { throw failed(); }
      if (pin !== undefined && !pin.includes(SOURCE_OF_PROVIDER[ask.provider])) return TEST_MODEL_SOURCE_NOT_ALLOWED;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(failed()); }, input.timeoutMs ?? TEST_MODEL_HTTP_TIMEOUT_MS); });
    const call = async (): Promise<{ status: number; body: unknown }> => {
      const token = await signServiceToken(input, company, TEST_MODEL_AUDIENCE);
      const body = JSON.stringify({ provider: ask.provider, model: ask.model, ...(ask.confirm === true ? { confirm: true, costMicros: ask.costMicros } : {}) });
      const response = await (input.fetch ?? fetch)(`${origin}/v1/service/companies/${company}/test-model`, {
        method: "POST", redirect: "error", signal: controller.signal, headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${token}` }, body,
      });
      return { status: response.status, body: JSON.parse(await boundedText(response, TEST_MODEL_BODY_MAX_BYTES)) as unknown };
    };
    try { return await Promise.race([call(), deadline]); } catch { throw failed(); }
    finally { clearTimeout(timer); deadline.catch(() => undefined); }
  };
}

/** The caller of a deployment: wherever the gateway's origin is configured and the install has a task-token signer and issuer. Absent: the route is not served. */
export function gatewayTestModelFromEnvironment(env: NodeJS.ProcessEnv, taskTokens: () => TaskKeyTokens | undefined, fetchImpl?: typeof fetch): GatewayTestModel | undefined {
  const gatewayUrl = readGatewayUrl(env);
  if (typeof gatewayUrl !== "string") return undefined;
  return async (companyId, ask) => {
    let tokens: TaskKeyTokens | undefined;
    try { tokens = taskTokens(); } catch { throw failed(); }
    if (tokens === undefined || typeof tokens.issuer !== "string" || tokens.issuer === "") throw failed();
    return await gatewayTestModel({ gatewayUrl, issuer: tokens.issuer, signer: tokens.signer, ...(tokens.sourcePin === undefined ? {} : { sourcePin: tokens.sourcePin }), ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) })(companyId, ask);
  };
}

/**
 * The company model routes' two gateway calls (its live offered list, and "Test this model") from one read of the install's settings: both are set only where the gateway's origin is, and both sign with the same
 * task-token signer.
 */
export function companyModelGatewaysFromEnvironment(env: NodeJS.ProcessEnv, taskTokens: () => TaskKeyTokens | undefined, fetchImpl?: typeof fetch): {
  offered: ReturnType<typeof adminOfferedModelsFromEnvironment>; testModel: GatewayTestModel | undefined;
} {
  return { offered: adminOfferedModelsFromEnvironment(env, taskTokens, fetchImpl), testModel: gatewayTestModelFromEnvironment(env, taskTokens, fetchImpl) };
}
