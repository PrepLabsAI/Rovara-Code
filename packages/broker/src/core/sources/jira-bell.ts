// CONNECTORS J4 (design 6.2 and J0-JIRA-SPIKE-1213 item 5): Jira's webhook as a BELL, never a source of truth. An admin registers a webhook in Jira (Settings, System, WebHooks) with the address and the one-time secret the Connections card showed;
// Jira signs each delivery (`X-Hub-Signature: sha256=<hmac of the raw body>`). This file only:
//   - verifies the signature under THAT company's secret (the company is named by the address, but the name proves nothing: only the signature does), in constant time, over the raw bytes, and the freshness of Jira's own `timestamp`;
//   - names the delivery by Atlassian's own `X-Atlassian-Webhook-Identifier` (the claim key, so a redelivery is taken once);
//   - turns a good delivery into ONE intent, `look`: "read this company's Jira sources now". Nothing in the body is used: no key, no actor, no project, no text. The poll re-reads through the company's own connection.
// A forged body, a wrong secret, a stale one and a body for another company's secret change nothing. The tenant of the delivery is the company's own connected site, never a value from the body.
import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { JIRA_MANIFEST, OrgIdSchema } from "@agentx/contracts";
import type { InboundFace, SourceConnector } from "./connector.js";
import type { SourceConnections } from "./connections.js";
import { JIRA_CONNECTOR } from "./jira-source.js";

/** How far Jira's own timestamp (ms) may be from now. Jira retries for up to 15 minutes, so the window is generous; the claim is what stops a replay inside it. */
export const JIRA_BELL_WINDOW_MS = 15 * 60_000;
const MAX_BODY_BYTES = 1_048_576;
export const JIRA_BELL_WORDS = { refused: "the delivery is not a valid Jira delivery", notSetUp: "Jira webhooks are not set up" } as const;

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** Whether the signature header holds for the raw body under the secret: constant time, over the bytes as they arrived. */
function signatureHolds(headers: Readonly<Record<string, string | undefined>>, raw: string, secret: string): boolean {
  let supplied = "";
  for (const [name, value] of Object.entries(headers)) if (name.toLowerCase() === "x-hub-signature") { supplied = (value ?? "").trim().toLowerCase(); break; }
  return timingSafeEqual(digest(supplied), digest(`sha256=${createHmac("sha256", secret).update(raw, "utf8").digest("hex")}`));
}

/** Whether Jira's own `timestamp` (ms) is a fresh number. */
function stampIsFresh(raw: string, now: number): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return false; }
  const stamp = (parsed as { timestamp?: unknown } | null)?.timestamp;
  return typeof stamp === "number" && Number.isFinite(stamp) && Math.abs(now - stamp) <= JIRA_BELL_WINDOW_MS;
}

/** The delivery's claim key: Atlassian's own identifier (when it has the shape of one), else a hash of the body, always under the company. */
function claimIdOf(company: string, headers: Readonly<Record<string, string | undefined>>, raw: string): string {
  const identifier = Object.entries(headers).find(([name]) => name.toLowerCase() === "x-atlassian-webhook-identifier")?.[1];
  return typeof identifier === "string" && /^[A-Za-z0-9_.:-]{1,128}$/u.test(identifier) ? `${company}:${identifier}` : `${company}:${createHash("sha256").update(raw).digest("hex")}`;
}

export function jiraBellConnector(deps: { connections: Pick<SourceConnections, "connection" | "secret">; now?: () => number }): SourceConnector {
  const inbound: InboundFace = {
    words: JIRA_BELL_WORDS,
    async verify(delivery, now) {
      const refused = { ok: false, reason: "refused" } as const;
      if (delivery.rawBody === undefined || Buffer.byteLength(delivery.rawBody, "utf8") > MAX_BODY_BYTES) return refused;
      const company = OrgIdSchema.safeParse(delivery.query?.["c"]);
      if (!company.success) return refused;
      const row = await deps.connections.connection(company.data, JIRA_CONNECTOR);
      // No connection, or one that needs reconnecting, is the same answer as a wrong signature: nothing is said about which.
      if (row === undefined || row.state !== "working") return refused;
      const secret = await deps.connections.secret(company.data, JIRA_CONNECTOR, "webhook");
      if (secret === undefined || secret === "" || !signatureHolds(delivery.headers, delivery.rawBody, secret) || !stampIsFresh(delivery.rawBody, now)) return refused;
      return { ok: true, delivery: { id: claimIdOf(company.data, delivery.headers, delivery.rawBody), tenant: row.tenantId, parsed: { company: company.data }, raw: delivery.rawBody } };
    },
    // The body is never read past its signature: whatever it says, the bell is "look now".
    async normalise() { return [{ type: "look" }]; },
  };
  return { manifest: JIRA_MANIFEST, inbound };
}
