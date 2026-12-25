// OP-CUT 1225: what a CUT test-review answer may be asked again for. A cut answer is never a verdict; it is asked once more only where what is VISIBLE could still become a passing answer, judged by structure and by the normal reader, never by words:
//   - the text must start as the format the prompt asks for (optional whitespace, one opening fence, `{"answers":[`), else every requirement of the call is stopped; no text at all, or a part of that start, stops none;
//   - each COMPLETE entry goes through the normal reader's whole path (`readEntry`), and may be asked again only if a whole reply holding it would let its requirement count; the entry cut in the middle is stopped, and when its id is not visible
//     every requirement without a complete entry is stopped; a requirement with no entry begun may be asked again;
//   - an id nobody asked, an id twice, an entry that does not parse, an entry that never closes (it swallows the next: more than one `"id":`, or another asked id named in it), or anything after the answers' end that is not the format's own end: every requirement is stopped.
export type CutAsk = "ask_again" | "stopped";

/** Where the entries start, `"partial"` when the text ends inside the opening, undefined when it does not start as the format. */
function entriesStart(text: string): number | "partial" | undefined {
  let at = text.length - text.trimStart().length;
  const fence = /^```(?:json)?[ \t]*\n/u.exec(text.slice(at));
  if (fence !== null) at += fence[0].length;
  else if (text.startsWith("`", at) && "```json".startsWith(text.slice(at).trimEnd())) return "partial";
  for (const token of ["{", "\"answers\"", ":", "["]) {
    const rest = text.slice(at).trimStart();
    if (!rest.startsWith(token)) return token.startsWith(rest) ? "partial" : undefined;
    at = text.length - rest.length + token.length;
  }
  return at;
}

interface Entry { value: Record<string, unknown> | undefined; id: unknown; /** The raw text of an entry that is cut (it never closed). */ raw?: string }
/** The string that starts at `at`, and where it ends; undefined when the text ends inside it. */
function stringAt(text: string, at: number): { value: string; end: number } | undefined {
  let stop = at + 1;
  while (stop < text.length && text[stop] !== "\"") stop += text[stop] === "\\" ? 2 : 1;
  return stop >= text.length ? undefined : { value: JSON.parse(text.slice(at, stop + 1)) as string, end: stop };
}

interface Seen { depth: number; last: string; key: string; id: string | undefined }
/** A string met at its place in the entry: the key of the entry's own level, or the value of its key `id`. */
function noteString(seen: Seen, value: string): void {
  if (seen.depth === 1 && (seen.last === "{" || seen.last === ",")) seen.key = value; else if (seen.depth === 1 && seen.last === ":" && seen.key === "id") seen.id = value;
  seen.last = "s";
}

/** The entry that starts at `at`: where its closing brace is (the text's length when it is cut) and its id, the string value of the key `id` at its own level. */
export function scanEntry(text: string, at: number): { end: number; id: string | undefined } {
  const seen: Seen = { depth: 0, last: "", key: "", id: undefined };
  for (let end = at; end < text.length; end += 1) {
    const c = text[end]!;
    if (/\s/u.test(c)) continue;
    if (c === "\"") {
      const quoted = stringAt(text, end);
      if (quoted === undefined) break;
      noteString(seen, quoted.value);
      end = quoted.end;
      continue;
    }
    seen.depth += "{[".includes(c) ? 1 : "}]".includes(c) ? -1 : 0;
    seen.last = c;
    if (seen.depth === 0) return { end, id: seen.id };
  }
  return { end: text.length, id: seen.id };
}

/** The entry at `at` as far as it is visible, and where the scan goes on (the end of the text when it is cut). */
function entryAt(text: string, at: number): { entry: Entry; next: number } {
  const { end, id } = scanEntry(text, at);
  if (end >= text.length) return { entry: { value: undefined, id, raw: text.slice(at) }, next: text.length };
  const value = JSON.parse(text.slice(at, end + 1)) as Record<string, unknown>;
  return { entry: { value, id: value["id"] }, next: end + 1 };
}

const LIST_END = /^\]\s*(?:\}\s*(?:`{0,3}\s*)?)?$/u;
/** The entries of the answers list, each as far as it is visible. Undefined when the text is not the format. */
function entriesOf(text: string, from: number): Entry[] | undefined {
  const entries: Entry[] = [];
  let at = from, expectEntry = true;
  while (at < text.length) {
    const c = text[at]!;
    if (c === "{" && expectEntry) {
      const found = entryAt(text, at);
      entries.push(found.entry);
      expectEntry = false;
      at = found.next;
      continue;
    }
    if (c === "," && !expectEntry) expectEntry = true;
    else if (c === "]") return (expectEntry && entries.length > 0) || !LIST_END.test(text.slice(at)) ? undefined : entries;
    else if (!/\s/u.test(c)) return undefined;
    at += 1;
  }
  return entries;
}

/** The entries, or undefined when the text is not the format or an entry that closed does not parse. */
function entriesOrUndefined(text: string, from: number): Entry[] | undefined {
  try { return entriesOf(text, from); } catch { return undefined; }
}

/** An entry that never closes swallows the ones after it: its raw text holds more than one `"id":`, or names another asked id as a key or as an id value. What it hides cannot be told from what is not begun. */
function swallows(raw: string, own: unknown, askedIds: readonly string[]): boolean {
  if ((raw.match(/"id"\s*:/gu) ?? []).length > 1) return true;
  return askedIds.some((id) => {
    const quoted = JSON.stringify(id).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return id !== own && new RegExp(`${quoted}\\s*:|"id"\\s*:\\s*${quoted}`, "u").test(raw);
  });
}

/** Whether the ids of the entries break the format: an id nobody asked, not a string, or twice, or an entry that never closes and swallows the next (`swallows`). */
function idsBreakFormat(entries: readonly Entry[], askedIds: readonly string[]): boolean {
  const seen = new Set<unknown>();
  for (const { id, raw } of entries) {
    if (raw !== undefined && swallows(raw, id, askedIds)) return true;
    if (id !== undefined && (typeof id !== "string" || !askedIds.includes(id) || seen.has(id))) return true;
    seen.add(id);
  }
  return false;
}

/** Per asked id, whether the cut answer may be asked again for it (`readEntry`: the normal reader's whole reading of one complete entry says it would count). */
export function cutAskOf(text: string, askedIds: readonly string[], readEntry: (id: string, entry: Record<string, unknown>) => boolean): Record<string, CutAsk> {
  const all = (ask: CutAsk): Record<string, CutAsk> => Object.fromEntries(askedIds.map((id) => [id, ask]));
  const from = entriesStart(text);
  if (from === "partial") return all("ask_again");
  const scanned = from === undefined ? undefined : entriesOrUndefined(text, from);
  if (scanned === undefined || idsBreakFormat(scanned, askedIds)) return all("stopped");
  const out = all("ask_again"), given = new Set<string>();
  for (const { value, id } of scanned) {
    if (typeof id !== "string") continue;
    given.add(id);
    out[id] = value !== undefined && readEntry(id, value) ? "ask_again" : "stopped";
  }
  // An entry cut before its id is visible could be any requirement without a complete entry.
  return scanned.some((entry) => entry.id === undefined) ? Object.fromEntries(askedIds.map((id): [string, CutAsk] => [id, given.has(id) ? out[id]! : "stopped"])) : out;
}
