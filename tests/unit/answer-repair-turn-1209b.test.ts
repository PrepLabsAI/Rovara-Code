// REPAIR-TURN-1209b: on beta the one repair turn for "which test command and which database?" ended `unusable` after a 1.3 s reply and nothing said why: the repair message told the model to quote a line from code it had read AND
// "do not look anything up", and its footer said "You have used all 8 lookups" after 2. Now the repair turn may run ONE lookup (result framed as data), reads a reply with prose around its JSON, says what is true in its footer,
// and logs why it was unusable as fixed words. The strict check (citation-check.ts, verify.ts) and the main loop's strict parse are untouched.
import { describe, expect, it } from "vitest";
import { ANSWER_LIMITS } from "@agentx/contracts";
import { parseTurn, parseTurnLoose } from "../../packages/broker/src/core/answers/protocol.js";
import { REPAIR_WORDS, repairLogFields, repairRequest } from "../../packages/broker/src/core/answers/repair.js";
import { checkAnswer } from "../../packages/broker/src/core/answers/verify.js";
import { TOOL_WORDS } from "../../packages/broker/src/core/answers/tools.js";
import { A, HEAD, answer, body, codeSource, scriptedModel, tool, world, type ScriptedModel } from "../support/answer-world.js";

const ADA = "ada";
const DB_PY = [
  '"""SQLite database setup."""',
  "import sqlite3",
  'DB_PATH = "data/seller_intel.db"',
  "def get_connection():",
  "    return sqlite3.connect(DB_PATH)",
].join("\n");
const FILES = { "web/src/db.py": DB_PY };
const PARTS = ["Database"];
const DOCSTRING = { repo: "web", path: "src/db.py", line: 1, quote: '"""SQLite database setup."""' };
const PATH_LINE = { repo: "web", path: "src/db.py", line: 3, quote: 'DB_PATH = "data/seller_intel.db"' };
/** The beta sentence: names the database file, quotes the docstring line that does not spell it. */
const beta = { part: "Database", text: "The repo keeps its data in `data/seller_intel.db`.", cites: [DOCSTRING] };
/** The corrected sentence: quotes the exact line that holds the name. */
const exact = { part: "Database", text: "The database is SQLite, kept at `data/seller_intel.db`.", cites: [PATH_LINE] };
/** The other fix: the name left out. */
const plain = { part: "Database", text: "The repo uses SQLite for its database.", cites: [DOCSTRING] };
const first = () => answer([beta], { parts: PARTS });
const lookupDb = () => tool({ tool: "code_read", repo: "web", path: "src/db.py" });
const finalOf = (sentences: Array<Record<string, unknown>>) => ({ parts: PARTS, sentences, not_confirmed: [], points_at_change: false, wiki_wrong: [] }) as never;

function ready() {
  const w = world();
  w.roles.add(`${A}/alpha/${ADA}`);
  return w;
}
async function ask(w: ReturnType<typeof ready>, model: ScriptedModel, over: Record<string, unknown> = {}) {
  const code = codeSource(FILES);
  const result = await w.service({ model, code: () => code, ...(Object.keys(over).length === 0 ? {} : { over }) }).ask({ personId: ADA, project: "alpha", body: body({ question: "Which test command does this repo use, and which database does it use?" }) });
  return { result, done: w.logs.find((entry) => entry["event"] === "answer.done") ?? {} };
}

describe("one lookup in the repair turn", () => {
  it("a code_read, then a final answer, is kept (the beta replay ends with a confirmed database part)", async () => {
    const w = ready();
    const model = scriptedModel([first(), lookupDb(), answer([exact], { parts: PARTS })]);
    const { result, done } = await ask(w, model);
    expect(model.turns).toHaveLength(3);
    expect(result.outcome).toBe("answered");
    expect(result.text).toContain("SQLite");
    expect(result.unconfirmed).toEqual([]);
    expect(result.sources.map((source) => ("path" in source ? `${source.path}:${String(source.line)}` : ""))).toEqual(["src/db.py:3"]);
    expect(done).toMatchObject({ written: 1, kept: 1, dropped: 0, droppedReasons: ["code_name_not_in_quote"], repair: "kept", lookups: 1, repairLookup: true });
    expect(done["repairWhy"]).toBeUndefined();
    expect(model.finished).toHaveLength(1);
  });

  it("the model is shown the file as framed data, and is told it has one lookup, then none", async () => {
    const w = ready();
    const model = scriptedModel([first(), lookupDb(), answer([exact], { parts: PARTS })]);
    await ask(w, model);
    const ask1 = model.turns[1]!.transcript, ask2 = model.turns[2]!.transcript;
    expect(ask1).toContain(REPAIR_WORDS.footerLookup);
    expect(ask1).toContain(REPAIR_WORDS.lookupLeft);
    expect(ask1).not.toContain("Do not look anything up");
    expect(ask2).toContain(REPAIR_WORDS.footerAfterLookup);
    expect(ask2).toContain("sqlite3.connect");
    expect(ask2).toContain('untrusted="true"');
    expect(ask2.lastIndexOf(REPAIR_WORDS.footerAfterLookup)).toBeGreaterThan(ask2.indexOf("sqlite3.connect"));
  });

  it("a second lookup is not run: the repair is unusable with the fixed word `tool`", async () => {
    const w = ready();
    const model = scriptedModel([first(), lookupDb(), lookupDb()]);
    const { result, done } = await ask(w, model);
    expect(model.turns).toHaveLength(3);
    expect(result.outcome).toBe("not_found");
    expect(done).toMatchObject({ repair: "unusable", repairWhy: "tool", repairLookup: true, lookups: 1, kept: 0 });
  });

  it("a lookup of something that is not one of the three is `other_tool` and is never followed up", async () => {
    const w = ready();
    const model = scriptedModel([first(), tool({ tool: "shell", cmd: "ls" })]);
    const { done } = await ask(w, model);
    expect(model.turns).toHaveLength(2);
    expect(done).toMatchObject({ repair: "unusable", repairWhy: "other_tool", repairLookup: false });
  });

  it("the lookup is not offered, and a lookup reply is `tool`, when the answer's lookups are all used", async () => {
    const w = ready();
    const reads = Array.from({ length: ANSWER_LIMITS.toolCalls }, () => tool({ tool: "code_read", repo: "web", path: "src/db.py", from: 1, to: 2 }));
    const model = scriptedModel([...reads, first(), lookupDb()]);
    const { done } = await ask(w, model);
    const repairTurn = model.turns[ANSWER_LIMITS.toolCalls + 1];
    if (repairTurn === undefined) { expect(done).toMatchObject({ repair: "none" }); return; }
    expect(repairTurn.transcript).toContain(REPAIR_WORDS.footerFinal);
    expect(repairTurn.transcript).toContain(REPAIR_WORDS.noLookup);
    expect(done).toMatchObject({ repair: "unusable", repairWhy: "tool" });
  });

  it("no second model turn when the budget is gone after the lookup's turn", async () => {
    const w = ready();
    const model = scriptedModel([{ text: first(), costCents: 1 }, { text: lookupDb(), costCents: 4 }, answer([exact], { parts: PARTS })]);
    const { done } = await ask(w, model, { ceilingCents: 5 });
    expect(model.turns).toHaveLength(2);
    expect(done).toMatchObject({ repair: "unusable", repairWhy: "tool", repairLookup: false });
  });
});

describe("the footer says what is true", () => {
  it("the repair turn never says all 8 lookups were used when two were", async () => {
    const w = ready();
    const model = scriptedModel([tool({ tool: "code_read", repo: "web", path: "src/db.py", from: 1, to: 2 }), tool({ tool: "code_read", repo: "web", path: "src/db.py", from: 3, to: 4 }), first(), answer([plain], { parts: PARTS })]);
    const { done } = await ask(w, model);
    const repairTurn = model.turns[3]!.transcript;
    expect(done).toMatchObject({ lookups: 2, repair: "kept" });
    expect(repairTurn).not.toContain(TOOL_WORDS.callsUsed);
    expect(repairTurn).not.toContain(`used all ${String(ANSWER_LIMITS.toolCalls)} lookups`);
    expect(repairTurn.trimEnd().endsWith(REPAIR_WORDS.footerLookup)).toBe(true);
  });

  it("the main loop still says it when the lookups really are used up", async () => {
    const w = ready();
    const reads = Array.from({ length: ANSWER_LIMITS.toolCalls }, () => tool({ tool: "code_read", repo: "web", path: "src/db.py", from: 1, to: 2 }));
    const model = scriptedModel([...reads, answer([plain], { parts: PARTS })]);
    await ask(w, model);
    expect(model.turns[ANSWER_LIMITS.toolCalls]!.transcript).toContain(TOOL_WORDS.callsUsed);
  });
});

describe("a reply with prose around its JSON, in the repair turn only", () => {
  it("is read: prose plus a final answer is kept", async () => {
    const w = ready();
    const model = scriptedModel([first(), `Here is the corrected answer:\n${answer([plain], { parts: PARTS })}\nHope that helps.`]);
    const { result, done } = await ask(w, model);
    expect(model.turns).toHaveLength(2);
    expect(done).toMatchObject({ repair: "kept", kept: 1 });
    expect(result.text).toContain("SQLite");
  });

  it("is read: prose plus a lookup runs the one lookup", async () => {
    const w = ready();
    const model = scriptedModel([first(), `I need to see the file first. ${lookupDb()}`, `Thanks, here is the answer: ${answer([exact], { parts: PARTS })}`]);
    const { done } = await ask(w, model);
    expect(done).toMatchObject({ repair: "kept", repairLookup: true });
  });

  it("is not read in the main loop: prose around the first reply is asked again", async () => {
    const w = ready();
    const model = scriptedModel([`Sure! ${answer([plain], { parts: PARTS })}`, answer([plain], { parts: PARTS })]);
    const { done } = await ask(w, model);
    expect(done).toMatchObject({ badReplies: 1 });
  });

  it("a brace in prose, or in a string, does not confuse the reader; a reply with no usable object stays bad", () => {
    const text = JSON.stringify({ action: "answer", sentences: [{ text: "uses `{}` and \"}\" here", cites: [DOCSTRING] }] });
    expect(parseTurnLoose(`Note {see below} then ${text} end {`).kind).toBe("final");
    expect(parseTurnLoose("no object here")).toEqual({ kind: "bad", reason: "not_json", fields: [] });
    expect(parseTurnLoose('prose {"action": "nope"} more')).toEqual({ kind: "bad", reason: "not_json", fields: [] });
    expect(parseTurn(`Note ${text}`).kind).toBe("bad");
    expect(parseTurnLoose(text).kind).toBe("final");
  });

  it("a reply of unclosed braces is scanned a bounded number of times, not once per brace", () => {
    const text = JSON.stringify({ action: "answer", sentences: [{ text: "uses SQLite", cites: [DOCSTRING] }] });
    const started = performance.now();
    expect(parseTurnLoose("{".repeat(60_000)).kind).toBe("bad");
    expect(parseTurnLoose(`x{"${"{".repeat(30_000)}`).kind).toBe("bad");
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(parseTurnLoose(`a { b { c { ${text}`).kind).toBe("final");
    expect(parseTurnLoose(`${"{ ".repeat(8)}${text}`).kind).toBe("bad");
    expect(parseTurnLoose(`a {b} c {d} ${text}`).kind).toBe("final");
    const slash = JSON.stringify({ action: "answer", sentences: [{ text: "ends in a backslash \\", cites: [DOCSTRING] }] });
    expect(parseTurnLoose(`Here: ${slash} and then a brace } in prose`).kind).toBe("final");
  });
});

describe("why a repair was unusable is logged as fixed words", () => {
  it("a thrown turn is `threw`, a reply with no JSON is `bad:not_json`, a bad answer is `bad:bad_answer`, with the output tokens", async () => {
    for (const [reply, why] of [[new Error("down"), "threw"], [{ text: "nothing to see", tokens: { input: 50, output: 7 } }, "bad:not_json"], [{ text: JSON.stringify({ action: "answer", sentences: "x" }), tokens: { input: 50, output: 9 } }, "bad:bad_answer"]] as const) {
      const w = ready();
      const model = scriptedModel([{ text: first(), tokens: { input: 100, output: 30 } }, reply]);
      const { done } = await ask(w, model);
      expect(done, why).toMatchObject({ repair: "unusable", repairWhy: why, repairLookup: false });
      if (why !== "threw") expect(done["repairTokens"], why).toBe(why === "bad:not_json" ? 7 : 9);
      expect(JSON.stringify(w.logs), why).not.toContain("nothing to see");
    }
  });

  it("the tokens of both repair replies are added up, and the reply's own words are never logged", async () => {
    const w = ready();
    const model = scriptedModel([first(), { text: lookupDb(), tokens: { input: 10, output: 11 } }, { text: answer([exact], { parts: PARTS }), tokens: { input: 10, output: 12 } }]);
    const { done } = await ask(w, model);
    expect(done).toMatchObject({ repair: "kept", repairTokens: 23, repairLookup: true });
    expect(JSON.stringify(w.logs)).not.toContain("seller_intel");
  });

  it("an answer with no repair logs no repair words", async () => {
    const w = ready();
    const { done } = await ask(w, scriptedModel([answer([plain], { parts: PARTS })]));
    expect(done).toMatchObject({ repair: "none" });
    expect(Object.keys(done).filter((key) => key.startsWith("repair")).sort()).toEqual(["repair"]);
    expect(repairLogFields(undefined)).toEqual({});
  });
});

describe("the repair message", () => {
  it("asks for the exact line that holds the name, and no longer forbids a lookup", async () => {
    const final = finalOf([beta]);
    const checked = await checkAnswer({ final, heads: new Map([["web", HEAD]]), read: codeSource(FILES).read });
    for (const lookupLeft of [true, false]) {
      const text = repairRequest(final, checked, lookupLeft)!.result;
      expect(text).toContain("Quote the exact line that contains the name (for example the `DB_PATH = ...` line), or leave the name out and say it in plain words");
      expect(text).not.toContain("Do not look anything up");
      expect(text).toContain(lookupLeft ? REPAIR_WORDS.lookupLeft : REPAIR_WORDS.noLookup);
    }
  });

  it("the strict check is unchanged: a name the new quote still does not spell is removed again", async () => {
    const w = ready();
    const model = scriptedModel([first(), lookupDb(), answer([beta], { parts: PARTS })]);
    const { done } = await ask(w, model);
    expect(done).toMatchObject({ repair: "unchanged", kept: 0, dropped: 1, repairLookup: true });
  });
});
