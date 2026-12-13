// Fakes drafted from a service's PUBLIC API documentation (owner decision 12-13: "Rovara should make fakes based on the use case, the project and the tests, from the public API docs").
//
// What lives here, pure and with no network call: the outside operations a project's code and tests use (what a draft covers, and nothing more), the table of services whose public documentation Rovara may read and from
// which hosts and paths (the ONLY addresses a draft may fetch), the bounds on what is read and on what a draft may hold, and the fixed words the card and the evidence use. A draft is a plain FixtureSet (service-mocks.ts) with
// origin `imported` and the page it came from; a person approves it (the fixture store, broker test-env/fixture-store.ts) before anything uses it.
import { z } from "zod";

/** At most this many bytes of one documentation page are read; a longer page is cut off before it is hashed or shown to the model. */
export const OUTSIDE_DOCS_MAX_BYTES = 256 * 1024;
export const OUTSIDE_DOCS_MAX_PAGES = 4;
export const OUTSIDE_OPERATIONS_MAX = 16;
export const OUTSIDE_SERVICES_MAX = 8;
/** What a drafted answer may weigh: one body, and the whole draft (far under the store's own 4 MiB). */
export const DRAFT_BODY_MAX_BYTES = 8 * 1024;
export const DRAFT_TOTAL_MAX_BYTES = 128 * 1024;
export const DRAFT_ANSWERS_PER_OPERATION_MAX = 4;

const plain = (max: number) => z.string().min(1).max(max).regex(/^[^\p{Cc}\p{Cf}]*$/u, "one plain line");
const Host = z.string().min(3).max(200).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u, "a host name");

/** One outside operation the project's code or tests use: the service's API host, the HTTP call, and where it was seen. Values (keys, ids, bodies) are never kept. */
export const OutsideOperationSchema = z.object({
  host: Host,
  /** A short name a person knows (`charges.create`, `messages.create`), or the request line for a plain REST call. */
  name: plain(80),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  /** The path with its variable parts as `{name}`. */
  path: z.string().min(1).max(300).regex(/^\/[A-Za-z0-9._~%:@!$&'()*+,;=/{}-]{0,299}$/u),
  seen: z.array(z.object({ file: z.string().min(1).max(300), line: z.number().int().min(1).max(10_000_000), inTest: z.boolean() }).strict()).min(1).max(8),
}).strict();
export type OutsideOperation = z.infer<typeof OutsideOperationSchema>;

/** The key of an operation in a draft: the method and the path template. */
export const outsideOperationKey = (operation: Pick<OutsideOperation, "method" | "path">): string => `${operation.method} ${operation.path}`;

export interface OutsideDocsSource {
  /** What a person calls the service. */
  name: string;
  /** The API host the code calls; it is the fixture set's target and family (`http:<host>`). */
  host: string;
  /** The only places a draft may read: exact host, and a path that starts with one of the prefixes. The provider's official documentation or its published OpenAPI repository, nothing else. */
  fetch: ReadonlyArray<{ host: string; pathPrefixes: readonly string[] }>;
}

/** The services whose public documentation Rovara may read to draft a fake. A service not listed is detected and shown, but nothing is fetched for it and nothing is drafted. */
export const OUTSIDE_DOCS_SOURCES: readonly OutsideDocsSource[] = [
  { name: "Stripe", host: "api.stripe.com", fetch: [{ host: "docs.stripe.com", pathPrefixes: ["/api/"] }, { host: "raw.githubusercontent.com", pathPrefixes: ["/stripe/openapi/"] }] },
  { name: "Twilio", host: "api.twilio.com", fetch: [{ host: "www.twilio.com", pathPrefixes: ["/docs/"] }, { host: "raw.githubusercontent.com", pathPrefixes: ["/twilio/twilio-oai/"] }] },
  { name: "GitHub", host: "api.github.com", fetch: [{ host: "docs.github.com", pathPrefixes: ["/en/rest/"] }, { host: "raw.githubusercontent.com", pathPrefixes: ["/github/rest-api-description/"] }] },
  { name: "SendGrid", host: "api.sendgrid.com", fetch: [{ host: "www.twilio.com", pathPrefixes: ["/docs/sendgrid/"] }, { host: "raw.githubusercontent.com", pathPrefixes: ["/twilio/sendgrid-oai/"] }] },
  { name: "Slack", host: "slack.com", fetch: [{ host: "api.slack.com", pathPrefixes: ["/methods/", "/web"] }, { host: "docs.slack.dev", pathPrefixes: ["/reference/"] }] },
];

export const outsideDocsSourceOf = (host: string): OutsideDocsSource | undefined => OUTSIDE_DOCS_SOURCES.find((source) => source.host === host.toLowerCase());

/**
 * Whether a documentation address may be read for a service: a plain https address on the default port with no user information, no query and no fragment, on a host the service's entry lists, under one of its path
 * prefixes, and with no `..` segment. Anything else is refused whatever the model or a page asked for.
 */
export function outsideDocsUrlAllowed(source: OutsideDocsSource, address: string): boolean {
  if (address.length > 300) return false;
  let url: URL;
  try { url = new URL(address); } catch { return false; }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || url.search !== "" || url.hash !== "") return false;
  if (url.pathname.split("/").some((part) => part === ".." || part === ".")) return false;
  const rule = source.fetch.find((entry) => entry.host === url.hostname);
  return rule !== undefined && rule.pathPrefixes.some((prefix) => url.pathname.startsWith(prefix));
}

/** The reasons a draft is not made or not offered, in fixed words (no repository text, no page text). */
export const FIXTURE_DRAFT_REFUSALS = ["no_docs_source", "docs_address_refused", "docs_unreadable", "docs_too_large", "model_unavailable", "answer_invalid", "operation_not_used", "no_operations", "secret_in_draft", "too_large"] as const;
export type FixtureDraftRefusal = (typeof FIXTURE_DRAFT_REFUSALS)[number];
export const FIXTURE_DRAFT_REFUSAL_WORDS: Readonly<Record<FixtureDraftRefusal, string>> = Object.freeze({
  no_docs_source: "Rovara has no public documentation source for this service, so it drafted nothing.",
  docs_address_refused: "A documentation address was not on the service's list of places Rovara may read, so it was not fetched.",
  docs_unreadable: "The service's public documentation could not be read.",
  docs_too_large: "The service's documentation page was too large to read in full.",
  model_unavailable: "Rovara could not ask the model to draft the answers.",
  answer_invalid: "The drafted answers were not in the expected shape.",
  operation_not_used: "The draft covered a call the project does not make, so it was refused.",
  no_operations: "No call to this service was found in the project's code or tests.",
  secret_in_draft: "The draft contained something shaped like a secret or real data, so it was refused.",
  too_large: "The draft was larger than a fake may be.",
});

/**
 * The words a card and the evidence use for a set drafted from public documentation. Fixed; the service name is the table's, never a page's.
 *
 * Owner decision 12-13: a check answered by an APPROVED, digest-pinned fake of this kind is ADDED evidence, never a lesser one. A pass is shown as supporting evidence and never lowers a verdict or holds a pull request;
 * when the check also failed on the original code and passes on the change (the ordinary proof rule) it counts toward Proven, labelled with `docsFakeLabel`. It is never hidden and never counted as a test against the real service
 * (its trust class stays "Made by Rovara" in the evidence of every dependency).
 */
export const DOCS_FAKE_APPROVAL_WORDS = "Drafted by Rovara from the service's public API documentation. Nothing uses it until a person approves it; a request it has no answer for fails.";
/** The same words for a set drafted from the project's own OpenAPI file. */
export const OPENAPI_FAKE_APPROVAL_WORDS = "Drafted by Rovara from the project's own OpenAPI file. Nothing uses it until a person approves it; a request it has no answer for fails.";
const DocsFakeServiceSchema = plain(60);
export const docsFakeServiceSchema = DocsFakeServiceSchema;
// The ONE place that says where an approved fake came from (owner decision 12-13: a set drafted from the project's own OpenAPI file is approved, pinned and read like a docs fake, and says so). The worker's mark is the service
// name, with OPENAPI_MARK after it when the set was drafted from an OpenAPI file; a reader that prints the mark raw still reads true ("Stripe (OpenAPI file)"). When #2116's notes take over the caveat, only these helpers move.
const OPENAPI_MARK = " (OpenAPI file)";
export type DocsFakeFrom = "docs" | "openapi";
/** A file name that says it is an OpenAPI description (`openapi.yaml`, `swagger.json`, `billing.openapi.yml`). */
export const OPENAPI_FILE_NAME = /^(?:openapi|swagger)\.(?:ya?ml|json)$|\.openapi\.(?:ya?ml|json)$/iu;
const GITHUB_BLOB = /^https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[^/]+\/(.+)$/u;
/** Where a drafted set's recorded source page came from: an OpenAPI file in a repository (the project's own spec, cited by its blob address), else public API documentation. */
export function docsFakeFromOf(sourceUrl: string): DocsFakeFrom {
  const path = GITHUB_BLOB.exec(sourceUrl)?.[1];
  let name: string | undefined;
  try { name = path === undefined ? undefined : decodeURIComponent(path.split("/").at(-1) ?? ""); } catch { name = undefined; }
  return name !== undefined && OPENAPI_FILE_NAME.test(name) ? "openapi" : "docs";
}
/** The worker's mark for one service a fake answered. */
export const docsFakeMarkOf = (service: string, from: DocsFakeFrom): string => (from === "openapi" ? `${service}${OPENAPI_MARK}` : service);
/** The names in one or more marks (a check two fakes answered is marked "A and B"), and the words for where they came from. */
function sourceWordsOf(marks: readonly string[]): { names: string[]; from: string } {
  const tokens = marks.flatMap((mark) => mark.split(" and "));
  const fromSpec = tokens.filter((token) => token.endsWith(OPENAPI_MARK)).length;
  const names = tokens.map((token) => (token.endsWith(OPENAPI_MARK) ? token.slice(0, -OPENAPI_MARK.length) : token));
  return { names, from: fromSpec === 0 ? docsFakeFromWords("docs") : fromSpec === tokens.length ? docsFakeFromWords("openapi") : "from public API docs and an OpenAPI file" };
}
/** "from its public API docs" or "from its OpenAPI file". */
export function docsFakeFromWords(from: DocsFakeFrom): string { return from === "openapi" ? "from its OpenAPI file" : "from its public API docs"; }
const joinNames = (names: readonly string[]): string => { const unique = [...new Set(names)]; return unique.length <= 2 ? unique.join(" and ") : `${unique.slice(0, -1).join(", ")} and ${unique.at(-1)!}`; };
/** "against a Rovara-made fake of Stripe (from its public API docs)", or "(from its OpenAPI file)". */
export const docsFakeLabel = (mark: string): string => { const words = sourceWordsOf([mark]); return `against a Rovara-made fake of ${joinNames(words.names)} (${words.from})`; };
/** "Rovara also tested this against a fake of Stripe built from its public API docs: passed". */
export const docsFakeAlsoTestedLine = (mark: string, passed = true): string => { const words = sourceWordsOf([mark]); return `Rovara also tested this against a fake of ${joinNames(words.names)} built ${words.from}: ${passed ? "passed" : "did not pass"}`; };
/** For a count line: "also tested against a Rovara-made fake of Stripe built from its public API docs". */
export const docsFakeSupportWords = (marks: readonly string[]): string => { const words = sourceWordsOf(marks); return `also tested against a Rovara-made fake of ${joinNames(words.names)} built ${words.from}`; };

/** The service of an approved docs fake that answered a result, or undefined. Only a result that says a Rovara-made fake answered it AND names the service counts; a mark alone keeps every old reading. */
export const docsFakeOf = (result: { madeByRovara?: true | undefined; docsFake?: string | undefined }): string | undefined => (result.madeByRovara === true ? result.docsFake : undefined);
/** The fields a result carries forward when a fake answered it: `madeByRovara` always, and the service when it is an approved docs fake. */
export const madeFieldsOf = (result: { madeByRovara?: true | undefined; docsFake?: string | undefined }): { madeByRovara?: true; docsFake?: string } =>
  result.madeByRovara === true ? { madeByRovara: true as const, ...(result.docsFake === undefined ? {} : { docsFake: result.docsFake }) } : {};
