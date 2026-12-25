// OP-CUT 1225: what a CUT test-review answer may be asked again for. A cut answer is never a verdict; it is asked once more only where what is VISIBLE could still become a passing answer, judged by structure and by the normal reader, never by words:
//   - the text must start as the format the prompt asks for (optional whitespace, one opening fence, `{"answers":[`; the picture check's list is `pictures`), else every requirement of the call is stopped; no text at all, or a part of that start, stops none;
//   - each COMPLETE entry goes through the normal reader's whole path (`readEntry`), and may be asked again only if a whole reply holding it would let its requirement count; the entry cut in the middle is stopped, and when its id is not visible
//     every requirement without a complete entry is stopped; a requirement with no entry begun may be asked again;
//   - an id nobody asked, an id twice, an entry that does not parse, or anything after the answers' end that is not the format's own end: every requirement is stopped.
export type CutAsk = "ask_again" | "stopped";

/** Where the entries start, `"partial"` when the text ends inside the opening, undefined when it does not start as the format. */
function entriesStart(text: string, list: string): number | "partial" | undefined {
  let at = text.length - text.trimStart().length;
  const fence = /^```(?:json)?[ \t]*\n/u.exec(text.slice(at));
  if (fence !== null) at += fence[0].length;
  else if (text.startsWith("`", at) && "```json".startsWith(text.slice(at).trimEnd())) return "partial";
  for (const token of ["{", JSON.stringify(list), ":", "["]) {
    const rest = text.slice(at).trimStart();
    if (!rest.startsWith(token)) return token.startsWith(rest) ? "partial" : undefined;
    at = text.length - rest.length + token.length;
  }
  return at;
}

interface Entry { value: Record<string, unknown> | undefined; id: unknown }
/** The entries of the answers list, each as far as it is visible, with the id of one cut in the middle (a string value of the key `id` at its own level). Undefined when the text is not the format. */
function entriesOf(text: string, from: number): Entry[] | undefined {
  const entries: Entry[] = [];
  let at = from, comma = false;
  while (at < text.length) {
    const c = text[at]!;
    if (/\s/u.test(c)) { at += 1; continue; }
    if (c === "]") return comma || !/^\]\s*(?:\}\s*(?:`{0,3}\s*)?)?$/u.test(text.slice(at)) ? undefined : entries;
    if (c === ",") { if (comma || entries.length === 0) return undefined; comma = true; at += 1; continue; }
    if (c !== "{" || (entries.length > 0 && !comma)) return undefined;
    comma = false;
    let depth = 0, last = "", key = "", id: string | undefined, end = at;
    for (; end < text.length; end += 1) {
      const d = text[end]!;
      if (d === "\"") {
        let stop = end + 1;
        while (stop < text.length && text[stop] !== "\"") stop += text[stop] === "\\" ? 2 : 1;
        if (stop >= text.length) { end = text.length; break; }
        const value = JSON.parse(text.slice(end, stop + 1)) as string;
        if (depth === 1 && (last === "{" || last === ",")) key = value; else if (depth === 1 && last === ":" && key === "id") id = value;
        end = stop; last = "s"; continue;
      }
      if (/\s/u.test(d)) continue;
      if (d === "{" || d === "[") depth += 1; else if (d === "}" || d === "]") depth -= 1;
      last = d;
      if (depth === 0) break;
    }
    const done = depth === 0 && end < text.length;
    const value = done ? JSON.parse(text.slice(at, end + 1)) as Record<string, unknown> : undefined;
    entries.push({ value, id: value === undefined ? id : value["id"] });
    at = done ? end + 1 : text.length;
  }
  return entries;
}

/** Per asked id, whether the cut answer may be asked again for it (`readEntry`: the normal reader's whole reading of one complete entry says it would count). `list`: the key of the list of entries (`answers`; the picture check's is `pictures`). */
export function cutAskOf(text: string, askedIds: readonly string[], readEntry: (id: string, entry: Record<string, unknown>) => boolean, list = "answers"): Record<string, CutAsk> {
  const all = (ask: CutAsk): Record<string, CutAsk> => Object.fromEntries(askedIds.map((id) => [id, ask]));
  const from = entriesStart(text, list);
  if (from === "partial") return all("ask_again");
  const scanned = from === undefined ? undefined : (() => { try { return entriesOf(text, from); } catch { return undefined; } })();
  if (scanned === undefined) return all("stopped");
  const asked = new Set(askedIds), seen = new Set<string>(), out = all("ask_again");
  let anonymous = false;
  for (const { value, id } of scanned) {
    if (id === undefined) { anonymous = true; continue; }
    if (typeof id !== "string" || !asked.has(id) || seen.has(id)) return all("stopped");
    seen.add(id);
    out[id] = value !== undefined && readEntry(id, value) ? "ask_again" : "stopped";
  }
  return anonymous ? Object.fromEntries(askedIds.map((id): [string, CutAsk] => [id, seen.has(id) ? out[id]! : "stopped"])) : out;
}
