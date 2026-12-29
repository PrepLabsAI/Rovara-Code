// OP 1229: when an answer of a change's code or security review that lists NO findings is a clean pass. The list alone was read before, so "The token leaks, must be fixed." followed by a fenced `{"findings": []}`, or
// `{"findings": [], "blockers": ["the token leaks"]}`, passed the change. Now an empty list is clean only when nothing else in the reply could be a finding:
//   - outside the JSON there is nothing, or only framing this file knows ("Here is the result:", "No findings.", "I reviewed the change."): every sentence of it must be one. Any other word stops for a person;
//   - inside the JSON every other key is empty (null, "", [], {}) or holds only such framing (a key is a plain word, never a sentence), and nothing was written twice (the reading keeps the last of two equal keys, so a first `findings` with an entry would be lost).
// Judged by what is known to be harmless, never by a list of bad words. Only the grown tier's reviews and the small change's one code review read this (`oneReview`); the test, kind, page and floor reviews have readers of their own.

const FENCED = /```(?:json)?\s*\n([\s\S]*?)\n```/u;
const NOUN = "(?:json|result|results|review|response|answer|output|findings|report|code review|security review|review result|review results|review findings)";
const THE_CHANGE = "(?:the|this) (?:change|changes|patch|diff|code|pull request)";
const PROBLEM = "(?:findings?|issues?|problems?|bugs?|concerns?|vulnerabilit(?:y|ies))";
/** The whole sentences that say nothing, or say there is nothing to fix. Each is matched from its first word to its last. */
const HARMLESS: readonly RegExp[] = [
  `(?:here is|here are|here's|below is|below are|this is) (?:the |my )?(?:json )?${NOUN}(?: (?:of|for) (?:the review|${THE_CHANGE}))?(?: (?:in|as) (?:json|requested|json format|the requested format))?`,
  `(?:the |my )?${NOUN}(?: (?:is |are )?(?:complete|completed|done|below))?`,
  `(?:i )?(?:have |'ve )?(?:reviewed|examined|checked|read|analy[sz]ed) ${THE_CHANGE}(?: carefully)?`,
  `i've (?:reviewed|examined|checked|read|analy[sz]ed) ${THE_CHANGE}(?: carefully)?`,
  `(?:(?:there (?:are|were) |i (?:have |see |found |have found )?|i've found |found )?(?:no|zero)|(?:i )?(?:did not|didn't) find any) (?:security |code |blocking |must-fix )?${PROBLEM}(?: (?:were |was )?(?:found|identified|detected|to report))?(?: in ${THE_CHANGE})?`,
  "nothing (?:to fix|to report|found|needs to be fixed|must be fixed)",
  `${THE_CHANGE} (?:looks|is) (?:good|fine|correct|clean|safe)(?: to me)?`,
  "none|n/a|lgtm|looks good|looks good to me|done|ok|okay|sure|certainly|understood",
].map((sentence) => new RegExp(`^(?:${sentence})$`, "iu"));

/** Whether every sentence of the text is framing (`HARMLESS`); a text with no words is. */
function onlyFraming(text: string): boolean {
  return text.replace(/’/gu, "'").split(/[.!:;,\n]+/u)
    .map((sentence) => sentence.replace(/^[\s*_#>`-]+|[\s*_#`-]+$/gu, "").replace(/\s+/gu, " ").replace(/^(?:and|so) /iu, ""))
    .every((sentence) => sentence === "" || HARMLESS.some((harmless) => harmless.test(sentence)));
}

/** The JSON a reply holds as `jsonIn` reads it (the whole text, or its first fenced block), and the words outside it. Undefined: neither is JSON. */
function partsOf(text: string): { body: string; outside: string } | undefined {
  const isJson = (body: string): boolean => { try { JSON.parse(body); return true; } catch { return false; } };
  if (isJson(text.trim())) return { body: text.trim(), outside: "" };
  const fenced = FENCED.exec(text);
  const body = fenced?.[1]?.trim() ?? "";
  return fenced === null || !isJson(body) ? undefined : { body, outside: `${text.slice(0, fenced.index)}\n${text.slice(fenced.index + fenced[0].length)}` };
}

const saysNothing = (value: unknown): boolean =>
  value === null || (typeof value === "string" ? onlyFraming(value) : typeof value === "object" && Object.keys(value).length === 0);
const compact = (json: string): string => json.replace(/\s/gu, "");

/** Whether a reply that reads as an object with an EMPTY `findings` list is a clean pass: nothing else in it could be a finding. */
export function emptyListIsClean(text: string): boolean {
  const parts = partsOf(text);
  if (parts === undefined || !onlyFraming(parts.outside)) return false;
  const answer = JSON.parse(parts.body) as Record<string, unknown>;
  // A key written twice leaves less after reading than was written.
  if (compact(JSON.stringify(answer)) !== compact(parts.body)) return false;
  return Object.entries(answer).every(([key, value]) => key === "findings" || (/^\w{1,40}$/u.test(key) && saysNothing(value)));
}
