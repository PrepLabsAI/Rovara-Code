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

interface Decide { start: number; end: number; good: boolean }
interface EntryAt { start: number; end: number; idEnd: number; decides: Decide[] }
export interface Built { text: string; ids: string[]; entries: Record<string, EntryAt>; /** The place right after the `[` of the list. */ open: number }

export const NATURAL_REASON = "the test asserts the stored text, and the old code does not have the function; nothing is mocked";
/** A reason with the characters that trip a reader: escaped quotes and backslashes, braces, another id's marker, a unicode escape, a newline. */
export const TRICKY_REASON = "says \"}} and {\"id\":\"2\"} \\ \u00e9 \n end, never [ ] , :";

export function build(specs: readonly EntrySpec[], style: Style): Built {
  let out = style.fence ? "```json\n" : "";
  const nl = (depth: number): string => (style.pretty ? `\n${"  ".repeat(depth)}` : "");
  const sp = style.pretty ? " " : "";
  const entries: Record<string, EntryAt> = {};
  out += `{${nl(1)}"answers":${sp}[`;
  const open = out.length;
  specs.forEach((spec, index) => {
    out += `${index === 0 ? "" : ","}${nl(2)}`;
    const rec: EntryAt = { start: out.length, end: 0, idEnd: 0, decides: [] };
    out += `{${nl(3)}`;
    const idPart = (): void => { out += `"id":${sp}${JSON.stringify(spec.id)}`; rec.idEnd = out.length; };
    if (!style.idLast) { idPart(); out += `,${nl(3)}`; }
    const passes = spec.passes ?? [true, true, true];
    ["checks", "failsForRightReason", "real"].forEach((name, q) => {
      out += `"${name}":${sp}{${nl(4)}`;
      const reason = (): void => { out += `"reason":${sp}${JSON.stringify(spec.reason ?? NATURAL_REASON)}`; };
      const pass = (): void => { const start = out.length; out += JSON.stringify(passes[q]); rec.decides.push({ start, end: out.length, good: passes[q] === true }); };
      if (spec.reasonFirst === true) {
        reason(); out += `,${nl(4)}"pass":${sp}`; pass();
      } else { out += `"pass":${sp}`; pass(); out += `,${nl(4)}`; reason(); }
      out += `${nl(3)}},${nl(3)}`;
    });
    out += `"kind":${sp}"behaviour",${nl(3)}"conditions":${sp}`;
    out += "[";
    (spec.conditions ?? []).forEach((condition, i) => {
      if (i > 0) out += `,${sp}`;
      out += `{"condition":${sp}"a note is recorded",${sp}"line":${sp}`;
      const start = out.length; out += JSON.stringify(condition.line);
      rec.decides.push({ start, end: out.length, good: condition.line === GOOD_LINE });
      out += "}";
    });
    out += "]";
    out += `,${nl(3)}"members":${sp}`;
    out += "[";
    (spec.members ?? []).forEach((member, i) => {
      if (i > 0) out += `,${sp}`;
      out += `{"member":${sp}"text",${sp}"line":${sp}`;
      const lineAt = out.length; out += JSON.stringify(member.line);
      rec.decides.push({ start: lineAt, end: out.length, good: member.line === GOOD_LINE });
      out += `,${sp}"masked":${sp}`;
      const maskedAt = out.length; out += JSON.stringify(member.masked);
      rec.decides.push({ start: maskedAt, end: out.length, good: member.masked === false });
      out += "}";
    });
    out += "]";
    if (style.idLast) { out += `,${nl(3)}`; idPart(); }
    out += `${nl(2)}}`;
    rec.end = out.length;
    entries[spec.id] = rec;
  });
  out += `${nl(1)}]${nl(0)}}`;
  if (style.fence) out += "\n```";
  return { text: out, ids: specs.map((spec) => spec.id), entries, open };
}

/**
 * What a cut answer cut at `k` characters may be kept as for requirement `id`, by the rule alone (positions, never words):
 *  - the text ends inside the opening (`{"answers":[`): asked again;
 *  - its entry is whole: asked again only if every value in it that decides is a valid pass (what a whole reply would read);
 *  - its entry has begun and is not whole: stopped;
 *  - not begun: asked again, unless the entry that is cut shows no id yet: then every requirement without a whole entry is stopped.
 */
export function expectedAsk(built: Built, id: string, k: number): "ask_again" | "stopped" {
  if (k <= built.open) return "ask_again";
  const own = built.entries[id]!;
  if (k >= own.end) return own.decides.every((d) => d.good) ? "ask_again" : "stopped";
  if (k > own.start) return "stopped";
  const cut = Object.values(built.entries).find((e) => k > e.start && k < e.end);
  return cut !== undefined && k < cut.idEnd ? "stopped" : "ask_again";
}
