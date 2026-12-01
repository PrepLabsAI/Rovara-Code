// AI-STORES V3-4: what a provider's ANSWER may carry back to the task machine. Every answer is scanned for the provider key and the task token (provider.ts SecretScanner, raw
// bytes). A route that talks to a customer's own address (the project's OpenAI-compatible address on the product route, the company's own endpoint on the agent route) also
// names plain strings the answer must never carry (`answerEcho`: the address's base URL and host): the sandbox must never learn where the customer's gateway is.
// Raw bytes are not enough for that: a streamed answer can split the address across delta events ("llm.exam" then "ple.com", each a separate frame), and JSON can write any
// letter as a \uXXXX escape. So this scanner also reads the answer as text: a stream's delta text is reassembled across events (events are held back until the text after
// them is longer than the longest needle, so no part of an address is written before the match is known), and a whole answer's strings are decoded before they are compared.
import { SecretScanner } from "./provider.js";

/** The strings an answer from this address must never carry: the base URL as saved and without a trailing slash, the host, and `https://host`. */
export function addressEchoNeedles(baseUrl: string, hostname: string): string[] {
  return [baseUrl, baseUrl.replace(/\/+$/u, ""), hostname, `https://${hostname}`];
}

const MIN_NEEDLE = 6;
const TEXT_KEYS = new Set(["content", "text", "reasoning_content", "reasoning", "refusal", "arguments", "partial_json", "thinking", "name"]);
const FAILED = "provider unavailable";

/** The text an SSE event adds (the values of the keys that carry model text, in order, at any depth of each `data:` line); "" for an event with none. */
function eventText(raw: string): string {
  let text = "";
  const walk = (value: unknown, depth: number): void => {
    if (depth > 8 || typeof value !== "object" || value === null) return;
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === "string") { if (TEXT_KEYS.has(key)) text += entry; } else walk(entry, depth + 1);
    }
  };
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "" || payload === "[DONE]") continue;
    try { walk(JSON.parse(payload) as unknown, 0); } catch { /* not JSON: the raw scan covers it */ }
  }
  return text;
}

/** Every string (keys and values) of a JSON value, decoded. */
function* strings(value: unknown, depth = 0): Generator<string> {
  if (typeof value === "string") { yield value; return; }
  if (depth > 32 || typeof value !== "object" || value === null) return;
  for (const [key, entry] of Object.entries(value)) { yield key; yield* strings(entry, depth + 1); }
}

/** Holds a stream's SSE events back until the delta text after them is at least as long as the longest needle, and cuts the stream when the reassembled text carries a needle. */
class DeltaTextGuard {
  readonly #keep: number;
  readonly #decoder = new TextDecoder("utf-8");
  #partial = "";
  #window = "";
  #total = 0;
  #hit = false;
  readonly #queue: Array<{ raw: string; end: number }> = [];
  constructor(private readonly needles: readonly string[]) { this.#keep = Math.max(...needles.map((n) => n.length)); }
  #event(raw: string): boolean {
    const text = eventText(raw).toLowerCase();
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
  push(bytes: Uint8Array, final = false): { bytes: Buffer; hit: boolean } {
    if (this.#hit) return { bytes: Buffer.alloc(0), hit: true };
    this.#partial += this.#decoder.decode(bytes, { stream: !final });
    for (let at = /\r?\n\r?\n/u.exec(this.#partial); at !== null; at = /\r?\n\r?\n/u.exec(this.#partial)) {
      const end = at.index + at[0].length;
      const raw = this.#partial.slice(0, end); this.#partial = this.#partial.slice(end);
      if (!this.#event(raw)) { this.#hit = true; this.#queue.length = 0; return { bytes: Buffer.alloc(0), hit: true }; }
    }
    if (final && this.#partial !== "") { const raw = this.#partial; this.#partial = ""; if (!this.#event(raw)) { this.#hit = true; this.#queue.length = 0; return { bytes: Buffer.alloc(0), hit: true }; } }
    return { bytes: this.#release(final), hit: false };
  }
}

/** The scanner of one provider answer. `push` and `finish` are SecretScanner's; `finish` throws (the answer is not clean) where a text check finds a needle only at the end. */
export class AnswerScanner {
  readonly #raw: SecretScanner;
  readonly #deltas: DeltaTextGuard | undefined;
  readonly #needles: readonly string[];
  readonly #whole: Buffer[] = [];
  private constructor(raw: SecretScanner, needles: readonly string[], private readonly streaming: boolean) {
    this.#raw = raw; this.#needles = needles;
    this.#deltas = streaming && needles.length > 0 ? new DeltaTextGuard(needles) : undefined;
  }
  /** The provider key, the task token (when there is one) and whatever plain strings the route says an answer must never carry (`answerEcho`, read after admission). */
  static forAnswer(key: string, token: unknown, route: { answerEcho?(): readonly string[] }, streaming: boolean): AnswerScanner {
    const echo = route.answerEcho?.() ?? [];
    const needles = [...new Set(echo.map((s) => s.toLowerCase()).filter((s) => s.length >= MIN_NEEDLE))];
    return new AnswerScanner(new SecretScanner([key, ...(typeof token === "string" ? [token] : [])], echo), needles, streaming);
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
      for (const text of strings(value)) { const lower = text.toLowerCase(); if (this.#needles.some((needle) => lower.includes(needle))) throw new Error(FAILED); }
    }
    return last;
  }
}
