// What the live model gateway can do, asked of its own `/healthz` (pricing review PR 12, the deploy-order guard, both ways). The task limit rides on the task token as the claim `tlim`; task-token claims are
// strict, so a gateway that does not know the claim refuses every token that carries it. The broker therefore signs `tlim` only while EVERY gateway task says it knows it.
//
//   - Broker newer than the gateway, or a deploy in progress: a gateway task that does not say `taskLimit: true` (an old one, a draining one, one that does not answer) makes the answer "no", and a token without the
//     claim is signed. The broker's own checks (admission, the per-run stop, the owner's round) then hold the task to its limit, model access is never refused, and no task is unlimited.
//   - Gateway newer than the broker: the gateway reads a token with or without `tlim` (the claim is optional), so a token without it is accepted and the company's own cap still applies.
// The load balancer picks a gateway task per CONNECTION, so each question opens a new connection (never a kept-alive one) and the answer is yes only when several in a row all say yes: with an old task serving
// beside new ones, the chance that all of them reach new ones is small, and a yes is remembered for one minute only (a no for ten seconds). Deploying the gateway stack first closes the window completely.
import https from "node:https";
import { readGatewayUrl } from "./gateway-model-access.js";
import { GatewayReadFailedError, isTransientStatus, readMoney } from "./gateway-read-retry.js";

const ASKS = 6;
const KNOWN_FOR_MS = 60_000;
const UNKNOWN_FOR_MS = 10_000;
const TIMEOUT_MS = 2_000;
const BODY_MAX = 4_096;

/** One health request on its own new connection: the status and the body (cut at 4 KB), or undefined when nothing answered. */
export type HealthGet = (url: string, timeoutMs: number) => Promise<{ status: number; body: string } | undefined>;

export interface GatewayProbeInputs { gatewayUrl: string; get?: HealthGet | undefined; now?: () => number; timeoutMs?: number; asks?: number; /** MONEY-READ: the pause before an ask that got no answer is asked again, and where the read's lines go (tests shorten and keep them). */ pauseMs?: number; log?: ((entry: Record<string, unknown>) => void) | undefined }

/** The real request: a fresh agent per call (no kept-alive connection, so the load balancer chooses a gateway task each time), no redirect followed. */
const freshConnectionGet: HealthGet = (url, timeoutMs) => new Promise((resolve) => {
  try {
    const request = https.get(url, { agent: false, timeout: timeoutMs, headers: { accept: "application/json", connection: "close" } }, (response) => {
      const chunks: Buffer[] = []; let size = 0;
      response.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= BODY_MAX) chunks.push(chunk); else response.destroy(); });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", () => resolve(undefined));
      response.on("close", () => resolve(undefined));
    });
    request.on("timeout", () => { request.destroy(); resolve(undefined); });
    request.on("error", () => resolve(undefined));
  } catch { resolve(undefined); }
});

/** The facts `/healthz` states about a gateway task: `taskLimit` (the task's own limit from its token) and `sourcePin` (the company's allowed AI sources from its token and from the service calls that pick a source). */
export type GatewayCapability = "taskLimit" | "sourcePin";
const says = (answer: { status: number; body: string } | undefined, capability: GatewayCapability): boolean => {
  if (answer === undefined || answer.status !== 200) return false;
  try { const body = JSON.parse(answer.body) as Record<string, unknown> | null; return body !== null && typeof body === "object" && body[capability] === true; } catch { return false; }
};

/** Whether every gateway task enforces a task's own limit from its token. Cached (a minute when yes, ten seconds when not); concurrent askers share one round; never throws. */
export function createGatewayTaskLimitProbe(inputs: GatewayProbeInputs): () => Promise<boolean> {
  return createGatewayCapabilityProbe(inputs, "taskLimit");
}

/**
 * SOURCE-PIN: whether every gateway task reads the company's allowed sources (`srcs`) from the tokens Code signs. Same rules as the task limit's probe (a yes only when several asks in a row all say yes; a yes is kept for a minute, a no for
 * ten seconds), and the same deploy order: the gateway first, then Code. A no never unpins a pinned company: that is decided by the reader of the claim (gateway-source-pin.ts refuses before any yes, and after one keeps the last yes for a bounded time, then refuses), not by this probe, which only reports what the last asks said.
 */
export function createGatewaySourcePinProbe(inputs: GatewayProbeInputs): () => Promise<boolean> {
  return createGatewayCapabilityProbe(inputs, "sourcePin");
}

function createGatewayCapabilityProbe(inputs: GatewayProbeInputs, capability: GatewayCapability): () => Promise<boolean> {
  const now = inputs.now ?? Date.now;
  const get = inputs.get ?? freshConnectionGet;
  const url = `${inputs.gatewayUrl.replace(/\/+$/u, "")}/healthz`;
  let answer: { value: boolean; until: number } | undefined;
  let pending: Promise<boolean> | undefined;
  // MONEY-READ: each health ask goes through the shared client: one that got NO answer (nothing answered in time, a dropped connection, a 5xx, 408 or 429) is asked once more on a new connection, quickly; an answer that
  // says the capability is missing (or any other answer) is a no at once. So one slow or reset health answer on a fresh process no longer reads as "the gateway does not enforce it" (the source pin's refusal of every
  // pinned call, which the run-price read then reported as "does not know this model's price": W9 1215c, UAT-22 1215d).
  const healthOnce = async (): Promise<{ status: number; body: string } | undefined> => readMoney("gateway_capabilities", { timeoutMs: inputs.timeoutMs ?? TIMEOUT_MS, pauseMs: inputs.pauseMs, log: inputs.log, words: "the gateway's health could not be read" }, async ({ timeoutMs }) => {
    const answer = await get(url, timeoutMs).catch(() => undefined);
    if (answer === undefined) throw new GatewayReadFailedError("the gateway's health could not be read", { reason: "network" });
    if (isTransientStatus(answer.status)) throw new GatewayReadFailedError("the gateway's health could not be read", { reason: "status", status: answer.status });
    return answer;
  }).catch(() => undefined);
  const ask = async (): Promise<boolean> => {
    for (let i = 0; i < (inputs.asks ?? ASKS); i++) if (!says(await healthOnce(), capability)) return false;
    return true;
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

/** The source-pin probe for the install's own gateway, or none where no gateway is configured (no claim is then signed anywhere). */
export function gatewaySourcePinProbeFromEnvironment(env: NodeJS.ProcessEnv): (() => Promise<boolean>) | undefined {
  const gatewayUrl = readGatewayUrl(env);
  return typeof gatewayUrl === "string" ? createGatewaySourcePinProbe({ gatewayUrl }) : undefined;
}
