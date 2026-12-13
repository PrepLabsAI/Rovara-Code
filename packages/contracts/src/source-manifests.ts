// CONNECTORS F0 (design 3.2): the manifests of the source connectors Rovara ships, as pure data. The registry (`core/sources/registry.ts`) holds these and nothing else knows a source's facts: the task view's label, the connect card, the
// docs page and the contract suite all read them. A test in the broker holds the scopes and limits here equal to the code that really asks for them.
import { SourceManifestSchema, type SourceManifest } from "./source-connector.js";

export const SLACK_MANIFEST: SourceManifest = {
  id: "slack", label: "Slack", shape: "conversation",
  nouns: { tenant: "workspace", container: "channel" },
  auth: { kind: "app_install", authorizeHost: "slack.com", scopes: ["app_mentions:read", "canvases:write", "channels:history", "channels:join", "channels:read", "chat:write", "files:read", "groups:history", "groups:read", "im:history", "im:write", "reactions:write", "users:read", "users:read.email", "commands"] },
  inbound: { mode: "webhook", ackWithinMs: 3000, secret: "app", setup: "automatic", triggers: ["mention", "direct_message", "command"] },
  identity: { link: ["code", "verified_email"], accountPerTenant: true },
  routing: { picker: "paged_search", perProject: "one_container" },
  outbound: { style: "thread", edits: true, buttons: 5, maxText: 3000, status: false, link: true, privateNotes: false },
  actions: { press: true, reply: true, stepUp: ["plan_approval", "admin"] },
  limits: { writesPerHour: 3600, startsPerPersonHour: 10 },
  ui: { docsPath: "/docs/connections/slack", custom: ["invite_check", "shared_channel_confirm", "mismatch_question"] },
};

export const LINEAR_MANIFEST: SourceManifest = {
  id: "linear", label: "Linear", shape: "ticket",
  nouns: { tenant: "workspace", container: "team", item: "issue" },
  auth: { kind: "oauth2", authorizeHost: "linear.app", scopes: ["read", "write", "comments:create", "issues:create", "app:assignable", "app:mentionable"], pkce: true, refresh: true, actor: "app" },
  inbound: { mode: "webhook", ackWithinMs: 10_000, secret: "app", setup: "automatic", triggers: ["assign", "label", "mention"] },
  identity: { link: ["oauth"], accountPerTenant: true },
  routing: { picker: "list", perProject: "one_container" },
  outbound: { style: "agent_session", edits: true, buttons: 0, maxText: 10_000, status: true, link: true, privateNotes: false },
  actions: { press: false, reply: true, stepUp: ["plan_approval", "admin"] },
  limits: { writesPerHour: 120, startsPerPersonHour: 10 },
  ui: { docsPath: "/docs/connections/linear" },
};

/** Jira Cloud. The sign-in is ONE method (owner decision 2026-12-13: limited, least privilege): see J0-JIRA-SPIKE-1213.md for why this one. */
export const JIRA_MANIFEST: SourceManifest = {
  id: "jira", label: "Jira", shape: "ticket",
  nouns: { tenant: "site", container: "project", item: "issue" },
  // ONE sign-in (owner D3, J0 spike): an API token WITH SCOPES for the account made for Rovara, basic auth to `api.atlassian.com/ex/jira/{cloudId}`. The host is fixed; the site only names which tenant.
  auth: { kind: "api_token", fields: [
    { id: "site", label: "Jira site", kind: "url", help: "Your Jira address, for example your-company.atlassian.net.", pattern: "^[a-z0-9][a-z0-9-]*\\.atlassian\\.net$" },
    { id: "email", label: "Rovara account email", kind: "text", help: "The email of the Atlassian account made for Rovara. We recommend an Atlassian service account: it takes no paid seat and its token is not revoked for being idle. A normal Rovara account works the same way (it takes one seat)." },
    { id: "token", label: "API token with scopes", kind: "secret", help: "Create the token with only the scopes listed here, for the service account (or the Rovara account). Give that account access to only the Jira projects Rovara should work in." },
  ], hostRule: "fixed", hostSuffix: "api.atlassian.com", scopes: ["read:jira-work", "write:jira-work"] },
  inbound: { mode: "webhook_and_poll", secret: "connection", setup: "admin_pastes_url", triggers: ["assign", "label"] },
  identity: { link: ["admin_map", "verified_email"], accountPerTenant: true },
  routing: { picker: "typed_key", perProject: "many_sources" },
  outbound: { style: "ticket", edits: true, buttons: 0, maxText: 30_000, status: true, link: true, privateNotes: true },
  actions: { press: false, reply: true, stepUp: ["plan_approval", "admin"] },
  limits: { writesPerHour: 120, startsPerPersonHour: 10 },
  ui: { docsPath: "/docs/connections/jira" },
};

/** Every manifest Rovara ships, checked once when this module loads: a malformed manifest fails the build's first test, never a customer's screen. */
export const SOURCE_MANIFESTS: readonly SourceManifest[] = [SLACK_MANIFEST, LINEAR_MANIFEST, JIRA_MANIFEST].map((manifest) => SourceManifestSchema.parse(manifest));
