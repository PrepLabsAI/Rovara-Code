// Fakes drafted from public API documentation, run by Rovara itself (owner decision 12-13). When a project's code or tests call an outside API that has no fake yet, Rovara drafts one: it reads the project's outside
// operations (`@agentx/environment`'s detector), reads ONE documentation page of the service (an address on the built-in table, or one a project admin named, or the project's own OpenAPI file), asks the model for
// answers, builds the set (`draftFixtureSet`, fixture-draft.ts) and stores it PENDING. A person approves it on the existing "approve fixture set" card; nothing here approves anything.
//
//   - Never blocks a task: every step is bounded and caught; a failure is one fixed NOTE on the service's row (`FIXTUREDRAFT#<host>`, kept a day, so a failing page is not tried at every start) and a log line, never an error.
//   - One draft at a time per service: the row is claimed with a condition before any page is fetched or any model is asked, so two starts at once draft one set.
//   - A service that already has a pending or approved set is left alone; a rejected or withdrawn one is drafted again only after the row's day is over.
//   - What is kept of the project's code is names and numbers: the host, the method and path template of each call, the files and lines, the names of base-address variables (`FIXTURESEEN#<host>`), so a later plan
//     (the proposal AUTO-SERVICES makes at a task start, `autoDependenciesOf`) can back the service with an approved set without reading the repository again.
//   - The model is the install's own answers model, billed to the company like any other Rovara call; the pages are fetched through the broker's own guarded outside fetch (public addresses only, https, redirects re-checked).
import { randomBytes } from "node:crypto";
import {
  FIXTURE_DRAFT_REFUSAL_WORDS, OPENAPI_FILE_NAME, OUTSIDE_DOCS_MAX_BYTES, outsideDocsSourceOf, outsideDocsUrlAllowed, projectPk, testEnvDependencyIdFromName, when,
  type DocumentStore, type FixtureDraftRefusal, type OrgId, type OutsideDocsSource, type OutsideOperation, type StoredDocument, type TestEnvProdDeny,
} from "@agentx/contracts";
import type { AnswerModel } from "../answers/ports.js";
import { draftFixtureSet, type DocsFetchPort, type DraftModelPort, type DraftPrompt } from "./fixture-draft.js";
import { expiryOf, expired } from "./deps.js";
import type { FixtureIndexPort, FixtureStore } from "./fixture-store.js";

export const FIXTURE_SEEN_PREFIX = "FIXTURESEEN#";
export const FIXTURE_DRAFT_PREFIX = "FIXTUREDRAFT#";
export const FIXTURE_DOCS_PREFIX = "FIXTUREDOCS#";
/** How long a failed or source-less service is left alone, and how long a claim on a draft in progress holds. */
export const FIXTURE_DRAFT_RETRY_MS = 24 * 3_600_000;
export const FIXTURE_DRAFT_CLAIM_MS = 10 * 60_000;
/** The most services one run drafts (each costs a page read and a model call). */
export const FIXTURE_DRAFT_SERVICES_MAX = 3;

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
/** A DNS name: never an IP address (the last label is not all digits). */
export const isFixtureHost = (host: unknown): host is string => typeof host === "string" && host.length <= 200 && HOST.test(host) && !/^\d+$/u.test(host.split(".").at(-1) ?? "");

const seenKey = (orgId: OrgId, project: string, host: string) => ({ pk: projectPk(orgId, project), sk: `${FIXTURE_SEEN_PREFIX}${host}` });
const markKey = (orgId: OrgId, project: string, host: string) => ({ pk: projectPk(orgId, project), sk: `${FIXTURE_DRAFT_PREFIX}${host}` });
const docsKey = (orgId: OrgId, project: string, host: string) => ({ pk: projectPk(orgId, project), sk: `${FIXTURE_DOCS_PREFIX}${host}` });

// ---- the documentation address a project admin names

/** The source an admin-named address makes: https only, no user information, port, query or fragment, and a path that is not the whole site. The only address it allows is that page (and the pages under it). */
export function adminDocsSourceOf(host: string, address: string): OutsideDocsSource | undefined {
  if (!isFixtureHost(host) || address.length > 300) return undefined;
  let url: URL;
  try { url = new URL(address); } catch { return undefined; }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || url.search !== "" || url.hash !== "" || url.pathname.length < 2 || !isFixtureHost(url.hostname)) return undefined;
  // The address as written, not as the URL parser normalised it: a dot segment is refused, never resolved.
  if (/\/\.\.?(?:\/|$)/u.test(address.replace(/^https:\/\/[^/]*/u, ""))) return undefined;
  const source: OutsideDocsSource = { name: host, host, fetch: [{ host: url.hostname, pathPrefixes: [url.pathname] }] };
  return outsideDocsUrlAllowed(source, url.href) ? source : undefined;
}

export interface FixtureDocsUrl { host: string; url: string; setBy: string; at: string }

/** The documentation address an admin named for a host of this project, or undefined. A row that no longer makes an allowed source is "none". */
export async function readFixtureDocsUrl(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string, host: string): Promise<FixtureDocsUrl | undefined> {
  const row = await store.get(docsKey(orgId, project, host));
  if (row === undefined || row["entityType"] !== "FIXTURE_DOCS_URL" || row["orgId"] !== orgId || row["project"] !== project || row["host"] !== host || typeof row["url"] !== "string" || typeof row["setBy"] !== "string" || typeof row["at"] !== "string") return undefined;
  return adminDocsSourceOf(host, row["url"]) === undefined ? undefined : { host, url: row["url"], setBy: row["setBy"], at: row["at"] };
}

export async function listFixtureDocsUrls(store: Pick<DocumentStore, "query">, orgId: OrgId, project: string): Promise<FixtureDocsUrl[]> {
  const page = await store.query({ pk: projectPk(orgId, project), sk: { op: "beginsWith", prefix: FIXTURE_DOCS_PREFIX }, limit: 50 });
  return page.items.flatMap((row) => {
    const host = typeof row["host"] === "string" ? row["host"] : "";
    return row["entityType"] === "FIXTURE_DOCS_URL" && row["orgId"] === orgId && row["project"] === project && typeof row["url"] === "string" && typeof row["setBy"] === "string" && typeof row["at"] === "string" && adminDocsSourceOf(host, row["url"]) !== undefined
      ? [{ host, url: row["url"], setBy: row["setBy"], at: row["at"] }] : [];
  });
}

/** Saves (or replaces) the address, and clears the service's "tried and failed" row so the next start drafts again. Returns false for an address that is not allowed. */
export async function saveFixtureDocsUrl(store: Pick<DocumentStore, "put" | "delete">, orgId: OrgId, project: string, input: { host: string; url: string; setBy: string; at: string }): Promise<boolean> {
  if (adminDocsSourceOf(input.host, input.url) === undefined) return false;
  const row = { ...docsKey(orgId, project, input.host), entityType: "FIXTURE_DOCS_URL", orgId, project, host: input.host, url: input.url, setBy: input.setBy.slice(0, 120), at: input.at } as StoredDocument;
  if (!(await store.put({ item: row })).applied) return false;
  await store.delete({ key: markKey(orgId, project, input.host) });
  return true;
}

// ---- what was seen

export interface SeenService { host: string; name: string; envNames: string[]; evidence: Array<{ path: string; line: number }>; operations: Array<{ method: OutsideOperation["method"]; path: string; name: string }> }

/** The outside services last seen in this project, as the plan needs them (names, places and operation shapes only). */
export async function readSeenServices(store: Pick<DocumentStore, "query">, orgId: OrgId, project: string): Promise<SeenService[]> {
  const page = await store.query({ pk: projectPk(orgId, project), sk: { op: "beginsWith", prefix: FIXTURE_SEEN_PREFIX }, limit: 20 });
  return page.items.flatMap((row) => {
    const host = row["host"];
    if (row["entityType"] !== "FIXTURE_SEEN" || row["orgId"] !== orgId || row["project"] !== project || !isFixtureHost(host) || !Array.isArray(row["evidence"]) || !Array.isArray(row["operations"]) || !Array.isArray(row["envNames"])) return [];
    return [{ host, name: typeof row["name"] === "string" ? row["name"] : host, envNames: (row["envNames"] as unknown[]).filter((n): n is string => typeof n === "string"), evidence: row["evidence"] as SeenService["evidence"], operations: row["operations"] as SeenService["operations"] }];
  });
}

// ---- the model and the pages

/** The install's answers model as the drafter's model port: one call, a short deadline, billed through the same reservation every answer uses. A model that is not set up, or any fault, is `model_unavailable` to the drafter. */
export function answerModelDraftPort(model: AnswerModel, scope: { companyId: OrgId; project: string; personId: string }, options: { timeoutMs?: number; ceilingCents?: number } = {}): DraftModelPort {
  const ceilingCents = options.ceilingCents ?? 60;
  return {
    async draft(prompt: DraftPrompt) {
      if (!(await model.available())) throw new Error("no model");
      const session = await model.open({ ...scope, answerId: `a${randomBytes(16).toString("hex").slice(0, 31)}`, ceilingCents });
      let spent: { costCents?: number | undefined; tokens: number } = { tokens: 0 };
      try {
        const reply = await session.complete({ system: prompt.system, transcript: prompt.user, maxOutputTokens: 6_000, signal: AbortSignal.timeout(options.timeoutMs ?? 60_000), remainingCents: ceilingCents });
        spent = { ...(reply.costCents === undefined ? {} : { costCents: reply.costCents }), tokens: (reply.tokens?.input ?? 0) + (reply.tokens?.output ?? 0) };
        return jsonOf(reply.text);
      } finally {
        await session.finish(spent).catch(() => undefined);
      }
    },
  };
}

/** The one JSON object in a reply (a code fence is allowed around it), or `{}` (which the drafter refuses as the wrong shape). */
export function jsonOf(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return {};
  try { return JSON.parse(text.slice(start, end + 1)) as unknown; } catch { return {}; }
}

/** The fetch the guarded outside egress gives one request: the addresses are checked public and the connection is pinned to them; a redirect is returned, never followed. */
export type GuardedFetch = (address: string, signal: AbortSignal) => Promise<Response>;

/**
 * The documentation port for one service: every hop (the first address and each redirect, at most 3) must be on the service's allow-list BEFORE it is requested; the page is read up to the byte cap and cut there.
 * The final address is reported so the drafter checks it again.
 */
export function guardedDocsPort(source: OutsideDocsSource, guarded: GuardedFetch, options: { timeoutMs?: number } = {}): DocsFetchPort {
  return {
    async fetch(address, maxBytes) {
      let current = address;
      const signal = AbortSignal.timeout(options.timeoutMs ?? 20_000);
      for (let hop = 0; hop < 4; hop += 1) {
        if (!outsideDocsUrlAllowed(source, current)) return { ok: false, reason: "unreadable" };
        const response = await guarded(current, signal);
        if (response.status >= 300 && response.status < 400) {
          const next = redirectTarget(response, current);
          if (next === undefined) return { ok: false, reason: "unreadable" };
          current = next;
          continue;
        }
        if (response.status !== 200 || response.body === null) return { ok: false, reason: "unreadable" };
        return { ok: true, finalUrl: current, bytes: await readCapped(response.body, maxBytes) };
      }
      return { ok: false, reason: "unreadable" };
    },
  };
}

/** Where a redirect points, resolved against the address that answered; undefined when it names nowhere readable. The caller checks it against the allow-list before it is requested. */
function redirectTarget(response: Response, current: string): string | undefined {
  const location = response.headers.get("location");
  if (location === null) return undefined;
  try { return new URL(location, current).href; } catch { return undefined; }
}

/** A body read up to `maxBytes` and cut there (the rest is never read). */
async function readCapped(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  while (size < maxBytes) {
    const { done, value } = (await reader.read()) as { done: boolean; value?: Uint8Array | undefined };
    if (done || value === undefined) return Buffer.concat(chunks);
    const room = maxBytes - size;
    chunks.push(value.length > room ? value.slice(0, room) : value);
    size += Math.min(value.length, room);
  }
  await reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks);
}

/** A port that serves bytes the broker already holds (the project's own OpenAPI file) for the one address they were read from. */
export function heldDocsPort(address: string, bytes: Uint8Array): DocsFetchPort {
  return { fetch: (asked) => Promise.resolve(asked === address ? { ok: true as const, finalUrl: address, bytes: bytes.slice(0, OUTSIDE_DOCS_MAX_BYTES) } : { ok: false as const, reason: "unreadable" as const }) };
}

/** The page of a built-in service's public documentation that describes the operations the project uses, or undefined (the service needs an address named by an admin). */
export function docsPageOf(source: OutsideDocsSource, operations: readonly Pick<OutsideOperation, "path" | "name">[]): string | undefined {
  const first = operations[0];
  if (first === undefined) return undefined;
  if (source.host === "api.stripe.com") {
    const resource = /^\/v1\/([a-z_]+)/u.exec(first.path)?.[1];
    return resource === undefined ? undefined : `https://docs.stripe.com/api/${resource}`;
  }
  if (source.host === "api.twilio.com") return first.path.includes("/Messages") ? "https://www.twilio.com/docs/messaging/api/message-resource" : first.path.includes("/Calls") ? "https://www.twilio.com/docs/voice/api/call-resource" : undefined;
  if (source.host === "slack.com") {
    const method = /^\/api\/([A-Za-z.]+)$/u.exec(first.path)?.[1];
    return method === undefined ? undefined : `https://api.slack.com/methods/${method}`;
  }
  return undefined;
}

// ---- the project's own OpenAPI file (owner decision 12-13: general fakes join the approved path)

export const SPEC_FILES_MAX = 8;

/** The repository's own OpenAPI description for a host: the ONE file whose name says so and whose text names the host. Ambiguity (more than one such file) is none: nothing is guessed. */
export async function ownOpenApiOf(repo: { paths: readonly string[]; read(path: string): Promise<string | undefined> }, host: string): Promise<{ path: string; text: string } | undefined> {
  const names = repo.paths.filter((path) => OPENAPI_FILE_NAME.test(path.split("/").at(-1) ?? "")).slice(0, SPEC_FILES_MAX);
  const found: Array<{ path: string; text: string }> = [];
  for (const path of names) {
    const text = await repo.read(path);
    if (text !== undefined && text.includes(host)) found.push({ path, text });
  }
  return found.length === 1 ? found[0] : undefined;
}

// ---- the run

export interface AutoDraftDeps {
  store: Pick<DocumentStore, "get" | "put" | "query" | "delete">;
  fixtures: Pick<FixtureStore, "submit">;
  index: Pick<FixtureIndexPort, "listByDependency">;
  /** The model for one run (the project and person it is billed to are the caller's). Absent: nothing is drafted. */
  model: DraftModelPort | undefined;
  /** The guarded outside fetch. Absent: no page is read. */
  guardedFetch: GuardedFetch | undefined;
  deny(orgId: string, project: string): Promise<TestEnvProdDeny>;
  now(): number;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

export interface AutoDraftInput {
  orgId: OrgId;
  project: string;
  /** What the detector found in the project's code. */
  detection: { services: ReadonlyArray<{ host: string; name: string; hasDocsSource: boolean; operations: readonly OutsideOperation[]; envNames: readonly string[] }> };
  /** The project's own OpenAPI file for a host, with the https address it can be cited by (the blob page at the commit read). Absent: only public documentation is used. */
  ownSpec?: ((host: string) => Promise<{ address: string; bytes: Uint8Array } | undefined>) | undefined;
}

export interface AutoDraftResult {
  /** The sets stored pending, by service name. */
  drafted: string[];
  /** One fixed sentence for each service that could not be drafted. */
  notes: string[];
}

export const AUTO_DRAFT_NOTES = {
  noSource: (name: string) => `Rovara saw ${name} used in this project but has no public documentation address for it, so no fake was drafted. A project admin can name one.`,
  failed: (name: string, reason: FixtureDraftRefusal) => `Rovara could not draft a fake for ${name}: ${FIXTURE_DRAFT_REFUSAL_WORDS[reason]}`,
  off: "Rovara did not draft fakes because the model or the outside fetch is not set up on this install.",
} as const;

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Whether this service was tried lately (a live row), or a set for it is waiting or in use. */
async function leaveAlone(deps: AutoDraftDeps, orgId: OrgId, project: string, host: string, dependencyId: string): Promise<boolean> {
  const mark = await deps.store.get(markKey(orgId, project, host));
  if (mark !== undefined && !expired(mark, deps.now())) return true;
  const sets = await deps.index.listByDependency(orgId, project, dependencyId);
  return sets.some((row) => row.status === "pending" || row.status === "approved");
}

/**
 * Draft a fake for each outside service of the project that has none. Never throws and never waits on a person. The services are recorded as seen first, so the plan can use an approved set later even if drafting is
 * skipped or fails here.
 */
export async function autoDraftFixtures(deps: AutoDraftDeps, input: AutoDraftInput): Promise<AutoDraftResult> {
  const result: AutoDraftResult = { drafted: [], notes: [] };
  try {
    const at = new Date(deps.now()).toISOString();
    for (const service of input.detection.services) {
      if (!isFixtureHost(service.host)) continue;
      const seen = { ...seenKey(input.orgId, input.project, service.host), entityType: "FIXTURE_SEEN", orgId: input.orgId, project: input.project, host: service.host, name: service.name.slice(0, 80), envNames: [...service.envNames].slice(0, 4),
        evidence: service.operations.flatMap((operation) => operation.seen.map((place) => ({ path: place.file, line: place.line }))).slice(0, 8),
        operations: service.operations.slice(0, 16).map((operation) => ({ method: operation.method, path: operation.path, name: operation.name })), at } as StoredDocument;
      await deps.store.put({ item: seen }).catch(() => undefined);
    }
    for (const service of input.detection.services.filter((entry) => isFixtureHost(entry.host)).slice(0, FIXTURE_DRAFT_SERVICES_MAX)) {
      const outcome = await draftOne(deps, input, service).catch(() => ({ note: AUTO_DRAFT_NOTES.failed(service.name, "model_unavailable") }));
      if ("drafted" in outcome) result.drafted.push(outcome.drafted);
      else if (outcome.note !== undefined) result.notes.push(outcome.note);
    }
  } catch {
    // A draft that cannot be made is a note at most; the task goes on.
  }
  for (const note of result.notes) deps.log?.({ event: "fixtures.draft_note", companyId: input.orgId, project: input.project, note });
  return result;
}

/** The documentation to read: the admin's named address wins, then the built-in service's page, then the project's own OpenAPI file. Undefined: none. */
async function docsToRead(deps: AutoDraftDeps, input: AutoDraftInput, service: AutoDraftInput["detection"]["services"][number], builtIn: OutsideDocsSource | undefined, guardedFetch: GuardedFetch): Promise<{ source: OutsideDocsSource; docsUrl: string; docs: DocsFetchPort } | undefined> {
  const named = await readFixtureDocsUrl(deps.store, input.orgId, input.project, service.host).catch(() => undefined);
  const source = named !== undefined ? adminDocsSourceOf(service.host, named.url) : builtIn;
  const docsUrl = named !== undefined ? named.url : builtIn === undefined ? undefined : docsPageOf(builtIn, service.operations);
  if (source !== undefined && docsUrl !== undefined) return { source, docsUrl, docs: guardedDocsPort(source, guardedFetch) };
  const own = await input.ownSpec?.(service.host).catch(() => undefined);
  const owned = own === undefined ? undefined : adminDocsSourceOf(service.host, own.address);
  return own === undefined || owned === undefined ? undefined : { source: { ...owned, name: builtIn?.name ?? service.name }, docsUrl: own.address, docs: heldDocsPort(own.address, own.bytes) };
}

async function draftOne(deps: AutoDraftDeps, input: AutoDraftInput, service: AutoDraftInput["detection"]["services"][number]): Promise<{ drafted: string } | { note?: string }> {
  const { orgId, project } = input;
  const builtIn = outsideDocsSourceOf(service.host);
  const dependencyId = testEnvDependencyIdFromName(builtIn?.name ?? service.name);
  if ( await leaveAlone(deps, orgId, project, service.host, dependencyId)) return {};
  if (deps.model === undefined || deps.guardedFetch === undefined) return { note: AUTO_DRAFT_NOTES.off };
  // Claim the service before any page is read or any model is asked: one draft at a time.
  const claim = { ...markKey(orgId, project, service.host), entityType: "FIXTURE_DRAFT_MARK", orgId, project, host: service.host, status: "drafting", at: new Date(deps.now()).toISOString(), ...expiryOf(deps.now() + FIXTURE_DRAFT_CLAIM_MS) } as StoredDocument;
  if (!(await deps.store.put({ item: claim, condition: when.absent() })).applied) return {};
  const finish = async (status: "drafted" | "failed" | "no_source", extra: Record<string, string>): Promise<void> => {
    const row = { ...markKey(orgId, project, service.host), entityType: "FIXTURE_DRAFT_MARK", orgId, project, host: service.host, status, at: new Date(deps.now()).toISOString(), ...extra, ...expiryOf(deps.now() + FIXTURE_DRAFT_RETRY_MS) } as StoredDocument;
    await deps.store.put({ item: row }).catch(() => undefined);
  };
  const picked = await docsToRead(deps, input, service, builtIn, deps.guardedFetch);
  if (picked === undefined) { await finish("no_source", { reason: "no_docs_source" }); return { note: AUTO_DRAFT_NOTES.noSource(service.name) }; }
  const { source, docsUrl, docs } = picked;
  const drafted = await draftFixtureSet({ service: { ...source, name: builtIn?.name ?? service.name, host: service.host }, operations: service.operations, docsUrl, docs, model: deps.model, deny: await deps.deny(orgId, project), today: dayOf(deps.now()) });
  if (!drafted.ok) { await finish("failed", { reason: drafted.reason }); return { note: AUTO_DRAFT_NOTES.failed(service.name, drafted.reason) }; }
  const stored = await deps.fixtures.submit(orgId, project, drafted.draft.set, { actor: "rovara", recordedFrom: "written" });
  if (!stored.ok) { await finish("failed", { reason: "answer_invalid" }); return { note: AUTO_DRAFT_NOTES.failed(service.name, "answer_invalid") }; }
  await finish("drafted", { digest: drafted.draft.digest });
  return { drafted: service.name };
}
