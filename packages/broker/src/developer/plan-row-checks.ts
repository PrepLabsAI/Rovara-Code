// PLAN ROWS 1227: deterministic plan checks about rows that no test can ever prove. Pure functions of the parsed plan and the person's request; no model call. Findings carry fixed codes and IDs (`planQualityFinding`); nothing here echoes m
//
//   A1  `asked-place-not-placement`: a row the planner tagged `detail` that names a file the person's own request names stays a requirement and must be checkable. `detail-claim-says-behaviour`: a detail row that is a safety or access rule, or the
//       text of a document, is kept, tagged behaviour (or file-text) and given a check. Both are for the first plan of a task only. Nothing is ever sent back to be taken out of the claims.
//   C2  `keep-claim-tagged-new`: a row that says behaviour still holds but is tagged `behaviour` is sent back to be tagged `keep`.
//   Memory: the rows a revision was sent back to be tagged `keep` are remembered (ids); `keep-claim-dropped` tells the person when the revised plan no longer has one.
//
// The planner's own tag is the signal for every check here, never a word list over all rows. No send-back line asks for a deletion or for a row to leave the claims.
import { asksForNewBehaviour, placementPathsOf, planQualityFinding, type PlanClaim, type PlanDocument, type PlanQualityFinding } from "@agentx/contracts";
import { detailSafetyFloor } from "../core/proof/proof-table.js";

const CLAIM_FINDING_IDS_MAX = 32;

export const flatClaims = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flatClaims(claim.children ?? [])]);
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** `needle` as a whole token of `haystack` (not the middle of a longer word or name). */
const hasToken = (haystack: string, needle: string, flags = "u"): boolean => needle.length > 0 && new RegExp(`(?<![\\w-])${escapeRegExp(needle)}(?![\\w-])`, flags).test(haystack);

const URL_TEXT = /\bhttps?:\/\/\S+/giu;
const withoutUrls = (text: string): string => text.replace(URL_TEXT, " ");

/** A folder path with at least two folders, or a file with a code, document or data extension. A pair such as "and/or", or the name of a framework ("Node.js"), is no file. */
const FILE_EXTENSION = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|sh|sql|s?css|json|ya?ml|toml|md|html|vue|svelte|tf|cpp|c|h|txt|xml|ini|cfg|env|lock|gradle|properties)$/iu;
const FRAMEWORK_NAME = /^[A-Z][A-Za-z0-9]*\.js$/u;
const isFilePath = (path: string): boolean => !FRAMEWORK_NAME.test(path) && (FILE_EXTENSION.test(path) || (path.match(/\//gu)?.length ?? 0) >= 2);
/** The file paths a text names (`placementPathsOf`, the proof rule's own reading) that really are files. */
export const filePathsIn = (text: string): string[] => placementPathsOf(withoutUrls(text)).filter(isFilePath);

// ---- A1: where code goes is not a requirement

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
 * Whether the person's own request asks for what a row says: it names a path the row names (`requestNamesPathOf`), or the row only repeats the request (at least four content words of the row, three quarters of them the request's). Reading
 * goes toward "asked": a row read as asked stays a requirement and is made checkable. A name in code is NOT enough: a row that says where the function the request names is put is about the place, and the request did not name the place.
 */
export function requestAsksFor(request: string | undefined, rowText: string): boolean {
  if (request === undefined || request.trim() === "") return false;
  if (requestNamesPathOf(request, rowText)) return true;
  const row = contentWords(rowText);
  const asked = new Set(contentWords(request));
  return row.length >= 4 && row.filter((word) => asked.has(word)).length / row.length >= 0.75;
}

/**
 * A detail row that is NOT a plain statement of where code goes: it is a safety or access rule (a row `detailSafetyFloor` fails: never, token, refuses, limit, error ...) or the text of a document (a line, a section, a mention in a README).
 * Such a row is a requirement a test or a file check can show, so it is told to stay one, tagged `behaviour` or `file-text`. A row about a test, and every row this does not read, is left as it is.
 */
const SAYS_FILE_TEXT = /(?:\.(?:md|txt|rst)\b|\breadme\b|\bdocstring\b)[^.]*\b(?:line|section|heading|mention|sentence|paragraph|bullet|text|table)\b/iu;
const ABOUT_TESTS = /\btests?\b|\bunit-?tests?\b|\bspecs?\b|(?:^|[\s/])tests?\/|[._-]tests?\b|\b[A-Z]\w*Tests?\b/u;
const saysWhatCodeDoes = (text: string): boolean => !ABOUT_TESTS.test(text) && (SAYS_FILE_TEXT.test(text) || !detailSafetyFloor({ id: "x", text }));

/** What `detailRowsOf` finds, by claim ID in plan order: the rows the request names the place of, and the rows that say a safety rule or a document's text. */
export interface DetailRows { asked: string[]; says: string[] }

/**
 * The rows the planner tagged `detail` (leaves only) of a task's FIRST plan (a later plan follows the owner's comments, which may ask for anything: nothing is read in it). A row that says a safety rule or a document's text goes to `says`; else
 * a row naming a file the request names goes to `asked`. Rows another finding names (`skip`) are left to that finding.
 */
export function detailRowsOf(plan: PlanDocument, request: string | undefined, options: { skip?: ReadonlySet<string>; firstPlan?: boolean } = {}): DetailRows {
  const found: DetailRows = { asked: [], says: [] };
  if (options.firstPlan === false) return found;
  for (const claim of flatClaims(plan.claims)) {
    if (claim.kind !== "detail" || (claim.children ?? []).length > 0 || options.skip?.has(claim.id) === true) continue;
    if (saysWhatCodeDoes(claim.text)) found.says.push(claim.id);
    else if (filePathsIn(claim.text).length > 0 && requestAsksFor(request, claim.text)) found.asked.push(claim.id);
  }
  return found;
}

/** `asked-place-not-placement` and `detail-claim-says-behaviour` (A1). Neither asks for a deletion or for a row to leave the claims. */
export function detailRowFindings(plan: PlanDocument, request: string | undefined, options: { skip?: ReadonlySet<string>; firstPlan?: boolean } = {}): PlanQualityFinding[] {
  const { asked, says } = detailRowsOf(plan, request, options);
  const finding = (code: "asked-place-not-placement" | "detail-claim-says-behaviour", ids: string[]): PlanQualityFinding[] => (ids.length === 0 ? [] : [planQualityFinding({ code, claimIds: ids.slice(0, CLAIM_FINDING_IDS_MAX) })]);
  // A planner whose parser does not know the placement kind never receives the asked-place line (the delivery takes it out, `withoutNewRequirementKindsText`): such a row keeps the reading it has today.
  return [...finding("asked-place-not-placement", asked), ...finding("detail-claim-says-behaviour", says)];
}

// ---- C2: "still / keeps / as before" is a keep, not new behaviour

/**
 * Words that are about behaviour TODAY: "as before", "as today", "today's", "keeps working / passing / producing ..., keeps the same / existing", "continues to", and "still" only beside a word that says it is today's ("still returns the same
 * orders", "still passes as before"). Never "unchanged", "stays the same" or a bare "still": a new function's own purity ("the input list stays unchanged") and a condition ("an empty text still answers 200") are new behaviour. A row that also
 * asks for something new (`asksForNewBehaviour`: "adds", "now", "also", "instead", "no longer", "fixes") is left alone.
 */
const KEEP_TODAY = /\bas\s+(?:before|today)\b|\btoday['\u2019]s\b|\bkeeps?\s+(?:\w+ing\b|the\s+(?:same|existing|previous)\b)|\bcontinues?\s+to\b|\bstill\b[^.;]{0,60}\b(?:existing|today|before|same|previous)\b/iu;
export const saysBehaviourStillHolds = (text: string): boolean => KEEP_TODAY.test(text) && !asksForNewBehaviour(text);

/** `keep-claim-tagged-new` (C2): a row tagged `behaviour` that says behaviour still holds. */
export function keepTaggedNewFindings(plan: PlanDocument): PlanQualityFinding[] {
  const flagged = flatClaims(plan.claims).filter((claim) => claim.kind === "behaviour" && saysBehaviourStillHolds(claim.text)).map((claim) => claim.id);
  return flagged.length === 0 ? [] : [planQualityFinding({ code: "keep-claim-tagged-new", claimIds: flagged.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

// ---- the memory of what a revision was sent back for

/** What a revision was sent back to tag "keep": the rows' IDs. */
export interface RowsSentBack { keepIds: string[] }

/** The rows the findings of a send-back ask to be tagged "keep". */
export const rowsSentBackOf = (findings: readonly PlanQualityFinding[]): RowsSentBack => ({
  keepIds: findings.filter((finding) => finding.code === "keep-claim-tagged-new").flatMap((finding) => finding.claimIds ?? []).slice(0, 32),
});

/** `keep-claim-dropped`: a row that was sent back for `keep-claim-tagged-new` is no longer in the plan (by its ID, which the planner is told to keep). */
export function keepDroppedFindings(plan: PlanDocument, keepIds: readonly string[]): PlanQualityFinding[] {
  const present = new Set(flatClaims(plan.claims).map((claim) => claim.id));
  const gone = keepIds.filter((id) => !present.has(id));
  return gone.length === 0 ? [] : [planQualityFinding({ code: "keep-claim-dropped", claimIds: gone.slice(0, CLAIM_FINDING_IDS_MAX) })];
}
