// CONNECTORS F0 (design 3.4): the registry of source connectors. It is the ONLY place a list of sources lives: the task view's label, the connect card and the pipeline's lookup all ask here. A new source is one entry; the six closed lists
// elsewhere (`WORK_ORIGINS`, `INTAKE_CHANNELS`, `TASK_SOURCE_KINDS`, ...) stay frozen (owner decision 62), and a test fails when one grows.
//
// F0 holds the manifests (pure data). The faces a connector adds (verify, normalise, a Tracker, a channel) join the same entry in the phases that use them, so a source with no faces yet is still named and labelled correctly.
import { SOURCE_MANIFESTS, TASK_SOURCE_KINDS, type SourceManifest, type TaskSourceKind, type TaskSourceRef } from "@agentx/contracts";

export interface SourceConnectorEntry { readonly manifest: SourceManifest }

export interface SourceRegistry {
  all(): readonly SourceConnectorEntry[];
  get(id: string | undefined): SourceConnectorEntry | undefined;
  /** The registered source whose display name is `label` (case does not matter), for a task that only kept the client's words. */
  byLabel(label: string | undefined): SourceConnectorEntry | undefined;
}

export function createSourceRegistry(entries: readonly SourceConnectorEntry[]): SourceRegistry {
  const byId = new Map<string, SourceConnectorEntry>();
  for (const entry of entries) {
    if (byId.has(entry.manifest.id)) throw new Error(`source connector "${entry.manifest.id}" is registered twice`);
    byId.set(entry.manifest.id, entry);
  }
  const list = [...byId.values()];
  return {
    all: () => list,
    get: (id) => (id === undefined ? undefined : byId.get(id)),
    byLabel: (label) => (label === undefined ? undefined : list.find((entry) => entry.manifest.label.toLowerCase() === label.trim().toLowerCase())),
  };
}

/** The sources Rovara ships. */
export const SOURCE_REGISTRY: SourceRegistry = createSourceRegistry(SOURCE_MANIFESTS.map((manifest) => ({ manifest })));

/** The display names of the closed kinds that are not a registered connector (the web app, the API and GitHub's pull request comments). */
const KIND_LABELS: Readonly<Record<TaskSourceKind, string>> = { web: "Web", slack: "Slack", linear: "Linear", jira: "Jira", github: "GitHub", api: "API" };

/** A source's kind in the view: its own id when the kind list names it (every shipped connector is there), otherwise `api` (the view's `connector` and `label` still name it, so a source added later is never shown as "api" alone). */
export function taskKindOfConnector(id: string): TaskSourceKind {
  return (TASK_SOURCE_KINDS as readonly string[]).includes(id) ? (id as TaskSourceKind) : "api";
}

/** What a task record keeps of where it came from. Every member is optional: an old record has fewer. */
export interface SourceFacts {
  origin?: string | undefined;
  /** The client's words (`cleanClientName`): "Slack", "Linear", "the web app", "the CLI". A label only, never a permission. */
  client?: string | undefined;
  slackUserId?: string | undefined;
  ticket?: { system: string } | undefined;
}

const closedRef = (kind: TaskSourceKind): TaskSourceRef => ({ kind, label: KIND_LABELS[kind] });
const refOf = (registry: SourceRegistry, id: string): TaskSourceRef | undefined => {
  const found = registry.get(id);
  return found === undefined ? undefined : { kind: taskKindOfConnector(found.manifest.id), connector: found.manifest.id, label: found.manifest.label };
};

/** The source the server's own `origin` names (Slack's, Linear's, Jira's, GitHub's), or undefined for an origin that names none. */
function sourceOfOrigin(registry: SourceRegistry, origin: string | undefined): TaskSourceRef | undefined {
  if (origin === "slack" || origin === "linear") return refOf(registry, origin) ?? closedRef(origin);
  if (origin === "jira") return refOf(registry, "jira") ?? { kind: "jira", connector: "jira", label: "Jira" };
  return origin === "github_issue" ? closedRef("github") : undefined;
}

/** The surface the client's own words name. Only an app start, a ticket start or an old record is read this way: a CLI, an agent's tool call or a schedule says what it is by its origin. */
function sourceOfClient(registry: SourceRegistry, record: SourceFacts): TaskSourceRef | undefined {
  if (record.origin !== undefined && record.origin !== "app" && record.origin !== "tracker") return undefined;
  const named = registry.byLabel(record.client);
  if (named !== undefined) return refOf(registry, named.manifest.id) ?? closedRef("api");
  return record.client?.toLowerCase() === "github" ? closedRef("github") : undefined;
}

/**
 * Where a task was asked from, as the view says it: the closed kind, the registered connector (when there is one) and its one display name.
 * In order: the ticket the task started from, then the origin the server wrote, then the client's own words (Slack's start goes through the web route and so carries origin `app`, but its client says "Slack"), then the old facts.
 */
export function sourceOfRecord(record: SourceFacts, registry: SourceRegistry = SOURCE_REGISTRY): TaskSourceRef {
  const known = (record.ticket === undefined ? undefined : refOf(registry, record.ticket.system)) ?? sourceOfOrigin(registry, record.origin) ?? sourceOfClient(registry, record);
  if (known !== undefined) return known;
  // The linked Slack account is set only by the host's own sign-in (never a body field), and ANY surface a person with a linked Slack account starts from carries it (the web app, the CLI): so it names Slack only for a record with no origin (an old
  // Slack task) or whose client says Slack. Slack's company start reaches the core as origin `cli` with client "Slack" and the account (beta 2026-12-13); a web or CLI start by a person who linked Slack stays Web or API.
  if (record.slackUserId !== undefined && (record.origin === undefined || registry.byLabel(record.client)?.manifest.id === "slack")) return refOf(registry, "slack") ?? closedRef("slack");
  if (record.origin === "app") return closedRef("web");
  if (record.origin !== undefined) return closedRef("api");
  return /^(the )?(web app|app)$/iu.test(record.client ?? "") ? closedRef("web") : closedRef("api");
}
