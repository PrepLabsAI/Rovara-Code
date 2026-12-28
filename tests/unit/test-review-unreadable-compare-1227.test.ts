// OP-RULES 1227 (H2): the old reader against the new one over a seeded corpus of replies (good ones, broken ones, ones with a "no" in every place the reviewers found one). Only one kind of row may change: a reply the old reader kept as
// `malformed` and the new one asks once more. Every other row (a readable answer, a stopped one) is the same, and every row asked once more passes an oracle written another way (JSON.parse and a walk of the value, not the guard's code).
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { outcomesOfReply } from "../../packages/broker/src/core/build-step/test-review.js";
import { jsonIn } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { PASSED, TEST_PATCH } from "../support/cut-world-1225.js";
import { reqsOf, replyKept } from "../support/unreadable-ask-1227.js";

const J = JSON.stringify;
const DIFF = `--- test/notes.test.js\n${TEST_PATCH}`;
const IDS = ["1", "2", "3"];
/** A small seeded generator (the same corpus on every run). */
function seeded(seed: number): () => number { let state = seed >>> 0; return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; }; }

const entry = (id: string): Record<string, unknown> => ({ id, ...structuredClone(PASSED) });
const EXTRAS: unknown[] = [true, false, null, 0, 1, "ok", "requirement 2 is not checked", { done: true }, { done: false }, [true], ["2"], []];
const NO_PLACES: Array<(value: Record<string, unknown>) => void> = [
  (value) => { (value["checks"] as Record<string, unknown>)["pass"] = false; },
  (value) => { (value["real"] as Record<string, unknown>)["pass"] = false; },
  (value) => { (value["failsForRightReason"] as Record<string, unknown>)["pass"] = "no"; },
  (value) => { (value["checks"] as Record<string, unknown>)["reason"] = "the test does not check it"; },
  (value) => { value["conditions"] = [{ condition: "a queue", line: null }]; },
  (value) => { value["members"] = [{ member: "a", line: "x", masked: true }]; },
  (value) => { value["kind"] = "behaviour"; },
  (value) => { delete value["members"]; },
  (value) => { delete value["real"]; },
  (value) => { value["id"] = "9"; },
  (value) => { delete value["id"]; },
];

function replyOf(random: () => number): string {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  let entries = IDS.map(entry);
  for (let at = 0; at < pick([0, 0, 1, 1, 2]); at += 1) pick(NO_PLACES)(pick(entries));
  if (random() < 0.1) entries = [...entries, structuredClone(pick(entries))];
  if (random() < 0.05) entries = entries.slice(0, 2);
  const shape = pick(["answers", "answers", "list", "extra", "extra", "other", "prose", "fenced", "listfenced", "dup", "cut", "cut", "empty"]);
  let text: string;
  switch (shape) {
    case "list": text = J(entries); break;
    case "extra": text = J({ answers: entries, [pick(["complete", "summary", "failed", "ok", "x", "rejected", "hasConcerns", "echec"])]: pick(EXTRAS) }); break;
    case "other": text = J({ [pick(["results", "verdicts", "result"])]: pick([entries, { "2": "fail" }, "fine"]) }); break;
    case "prose": text = pick(["Here is my review: ", "Looks fine. ", "No: "]) + J({ answers: entries }); break;
    case "listfenced": text = `\`\`\`json\n${J(entries)}\n\`\`\`${pick(["", "\nNote: requirement 2 is not tested.", "\n"])}`; break;
    case "fenced": text = `\`\`\`json\n${J({ answers: entries })}\n\`\`\`${pick(["", "\nNote: requirement 2 is not tested."])}`; break;
    case "dup": text = J({ answers: entries }).replace('"checks":{"pass":true', pick(['"checks":{"pass":false,"reason":"x"},"checks":{"pass":true', '"checks":{"pass":true,"pass":true'])); break;
    case "cut": { const whole = J({ answers: entries }); text = whole.slice(0, Math.floor(random() * whole.length)); break; }
    case "empty": text = ""; break;
    default: text = J({ answers: entries });
  }
  return text;
}

/** The oracle, written another way: a reply may be asked again only when the text IS a JSON list on its own, and every entry is a good pass (an exact equality), or is the unbroken start of the format with no \"no\" in it and every complete entry a good pass (a necessary condition, per requirement: the guard may also stop an id whose entry is cut). */
function oracleAsks(text: string, ids: readonly string[], id: string): boolean {
  const goodEntry = (value: unknown): boolean => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const outcome = outcomesOfReply({ answers: [value] }, reqsOf(ids), DIFF, false)[(value as { id: string }).id];
    return outcome?.ran === true && !/\bfalse\b|\bnull\b|"pass":(?!true)/u.test(JSON.stringify(value).replace(/"masked":false/gu, ""));
  };
  const wholeOk = (value: unknown): boolean => {
    // Only a list on its own: any key beside `answers` (even one holding true) can carry a no, in its name or its words.
    const entries = value;
    if (!Array.isArray(entries)) return false;
    const used = entries.map((entryValue) => (entryValue as { id?: string } | null)?.id);
    return entries.every(goodEntry) && new Set(used).size === used.length && ids.every((id) => used.includes(id));
  };
  let parsed: unknown;
  const fenced = text.trim().startsWith("```") && text.trim().endsWith("```") && text.trim().length > 6 ? text.trim().split("\n").slice(1, -1).join("\n") : text;
  try { parsed = JSON.parse(fenced); } catch { parsed = undefined; }
  if (parsed !== undefined) return wholeOk(parsed) && !(!Array.isArray(parsed) && Object.keys(parsed as object).length === 1);
  // Not JSON: only the unbroken start of the format may be asked again, and only when no "no" shows in it and every COMPLETE entry in it (found by counting braces, outside strings) is a good pass.
  if ('{"answers":['.startsWith(text)) return true;
  if (!text.startsWith('{"answers":[')) return false;
  if (/\bfalse\b|\bnull\b|"pass":(?!true)/u.test(text.replace(/"masked":false/gu, ""))) return false;
  const complete: string[] = [];
  let depth = 0, from = -1, inString = false;
  for (let at = '{"answers":['.length; at < text.length; at += 1) {
    const char = text[at]!;
    if (inString) { if (char === "\\") at += 1; else if (char === '"') inString = false; continue; }
    if (char === '"') inString = true;
    else if (char === "{") { if (depth === 0) from = at; depth += 1; } else if (char === "}") { depth -= 1; if (depth === 0) complete.push(text.slice(from, at + 1)); }
  }
  // A cut answer is read per requirement (the one policy of OP-CUT 1225): this one's own complete entries must be good passes.
  return complete.every((piece) => { try { const value = JSON.parse(piece) as { id?: string }; return value.id !== id || goodEntry(value); } catch { return false; } });
}

describe("old reader against new, over a seeded corpus", () => {
  it("only a malformed row changes, only to asked once more, and only where the independent oracle agrees", { timeout: 120_000 }, async () => {
    const random = seeded(1227);
    const count = { total: 0, oldRan: 0, oldMalformed: 0, newAsk: 0, newStopped: 0, changedRead: 0, askedWithANo: 0, oracleSaidNoButAsked: 0, oracleSaidAskButStopped: 0 };
    const askedShapes = new Set<string>();
    for (let at = 0; at < 2500; at += 1) {
      const text = replyOf(random);
      const old = outcomesOfReply(jsonIn(text), reqsOf(IDS), DIFF, false);
      const { kept, calls } = await replyKept(text, IDS);
      expect(calls).toBe(1);
      count.total += 1;
      for (const id of IDS) {
        const before = old[id]!;
        if (before.ran) { count.oldRan += 1; if (kept[id] !== "ran") count.changedRead += 1; continue; }
        if (before.failure !== "malformed") { if (kept[id] !== before.failure) count.changedRead += 1; continue; }
        count.oldMalformed += 1;
        if (kept[id] === "ask") {
          count.newAsk += 1;
          // A reply with a "no" visible is never asked again.
          if (/\bfalse\b|\bnull\b|"pass":(?!true)/u.test(text.replace(/"masked":false/gu, ""))) count.askedWithANo += 1;
          if (!oracleAsks(text, IDS, id)) { count.oracleSaidNoButAsked += 1; if (process.env["SHOW"] !== undefined && count.oracleSaidNoButAsked < 6) console.log("MISMATCH", text.length, text); }
          askedShapes.add(text.startsWith("[") ? "list" : text.startsWith('{"answers":[{') && !text.endsWith("}") ? "cut" : text === "" ? "empty" : "other");
        } else {
          expect(kept[id], text).toBe("stopped");
          count.newStopped += 1;
          if (!text.startsWith('{"answers":[{') && oracleAsks(text, IDS, id)) count.oracleSaidAskButStopped += 1;
        }
      }
    }
    if (process.env["COMPARE_OUT"] !== undefined) writeFileSync(process.env["COMPARE_OUT"], `${JSON.stringify(count)} ${[...askedShapes].sort().join(",")}`);
    console.log(`H2 compare: ${JSON.stringify(count)} asked shapes: ${[...askedShapes].sort().join(",")}`);
    expect(count.changedRead).toBe(0);
    expect(count.askedWithANo).toBe(0);
    expect(count.oracleSaidNoButAsked).toBe(0);
    expect(count.newAsk).toBeGreaterThan(50);
    expect(count.newStopped).toBeGreaterThan(500);
    expect(count.oldRan).toBeGreaterThan(500);
  });
});
