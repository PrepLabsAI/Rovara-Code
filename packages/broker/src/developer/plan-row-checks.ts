// PLAN ROWS 1227: three deterministic plan checks about rows that no test can ever prove, and the one check that makes sure a send-back never loses anything the person asked for. Pure functions of the parsed plan and the person's own request;
// no model call. Findings carry fixed codes and IDs (`planQualityFinding`); nothing here echoes model text.
//
//   A1  `structure-claim-not-requirement`, `asked-place-not-placement`: a row the planner tagged `detail` says where code goes or how it is built. Unless the request asks for that place or name, it is not a requirement: it moves to the plan's files
//       and notes. When the request does ask, it stays a requirement and must be checkable as one.
//   C2  `keep-claim-tagged-new`, `keep-claim-dropped`: a row that says behaviour still works, or is kept, but is tagged `behaviour`.
//   G   `request-part-lost`: a file path, a name in code, a quoted text or a number the request names that nothing in the plan mentions. This is what stops a send-back from losing a part of the request: the send-back lines never ask for a
//       deletion, and this check reads the plan again afterwards (it needs no memory of the old plan).
//
// Words are used only to NARROW (a reference sentence is skipped, a framework name is no file) or to read what the person wrote; the planner's own tag is the signal for A1 and C2, never a word list over every row.
import { asksForNewBehaviour, placementPathsOf, planQualityFinding, type PlanClaim, type PlanDocument, type PlanQualityFinding } from "@agentx/contracts";

const CLAIM_FINDING_IDS_MAX = 32;

const flatClaims = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flatClaims(claim.children ?? [])]);
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** `needle` as a whole token of `haystack` (not the middle of a longer word or name). */
const hasToken = (haystack: string, needle: string, flags = "u"): boolean => needle.length > 0 && new RegExp(`(?<![\\w-])${escapeRegExp(needle)}(?![\\w-])`, flags).test(haystack);

const URL_TEXT = /\bhttps?:\/\/\S+/giu;
const withoutUrls = (text: string): string => text.replace(URL_TEXT, " ");

// ---- reading a file path, a name, a quoted text and a number out of words

/** A folder path with at least two folders, or a file with a code, document or data extension. A pair such as "and/or", or the name of a framework ("Node.js"), is no file. */
const FILE_EXTENSION = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|sh|sql|s?css|json|ya?ml|toml|md|html|vue|svelte|tf|cpp|c|h|txt|xml|ini|cfg|env|lock|gradle|properties)$/iu;
const FRAMEWORK_NAME = /^[A-Z][A-Za-z0-9]*\.js$/u;
const isFilePath = (path: string): boolean => !FRAMEWORK_NAME.test(path) && (FILE_EXTENSION.test(path) || (path.match(/\//gu)?.length ?? 0) >= 2);
/** The file paths a text names (`placementPathsOf`, the proof rule's own reading) that really are files. */
export const filePathsIn = (text: string): string[] => placementPathsOf(withoutUrls(text)).filter(isFilePath);

const CALL_NAME = /([A-Za-z_][\w.$]{1,40})(?=[([])/gu;
const NOT_NAMES = new Set(["func", "function", "def", "fn", "if", "for", "while", "return", "new", "lambda", "catch", "switch", "when", "fun", "int", "str", "string", "bool", "boolean", "list", "dict", "map", "set", "null", "none", "true", "false", "any", "void", "float", "double", "long", "char"]);
/** An error class in a request usually names a symptom ("a later `key in cache` raises TypeError") as often as a requirement, so it is not a name the plan must repeat. */
const ERROR_NAME = /(?:Error|Exception)$/u;
const isNameToRepeat = (name: string): boolean => name.length >= 3 && !NOT_NAMES.has(name.toLowerCase()) && !ERROR_NAME.test(name);
/**
 * A name counts only when it has the shape of code: an underscore, a dot, or camelCase (`parse_unit`, `strings.Fields`, `parseDuration`, `RRCache.popitem`). A plain word (`price`, `clamp`, `semver`, `int`), a one-hump class name (`Strings`) and
 * SHOUTING (`CUSTOMERID`) may be said in any other way by a plan that is right, so none of them is a name the plan must repeat.
 */
const CODE_SHAPE = /[_.]|[a-z][A-Z][a-z]/u;
const PLAIN_NAME = /^[A-Za-z_][\w.$-]{2,60}$/u;
const BACKTICKED = /`([^`\n]{1,80})`/gu;

/** The names in code a text writes: a function or type before its brackets inside backticks, or a plain backticked token; only those a plan must repeat (`isNameToRepeat`, `CODE_SHAPE`). A route is left out: a plan says it in its own way (`GET /orders/{id}` or "the orders endpoint"). */
export function namesIn(text: string): string[] {
  const found: string[] = [];
  for (const match of withoutUrls(text).matchAll(BACKTICKED)) {
    const inner = (match[1] ?? "").trim();
    const calls = [...inner.matchAll(CALL_NAME)].map((call) => call[1] ?? "");
    if (calls.length > 0) found.push(...calls);
    else if (PLAIN_NAME.test(inner)) found.push(inner);
  }
  return [...new Set(found.filter((name) => CODE_SHAPE.test(name) && isNameToRepeat(name)))];
}

/** Natural words only (letters, digits, spaces and the plain marks of a sentence): no code brackets or operators. */
const NATURAL_TEXT = /^[^{}[\]()<>=;|\\]*[\p{L}][^{}[\]()<>=;|\\]*$/u;
const QUOTED_TEXT = /"([^"\n]{2,80})"|\u201c([^\u201d\n]{2,80})\u201d|`([^`\n]{2,80})`/gu;
/** A word just before or after a quoted text that says it is something a person reads or sees. */
const BEFORE_CUE = /\b(?:text|labell?ed|label|message|says?|reads?|shows?|showing|titled|title|heading|button|link|placeholder|error|named|called|prints?|outputs?|line|status|caption|banner|tooltip|writes?|displays?|answers?|responds?)\s+(?:(?:the|a|an|this|that|exactly)\s+)?(?:\w+\s+){0,2}$/iu;
const AFTER_CUE = /^\s*(?:section|heading|button|label|link|line|column|tab|message|text|banner)\b/iu;

/** The quoted texts of a request, in order, that are shown to a person: natural words with a cue word before or after them. */
export function shownTextsIn(text: string): string[] {
  const body = withoutUrls(text);
  const found: string[] = [];
  for (const match of body.matchAll(QUOTED_TEXT)) {
    const inner = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (inner.length < 2 || !NATURAL_TEXT.test(inner)) continue;
    const at = match.index ?? 0;
    if (BEFORE_CUE.test(body.slice(Math.max(0, at - 48), at)) || AFTER_CUE.test(body.slice(at + match[0].length, at + match[0].length + 16))) found.push(inner);
  }
  return found;
}

const NUMBER_WITH_UNIT = /(?<![\w.])(\d[\d,]*(?:\.\d+)?)\s?(?:px|pixels?|%|percent|ms|milliseconds?|seconds?|minutes?|hours?|bytes?|characters?|chars?|cents?)(?![A-Za-z])/giu;
export const numbersWithUnitIn = (text: string): string[] => [...new Set([...withoutUrls(text).matchAll(NUMBER_WITH_UNIT)].map((match) => (match[1] ?? "").replace(/,/gu, "")).filter((digits) => digits.length > 0))];

// ---- A1: where code goes is not a requirement, unless the person asked for it

const GENERIC_STEMS = new Set(["index", "main", "test", "tests", "init", "app", "util", "utils", "lib", "src", "mod", "core", "base", "common", "types", "config", "setup", "readme", "package", "default"]);
const STOP_WORDS = new Set(["that", "this", "with", "from", "have", "will", "when", "then", "than", "into", "each", "every", "only", "also", "does", "they", "them", "their", "there", "where", "which", "what", "should", "would", "could", "must", "code", "file", "files", "test", "tests", "added", "adds", "uses", "using", "used", "plain", "helper", "function", "method", "class", "module", "after", "before", "inside", "defined", "placed", "lives", "stays"]);
const contentWords = (text: string): string[] => [...new Set((text.toLowerCase().match(/[a-z][a-z-]{3,}/gu) ?? []).filter((word) => !STOP_WORDS.has(word)))];

/** The tokens a request writes between backticks or quotes: names the person typed as names. */
const typedTokensIn = (text: string): Set<string> => new Set([...withoutUrls(text).matchAll(/`([^`\n]{1,80})`|"([^"\n]{1,80})"/gu)].map((match) => (match[1] ?? match[2] ?? "").trim()));

/**
 * Whether the request names a path the row names: the path, its file name, or the file's name without its extension when the person typed it as a name (`mathx`, `sliceutil`). A word of the request that happens to be the file's name
 * ("show a badge" and `Badge.tsx`) does not count, and neither does a generic name (`index`, `main`).
 */
function requestNamesPathOf(request: string, row: string): boolean {
  const typed = typedTokensIn(request);
  return filePathsIn(row).some((path) => {
    const base = path.slice(path.lastIndexOf("/") + 1);
    const stem = base.replace(/\.[A-Za-z0-9]+$/u, "");
    return hasToken(request, path) || hasToken(request, base) || (stem.length >= 4 && !GENERIC_STEMS.has(stem.toLowerCase()) && typed.has(stem));
  });
}

/**
 * Whether the person's own request asks for what a row says: it names a path the row names (`requestNamesPathOf`), or the row only repeats the request (at least four content words of the row, three quarters of them the request's). Reading goes
 * toward "asked": a row wrongly read as asked stays a requirement and is made checkable; a row wrongly read as not asked is moved to the plan's files and notes, and `request-part-lost` still reads the plan afterwards. A name in code is NOT enough:
 * a row that says where the function the request names is put is about the place, and the request did not name the place.
 */
export function requestAsksFor(request: string | undefined, rowText: string): boolean {
  if (request === undefined || request.trim() === "") return false;
  if (requestNamesPathOf(request, rowText)) return true;
  const row = contentWords(rowText);
  const asked = new Set(contentWords(request));
  return row.length >= 4 && row.filter((word) => asked.has(word)).length / row.length >= 0.75;
}

/** The rows the planner tagged `detail`, split into the ones the request asks for and the ones it does not, in plan order. Not changing entries are no claims. */
export function detailRowsOf(plan: PlanDocument, request: string | undefined, skip: ReadonlySet<string> = new Set()): { moved: string[]; asked: string[] } {
  const details = flatClaims(plan.claims).filter((claim) => claim.kind === "detail" && !skip.has(claim.id));
  return {
    moved: details.filter((claim) => !requestAsksFor(request, claim.text)).map((claim) => claim.id),
    asked: details.filter((claim) => requestAsksFor(request, claim.text)).map((claim) => claim.id),
  };
}

/** `structure-claim-not-requirement` and `asked-place-not-placement` (A1): every `detail` row. Both send the row to a new home; neither asks for it to be deleted. */
export function detailRowFindings(plan: PlanDocument, request: string | undefined, skip: ReadonlySet<string> = new Set()): PlanQualityFinding[] {
  const { moved, asked } = detailRowsOf(plan, request, skip);
  return [
    ...(moved.length === 0 ? [] : [planQualityFinding({ code: "structure-claim-not-requirement", claimIds: moved.slice(0, CLAIM_FINDING_IDS_MAX) })]),
    // A planner whose parser does not know the placement kind never receives this line (the delivery takes it out, `withoutNewRequirementKindsText`): such a row keeps the reading it has today.
    ...(asked.length === 0 ? [] : [planQualityFinding({ code: "asked-place-not-placement", claimIds: asked.slice(0, CLAIM_FINDING_IDS_MAX) })]),
  ];
}

// ---- C2: "still / keeps / as before" is a keep, not new behaviour

/**
 * Words that are about behaviour TODAY: "as before", "as today", "today's", "keeps working / passing / producing ..., keeps the same / existing", "continues to", and "still" only beside a word that says it is today's ("still returns the same
 * orders", "still passes as before"). Never "unchanged", "stays the same" or a bare "still": a new function's own purity ("the input list stays unchanged", "text of at most n characters comes back unchanged") and a condition ("an empty text
 * still answers 200", "lower-case words still give upper case") are new behaviour. A row that also asks for something new (`asksForNewBehaviour`: "adds", "now", "also", "instead", "no longer", "fixes") is left alone.
 */
const KEEP_TODAY = /\bas\s+(?:before|today)\b|\btoday['\u2019]s\b|\bkeeps?\s+(?:\w+ing\b|the\s+(?:same|existing|previous)\b)|\bcontinues?\s+to\b|\bstill\b[^.;]{0,60}\b(?:existing|today|before|same|previous)\b/iu;
export const saysBehaviourStillHolds = (text: string): boolean => KEEP_TODAY.test(text) && !asksForNewBehaviour(text);

/** `keep-claim-tagged-new` (C2): a row tagged `behaviour` that says behaviour still holds. */
export function keepTaggedNewFindings(plan: PlanDocument): PlanQualityFinding[] {
  const flagged = flatClaims(plan.claims).filter((claim) => claim.kind === "behaviour" && saysBehaviourStillHolds(claim.text)).map((claim) => claim.id);
  return flagged.length === 0 ? [] : [planQualityFinding({ code: "keep-claim-tagged-new", claimIds: flagged.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/** `keep-claim-dropped`: a row that was sent back for `keep-claim-tagged-new` is no longer in the plan (by its ID, which the planner is told to keep). Asked only of a revised plan, and not revisable: the one revision is spent. */
export function keepDroppedFindings(plan: PlanDocument, sentBackKeepIds: readonly string[]): PlanQualityFinding[] {
  const present = new Set(flatClaims(plan.claims).map((claim) => claim.id));
  const gone = sentBackKeepIds.filter((id) => !present.has(id));
  return gone.length === 0 ? [] : [planQualityFinding({ code: "keep-claim-dropped", claimIds: gone.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

// ---- the lost-part check: nothing the request names may vanish

/** The longest request read. A long request (a pasted thread, a spec) names many things only for background; it is left to the person. */
export const REQUEST_PARTS_MAX_CHARS = 1_500;
/** A sentence that points at something for context, not at something to change. */
const REFERENCE_SENTENCE = /\b(?:see|refer(?:s|ence)?|like|similar to|as in|style of|e\.g\.|for example|for context|background|docs?\s+at|already|existing|currently)\b/iu;

/** A request that came from a ticket is the fixed lead, a header and a fenced block (`ticketRequestText`): only the block holds what the person wrote; the header quotes the block's own closing line and is never read. */
const TICKET_BLOCK = /^(`{3,})ticket-[0-9a-f]+\n([\s\S]*?)\n\1[ \t]*(?:\n|$)/mu;
const ticketWords = (request: string): string => {
  const block = TICKET_BLOCK.exec(request);
  return block === null ? request : `${request.slice(0, request.indexOf("\n"))}\n${block[2] ?? ""}`;
};

/** The request without its reference sentences (and, for a ticket, without the header and the closing line the fixed text puts around it). */
const requestBody = (request: string): string => withoutUrls(ticketWords(request)).split(/(?<=[.!?;])\s+|\n+/u).filter((sentence) => !REFERENCE_SENTENCE.test(sentence)).join("\n");

/** A finding keeps each part as an entry of at most this many characters (`PlanQualityFindingSchema`). */
const ENTRY_MAX_CHARS = 110;

/** What the request names, each as an entry `path:<x>`, `name:<x>`, `text:<n>` or `number:<digits>` (the shape `request-part-lost` carries), in the order they appear. */
export interface RequestPart { entry: string; kind: "path" | "name" | "text" | "number"; value: string }
export function requestPartsOf(request: string): RequestPart[] {
  if (request.length > REQUEST_PARTS_MAX_CHARS) return [];
  const body = requestBody(request);
  return [
    ...filePathsIn(body).map((value) => ({ entry: `path:${value}`, kind: "path" as const, value })),
    ...namesIn(body).filter((value) => value.length >= 3).map((value) => ({ entry: `name:${value}`, kind: "name" as const, value })),
    ...shownTextsIn(body).map((value, at) => ({ entry: `text:${String(at + 1)}`, kind: "text" as const, value })),
    ...numbersWithUnitIn(body).map((value) => ({ entry: `number:${value}`, kind: "number" as const, value })),
  ].filter((part) => part.entry.length <= ENTRY_MAX_CHARS);
}

/** Every word the plan says about the change, except what is only the request told back: the title, the `why` (it quotes the request) and a `quote` item of evidence. */
export function planBodyText(plan: PlanDocument): string {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      if (record["kind"] === "quote") return;
      Object.values(record).forEach(walk);
    }
  };
  walk({ ...plan, why: undefined, title: undefined });
  return out.join("\n");
}

const squash = (text: string): string => text.toLowerCase().replace(/[\u2018\u2019]/gu, "'").replace(/\s+/gu, " ");
/** A quoted text as the plan may say it: without the markdown marks that open a heading, a list item or a quote. */
const withoutMarks = (text: string): string => squash(text).replace(/^[#*>\-\s`]+/u, "").trim();
const hasDigits = (text: string, digits: string): boolean => new RegExp(`(?<![\\d.,])${escapeRegExp(digits)}(?![\\d])`, "u").test(text);

/** Whether the plan mentions a part. A path counts by its file name too (the plan may write `repo/<name>/` before it); a quoted text ignores letter case and spacing. */
function planMentions(text: string, squashed: string, part: RequestPart): boolean {
  switch (part.kind) {
    case "path": return text.includes(part.value) || hasToken(text, part.value.slice(part.value.lastIndexOf("/") + 1));
    case "name": return hasToken(text, part.value) || (part.value.includes(".") && hasToken(text, part.value.slice(part.value.lastIndexOf(".") + 1)));
    case "text": return squashed.includes(withoutMarks(part.value));
    case "number": return hasDigits(text, part.value);
  }
}

/** `request-part-lost`: the parts of the request (`requestPartsOf`) that the plan's own text (`planBodyText`) never mentions. */
export function lostRequestParts(plan: PlanDocument, request: string | undefined): RequestPart[] {
  if (request === undefined || request.trim() === "") return [];
  const body = planBodyText(plan);
  const squashed = squash(body);
  return requestPartsOf(request).filter((part) => !planMentions(body, squashed, part));
}

export function lostPartFindings(plan: PlanDocument, request: string | undefined): PlanQualityFinding[] {
  const lost = lostRequestParts(plan, request);
  return lost.length === 0 ? [] : [planQualityFinding({ code: "request-part-lost", kinds: lost.map((part) => part.entry).slice(0, CLAIM_FINDING_IDS_MAX), count: lost.length })];
}
