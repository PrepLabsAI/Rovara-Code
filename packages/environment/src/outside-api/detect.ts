// Outside API operations: which calls to a third party's HTTP API a project's code and tests make (Stripe `charges.create`, Twilio `messages.create`, a plain `fetch("https://api.example.com/v1/items")`), so a fake drafted from the
// service's public documentation covers exactly those and nothing more (owner decision 12-13).
//
// Pure over a RepositoryReader: nothing is run and nothing is fetched. Only names and numbers leave this file (a host, a method, a path TEMPLATE, a file and a line). No key, token, id, body or query value is ever kept: a path's
// variable parts become `{name}`, a query string is dropped, and an address with user information is skipped whole.
import { OUTSIDE_OPERATIONS_MAX, OUTSIDE_SERVICES_MAX, outsideDocsSourceOf, outsideOperationKey, type OutsideOperation, type TestEnvDependencyCandidate } from "@agentx/contracts";
import type { RepositoryReader } from "../reader.js";

export const OUTSIDE_API_MAX_FILES = 400;
const CODE_FILE = /\.(?:py|[cm]?[jt]sx?|rb|go|java|kt)$/u;
const SKIP_DIRS = /(?:^|\/)(?:node_modules|dist|build|\.git|venv|\.venv|vendor|\.tox|__pycache__)\//u;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec|specs|e2e|integration|src\/test|testing)\/|(?:^|\/)conftest\.py$|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$|(?:Tests?|IT)\.(?:java|kt)$/u;
/** Hosts other mechanisms already answer (AWS, Google, model providers) or that are not an outside service (this machine). */
const NOT_OUTSIDE = /(?:^|\.)(?:amazonaws\.com|googleapis\.com|openai\.com|anthropic\.com|localhost|local|internal|test|invalid|example)$|^(?:localhost|127\.|0\.0\.0\.0|10\.|192\.168\.)/u;
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
type Method = OutsideOperation["method"];

export interface DetectedOutsideService {
  host: string;
  /** The service's name when Rovara knows its public documentation (`Stripe`); otherwise the host. */
  name: string;
  /** Whether a documentation source is listed for it, so a draft can be made. */
  hasDocsSource: boolean;
  operations: OutsideOperation[];
  /** Variable NAMES in the files that call it which look like a base address (`PAYMENTS_API_URL`): where a fake can be pointed. Never a value. */
  envNames: string[];
}
export interface OutsideDetection { services: DetectedOutsideService[]; truncated: boolean }

/** The line of an index, by a binary search over the line starts of the file (built once per file, linear): a file with thousands of calls costs thousands of searches, never thousands of rescans of the text. */
let indexed: { text: string; starts: number[] } | undefined;
const lineOf = (text: string, index: number): number => {
  if (indexed?.text !== text) {
    const starts = [0];
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
    indexed = { text, starts };
  }
  const { starts } = indexed;
  let low = 0, high = starts.length - 1;
  while (low < high) { const mid = (low + high + 1) >> 1; if (starts[mid]! <= index) low = mid; else high = mid - 1; }
  return low + 1;
};
const snake = (word: string): string => word.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase();

// ---- SDKs

const NODE_STRIPE_ACTIONS: Readonly<Record<string, (resource: string) => { method: Method; path: string } | undefined>> = {
  create: (resource) => ({ method: "POST", path: `/v1/${resource}` }),
  retrieve: (resource) => ({ method: "GET", path: `/v1/${resource}/{id}` }),
  update: (resource) => ({ method: "POST", path: `/v1/${resource}/{id}` }),
  list: (resource) => ({ method: "GET", path: `/v1/${resource}` }),
  del: (resource) => ({ method: "DELETE", path: `/v1/${resource}/{id}` }),
  cancel: (resource) => ({ method: "POST", path: `/v1/${resource}/{id}/cancel` }),
  confirm: (resource) => ({ method: "POST", path: `/v1/${resource}/{id}/confirm` }),
  capture: (resource) => ({ method: "POST", path: `/v1/${resource}/{id}/capture` }),
};
const PY_STRIPE_ACTIONS: Readonly<Record<string, string>> = { create: "create", retrieve: "retrieve", modify: "update", list: "list", delete: "del", cancel: "cancel", confirm: "confirm", capture: "capture" };
const pluralOf = (resource: string): string => (resource.endsWith("s") ? resource : resource.endsWith("y") ? `${resource.slice(0, -1)}ies` : `${resource}s`);

interface Found { host: string; name: string; method: Method; path: string; file: string; line: number; inTest: boolean }

function stripeOperations(file: string, text: string, inTest: boolean): Found[] {
  if (!/\bfrom[ \t]+["']stripe["']|require\([ \t]*["']stripe["'][ \t]*\)|^[ \t]*import[ \t]+stripe\b|\bfrom[ \t]+stripe[ \t]+import\b/mu.test(text)) return [];
  const found: Found[] = [];
  const add = (action: string | undefined, resource: string, index: number): void => {
    const mapped = action === undefined ? undefined : NODE_STRIPE_ACTIONS[action]?.(resource);
    if (mapped !== undefined) found.push({ host: "api.stripe.com", name: `${resource}.${action ?? ""}`, ...mapped, file, line: lineOf(text, index), inTest });
  };
  // Node: `stripe.charges.create(`, `this.stripeClient.paymentIntents.retrieve(`.
  for (const match of text.matchAll(/\b[A-Za-z_.]{0,60}[Ss]tripe[A-Za-z_]{0,40}\.([a-z][A-Za-z]*)\.(create|retrieve|update|list|del|cancel|confirm|capture)\s*\(/gu)) {
    if (match[1] === "webhooks") continue;
    add(match[2], snake(match[1]!), match.index);
  }
  // Python: `stripe.Charge.create(`, `stripe.PaymentIntent.retrieve(`.
  for (const match of text.matchAll(/\bstripe\.([A-Z][A-Za-z]*)\.(create|retrieve|modify|list|delete|cancel|confirm|capture)\s*\(/gu)) {
    const action = PY_STRIPE_ACTIONS[match[2]!];
    add(action, pluralOf(snake(match[1]!)), match.index);
  }
  return found;
}

const TWILIO_PATHS: Readonly<Record<string, string>> = { messages: "/2010-04-01/Accounts/{AccountSid}/Messages.json", calls: "/2010-04-01/Accounts/{AccountSid}/Calls.json" };
function twilioOperations(file: string, text: string, inTest: boolean): Found[] {
  if (!/\bfrom[ \t]+["']twilio["']|require\([ \t]*["']twilio["'][ \t]*\)|^[ \t]*import[ \t]+twilio\b|\bfrom[ \t]+twilio\b/mu.test(text)) return [];
  const found: Found[] = [];
  for (const match of text.matchAll(/\b[A-Za-z_.]{0,60}(?:[Cc]lient|twilio)[A-Za-z_]{0,40}\.(messages|calls)\.create\s*\(/gu)) {
    found.push({ host: "api.twilio.com", name: `${match[1]!}.create`, method: "POST", path: TWILIO_PATHS[match[1]!]!, file, line: lineOf(text, match.index), inTest });
  }
  return found;
}

// ---- plain REST

const URL_CALLS: ReadonlyArray<{ pattern: RegExp; method: (match: RegExpMatchArray, text: string) => Method | undefined }> = [
  // fetch("https://...", { method: "POST" }) : the method is read from the options that follow, else GET.
  { pattern: /\bfetch\(\s*[`"']((?:https:\/\/)[^`"'\s]+)[`"']/gu, method: (match, text) => methodNear(text, (match.index ?? 0) + match[0].length) },
  { pattern: /\b(?:axios|got|ky|http|https|requests|httpx|session|client|api)\.(get|post|put|patch|delete)\(\s*[`"']((?:https:\/\/)[^`"'\s]+)[`"']/giu, method: (match) => methodOf(match[1]) },
  { pattern: /\bhttp\.NewRequest\(\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*"(https:\/\/[^"\s]+)"/gu, method: (match) => methodOf(match[1]) },
];
const methodOf = (word: string | undefined): Method | undefined => {
  const upper = word?.toUpperCase();
  return upper === "GET" || upper === "POST" || upper === "PUT" || upper === "PATCH" || upper === "DELETE" ? upper : undefined;
};
const methodNear = (text: string, from: number): Method => methodOf(/\bmethod\s*:\s*["'`](GET|POST|PUT|PATCH|DELETE)["'`]/iu.exec(text.slice(from, from + 300))?.[1]) ?? "GET";

/** A written address as a host and a path template, or undefined when it names user information, a port, a bad host or a place that is not an outside service. */
export function outsideTargetOf(address: string): { host: string; path: string } | undefined {
  const withoutVariables = address.replace(/\$\{[^}]{0,200}\}/gu, "{param}").replace(/\{\{[^}]{0,100}\}\}/gu, "{param}");
  const match = /^https:\/\/([^/?#]+)(\/[^?#]*)?/u.exec(withoutVariables);
  if (match === null || match[1]!.includes("@") || match[1]!.includes(":")) return undefined;
  const host = match[1]!.toLowerCase();
  if (!HOST.test(host) || /^\d+(?:\.\d+)+$/u.test(host) || NOT_OUTSIDE.test(host) || host.includes("{")) return undefined;
  const path = (match[2] ?? "/").replace(/\/+$/u, "") || "/";
  return /^\/[A-Za-z0-9._~%:@!$&'()*+,;=/{}-]{0,299}$/u.test(path) ? { host, path } : undefined;
}

function restOperations(file: string, text: string, inTest: boolean): Found[] {
  const found: Found[] = [];
  for (const { pattern, method } of URL_CALLS) {
    for (const match of text.matchAll(pattern)) {
      const address = match[2] ?? match[1];
      const target = address === undefined ? undefined : outsideTargetOf(address);
      const verb = method(match, text);
      if (target !== undefined && verb !== undefined) found.push({ host: target.host, name: `${verb} ${target.path}`, method: verb, path: target.path, file, line: lineOf(text, match.index), inTest });
    }
  }
  return found;
}

/** Base-address variable names a file reads (`process.env.PAYMENTS_API_URL`, `os.environ["PAYMENTS_API_URL"]`, `os.getenv("...")`, `ENV["..."]`). Names only. */
function baseAddressNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/(?:process\.env\.|process\.env\[\s*["']|os\.environ(?:\.get\()?\[?\s*["']|os\.getenv\(\s*["']|getenv\(\s*["']|ENV\[\s*["']|System\.getenv\(\s*")([A-Z][A-Z0-9_]{2,62}(?:_URL|_BASE_URL|_BASE|_HOST|_ENDPOINT|_API_BASE))\b/gu)) names.add(match[1]!);
  return [...names];
}

function groupByHost(found: readonly Found[]): Map<string, Map<string, OutsideOperation>> {
  const byHost = new Map<string, Map<string, OutsideOperation>>();
  for (const item of found) {
    const operations = byHost.get(item.host) ?? new Map<string, OutsideOperation>();
    const key = outsideOperationKey(item);
    const known = operations.get(key);
    const seen = { file: item.file, line: item.line, inTest: item.inTest };
    if (known !== undefined) { if (known.seen.length < 8) known.seen.push(seen); }
    else if (operations.size < OUTSIDE_OPERATIONS_MAX) operations.set(key, { host: item.host, name: item.name.slice(0, 80), method: item.method, path: item.path, seen: [seen] });
    byHost.set(item.host, operations);
  }
  return byHost;
}

/** The outside operations of a repository's code and tests, grouped by service. Bounded: 400 files, 8 services, 16 operations each, 8 places each. */
export async function detectOutsideOperations(repo: RepositoryReader): Promise<OutsideDetection> {
  const paths = repo.paths.filter((path) => CODE_FILE.test(path) && !SKIP_DIRS.test(path));
  const found: Found[] = [];
  const envByHost = new Map<string, Set<string>>();
  for (const path of paths.slice(0, OUTSIDE_API_MAX_FILES)) {
    const text = await repo.read(path);
    if (text === undefined) continue;
    const inTest = TEST_FILE.test(path);
    const here = [...stripeOperations(path, text, inTest), ...twilioOperations(path, text, inTest), ...restOperations(path, text, inTest)];
    found.push(...here);
    if (here.length === 0) continue;
    const names = baseAddressNames(text);
    for (const host of new Set(here.map((item) => item.host))) envByHost.set(host, new Set([...(envByHost.get(host) ?? []), ...names]));
  }
  const byHost = groupByHost(found);
  const services = [...byHost.entries()].sort(([left], [right]) => (left < right ? -1 : 1)).slice(0, OUTSIDE_SERVICES_MAX).map(([host, operations]) => {
    const source = outsideDocsSourceOf(host);
    return { host, name: source?.name ?? host, hasDocsSource: source !== undefined, operations: [...operations.values()], envNames: [...(envByHost.get(host) ?? [])].sort().slice(0, 4) };
  });
  return { services, truncated: repo.truncated === true || paths.length > OUTSIDE_API_MAX_FILES || byHost.size > OUTSIDE_SERVICES_MAX };
}

/**
 * The detection as dependency candidates (`http:<host>`, kind http_api), the same shape the setup draft's other detectors give, so the broker's proposal can back one with an approved fixture set. Only the
 * file and line of each operation travel; no value does.
 */
export function outsideCandidatesOf(detection: OutsideDetection): TestEnvDependencyCandidate[] {
  return detection.services.map((service) => ({
    family: `http:${service.host}`,
    kind: "http_api" as const,
    evidence: service.operations.flatMap((operation) => operation.seen.map((place) => ({ path: place.file, line: place.line }))).slice(0, 8),
    strength: "used" as const,
    hints: { seenBy: ["outside-api"], ...(service.envNames.length === 0 ? {} : { envNames: service.envNames }) },
  })).filter((candidate) => candidate.evidence.length > 0);
}
