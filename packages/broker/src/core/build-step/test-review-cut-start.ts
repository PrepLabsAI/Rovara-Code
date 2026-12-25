// OP-CUT 1225: which requirements of a CUT review answer may be asked once more. Decided by STRUCTURE only, never by what a person would read in the words: no word list, no reading of a reason.
//
// The visible text must be a prefix of the reply the prompt asks for (an optional opening fence, then ONE object with only the key `answers`, a list of entries for asked ids only, no id twice, only the keys the prompt names). Text that is
// not such a prefix stops EVERY requirement of the call: "couldn't check". In such a prefix, a requirement may be asked again only when what is visible for it is a correct start of a PASSING answer:
//   - its entry is complete and the normal reader reads it as a pass on every question, condition and member (the same reading `outcomesOfReply` gives a whole reply: asking again gives nothing away);
//   - its entry was cut, and every question seen so far has `pass: true` visible already (nothing of a question before its `pass`, no `pass` cut in the middle), every condition and member that is complete reads as a pass by the normal
//     reader, and no `line` or `masked` has begun in the one that was cut;
//   - no entry of it has begun (an entry whose id is not visible yet counts for every requirement it could be: if it is not a good start, none without a complete entry of its own is asked again).
// Anything else is stopped. A cut answer is never read as a verdict.

export type CutAsk = "ask_again" | "stopped";

/** The normal reader's own reading, handed in so this file holds no second set of rules: each is true only when the reader reads that part as a pass. */
export interface CutReaders {
  entry(id: string, entry: Record<string, unknown>): boolean;
  conditions(id: string, completed: unknown[]): boolean;
  members(id: string, completed: unknown[]): boolean;
}

class Broken extends Error {}
const broken = (): never => { throw new Broken(); };

/** What the visible text holds of one JSON value: `done` is false for a value the text ends inside. */
type Node =
  | { t: "str"; text: string; done: boolean }
  | { t: "lit"; text: string; done: boolean }
  | { t: "obj"; members: Member[]; done: boolean }
  | { t: "arr"; items: Node[]; done: boolean };
interface Member { key: string; keyDone: boolean; value?: Node | undefined }

const LITERALS = ["true", "false", "null"];
const WS = /\s/u;

function decoded(raw: string, done: boolean): string {
  let text = raw;
  if (!done) {
    // The text ends inside the string: leave out an escape it ends inside of, then close the string.
    const slash = /(\\+)$/u.exec(text);
    const hex = /(\\+)(u[0-9a-fA-F]{0,3})$/u.exec(text);
    if (slash !== null && slash[1]!.length % 2 === 1) text = text.slice(0, -1);
    else if (hex !== null && hex[1]!.length % 2 === 1) text = text.slice(0, text.length - hex[2]!.length - 1);
  }
  try { return JSON.parse(`"${text}"`) as string; } catch { return broken(); }
}

/** A reader over the visible text: `at` is where the next unread character is. */
class Reader {
  at = 0;
  constructor(readonly text: string) {}
  get end(): boolean { return this.at >= this.text.length; }
  skip(): void { while (!this.end && WS.test(this.text[this.at]!)) this.at += 1; }

  string(): Extract<Node, { t: "str" }> {
    const from = this.at; this.at += 1;
    while (!this.end) {
      const c = this.text[this.at]!;
      if (c === "\"") { this.at += 1; return { t: "str", text: decoded(this.text.slice(from + 1, this.at - 1), true), done: true }; }
      if (c < " ") return broken();
      if (c === "\\") { const next = this.text[this.at + 1]; if (next !== undefined && !"\"\\/bfnrtu".includes(next)) return broken(); this.at += 2; } else this.at += 1;
    }
    this.at = this.text.length;
    return { t: "str", text: decoded(this.text.slice(from + 1), false), done: false };
  }

  literal(): Extract<Node, { t: "lit" }> {
    const from = this.at;
    while (!this.end && /[A-Za-z0-9+\-.]/u.test(this.text[this.at]!)) this.at += 1;
    const text = this.text.slice(from, this.at);
    const keyword = LITERALS.includes(text);
    if (this.end) {
      if (!keyword && !LITERALS.some((word) => word.startsWith(text)) && !/^-?\d*(?:\.\d*)?(?:[eE][+-]?\d*)?$/u.test(text)) return broken();
      return { t: "lit", text, done: keyword };
    }
    if (!keyword && !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(text)) return broken();
    return { t: "lit", text, done: true };
  }

  /** A value, or undefined when the text ends before it begins. */
  value(): Node | undefined {
    this.skip();
    if (this.end) return undefined;
    const c = this.text[this.at]!;
    return c === "\"" ? this.string() : c === "{" ? this.object() : c === "[" ? this.array() : this.literal();
  }

  object(): Extract<Node, { t: "obj" }> {
    const node: Extract<Node, { t: "obj" }> = { t: "obj", members: [], done: false };
    this.at += 1;
    let afterComma = false;
    for (;;) {
      this.skip();
      if (this.end) return node;
      if (this.text[this.at] === "}") { if (afterComma) return broken(); this.at += 1; node.done = true; return node; }
      if (this.text[this.at] !== "\"") return broken();
      const key = this.string();
      const member: Member = { key: key.text, keyDone: key.done };
      node.members.push(member);
      if (!key.done) return node;
      this.skip();
      if (this.end) return node;
      if (this.text[this.at] !== ":") return broken();
      this.at += 1;
      member.value = this.value();
      if (member.value === undefined || !member.value.done) return node;
      this.skip();
      if (this.end) return node;
      const c = this.text[this.at]!;
      if (c === "}") { this.at += 1; node.done = true; return node; }
      if (c !== ",") return broken();
      this.at += 1; afterComma = true;
    }
  }

  array(): Extract<Node, { t: "arr" }> {
    const node: Extract<Node, { t: "arr" }> = { t: "arr", items: [], done: false };
    this.at += 1;
    let afterComma = false;
    for (;;) {
      this.skip();
      if (this.end) return node;
      if (this.text[this.at] === "]") { if (afterComma) return broken(); this.at += 1; node.done = true; return node; }
      const item = this.value()!;
      node.items.push(item);
      if (!item.done) return node;
      this.skip();
      if (this.end) return node;
      const c = this.text[this.at]!;
      if (c === "]") { this.at += 1; node.done = true; return node; }
      if (c !== ",") return broken();
      this.at += 1; afterComma = true;
    }
  }
}

/** The JS value of a COMPLETE node. */
const valueOf = (node: Node): unknown => node.t === "str" ? node.text : node.t === "lit" ? (JSON.parse(node.text) as unknown) : node.t === "arr" ? node.items.map(valueOf) : Object.fromEntries(node.members.map((member) => [member.key, valueOf(member.value!)]));

const QUESTIONS = ["checks", "failsForRightReason", "real", "doubt"];
const ENTRY_KEYS = ["id", ...QUESTIONS, "kind", "conditions", "members"];
const isPrefixOf = (part: string, words: readonly string[]): boolean => words.some((word) => word.startsWith(part));

/** The text after the optional opening fence, or undefined when the text is only the start of that fence. Anything else before the object is broken. */
function afterFence(text: string): { body: string; fenced: boolean } | undefined {
  const lead = text.trimStart();
  if (!lead.startsWith("`")) return { body: lead, fenced: false };
  const open = /^```(?:json)?[ \t]*\r?\n/u.exec(lead);
  if (open !== null) return { body: lead.slice(open[0].length), fenced: true };
  return "```json".startsWith(lead) || /^```(?:json)?[ \t]*\r?$/u.test(lead) ? undefined : broken();
}

/** Whether what is visible of a question, an entry's own start, is a correct start of a passing one: `pass: true` first and complete, then at most a `reason`. */
function questionStartsWell(value: Node | undefined): boolean {
  if (value === undefined) return true;
  if (value.t !== "obj") return false;
  const [first, ...rest] = value.members;
  if (first === undefined) return true;
  if (!first.keyDone) return rest.length === 0 && "pass".startsWith(first.key);
  if (first.key !== "pass") return false;
  if (first.value !== undefined && !(first.value.t === "lit" && first.value.done && first.value.text === "true")) return false;
  return rest.every((member) => (member.keyDone ? member.key === "reason" && (member.value === undefined || member.value.t === "str") : "reason".startsWith(member.key)));
}

/** Whether what is visible of the conditions or members list is a correct start: each complete item read as a pass by the reader, and nothing of a `line` or `masked` in the one cut. */
function listStartsWell(value: Node | undefined, names: readonly string[], pass: (completed: unknown[]) => boolean): boolean {
  if (value === undefined) return true;
  if (value.t !== "arr") return false;
  const completed = value.items.filter((item) => item.done);
  const cut = value.items.find((item) => !item.done);
  if (completed.some((item) => item.t !== "obj")) return false;
  if (completed.length > 0 && !pass(completed.map(valueOf))) return false;
  if (cut === undefined) return true;
  if (cut.t !== "obj") return false;
  return cut.members.every((member) => (member.keyDone ? names.includes(member.key) && (member.key === names[0] ? member.value === undefined || member.value.t === "str" : member.value === undefined) : names.some((name) => name.startsWith(member.key))));
}

/** What an entry the text ends inside shows: its id (when visible), and whether its start is a correct start of a passing answer. */
function cutEntryStartsWell(entry: Extract<Node, { t: "obj" }>, id: string | undefined, readers: CutReaders): boolean {
  return entry.members.every((member) => {
    if (!member.keyDone) return true;
    const { key, value } = member;
    if (key === "id") return value === undefined || value.t === "str";
    if (QUESTIONS.includes(key)) return questionStartsWell(value);
    if (key === "kind") return value === undefined || value.t === "str";
    // The reader needs the requirement's words to read a condition or member: with no id visible, nothing of them can be read: none may have begun, an empty list that is closed aside.
    if (id === undefined) return value === undefined || (value.t === "arr" && value.done && value.items.length === 0);
    return key === "conditions" ? listStartsWell(value, ["condition", "line"], (items) => readers.conditions(id, items)) : listStartsWell(value, ["member", "line", "masked"], (items) => readers.members(id, items));
  });
}

/**
 * For each id the call asked: whether the cut answer `text` leaves it asked again or stopped. Every id is stopped when the text is not a prefix of the reply format (see above); no visible text at all asks every id again.
 */
export function cutAskOf(text: string, askedIds: readonly string[], readers: CutReaders): Record<string, CutAsk> {
  const all = (ask: CutAsk): Record<string, CutAsk> => Object.fromEntries(askedIds.map((id) => [id, ask]));
  try {
    const fence = afterFence(text);
    if (fence === undefined || fence.body === "") return all("ask_again");
    const reader = new Reader(fence.body);
    if (fence.body[0] !== "{") return broken();
    const top = reader.object();
    reader.skip();
    if (!reader.end && !(fence.fenced && top.done && "```".startsWith(reader.text.slice(reader.at)))) return broken();
    if (top.members.length > 1 || top.members.some((member) => (member.keyDone ? member.key !== "answers" : !"answers".startsWith(member.key)))) return broken();
    const list = top.members[0]?.value;
    if (list === undefined) return all("ask_again");
    if (list.t !== "arr") return broken();
    const decision: Record<string, CutAsk> = {};
    let unknownCutEntry = false;
    const seen = new Set<string>();
    for (const entry of list.items) {
      if (entry.t !== "obj") return broken();
      const keys = entry.members.map((member) => member.key);
      if (new Set(keys).size !== keys.length || entry.members.some((member) => (member.keyDone ? !ENTRY_KEYS.includes(member.key) : !isPrefixOf(member.key, ENTRY_KEYS)))) return broken();
      const idNode = entry.members.find((member) => member.key === "id" && member.keyDone)?.value;
      if (idNode !== undefined && idNode.t !== "str") return broken();
      const id = idNode?.done === true ? idNode.text : undefined;
      if (id !== undefined && (!askedIds.includes(id) || seen.has(id))) return broken();
      if (id !== undefined) seen.add(id);
      if (entry.done) {
        if (id === undefined) return broken();
        decision[id] = readers.entry(id, valueOf({ ...entry, members: entry.members.filter((member) => member.key !== "id") }) as Record<string, unknown>) ? "ask_again" : "stopped";
      } else if (id === undefined) unknownCutEntry = !cutEntryStartsWell(entry, undefined, readers) || unknownCutEntry;
      else decision[id] = cutEntryStartsWell(entry, id, readers) ? "ask_again" : "stopped";
    }
    return Object.fromEntries(askedIds.map((id): [string, CutAsk] => [id, decision[id] ?? (unknownCutEntry ? "stopped" : "ask_again")]));
  } catch (error) {
    if (error instanceof Broken) return all("stopped");
    throw error;
  }
}
