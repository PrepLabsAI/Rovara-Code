// What the live model gateway can do, asked of its own `/healthz` (pricing review PR 12, the deploy-order guard). The task limit rides on the task token as the claim `tlim`; task-token claims are strict, so a gateway
// older than this broker would refuse every token that carries it. The broker therefore signs `tlim` only once the gateway says it knows it (`taskLimit: true` in its health answer). Asked and not answered, or
// answered without it, the token carries no `tlim` and the task is held to its limit by the broker's own checks alone (admission, the per-run stop, the owner's round): a coarser hold, never an unlimited task and
// never a refused run. Deploy order is therefore safe either way; the gateway first gives the exact per-call enforcement.
import { readGatewayUrl } from "./gateway-model-access.js";

const KNOWN_FOR_MS = 5 * 60_000;
const UNKNOWN_FOR_MS = 15_000;
const TIMEOUT_MS = 2_000;

export interface GatewayProbeInputs { gatewayUrl: string; fetch?: typeof globalThis.fetch | undefined; now?: () => number; timeoutMs?: number }

/** Whether the gateway enforces a task's own limit from its token. Cached (five minutes when yes, fifteen seconds when not); concurrent askers share one request; never throws. */
export function createGatewayTaskLimitProbe(inputs: GatewayProbeInputs): () => Promise<boolean> {
  const now = inputs.now ?? Date.now;
  let answer: { value: boolean; until: number } | undefined;
  let pending: Promise<boolean> | undefined;
  const ask = async (): Promise<boolean> => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), inputs.timeoutMs ?? TIMEOUT_MS);
    try {
      const response = await (inputs.fetch ?? fetch)(`${inputs.gatewayUrl.replace(/\/+$/u, "")}/healthz`, { method: "GET", redirect: "error", signal: abort.signal, headers: { accept: "application/json" } });
      if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); return false; }
      const body = (await response.json()) as { taskLimit?: unknown } | null;
      return body !== null && typeof body === "object" && body.taskLimit === true;
    } catch { return false; } finally { clearTimeout(timer); }
  };
  return async () => {
    if (answer !== undefined && answer.until > now()) return answer.value;
    pending ??= ask().then((value) => { answer = { value, until: now() + (value ? KNOWN_FOR_MS : UNKNOWN_FOR_MS) }; return value; }).finally(() => { pending = undefined; });
    return pending;
  };
}

/** The probe for the install's own gateway (its configured address), or none where no gateway is configured: no limit is then signed into any token. */
export function gatewayTaskLimitProbeFromEnvironment(env: NodeJS.ProcessEnv): (() => Promise<boolean>) | undefined {
  const gatewayUrl = readGatewayUrl(env);
  return typeof gatewayUrl === "string" ? createGatewayTaskLimitProbe({ gatewayUrl }) : undefined;
}
