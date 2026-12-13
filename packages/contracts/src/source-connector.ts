// CONNECTORS F0 (CONNECTOR-FRAMEWORK-DESIGN-1213, section 3.2): the manifest of a SOURCE CONNECTOR, the one place a source's facts live.
//
// A source connector is a place people hand Rovara work from (Slack, Linear, Jira, and every one after). In code the word is "source connector" and on screen it is "Connections", because plain "connector" already means an
// agent's tool access over MCP (`connectors-node.ts`). The manifest is PURE DATA with no behaviour, so the browser, the Cloud admin card, the docs page, the contract suite and the broker's registry all read the same thing.
// Code decides everything (who, which project, may they, what to say); a connector only verifies, translates and sends.
//
// Two shapes, on purpose: a `conversation` source carries free text from a person the tool has authenticated and has buttons; a `ticket` source carries an item, and the act (assign, label) is attributed from the tracker's own
// history, because a webhook's word alone is not enough. Depends on nothing but zod.
import { z } from "zod";

/** The same short lower-case shape as `IntakeSystemSchema`, so a ticket source's id is also its tracker `system`. */
export const ConnectorIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, "a source connector id is a short lower-case name");

export const SOURCE_SHAPES = ["conversation", "ticket"] as const;
export type SourceShape = (typeof SOURCE_SHAPES)[number];

/** Which of the three existing renders the notifier uses for this source's place. */
export const SOURCE_OUTBOUND_STYLES = ["thread", "ticket", "agent_session"] as const;
export type SourceOutboundStyle = (typeof SOURCE_OUTBOUND_STYLES)[number];

export const SOURCE_TRIGGERS = ["mention", "direct_message", "command", "assign", "label"] as const;
export const SOURCE_LINK_METHODS = ["oauth", "code", "admin_map", "verified_email"] as const;

/** One typed field of a connect form (a pasted token, a site address). A `secret` field goes straight from the request into the sealed connection row and is never echoed. */
export const ManifestFieldSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-zA-Z0-9]{0,31}$/),
  label: z.string().min(1).max(60),
  kind: z.enum(["text", "secret", "url"]),
  help: z.string().max(300).optional(),
  pattern: z.string().max(200).optional(),
});
export type ManifestField = z.infer<typeof ManifestFieldSchema>;

const ScopesSchema = z.array(z.string().min(1).max(120)).max(30);
const HostSchema = z.string().regex(/^[a-z0-9.-]+$/, "a host is lower-case letters, digits, dots and hyphens");

export const ManifestAuthSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("oauth2"), authorizeHost: HostSchema, scopes: ScopesSchema, pkce: z.boolean(), refresh: z.boolean(), actor: z.enum(["app", "user"]) }),
  z.strictObject({ kind: z.literal("app_install"), authorizeHost: HostSchema, scopes: ScopesSchema }),
  /** A pasted credential. `hostRule` says how the tenant's host is held to one place: `fixed` (one host), `suffix` (the tenant picks a name inside a vendor's domain) or `typed_checked` (a typed address that passes the endpoint guard). */
  z.strictObject({ kind: z.literal("api_token"), fields: z.array(ManifestFieldSchema).min(1).max(6), hostRule: z.enum(["fixed", "suffix", "typed_checked"]), hostSuffix: HostSchema.optional(), scopes: ScopesSchema.optional() }),
]);
export type ManifestAuth = z.infer<typeof ManifestAuthSchema>;

export const SourceManifestSchema = z.strictObject({
  id: ConnectorIdSchema,
  /** The one display name: the task view, every screen and the docs say this word. */
  label: z.string().min(1).max(40),
  shape: z.enum(SOURCE_SHAPES),
  /** What this tool calls its parts, for the screens' sentences: a Jira "site" holds "projects" that hold "issues". */
  nouns: z.strictObject({ tenant: z.string().min(1).max(30), container: z.string().min(1).max(30), item: z.string().min(1).max(30).optional() }),
  auth: ManifestAuthSchema,
  inbound: z.strictObject({
    mode: z.enum(["webhook", "poll", "webhook_and_poll"]),
    /** The tool's own deadline for an answer: Slack 3000, Linear 10000. Under 5000 the pipeline answers at once and continues asynchronously. */
    ackWithinMs: z.number().int().positive().optional(),
    /** Whose secret signs a delivery: the app's (one per environment) or the connection's (one per company). */
    secret: z.enum(["app", "connection"]).optional(),
    /** Does an admin have to paste a webhook address into the tool? */
    setup: z.enum(["automatic", "admin_pastes_url"]).optional(),
    triggers: z.array(z.enum(SOURCE_TRIGGERS)).max(5),
  }),
  identity: z.strictObject({ link: z.array(z.enum(SOURCE_LINK_METHODS)).min(1).max(4), accountPerTenant: z.boolean() }),
  routing: z.strictObject({ picker: z.enum(["list", "paged_search", "typed_key"]), perProject: z.enum(["one_container", "many_sources"]) }),
  outbound: z.strictObject({
    style: z.enum(SOURCE_OUTBOUND_STYLES),
    edits: z.boolean(), buttons: z.number().int().min(0).max(10), maxText: z.number().int().positive(),
    status: z.boolean(), link: z.boolean(), privateNotes: z.boolean(),
  }),
  /** What a press or a reply can do from this tool. `stepUp` names what must still be done on the task page. */
  actions: z.strictObject({ press: z.boolean(), reply: z.boolean(), stepUp: z.array(z.enum(["plan_approval", "admin"])).max(2) }),
  limits: z.strictObject({ writesPerHour: z.number().int().positive(), startsPerPersonHour: z.number().int().positive() }),
  ui: z.strictObject({ docsPath: z.string().min(1).max(200), custom: z.array(z.string().min(1).max(60)).max(8).optional() }),
});
export type SourceManifest = z.infer<typeof SourceManifestSchema>;
