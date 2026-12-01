// AI-STORES V3-4: what a provider's ANSWER may carry back to the task machine. Every answer is scanned for the provider key and the task token (provider.ts SecretScanner, raw
// bytes). A route that talks to a customer's own address (the project's OpenAI-compatible address on the product route, the company's own endpoint on the agent route) also
// names plain strings the answer must never carry (`answerEcho`: the address's base URL and host): the sandbox must never learn where the customer's gateway is.
// Raw bytes are not enough for that: a streamed answer can split the address across delta events ("llm.exam" then "ple.com", each a separate frame), and JSON can write any
// letter as a \uXXXX escape. So on such a route this scanner also reads the answer as TEXT, and fails closed on anything it cannot read as text:
//   - a stream must be Server-Sent Events in the form the spec gives (lines end in \r\n, \n or \r; an event ends at a blank line; several `data:` lines are one payload); a line
//     that is not a comment or one of data, event, id, retry, and a `data:` payload that is not JSON, cut the answer;
//   - the delta text of the events is reassembled across events (events are held back until the text after them is longer than the longest needle, so no part of an address is
//     written before the match is known), and every other decoded string and key of each event is compared on its own;
//   - a whole (not streamed) answer is parsed and every decoded string and key is compared;
//   - the key and the task token are compared in that text too (a key split across events, or written as \uXXXX escapes).
// An answer in a content-encoding is refused earlier, by the address transport (endpoint-source.ts), because compressed bytes cannot be read here.
import { SecretScanner } from "./provider.js";
import { domainToUnicode } from "node:url";

/**
 * The strings an answer from this address must never carry: the base URL as saved, with no trailing slash, and with the host written without its trailing dot; the host
 * (without a trailing dot, and in its Unicode form when it is an internationalised name); `https://host`. Matched case-insensitively by the scanners.
 */
export function addressEchoNeedles(baseUrl: string, hostname: string): string[] {
  const host = hostname.replace(/\.+$/u, "").toLowerCase();
  const needles = [baseUrl, baseUrl.replace(/\/+$/u, ""), host, `https://${host}`, domainToUnicode(host)];
  try {
    const url = new URL(baseUrl);
    const bare = url.hostname.replace(/\.+$/u, "");
    needles.push(`https://${bare}${url.pathname}`.replace(/\/+$/u, ""), bare, domainToUnicode(bare));
  } catch { /* a base URL the guard refused never reaches here */ }
  return [...new Set(needles.filter((n) => n !== ""))];
}

const MIN_NEEDLE = 6;
const TEXT_KEYS = new Set(["content", "text", "reasoning_content", "reasoning", "refusal", "arguments", "partial_json", "thinking", "name"]);
const SSE_FIELDS = new Set(["data", "event", "id", "retry"]);
const LINE_END = /\r\n|\r|\n/u;
const FAILED = "provider unavailable";

/** What one SSE event says: its delta text, every other decoded string (each compared on its own), and whether it is not a well-formed event. */
interface ReadEvent { text: string; strings: string[]; bad: boolean }

/** One SSE line as `[field, value]` (the value without its one leading space), or undefined for a blank line or a comment. */
function sseLine(line: string): [string, string] | undefined {
  if (line === "" || line.startsWith(":")) return undefined;
  const colon = line.indexOf(":");
  return colon < 0 ? [line, ""] : [line.slice(0, colon), line.slice(colon + 1).replace(/^ /u, "")];
}

function readEvent(raw: string): ReadEvent {
  const read: ReadEvent = { text: "", strings: [], bad: false };
  const data: string[] = [];
  for (const line of raw.split(LINE_END)) {
    const parsed = sseLine(line);
    if (parsed === undefined) continue;
    if (!SSE_FIELDS.has(parsed[0])) { read.bad = true; return read; }
    if (parsed[0] === "data") data.push(parsed[1]); else read.strings.push(parsed[1]);
  }
  const payload = data.join("\n");
  if (payload === "" || payload === "[DONE]") return read;
  try { walk(JSON.parse(payload) as unknown, read, "", 0); } catch { read.bad = true; }
  return read;
}

function walk(value: unknown, into: ReadEvent, key: string, depth: number): void {
  if (typeof value === "string") { if (TEXT_KEYS.has(key)) into.text += value; else into.strings.push(value); return; }
  if (depth > 32 || typeof value !== "object" || value === null) return;
  for (const [name, entry] of Object.entries(value)) { into.strings.push(name); walk(entry, into, Array.isArray(value) ? key : name, depth + 1); }
}

/** Every string (keys and values) of a JSON value, decoded. */
function* strings(value: unknown, depth = 0): Generator<string> {
  if (typeof value === "string") { yield value; return; }
  if (depth > 32 || typeof value !== "object" || value === null) return;
  for (const [key, entry] of Object.entries(value)) { yield key; yield* strings(entry, depth + 1); }
}

const carries = (text: string, needles: readonly string[]): boolean => { const lower = text.toLowerCase(); return needles.some((needle) => lower.includes(needle)); };
const EVENT_END = /(?:\r\n|\r|\n)(?:\r\n|\r|\n)/gu;

/** Holds a stream's SSE events back until the delta text after them is at least as long as the longest needle, and cuts the stream when the text carries a needle or is not SSE. */
class DeltaTextGuard {
  readonly #keep: number;
  readonly #decoder = new TextDecoder("utf-8");
  #partial = "";
  /** Where the next search for an event end starts (the text before it was searched already; three characters back, for a separator split across chunks). */
  #from = 0;
  #window = "";
  #total = 0;
  #hit = false;
  readonly #queue: Array<{ raw: string; end: number }> = [];
  constructor(private readonly needles: readonly string[]) { this.#keep = Math.max(...needles.map((n) => n.length)); }
  #event(raw: string): boolean {
    const read = readEvent(raw);
    if (read.bad || read.strings.some((s) => carries(s, this.needles))) return false;
    const text = read.text.toLowerCase();
    this.#window += text; this.#total += text.length;
    if (this.needles.some((needle) => this.#window.includes(needle))) return false;
    this.#window = this.#window.slice(Math.max(0, this.#window.length - this.#keep + 1));
    this.#queue.push({ raw, end: this.#total });
    return true;
  }
  #release(all: boolean): Buffer {
    let out = "";
    while (this.#queue.length > 0 && (all || this.#total - this.#queue[0]!.end >= this.#keep)) out += this.#queue.shift()!.raw;
    return Buffer.from(out);
  }
  #cut(): { bytes: Buffer; hit: true } { this.#hit = true; this.#queue.length = 0; return { bytes: Buffer.alloc(0), hit: true }; }
  /** The next complete event of the unparsed text, cut off it; undefined when there is none yet. */
  #nextEvent(): string | undefined {
    EVENT_END.lastIndex = this.#from;
    const at = EVENT_END.exec(this.#partial);
    if (at === null) { this.#from = Math.max(0, this.#partial.length - 3); return undefined; }
    const raw = this.#partial.slice(0, at.index + at[0].length);
    this.#partial = this.#partial.slice(raw.length); this.#from = 0;
    return raw;
  }
  push(bytes: Uint8Array, final = false): { bytes: Buffer; hit: boolean } {
    if (this.#hit) return { bytes: Buffer.alloc(0), hit: true };
    this.#partial += this.#decoder.decode(bytes, { stream: !final });
    for (let raw = this.#nextEvent(); raw !== undefined; raw = this.#nextEvent()) if (!this.#event(raw)) return this.#cut();
    if (final && this.#partial !== "") { const raw = this.#partial; this.#partial = ""; if (!this.#event(raw)) return this.#cut(); }
    return { bytes: this.#release(final), hit: false };
  }
}

/** The scanner of one provider answer. `push` and `finish` are SecretScanner's; `finish` throws (the answer is not clean) where a text check finds a needle only at the end. */
export class AnswerScanner {
  readonly #raw: SecretScanner;
  readonly #deltas: DeltaTextGuard | undefined;
  readonly #needles: readonly string[];
  readonly #whole: Buffer[] = [];
  private constructor(raw: SecretScanner, needles: readonly string[], streaming: boolean) {
    this.#raw = raw; this.#needles = needles;
    this.#deltas = streaming && needles.length > 0 ? new DeltaTextGuard(needles) : undefined;
  }
  /** The provider key, the task token (when there is one) and whatever plain strings the route says an answer must never carry (`answerEcho`, read after admission). */
  static forAnswer(key: string, token: unknown, route: { answerEcho?(): readonly string[] }, streaming: boolean): AnswerScanner {
    const echo = route.answerEcho?.() ?? [];
    const secrets = [key, ...(typeof token === "string" ? [token] : [])];
    // The text check is for a route that names an address; it then covers the key and the token too.
    const needles = echo.length === 0 ? [] : [...new Set([...echo, ...secrets].map((s) => s.toLowerCase()).filter((s) => s.length >= MIN_NEEDLE))];
    return new AnswerScanner(new SecretScanner(secrets, echo), needles, streaming);
  }
  push(bytes: Uint8Array): { bytes: Buffer; hit: boolean } {
    const raw = this.#raw.push(bytes);
    if (raw.hit) return raw;
    if (this.#deltas !== undefined) return this.#deltas.push(raw.bytes);
    if (this.#needles.length > 0) this.#whole.push(Buffer.from(raw.bytes));
    return raw;
  }
  finish(): Buffer {
    const last = this.#raw.finish();
    if (this.#deltas !== undefined) {
      const tail = this.#deltas.push(last, true);
      if (tail.hit) throw new Error(FAILED);
      return tail.bytes;
    }
    if (this.#needles.length > 0) {
      let value: unknown;
      try { value = JSON.parse(Buffer.concat([...this.#whole, last]).toString("utf8")); } catch { return last; }
      for (const text of strings(value)) if (carries(text, this.#needles)) throw new Error(FAILED);
    }
    return last;
  }
}
