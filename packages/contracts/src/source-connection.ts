// CONNECTORS F3 (design 3.9): what ONE connection card shows on the company's Connections screen, generated from the source's manifest and its live status. A new source is a manifest, never new screen code. The card carries
// no secret: a connect form's `secret` field is sent to Rovara once and never comes back; the status shows when the connection was last checked and nothing else about the credential.
// Depends on nothing but zod and the manifest.
import { z } from "zod";
import { ConnectorIdSchema, ManifestFieldSchema, SOURCE_LINK_METHODS, SOURCE_SHAPES, type SourceManifest } from "./source-connector.js";

/** `unavailable`: the status could not be read just now. A card never guesses a state it could not read. */
export const CONNECTION_STATES = ["working", "needs_reconnect", "disconnected", "unavailable"] as const;
export type ConnectionState = (typeof CONNECTION_STATES)[number];

/** What a connection record holds that a screen may show (no token, no secret). */
export interface ConnectionStatus {
  state: ConnectionState;
  /** The workspace or site the company is connected to: its id and the name people know it by. */
  tenant?: { id: string; label: string } | undefined;
  connectedBy?: string | undefined;
  /** The connector's name for the person (never an id), when one is known. */
  connectedByName?: string | undefined;
  connectedAt?: string | undefined;
  /** When the connection was last checked live (`whoami`). */
  checkedAt?: string | undefined;
  /** One fixed sentence when the connection needs attention (words Rovara wrote; nothing from the tool or a person). */
  notice?: string | undefined;
  /** The address an admin pastes into the tool and the one-time secret, only for a source whose setup asks for it, and only on the answer that made them. */
  webhook?: { address: string } | undefined;
}

export const ConnectionCardSchema = z.object({
  connector: ConnectorIdSchema,
  label: z.string().min(1).max(40),
  shape: z.enum(SOURCE_SHAPES),
  nouns: z.object({ tenant: z.string(), container: z.string(), item: z.string().optional() }),
  state: z.enum(CONNECTION_STATES),
  tenant: z.object({ id: z.string(), label: z.string() }).optional(),
  connectedAt: z.string().optional(),
  /** Who connected it, by the name of a person still in the company (absent otherwise). */
  connectedBy: z.string().max(200).optional(),
  /** How work arrives from this source: by webhook, by poll, or both (the card can say "within 2 minutes" for a poll). */
  inbound: z.object({ mode: z.enum(["webhook", "poll", "webhook_and_poll"]) }).optional(),
  checkedAt: z.string().optional(),
  notice: z.string().max(1000).optional(),
  /** How the person connects: a redirect to the tool (`redirect`, `install`) or a form of fields (`form`). */
  connect: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("redirect"), host: z.string() }),
    z.object({ kind: z.literal("install"), host: z.string() }),
    z.object({ kind: z.literal("form"), fields: z.array(ManifestFieldSchema), scopes: z.array(z.string()).optional() }),
  ]),
  /** Present only when the admin must paste an address into the tool. */
  webhook: z.object({ address: z.string() }).optional(),
  routing: z.object({ picker: z.enum(["list", "paged_search", "typed_key"]), perProject: z.enum(["one_container", "many_sources"]) }),
  people: z.object({ link: z.array(z.enum(SOURCE_LINK_METHODS)) }),
  /** What THIS reader may do, from the live role (the screen only draws what is allowed; Code checks again on every call). */
  may: z.object({ connect: z.boolean(), disconnect: z.boolean(), mapProjects: z.boolean() }),
  /** Named extra rows a screen keeps by hand for this source (Slack's invite check). */
  custom: z.array(z.string()),
  docsPath: z.string(),
});
export type ConnectionCard = z.infer<typeof ConnectionCardSchema>;

/** The roles that may connect (owner, admin), disconnect (owner) and map a source to a project (owner, admin, project admin): the rules both tools use today. */
export interface ConnectionReader { role: "owner" | "admin" | "member"; projectAdmin?: boolean }

/** How a source is connected, as the card shows it: a form (an API token), an install, or a redirect. */
function connectOf(auth: SourceManifest["auth"]): ConnectionCard["connect"] {
  if (auth.kind === "api_token") return { kind: "form", fields: auth.fields, ...(auth.scopes === undefined ? {} : { scopes: auth.scopes }) };
  return { kind: auth.kind === "app_install" ? "install" : "redirect", host: auth.authorizeHost };
}

/** One card: the manifest's facts, the live status, and what this reader may do. Pure. */
export function connectionCardOf(manifest: SourceManifest, status: ConnectionStatus | undefined, reader: ConnectionReader): ConnectionCard {
  const state = status?.state ?? "disconnected";
  const connect = connectOf(manifest.auth);
  const admin = reader.role === "owner" || reader.role === "admin";
  return {
    connector: manifest.id, label: manifest.label, shape: manifest.shape, nouns: manifest.nouns, state,
    ...(status?.tenant === undefined ? {} : { tenant: status.tenant }),
    ...(status?.connectedAt === undefined ? {} : { connectedAt: status.connectedAt }),
    ...(status?.connectedByName === undefined ? {} : { connectedBy: status.connectedByName }),
    inbound: { mode: manifest.inbound.mode },
    ...(status?.checkedAt === undefined ? {} : { checkedAt: status.checkedAt }),
    ...(status?.notice === undefined ? {} : { notice: status.notice }),
    connect,
    ...(manifest.inbound.setup === "admin_pastes_url" && status?.webhook !== undefined ? { webhook: status.webhook } : {}),
    routing: manifest.routing, people: { link: manifest.identity.link },
    may: { connect: admin, disconnect: reader.role === "owner", mapProjects: admin || reader.projectAdmin === true },
    custom: manifest.ui.custom ?? [], docsPath: manifest.ui.docsPath,
  };
}
