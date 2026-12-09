// Slack's signing check and the Slack secret, in a module that imports nothing of the contracts. The Slack Lambda's entry (slack-ack-handler.ts) answers a signed event from here
// alone, so the cold start of the Lambda does not wait for the zod schemas of @agentx/contracts to be built (COLDSTART-1208: that is about half of the 1.7 to 2.2 s of init). slack-ingress.ts
// re-exports these names, so every other caller is unchanged. Keep this file free of imports from ./lambda.js, @agentx/contracts and any module that reaches them: tests/contract/slack-ack-handler.test.ts
// measures the entry's module graph and fails if one comes back.
import { createHmac, timingSafeEqual } from "node:crypto";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

const SIGNATURE_WINDOW_SECONDS = 300;
const SECRET_CACHE_MILLISECONDS = 5 * 60 * 1_000;
/**
 * The oldest hand-off accepted: thirty minutes, how long Slack keeps a press's response URL. A press taken later could not tell the presser anything, so it is not taken (it goes to the failure queue and its alarm instead). An event's hand-off
 * is held to the same bound, so one rule covers both: an event whose copy is later than that has waited far longer than any ordinary delay, and goes to the same queue and alarm.
 * Shorter than Lambda keeps an asynchronous event (its default MaximumEventAge, six hours; control-plane.ts sets none), on purpose.
 */
const HANDED_OFF_MAX_AGE_MILLISECONDS = 30 * 60 * 1_000;
/** The clocks of two Lambda hosts differ by less than this; an ack time further ahead of the second host's clock than this is a forgery or a bug. */
const ACK_CLOCK_SKEW_MILLISECONDS = 2_000;

export interface SlackSecrets {
  signingSecret: string;
  botToken: string;
}

export function validSignature(
  signingSecret: string,
  timestamp: string | undefined,
  signature: string | undefined,
  rawBody: string,
  nowMilliseconds: number,
): boolean {
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(Math.floor(nowMilliseconds / 1_000) - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS) return false;
  const expected = Buffer.from(`v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`);
  const provided = Buffer.from(signature);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

/**
 * The same check for a request the Slack Lambda's entry verified and acknowledged, run again by the handed-off copy of the entry (a task button press or a Slack event, slack-ack-presses.ts), which may run after the five minutes Slack's
 * signature is good for (the asynchronous invoke waited: a throttled account, a retry). The window check is made against the time the entry recorded when it took the request (`ackedAtMilliseconds`), not against now. The HMAC still
 * covers Slack's original timestamp and the body, so nothing can be changed; and the recorded time is itself held to the same rules the entry's own check held the request to:
 *  - it is within five minutes of the signed timestamp (`validSignature`, the same window), so a request can be accepted only with the very window Slack signed it for;
 *  - it is not in the future (two seconds of clock difference between hosts allowed), and not older than Slack keeps the press's response URL (thirty minutes), so no press is taken that could no longer answer the presser.
 * Why a forged ack time does not open replay to an outside caller: the ack time is read only from a hand-off event, and an HTTP caller cannot write one. API Gateway builds the event the Lambda receives (the caller supplies the path,
 * headers and body only), so the hand-off's top-level fields (`source`, `kind`, `ackedAt`) are never the caller's, and a hand-off is recognised only without a `requestContext`, which API Gateway always adds (slack-ack-presses.ts).
 * Every request that does come from outside is checked with the current time (`validSignature` with now) by the entry and by the whole ingress, never with a time read from the request. Only a principal that may invoke this function
 * directly (its own execution role through the self-invoke grant, an administrator) can send a hand-off, and with a forged ack time it can replay only a request Slack signed in the last thirty-five minutes (the bounds above) that it already
 * holds, whose press is judged again by the core and taken once per press key (a Stop keeps Slack's click time and so is a second stop, which is harmless), and whose event is claimed once by Slack's event_id (the ingress's `claimEvent`,
 * kept fourteen days; the channel API's own claim, a day), so a replayed event inside that window is a duplicate. Before, it could replay one signed in the last five minutes.
 */
export function validSignatureAtAck(
  signingSecret: string,
  timestamp: string | undefined,
  signature: string | undefined,
  rawBody: string,
  ackedAtMilliseconds: unknown,
  nowMilliseconds: number,
): boolean {
  if (typeof ackedAtMilliseconds !== "number" || !Number.isFinite(ackedAtMilliseconds)) return false;
  if (ackedAtMilliseconds > nowMilliseconds + ACK_CLOCK_SKEW_MILLISECONDS) return false;
  if (nowMilliseconds - ackedAtMilliseconds > HANDED_OFF_MAX_AGE_MILLISECONDS) return false;
  return validSignature(signingSecret, timestamp, signature, rawBody, ackedAtMilliseconds);
}

export function parseSlackSecrets(secretString: string): SlackSecrets {
  const value = asRecord(JSON.parse(secretString));
  if (typeof value.signingSecret !== "string" || value.signingSecret.length < 16) {
    throw new Error("Slack secret must contain a signingSecret");
  }
  if (typeof value.botToken !== "string" || !value.botToken.startsWith("xoxb-")) {
    throw new Error("Slack secret must contain an xoxb- botToken");
  }
  return { signingSecret: value.signingSecret, botToken: value.botToken };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The Slack secret, read once and kept five minutes (a failed read is forgotten at once, so the next request reads again). */
export function cachedSlackSecrets(env: Readonly<Record<string, string | undefined>>): () => Promise<SlackSecrets> {
  const clientConfiguration = env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION };
  const secretsManager = new SecretsManagerClient(clientConfiguration);
  let cached: { secrets: Promise<SlackSecrets>; loadedAt: number } | undefined;
  return () => {
    if (!cached || Date.now() - cached.loadedAt > SECRET_CACHE_MILLISECONDS) {
      // Read when the secret is first wanted, not when the Lambda starts, as the whole ingress always did (it made this reader with the first request it served).
      const secretArn = env.SLACK_SECRET_ARN;
      if (!secretArn) throw new Error("SLACK_SECRET_ARN is required");
      const loading = secretsManager.send(new GetSecretValueCommand({ SecretId: secretArn })).then((response) => {
        if (!response.SecretString) throw new Error("Slack secret is empty");
        return parseSlackSecrets(response.SecretString);
      });
      cached = { secrets: loading, loadedAt: Date.now() };
      loading.catch(() => {
        cached = undefined;
      });
    }
    return cached.secrets;
  };
}
