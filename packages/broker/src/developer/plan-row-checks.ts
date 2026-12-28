// PLAN ROWS 1227: deterministic plan checks about rows that no test can ever prove. Pure functions of the parsed plan and the person's request; no model call. Findings carry fixed codes and IDs (`planQualityFinding`); nothing here echoes model text.
//
//   A1  `structure-claim-not-requirement`, `asked-place-not-placement`: a row the planner tagged `detail` that says ONLY where code goes (`purePlaceOf`: an allow list of shapes, never a word floor) moves to the plan's files and notes. When the request
//       names that place, it stays a requirement and must be checkable. `detail-claim-says-behaviour`: a detail row that says what the code does is never moved: it is kept, tagged behaviour, and given a check. Unsure is never moved.
//   C2  `keep-claim-tagged-new`: a row that says behaviour still holds but is tagged `behaviour` is sent back to be tagged `keep`.
//   Memory: the rows a revision was sent back for are remembered (ids, and the text of a moved row); `keep-claim-dropped` and `moved-claim-gone` tell the person when the revised plan no longer says one anywhere.
//
// The planner's own tag is the signal for every check here, never a word list over all rows. No send-back line asks for a deletion.
import { asksForNewBehaviour, placementPathsOf, planQualityFinding, type PlanClaim, type PlanDocument, type PlanQualityFinding } from "@agentx/contracts";
import { detailSafetyFloor, isImplementationDetail } from "../core/proof/proof-table.js";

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

// The allow list. A row is "purely about place" only when its whole sentence is one of these shapes, with a file path in it and nothing beside: a named thing is added to / lives in / is exported from / goes after something at a path.
const PATH_MARK = "\u0001";
const WORD = "[A-Za-z_][\\w.$-]*";
const NAME_SLOT = `(?:the |a |an )?(?:new )?(${WORD}(?: ${WORD}){0,2})(?: (?:function|method|class|helper|handler|route|test|tests|module|file))?`;
const PATH = `${PATH_MARK}(?: and ${PATH_MARK})*`;
const WHERE = `(?:the )?(?:existing |new )?(?:file |module |package |class )?${PATH}`;
const NEXT_TO = `(?: (?:after|beside|next to) (?:the )?${WORD}(?: (?:function|method|class|test))?(?: and ${WORD})?)?`;
const PURE_PLACE: readonly RegExp[] = [
  new RegExp(`^${NAME_SLOT} (?:is|are) (?:added|defined|exported|put|placed|created|declared|written|appended|added and exported|defined and exported) (?:to|in|into|at|inside|from) ${WHERE}${NEXT_TO}$`, "iu"),
  new RegExp(`^${NAME_SLOT} (?:go|goes|live|lives|sit|sits) (?:in|into|at) (?:a |the )?(?:new |existing )?(?:test )?(?:file|module|class)?,? ?${PATH}$`, "iu"),
  new RegExp(`^${NAME_SLOT} (?:is|are) (?:a |an )?(?:plain |simple |new )?(?:handler|function|method|class|module|helper|file) (?:in|at) ${PATH}$`, "iu"),
];
/** A second statement beside the place: a condition, a refusal, a limit, something the code does. Any of these anywhere in the sentence ends the reading as pure place. */
const SECOND_STATEMENT = /\b(?:never|only|not|no|nothing|none|nowhere|neither|nor|cannot|\w+n['\u2019]t|must|should|when|if|unless|except|always|every|each|all|so|because|then|than|uses?|using|calls?|returns?|sends?|logs?|checks?|reads?|writes?|opens?|refuses?|rejects?|tolerates?|ignores?|throws?|raises?|handles?|catches|instead|also|still|without|before)\b/iu;

/** What a purely-about-place row names: its file paths, the thing placed (its subject), the names it is placed beside, and the placing words it uses (export, import, register). Undefined when the row is anything else, or when the project's own reading does not take it for a detail either. */
export interface PurePlace { paths: string[]; subject: string | undefined; neighbours: string[]; cues: string[] }
const NEIGHBOUR = /\b(?:after|beside|next to) (?:the )?([A-Za-z_][\w.$-]*)(?: (?:function|method|class|test))?(?: and ([A-Za-z_][\w.$-]*))?/iu;
const PLACING_CUE = /\b(export|import|register)(?:s|ed)?\b/giu;

export function purePlaceOf(claim: Pick<PlanClaim, "text" | "children">): PurePlace | undefined {
  if ((claim.children ?? []).length > 0 || claim.text.length > 220) return undefined;
  const paths = filePathsIn(claim.text);
  if (paths.length === 0 || paths.length > 2 || SECOND_STATEMENT.test(claim.text) || !isImplementationDetail({ id: "x", text: claim.text }, false)) return undefined;
  let sentence = claim.text.trim().replace(/[.]+$/u, "");
  for (const path of [...paths].sort((a, b) => b.length - a.length)) sentence = sentence.split(path).join(PATH_MARK);
  for (const shape of PURE_PLACE) {
    const match = shape.exec(sentence);
    if (match === null) continue;
    const next = NEIGHBOUR.exec(sentence);
    return { paths, subject: (match[1] ?? "").split(" ")[0], neighbours: [next?.[1], next?.[2]].flatMap((name) => (name === undefined ? [] : [name])), cues: [...new Set([...sentence.matchAll(PLACING_CUE)].map((cue) => (cue[1] ?? "").toLowerCase()))] };
  }
  return undefined;
}

/**
 * Whether the request asks for the place a purely-about-place row says, in words that name no path: it uses the same placing word ("export it from the package entry", "register the route"), or it names a thing the row places the new
 * thing beside ("after `mean`"). Reading goes toward "asked", which only ever keeps a row: the request may ask for a place in any words, and a row that cannot be told from one is never moved.
 */
function requestAsksForPlace(request: string | undefined, place: PurePlace): boolean {
  if (request === undefined || request.trim() === "") return false;
  return place.cues.some((cue) => new RegExp(`\\b${cue}`, "iu").test(request)) || place.neighbours.some((name) => hasToken(request, name, "iu"));
}

/**
 * Positive evidence that a detail row says what the code does: a verb of doing (a condition, a refusal, a limit, a thing sent or returned), or the text of a document (a line, a section, a mention in a README). Only these rows are told to stay a
 * requirement. A row about a test (its setup, its file, what it reads back) is a detail of the test, and a row the project's own reading does not take for a detail may still be one: both are left as they are (unsure is never told either).
 */
const SAYS_BEHAVIOUR = /\b(?:never|only|must|refuses|rejects|denies|logs|tolerates|ignores|skips|unless|except|at\s+most|at\s+least|instead\s+of|returns|answers|throws|raises|sends|checks|verif(?:y|ies)|validat(?:e|es)|opens|blocks|allows|permits)\b/iu;
const SAYS_FILE_TEXT = /(?:\.(?:md|txt|rst)\b|\breadme\b|\bdocstring\b)[^.]*\b(?:line|section|heading|mention|sentence|paragraph|bullet|text|table)\b/iu;
const ABOUT_TESTS = /\btests?\b|\bunit-?tests?\b|\bspecs?\b|(?:^|[\s/])tests?\/|[._-]tests?\b|\b[A-Z]\w*Tests?\b/u;
const saysWhatCodeDoes = (text: string): boolean => !ABOUT_TESTS.test(text) && (SAYS_BEHAVIOUR.test(text) || SAYS_FILE_TEXT.test(text) || !detailSafetyFloor({ id: "x", text }));

/** What `detailRowsOf` finds, by claim ID in plan order: the rows to move, the rows the request names, the rows that say what the code does. */
export interface DetailRows { moved: string[]; asked: string[]; says: string[] }

/**
 * The rows the planner tagged `detail` (leaves only). A row purely about place is moved, or kept and made checkable when the request names the place; any other detail row that says what the code does (`saysWhatCodeDoes`) is told to stay a
 * requirement. Everything else is left as it is: unsure is never moved. `placeRows` is false for a plan that is not the first version (a later plan follows the owner's comments, which may ask for the place in any words): nothing is moved out of it.
 */
export function detailRowsOf(plan: PlanDocument, request: string | undefined, options: { skip?: ReadonlySet<string>; placeRows?: boolean } = {}): DetailRows {
  const found: DetailRows = { moved: [], asked: [], says: [] };
  for (const claim of flatClaims(plan.claims)) {
    if (claim.kind !== "detail" || (claim.children ?? []).length > 0 || options.skip?.has(claim.id) === true) continue;
    const where = placeRowOf(claim, request, options.placeRows !== false);
    if (where === "none" && saysWhatCodeDoes(claim.text)) found.says.push(claim.id);
    else if (where === "moved" || where === "asked") found[where].push(claim.id);
  }
  return found;
}

/** What a leaf detail row is as a place: `moved` (purely place, not asked), `asked` (purely place, the request asks for it in any words), `kept` (purely place, but nothing is moved from this plan), or `none` (not purely place). */
function placeRowOf(claim: PlanClaim, request: string | undefined, placeRows: boolean): "moved" | "asked" | "kept" | "none" {
  const place = purePlaceOf(claim);
  if (place === undefined) return "none";
  if (!placeRows) return "kept";
  return requestAsksFor(request, claim.text) || requestAsksForPlace(request, place) ? "asked" : "moved";
}

/** `structure-claim-not-requirement`, `asked-place-not-placement` and `detail-claim-says-behaviour` (A1). None asks for a deletion. */
export function detailRowFindings(plan: PlanDocument, request: string | undefined, options: { skip?: ReadonlySet<string>; placeRows?: boolean } = {}): PlanQualityFinding[] {
  const { moved, asked, says } = detailRowsOf(plan, request, options);
  const finding = (code: "structure-claim-not-requirement" | "asked-place-not-placement" | "detail-claim-says-behaviour", ids: string[]): PlanQualityFinding[] => (ids.length === 0 ? [] : [planQualityFinding({ code, claimIds: ids.slice(0, CLAIM_FINDING_IDS_MAX) })]);
  // A planner whose parser does not know the placement kind never receives the asked-place line (the delivery takes it out, `withoutNewRequirementKindsText`): such a row keeps the reading it has today.
  return [...finding("structure-claim-not-requirement", moved), ...finding("asked-place-not-placement", asked), ...finding("detail-claim-says-behaviour", says)];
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

/** What a revision was sent back for and must not lose: the rows to tag "keep" (by ID) and the rows to move (ID and text, so the revised plan can be read for what they said). */
export interface RowsSentBack { keepIds: string[]; moved: Array<{ id: string; text: string }> }
const MOVED_TEXT_MAX_CHARS = 220;
const MOVED_ROWS_MAX = 16;

/** The rows the findings of a send-back ask to be retagged or moved, read from the plan that was sent back. */
export function rowsSentBackOf(findings: readonly PlanQualityFinding[], plan: PlanDocument): RowsSentBack {
  const byId = new Map(flatClaims(plan.claims).map((claim) => [claim.id, claim]));
  const ids = (code: string): string[] => findings.filter((finding) => finding.code === code).flatMap((finding) => finding.claimIds ?? []);
  return {
    keepIds: ids("keep-claim-tagged-new").slice(0, 32),
    moved: ids("structure-claim-not-requirement").flatMap((id) => (byId.has(id) ? [{ id, text: (byId.get(id)?.text ?? "").slice(0, MOVED_TEXT_MAX_CHARS) }] : [])).slice(0, MOVED_ROWS_MAX),
  };
}

/** `keep-claim-dropped`: a row that was sent back for `keep-claim-tagged-new` is no longer in the plan (by its ID, which the planner is told to keep). */
export function keepDroppedFindings(plan: PlanDocument, keepIds: readonly string[]): PlanQualityFinding[] {
  const present = new Set(flatClaims(plan.claims).map((claim) => claim.id));
  const gone = keepIds.filter((id) => !present.has(id));
  return gone.length === 0 ? [] : [planQualityFinding({ code: "keep-claim-dropped", claimIds: gone.slice(0, CLAIM_FINDING_IDS_MAX) })];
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

const GENERIC_SUBJECTS = new Set(["tests", "test", "cases", "case", "the", "new", "a", "an"]);

/** `moved-claim-gone`: a row that was moved out of the requirements is said nowhere in the revised plan: neither one of its files nor the thing it placed appears in the plan's own text (`planBodyText`). */
export function movedGoneFindings(plan: PlanDocument, moved: ReadonlyArray<{ id: string; text: string }>): PlanQualityFinding[] {
  const body = planBodyText(plan);
  const says = (path: string): boolean => body.includes(path) || hasToken(body, path.slice(path.lastIndexOf("/") + 1));
  const gone = moved.filter((row) => {
    const place = purePlaceOf({ text: row.text });
    const paths = place?.paths ?? filePathsIn(row.text);
    const subject = place?.subject;
    const subjectSaid = subject !== undefined && subject.length >= 4 && !GENERIC_SUBJECTS.has(subject.toLowerCase()) && hasToken(body, subject, "iu");
    return !paths.some(says) && !subjectSaid;
  }).map((row) => row.id);
  return gone.length === 0 ? [] : [planQualityFinding({ code: "moved-claim-gone", claimIds: gone.slice(0, CLAIM_FINDING_IDS_MAX) })];
}
