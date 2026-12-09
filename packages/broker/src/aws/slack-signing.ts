// Slack's signing check and the Slack secret, in a module that imports nothing of the contracts. The Slack Lambda's entry (slack-ack-handler.ts) answers a signed event from here
// alone, so the cold start of the Lambda does not wait for the zod schemas of @agentx/contracts to be built (COLDSTART-1208: that is about half of the 1.7 to 2.2 s of init). slack-ingress.ts
// re-exports these names, so every other caller is unchanged. Keep this file free of imports from ./lambda.js, @agentx/contracts and any module that reaches them: tests/contract/slack-ack-handler.test.ts
// measures the entry's module graph and fails if one comes back.
import { createHmac, timingSafeEqual } from "node:crypto";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

const SIGNATURE_WINDOW_SECONDS = 300;
const SECRET_CACHE_MILLISECONDS = 5 * 60 * 1_000;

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
