// The provider key test (Rovara-cloud#308, widened by PRODUCT-AI S1): run before a key is sealed, on connect and on rotate, so a wrong
// key is refused on the settings page instead of at its first call. One module for every provider and every owner: a company's coding
// (learning) key and a project's product key get the same test.
//
// One free, read-only, authenticated GET per provider. It costs nothing, sends no prompt and reads nothing about the company. The host
// and path are fixed; no redirect is followed; the call has a deadline. The answer is one of three words:
//   ok           the provider knows the key and it is active.
//   refused      the provider does not know the key, or it was revoked or expired.
//   unavailable  anything else (rate limit, outage, odd answer): nothing is saved and the admin is asked to try again (fail closed).
// The key is never logged, returned or put in an error.
//
//   openai      GET api.openai.com/v1/models              200 or 403 ok (a key restricted from listing models may still call Chat
//                                                         Completions); 401 refused.
//   openrouter  GET openrouter.ai/api/v1/key              200 ok; 401 refused.
//   anthropic   GET api.anthropic.com/v1/models           200 ok; 401 refused.
//   gemini      GET generativelanguage.googleapis.com/v1beta/models
//                                                         200 ok; 400 with Google's invalid-key words, or 403, refused (AI Studio
//                                                         answers a bad key with 400, not 401; a 403 is a key Google blocked).
// [NV] the OpenRouter, Anthropic and Gemini status codes for a revoked key are read from each provider's documentation and are proven
// with real keys on beta (PRODUCT-AI-DESIGN-V2 S1); the table below is the one place to change.
export type KeyCheckProvider = "openai" | "openrouter" | "anthropic" | "gemini";
export type KeyCheckResult = "ok" | "refused" | "unavailable";
export type ProviderKeyCheck = (provider: KeyCheckProvider, key: string) => Promise<KeyCheckResult>;

/** How long the test may take before it answers unavailable. */
export const KEY_CHECK_TIMEOUT_MS = 10_000;
/** Google's words for an invalid API key (read only to classify, never echoed; learning-route.ts reads the same words). */
export const GOOGLE_KEY_INVALID = /API_KEY_INVALID|API key not valid|API key expired/iu;
const GOOGLE_BODY_BYTES = 4096;

interface Probe { url: string; headers(key: string): Record<string, string>; classify(status: number, body: () => Promise<string>): Promise<KeyCheckResult> }
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const byStatus = (ok: readonly number[], refused: readonly number[]) => async (status: number): Promise<KeyCheckResult> => ok.includes(status) ? "ok" : refused.includes(status) ? "refused" : "unavailable";

export const KEY_CHECKS: Readonly<Record<KeyCheckProvider, Probe>> = {
  openai: { url: "https://api.openai.com/v1/models", headers: bearer, classify: byStatus([200, 403], [401]) },
  openrouter: { url: "https://openrouter.ai/api/v1/key", headers: bearer, classify: byStatus([200], [401]) },
  anthropic: { url: "https://api.anthropic.com/v1/models", headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }), classify: byStatus([200], [401]) },
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/models", headers: (key) => ({ "x-goog-api-key": key }),
    async classify(status, body) {
      if (status === 200) return "ok";
      if (status === 403) return "refused";
      return status === 400 && GOOGLE_KEY_INVALID.test(await body()) ? "refused" : "unavailable";
    },
  },
};
/** The providers whose keys this module tests (the store tests nothing else here: Vertex and Bedrock have their own tests, an endpoint is the company's). */
export const KEY_CHECKED_PROVIDERS = Object.keys(KEY_CHECKS) as readonly KeyCheckProvider[];
export const isKeyChecked = (provider: string): provider is KeyCheckProvider => Object.hasOwn(KEY_CHECKS, provider);

export function providerKeyCheck(options: { fetch?: typeof fetch; timeoutMs?: number } = {}): ProviderKeyCheck {
  const send = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? KEY_CHECK_TIMEOUT_MS;
  return async (provider, key) => {
    const probe = isKeyChecked(provider) ? KEY_CHECKS[provider] : undefined;
    if (probe === undefined) return "unavailable";
    try {
      const response = await send(probe.url, { method: "GET", headers: { ...probe.headers(key), accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      // The body is read only for Google's invalid-key words (a small error answer, read whole under the same deadline and cut to GOOGLE_BODY_BYTES for the match); otherwise it is drained so the connection is released.
      let read = false;
      const body = async () => { read = true; try { return (await response.text()).slice(0, GOOGLE_BODY_BYTES); } catch { return ""; } };
      const result = await probe.classify(response.status, body);
      if (!read) await response.body?.cancel().catch(() => undefined);
      return result;
    } catch {
      return "unavailable";
    }
  };
}
