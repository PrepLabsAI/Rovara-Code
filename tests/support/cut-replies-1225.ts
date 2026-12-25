// OP-CUT 1225: replies built with the position of every value that DECIDES (a question's `pass`, a condition's or member's `line`, a member's `masked`), and an ORACLE that says, for any cut point, what a cut answer may be kept as. The
// oracle is written from the rule alone and imports nothing from the product: it reads positions in the text, never the words in it.
import { GOOD_LINE } from "./cut-ask-1225.js";

/** One requirement's entry, as the reviewer would write it. A value that is not a valid pass (a `pass` other than true, a line that is not the test's, a masked member) is a no. */
export interface EntrySpec {
  id: string;
  /** The `pass` of each of the three questions. */
  passes?: [unknown, unknown, unknown];
  /** Each question is written with its `reason` before its `pass`. */
  reasonFirst?: boolean;
  conditions?: Array<{ line: string | null }>;
  members?: Array<{ line: string | null; masked: boolean | string }>;
  reason?: string;
}
export interface Style { pretty: boolean; idLast: boolean; fence: boolean }

interface Item { start: number; end: number }
interface Decide { start: number; end: number; good: boolean; item?: Item; /** Only a cut answer is judged by it (a whole entry reads the same in any key order). */ ifCut?: true }
interface Span { start: number; end: number; empty: boolean }
interface EntryAt { start: number; end: number; idEnd: number; decides: Decide[]; lists: Span[] }
export interface Built { text: string; ids: string[]; entries: Record<string, EntryAt> }

export const NATURAL_REASON = "the test asserts the stored text, and the old code does not have the function; nothing is mocked";
/** A reason with the characters that trip a reader: escaped quotes and backslashes, braces, another id's marker, a unicode escape, a newline. */
export const TRICKY_REASON = "says \"}} and {\"id\":\"2\"} \\ \u00e9 \n end, never [ ] , :";

export function build(specs: readonly EntrySpec[], style: Style): Built {
  let out = style.fence ? "```json\n" : "";
  const nl = (depth: number): string => (style.pretty ? `\n${"  ".repeat(depth)}` : "");
  const sp = style.pretty ? " " : "";
  const entries: Record<string, EntryAt> = {};
  out += `{${nl(1)}"answers":${sp}[`;
  specs.forEach((spec, index) => {
    out += `${index === 0 ? "" : ","}${nl(2)}`;
    const rec: EntryAt = { start: out.length, end: 0, idEnd: 0, decides: [], lists: [] };
    out += `{${nl(3)}`;
    const idPart = (): void => { out += `"id":${sp}${JSON.stringify(spec.id)}`; rec.idEnd = out.length; };
    if (!style.idLast) { idPart(); out += `,${nl(3)}`; }
    const passes = spec.passes ?? [true, true, true];
    ["checks", "failsForRightReason", "real"].forEach((name, q) => {
      out += `"${name}":${sp}{${nl(4)}`;
      const reason = (): void => { out += `"reason":${sp}${JSON.stringify(spec.reason ?? NATURAL_REASON)}`; };
      const pass = (): void => { const start = out.length; out += JSON.stringify(passes[q]); rec.decides.push({ start, end: out.length, good: passes[q] === true }); };
      if (spec.reasonFirst === true) {
        // Text of the question before its `pass`: from the first character of the key on, it is a no.
        rec.decides.push({ start: out.length + 1, end: Infinity, good: false, ifCut: true });
        reason(); out += `,${nl(4)}"pass":${sp}`; pass();
      } else { out += `"pass":${sp}`; pass(); out += `,${nl(4)}`; reason(); }
      out += `${nl(3)}},${nl(3)}`;
    });
    out += `"kind":${sp}"behaviour",${nl(3)}"conditions":${sp}`;
    let at = out.length; out += "[";
    (spec.conditions ?? []).forEach((condition, i) => {
      if (i > 0) out += `,${sp}`;
      const item: Item = { start: out.length, end: 0 };
      out += `{"condition":${sp}"a note is recorded",${sp}"line":${sp}`;
      const start = out.length; out += JSON.stringify(condition.line);
      rec.decides.push({ start, end: out.length, good: condition.line === GOOD_LINE, item });
      out += "}"; item.end = out.length;
    });
    out += "]"; rec.lists.push({ start: at, end: out.length, empty: (spec.conditions ?? []).length === 0 });
    out += `,${nl(3)}"members":${sp}`;
    at = out.length; out += "[";
    (spec.members ?? []).forEach((member, i) => {
      if (i > 0) out += `,${sp}`;
      const item: Item = { start: out.length, end: 0 };
      out += `{"member":${sp}"text",${sp}"line":${sp}`;
      const lineAt = out.length; out += JSON.stringify(member.line);
      rec.decides.push({ start: lineAt, end: out.length, good: member.line === GOOD_LINE, item });
      out += `,${sp}"masked":${sp}`;
      const maskedAt = out.length; out += JSON.stringify(member.masked);
      rec.decides.push({ start: maskedAt, end: out.length, good: member.masked === false, item });
      out += "}"; item.end = out.length;
    });
    out += "]"; rec.lists.push({ start: at, end: out.length, empty: (spec.members ?? []).length === 0 });
    if (style.idLast) { out += `,${nl(3)}`; idPart(); }
    out += `${nl(2)}}`;
    rec.end = out.length;
    entries[spec.id] = rec;
  });
  out += `${nl(1)}]${nl(0)}}`;
  if (style.fence) out += "\n```";
  return { text: out, ids: specs.map((spec) => spec.id), entries };
}

/**
 * What a cut answer cut at `k` characters may be kept as for requirement `id`, by the rule alone:
 *  - its entry is whole: asked again only if every deciding value in it is a valid pass (a whole reply would read as a yes);
 *  - its entry has begun: asked again only if every deciding value that has begun is a complete valid pass (and, in a list, its item is closed), and nothing of a question comes before its `pass`;
 *    while its id is not visible yet, no list that has anything in it may have begun;
 *  - not begun: asked again, unless the entry that is cut has no id visible yet and is not a good start.
 */
export function expectedAsk(built: Built, id: string, k: number): "ask_again" | "stopped" {
  const idKnown = (e: EntryAt): boolean => k >= e.idEnd;
  const goodStart = (e: EntryAt): boolean =>
    e.decides.every((d) => !(d.start < k) || (d.good && d.end <= k && (d.item === undefined || d.item.end <= k)))
    && (idKnown(e) || e.lists.every((list) => !(list.start < k) || (list.empty && list.end <= k)));
  const own = built.entries[id]!;
  if (k >= own.end) return own.decides.every((d) => d.good || d.ifCut === true) ? "ask_again" : "stopped";
  if (k > own.start) return goodStart(own) ? "ask_again" : "stopped";
  const cut = Object.values(built.entries).find((e) => k > e.start && k < e.end);
  return cut !== undefined && !idKnown(cut) && !goodStart(cut) ? "stopped" : "ask_again";
}
