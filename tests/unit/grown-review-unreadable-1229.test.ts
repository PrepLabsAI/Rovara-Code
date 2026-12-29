// OP 1229: the grown tier's code and security reviews asked with a reply format, and an answer that could not be read. The real path (the grown round to the settled card, over the hosted wiring) is tests/journeys/tier-growth.test.ts.
import Ajv from "ajv";
import { describe, expect, it, vi } from "vitest";
import { CORE_BROKER_TIMEOUT_SECONDS, GROWTH_WORDS, TASK_VIEW_HEADLINE_MAX } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { grownStopWhyOf } from "../../packages/broker/src/core/build-step/grown-unreadable.js";
import { emptyListIsClean } from "../../packages/broker/src/core/build-step/grown-empty-list.js";
import { GROWN_REVIEW_FORMAT } from "../../packages/broker/src/core/build-step/review-reply-schemas.js";
import { DEFERRED, TierReviewNoRetry, runCodeReview, runGrownReviews, type CheckingModel, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { roleAskMarks, roleReviewKeep } from "../../packages/broker/src/core/build-step/tier-review-budget.js";
import { FORMAT_CALL_MIN_MS, FORMAT_CALL_PAST_PASS_MS, growthOutcome, grownAsksOf, isOutageEntry } from "../../packages/broker/src/core/build-step/tier-checks.js";
import { noteTierUnavailable } from "../../packages/broker/src/core/build-step/tier-unavailable.js";
import { askedAgainByItself, growthOwedOf } from "../../packages/broker/src/core/merge/grown-owed.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { CORE_JOBS, scheduledJobBudgetMs } from "../../packages/broker/src/core-host/index.js";
import { REVIEW_TIMEOUT_MS } from "../../packages/broker/src/core/decisions/tier-reviewer.js";

const AT = Date.parse("2026-12-29T12:00:00.000Z");
const HEAD = "a".repeat(40);
const FULL: CheckingModel = { model: { provider: "stand-in", modelId: "scripted" }, sameModelAsChecked: false };
const UNRATED: CheckingModel = { model: { provider: "stand-in", modelId: "nobody-has-rated-this" }, sameModelAsChecked: false };
const CLEAN = JSON.stringify({ findings: [] });
const BROKEN = "{\"findings\": [{\"text\": \"the \"max\" value is checked twice\", \"mustFix\": false}]}";
const SHOWN = "{\"findings\": [{\"text\": \"the loop skips the last item\", \"mustFix\": true}, {\"text\": \"cut of";
type Input = Parameters<TierReviewCall>[0];

/** One head's reviews over one store: `round` is one pass of them, with the marks and the kept answers the tier pass gives them. */
function world(options: { takesFormat?: boolean; endsAt?: number; model?: CheckingModel } = {}) {
  const store = new MemoryDocumentStore();
  const logs: Array<Record<string, unknown>> = [];
  const deps = { store, companyId: "org_corehost00000000000a" as never, now: () => new Date(AT), log: (entry: Record<string, unknown>) => { logs.push(entry); }, tierReviewTakesFormat: async () => options.takesFormat ?? true };
  const at = { taskId: "t1", head: HEAD, level: "standard" as const };
  const asked: Input[] = [];
  const round = async (answer: (input: Input) => string | Promise<string>, windowMs?: number) => {
    const asks = grownAsksOf(deps, deps, { task: { taskId: "t1" }, head: HEAD, level: "standard", model: undefined, endsAt: options.endsAt });
    const result = await runGrownReviews({ call: async (input) => { asked.push(input); return answer(input); }, model: options.model ?? FULL, level: "standard", files: ["a.ts"], patchText: "diff", keep: roleReviewKeep(deps, at), asks: windowMs === undefined ? asks : { ...asks, formatWindowMs: async () => windowMs } });
    return { result, recorded: async () => { await store.transact(asks.recorded()); } };
  };
  const seen = () => asked.map((input) => `${input.purpose}:${input.format === undefined ? "plain" : "format"}`);
  return { store, deps, logs, asked, round, seen, marks: roleAskMarks(deps, at) };
}

describe("the reply format of the two reviews", () => {
  it("admits every answer the reader accepts when the prompt was followed, and no other shape", () => {
    const admits = new Ajv().compile(GROWN_REVIEW_FORMAT.schema);
    for (const findings of [[], [{ text: "a \"quoted\"\nline", mustFix: false }], [{ text: "", mustFix: true }, { text: "b", mustFix: false }]]) expect(admits({ findings })).toBe(true);
    for (const reply of [{}, [], { findings: [{ text: "a" }] }, { findings: [{ mustFix: true }] }, { findings: [{ text: "a", mustFix: "true" }] }, { findings: [], more: 1 }]) expect(admits(reply)).toBe(false);
    expect(Object.isFrozen((GROWN_REVIEW_FORMAT.schema["properties"] as object))).toBe(true);
  });
  it("both reviews carry it, the meter is told of it, and a readable answer leaves no mark", async () => {
    const w = world();
    const metered: unknown[] = [];
    const asks = grownAsksOf(w.deps, w.deps, { task: { taskId: "t1" }, head: HEAD, level: "standard", model: undefined, endsAt: undefined });
    const calls: Input[] = [];
    expect(await runGrownReviews({ call: async (input) => { calls.push(input); return CLEAN; }, model: FULL, level: "standard", files: ["a.ts"], patchText: "diff", asks, meter: async (_purpose, _prompt, format) => { metered.push(format); return true; } })).toMatchObject({ completed: true, mustFix: 0 });
    expect(calls.map((input) => input.format)).toEqual([GROWN_REVIEW_FORMAT, GROWN_REVIEW_FORMAT]);
    expect(metered).toEqual([GROWN_REVIEW_FORMAT, GROWN_REVIEW_FORMAT]);
    expect(await w.marks.get("code_review")).toBeUndefined();
    expect(await w.marks.get("security_review")).toBeUndefined();
  });
  it("a model that takes no format is sent exactly today's request, with today's time", async () => {
    const w = world({ takesFormat: false, endsAt: AT + 20_000 });
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    await w.round(() => CLEAN);
    expect(timeouts.mock.calls.filter(([, ms]) => ms === REVIEW_TIMEOUT_MS)).toHaveLength(2);
    timeouts.mockRestore();
    expect(w.asked.map((input) => Object.keys(input).sort())).toEqual([["model", "prompt", "purpose", "signal"], ["model", "prompt", "purpose", "signal"]]);
  });
  it("the small change's one code review stays plain", async () => {
    const calls: Input[] = [];
    await runCodeReview({ call: async (input) => { calls.push(input); return CLEAN; }, model: FULL, files: ["a.ts"], patchText: "diff" });
    expect(calls.map((input) => input.format)).toEqual([undefined]);
  });
});

describe("a call with the format never outlasts its function, and is asked again plain", () => {
  const windowAt = async (endsAt: number | undefined) => { const w = world(); return (grownAsksOf(w.deps, w.deps, { task: { taskId: "t1" }, head: HEAD, level: "standard", model: undefined, endsAt })).formatWindowMs(); };
  it("its time ends inside the function that asked, with 15 s for the record; with too little left the review is asked plain", async () => {
    expect(await windowAt(AT + 20_000)).toBe(20_000 + FORMAT_CALL_PAST_PASS_MS);
    expect(await windowAt(AT + FORMAT_CALL_MIN_MS - FORMAT_CALL_PAST_PASS_MS - 1)).toBeUndefined();
    expect(await windowAt(undefined)).toBe(REVIEW_TIMEOUT_MS);
    expect(await windowAt(Number.POSITIVE_INFINITY)).toBe(REVIEW_TIMEOUT_MS);
    const functionMs = CORE_BROKER_TIMEOUT_SECONDS * 1_000;
    const passMs = scheduledJobBudgetMs(CORE_JOBS.find((job) => job.name === "tier-checks")!, 50_000, functionMs);
    expect(passMs + FORMAT_CALL_PAST_PASS_MS + 15_000).toBeLessThanOrEqual(functionMs);
  });
  it("cut at its time: nothing is recorded (deferred), and the next pass asks it plain and reads the answer; the other review keeps the format", async () => {
    const w = world();
    const hang = async (input: Input) => (input.format === undefined ? CLEAN : new Promise<string>(() => undefined));
    expect((await w.round(hang, 20)).result).toMatchObject({ completed: false, failure: DEFERRED });
    expect(w.seen()).toEqual(["code_review:format"]);
    expect((await w.round((input) => (input.purpose === "code_review" ? hang(input) : CLEAN), 20)).result).toMatchObject({ completed: true, mustFix: 0 });
    expect(w.seen()).toEqual(["code_review:format", "code_review:plain", "security_review:format"]);
  });
  it("a failure after the send with the format is the same; one of a request that carried none stays an outage", async () => {
    const w = world();
    const failing = (sent: boolean) => (input: Input): string => { if (input.trace !== undefined) input.trace.schemaSent = sent; throw new TierReviewNoRetry(); };
    expect((await w.round(failing(true))).result.failure).toBe(DEFERRED);
    const paused = world();
    expect((await paused.round(failing(false))).result).toMatchObject({ completed: false, failure: "unavailable" });
    expect(await paused.marks.get("code_review"), "nothing is held against the format").toBeUndefined();
  });
  it("a function that ended in the middle of the call left its mark: another server asks plain", async () => {
    const w = world();
    await w.marks.put("code_review", { state: "format_open" });
    await w.round(() => CLEAN);
    expect(w.seen()).toEqual(["code_review:plain", "security_review:format"]);
  });
  it("two passes at once: only one waits on the format, the other asks plain", async () => {
    const w = world();
    expect(await w.marks.put("code_review", { state: "format_open" })).toBe(true);
    expect(await w.marks.put("code_review", { state: "format_open" })).toBe(false);
  });
  it("whether the model takes a format is asked at each call, as it is at that moment; a read that fails, or a paused format, is asked plain with today's time and leaves no mark", async () => {
    for (const answer of [async () => { throw new Error("down"); }, async () => false]) {
      const w = world();
      const asked: unknown[] = [];
      Object.assign(w.deps, { tierReviewTakesFormat: async (_model: unknown, options: unknown) => { asked.push(options); return answer(); } });
      const timeouts = vi.spyOn(globalThis, "setTimeout");
      expect((await w.round(() => CLEAN)).result.completed).toBe(true);
      expect(timeouts.mock.calls.filter(([, ms]) => ms === REVIEW_TIMEOUT_MS)).toHaveLength(2);
      timeouts.mockRestore();
      expect(w.seen()).toEqual(["code_review:plain", "security_review:plain"]);
      expect(asked).toEqual([{ now: true }, { now: true }]);
      expect(await w.marks.get("code_review")).toBeUndefined();
    }
  });
  it("a mark that cannot be written, or read, asks plain", async () => {
    const w = world();
    vi.spyOn(w.store, "put").mockRejectedValue(new Error("down"));
    await w.round(() => CLEAN);
    expect(w.seen()).toEqual(["code_review:plain", "security_review:plain"]);
    const unread = world();
    vi.spyOn(unread.store, "get").mockRejectedValue(new Error("down"));
    await unread.round(() => CLEAN);
    expect(unread.seen()).toEqual(["code_review:plain", "security_review:plain"]);
  });
});

describe("which unreadable answers may be asked again (nothing in them is, or could be, a must-fix)", () => {
  const entry = (text: string) => `{"text": "${text}", "mustFix": false}`;
  it.each([
    ["no text", ""], ["a part of the opening", "```json\n{\"find"], ["an opened list", "{\"findings\": ["], ["a quote inside a string", BROKEN], ["fenced", `\`\`\`json\n${BROKEN}\n\`\`\``],
    ["a raw line break in a string", `{"findings": [${entry("one\ntwo")}]}`], ["the bare list", `[${entry("a")}, ${entry("b")}]`], ["the other key order", "{\"findings\": [{\"mustFix\": false, \"text\": \"a \"b\" c\"}]}"],
    ["braces in words whose quotes are all escaped", "{\"findings\": [{\"text\": \"the {a: \\\"b\\\", c } object\nis [unused]\", \"mustFix\": false}]}"], ["cut after an entry", `{"findings": [${entry("a")},`], ["a closing mark too many", `{"findings": [${entry("a")}]}}`], ["false as a string", "{\"findings\": [{\"text\": \"a\", \"mustFix\": \"false\"}]}"],
  ])("asked again: %s", (_name, text) => { expect(grownStopWhyOf(text)).toBe("none"); });
  it.each([
    ["words only", "This leaks the token.", "start_not_format"], ["words before the list", `The token leaks.\n${CLEAN}`, "start_not_format"], ["words after the list", `${CLEAN}\nBut the token leaks.`, "text_after_list"],
    ["another list", "{\"issues\": [{\"text\": \"x\"}]}", "start_not_format"], ["another key first", "{\"summary\": \"the token leaks\", \"findings\": [", "start_not_format"],
    ["an entry that is cut", `{"findings": [${entry("a")}, {"text": "the tok`, "entry_unclear"], ["cut in its mustFix", "{\"findings\": [{\"text\": \"x\", \"mustFix\": tr", "entry_unclear"],
    ["no mustFix", "{\"findings\": [{\"text\": \"the token leaks\"}]}", "entry_unclear"], ["mustFix null", "{\"findings\": [{\"text\": \"x\", \"mustFix\": null}]}", "entry_unclear"],
    ["an entry without mustFix, swallowed by the next", `{"findings": [{"text": "the token leaks"}, ${entry("b")}]}`, "entry_unclear"],
    ["an entry without mustFix, swallowed by one with other keys", "{\"findings\": [{\"text\": \"the token leaks\", \"severity\": \"critical\"}, {\"note\": \"b\", \"mustFix\": false}]}", "entry_unclear"],
    ["the same, ended by a word that is not a string", "{\"findings\": [{\"text\": \"the token leaks\", \"blocking\": true}, {\"note\": \"b\", \"mustFix\": false}]}", "entry_unclear"],
    ["a bare sentence between two entries", "{\"findings\": [{\"text\": \"a\"}, \"the token leaks\", {\"note\": \"b\", \"mustFix\": false}]}", "entry_unclear"],
    ["the other key order, swallowing an entry with other keys", "{\"findings\": [{\"mustFix\": false, \"text\": \"a\"} {\"note\": \"the token leaks\"}]}", "entry_unclear"],
    ["an entry that never closed, before one with other keys", "{\"findings\": [{\"text\": \"the token leaks\", {\"note\": \"b\", \"mustFix\": false}]}", "entry_unclear"],
    ["the same with no comma", "{\"findings\": [{\"text\": \"the token leaks\"\n{\"note\": \"b\", \"mustFix\": false}]}", "entry_unclear"],
    ["the same closed by a bracket", "{\"findings\": [{\"text\": \"the token leaks\"], [\"note\", \"b\", \"mustFix\": false}]}", "entry_unclear"],
    ["the other key order, never closed", "{\"findings\": [{\"mustFix\": false, \"text\": \"a\", {\"note\": \"the token leaks\"}]}", "entry_unclear"],
    ["a must-fix hidden by a broken quote", `{"findings": [{"text": "a "b", "mustFix": true}, ${entry("c")}]}`, "entry_unclear"],
    ["another spelling", "{\"findings\": [{\"text\": \"x\", \"must_fix\": true, \"mustFix\": false}]}", "entry_unclear"], ["words that say it", `{"findings": [${entry("this must be fixed first")} x]}`, "entry_unclear"],
    ["an escaped key", "{\"findings\": [{\"text\": \"x\", \"must\\u0046ix\": true, \"mustFix\": false}]}", "entry_unclear"],
  ])("never: %s", (_name, text, why) => { expect(grownStopWhyOf(text)).toBe(why); });
  it("stays quick on a long answer", () => {
    const started = Date.now();
    grownStopWhyOf(`{"findings": [${Array.from({ length: 400 }, () => entry("\"} ".repeat(20))).join(", ")}, {"text": "`);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("an empty list is a clean pass only when nothing else in the reply could be a finding", () => {
  const fenced = (json = CLEAN) => `\`\`\`json\n${json}\n\`\`\``;
  it.each([
    ["alone", CLEAN], ["pretty printed", "{\n  \"findings\": [ ]\n}\n"], ["fenced", fenced()], ["a fence with no tag", "```\n{\"findings\":[]}\n```"],
    ["an introduction", `Here is the result:\n\n${fenced()}`], ["no findings, said before", `No findings.\n${fenced()}`], ["said after", `${fenced()}\n\n**No issues found.**`],
    ["reviewed, and nothing found", `I've reviewed the change, and found no security issues.\n${fenced()}`], ["looks good", `The change looks good. I didn’t find any issues in this patch.\n${fenced()}`],
    ["extra keys that hold nothing", "{\"findings\": [], \"blockers\": [], \"notes\": \"\", \"risk\": null}"], ["a summary that says nothing was found", "{\"summary\": \"No issues found.\", \"findings\": []}"],
  ])("clean: %s", async (_name, text) => {
    expect(emptyListIsClean(text)).toBe(true);
    expect((await world().round(() => text)).result).toMatchObject({ completed: true, findings: 0, mustFix: 0 });
  });
  it.each([
    ["words before the fence", `The token leaks, must be fixed.\n${fenced()}`], ["words after it", `${fenced()}\nBut the token leaks.`], ["a finding between harmless words", `No findings.\nThe log holds the token.\n${fenced()}`],
    ["a condition", `No findings, unless the token is logged.\n${fenced()}`], ["a question", `No findings?\n${fenced()}`], ["another language", `Le jeton fuit.\n${fenced()}`],
    ["another key with a finding", "{\"findings\": [], \"blockers\": [\"the token leaks\"]}"], ["a summary with one", "{\"findings\": [], \"summary\": \"The token leaks.\"}"], ["a nested one", "{\"findings\": [], \"more\": {\"a\": 1}}"],
    ["a flag", "{\"findings\": [], \"safe\": false}"], ["a sentence as a key", "{\"findings\": [], \"the token leaks\": null}"], ["a list written twice", "{\"findings\": [{\"text\": \"the token leaks\", \"mustFix\": false}], \"findings\": []}"],
    ["another key written twice", "{\"blockers\": [\"x\"], \"blockers\": [], \"findings\": []}"], ["a second block", `${fenced()}\n\`\`\`\n{"note": "the token leaks"}\n\`\`\``],
  ])("stops for a person, and is never asked again by itself: %s", async (_name, text) => {
    const w = world();
    const { result } = await w.round((input) => (input.purpose === "security_review" ? text : CLEAN));
    expect(result).toMatchObject({ completed: false, failure: "malformed", mustFix: 0 });
    expect(result.askAgain).toBeUndefined();
    expect(w.logs[0]).toMatchObject({ event: "tier_review.unreadable", purpose: "security_review", stopWhy: "beside_empty_list", askAgain: 0, stopped: 1 });
  });
  it("a must-fix list lost behind an empty one is a review that found it", async () => {
    const twice = "{\"findings\": [{\"text\": \"the token leaks\", \"mustFix\": true}], \"findings\": []}";
    expect((await world().round((input) => (input.purpose === "code_review" ? twice : CLEAN))).result).toMatchObject({ completed: true, mustFix: 1 });
  });
  it("the small change's one code review reads it the same way", async () => {
    const read = async (text: string) => runCodeReview({ call: async () => text, model: FULL, files: ["a.ts"], patchText: "diff" });
    expect(await read(`The token leaks, must be fixed.\n${fenced()}`)).toMatchObject({ completed: false, failure: "malformed" });
    expect(await read(`No findings.\n${fenced()}`)).toMatchObject({ completed: true, mustFix: 0 });
  });
});

describe("an answer that could not be read, over the passes", () => {
  it("says it may be asked again, is logged in numbers and words, and the answer that came after the pass's end is recorded, not bought again", async () => {
    const w = world();
    const first = await w.round((input) => (input.purpose === "security_review" ? BROKEN : CLEAN));
    expect(first.result).toMatchObject({ completed: false, failure: "malformed", askAgain: true, mustFix: 0 });
    expect(w.logs).toEqual([expect.objectContaining({ event: "tier_review.unreadable", purpose: "security_review", length: BROKEN.length, askAgain: 1, stopWhy: "none", misread: "not_json" })]);
    expect(JSON.stringify(w.logs)).not.toContain("checked twice");
    // The round's record never landed (`recorded` not written): the next pass reads the same answer.
    const again = await w.round(() => CLEAN);
    expect(again.result).toMatchObject({ completed: false, failure: "malformed", askAgain: true });
    expect(w.asked).toHaveLength(2);
    await again.recorded();
    expect((await w.round(() => CLEAN)).result).toMatchObject({ completed: true, mustFix: 0 });
    expect(w.seen()).toEqual(["code_review:format", "security_review:format", "security_review:format"]);
  });
  it("a visible must-fix is a review that found one, never asked again; from a model whose findings are notes it is unreadable and never asked again by itself", async () => {
    const w = world();
    expect((await w.round((input) => (input.purpose === "code_review" ? SHOWN : CLEAN))).result).toMatchObject({ completed: true, mustFix: 1 });
    expect((await w.round(() => CLEAN)).result).toMatchObject({ completed: true, mustFix: 1 });
    expect(w.logs[0]).toMatchObject({ askAgain: 0, stopped: 1, stopWhy: "shows_must_fix" });
    const notes = await world({ model: UNRATED }).round((input) => (input.purpose === "code_review" ? SHOWN : CLEAN));
    expect(notes.result).toMatchObject({ completed: false, failure: "malformed", mustFix: 0 });
    expect(notes.result.askAgain).toBeUndefined();
  });
  it("an answer that may not be asked again stays so when the next pass reads it from its mark", async () => {
    const w = world();
    expect((await w.round((input) => (input.purpose === "code_review" ? "The token leaks." : CLEAN))).result.askAgain).toBeUndefined();
    const again = (await w.round(() => CLEAN)).result;
    expect(again).toMatchObject({ completed: false, failure: "malformed" });
    expect(again.askAgain).toBeUndefined();
    expect(w.seen()).toEqual(["code_review:format", "security_review:format"]);
  });
  it("recording a round leaves the mark of a format call that never ended, so that review stays plain", async () => {
    const w = world();
    await w.marks.put("security_review", { state: "format_open" });
    const { recorded } = await w.round((input) => (input.purpose === "code_review" ? BROKEN : CLEAN));
    await recorded();
    expect(await w.marks.get("code_review"), "the answer on the record is taken away").toBeUndefined();
    expect(await w.marks.get("security_review")).toEqual({ state: "format_open" });
  });
  it("one answer that may not be asked again holds the round, whatever the other says", async () => {
    const { result } = await world().round((input) => (input.purpose === "code_review" ? BROKEN : "The token leaks."));
    expect(result.failure).toBe("malformed");
    expect(result.askAgain).toBeUndefined();
  });
});

describe("the record and the card", () => {
  const flowOf = (detail: string) => ({ rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at: new Date(AT).toISOString(), headSha: HEAD }, grewAfterBuild: { from: "small", to: "standard", at: new Date(AT).toISOString() }, quickChecks: [{ kind: "code_config", outcome: "failed", detail: `check review level=standard head=${HEAD} ${detail}`, at: new Date(AT).toISOString() }] });
  const owed = (detail: string) => growthOwedOf({ flow: flowOf(detail) } as never, [{ repositoryId: "web", number: 1, headSha: HEAD, state: "open" }])!;
  const attempt = (kinds: string, runs: number, again: boolean) => `0 findings, 0 must be fixed; did not run (${kinds}); runs=${String(runs)}${again ? "; ask=again" : ""}`;
  it("asked again while runs are left; then, or with no token, the card says the answer could not be read and offers Retry", () => {
    expect(owed(attempt("malformed", 1, true))).toMatchObject({ state: "reviewing", couldNotRun: true, words: GROWTH_WORDS.retrying("standard", "the reviewer's answer could not be read") });
    expect(owed(attempt("malformed, unavailable", 2, true)).state).toBe("reviewing");
    for (const detail of [attempt("malformed", 3, true), attempt("malformed", 1, false)]) {
      const card = owed(detail);
      expect(card).toMatchObject({ state: "needs_you", retry: true, reason: "The standard reviews' answer could not be read.", next: GROWTH_WORDS.nextRetry });
      expect(card.words).toContain("the reviewer's answer could not be read");
      expect(`${card.reason} ${card.next}`.length).toBeLessThanOrEqual(TASK_VIEW_HEADLINE_MAX);
    }
    expect(askedAgainByItself(attempt("malformed, too_large", 1, true))).toBe(false);
  });
  it("the session's line names the cause the card names, also when there are two", () => {
    const line = (failure: string, mustFix = 0) => growthOutcome("standard", { completed: false, findings: mustFix, mustFix, failure });
    const card = (failure: string) => owed(attempt(failure, 1, false)).words;
    expect(line("malformed")).toBe("The reviewer's answer could not be read, so it can't be merged until the standard reviews have run.");
    expect(line("malformed, unavailable")).toBe(line("malformed"));
    expect(card("malformed, call_limit")).toBe(GROWTH_WORDS.callLimit("standard"));
    expect(line("malformed, call_limit")).toBe(line("call_limit"));
    expect(card("malformed, task_call_limit")).toBe(GROWTH_WORDS.taskCallLimit("standard"));
    expect(line("malformed, task_call_limit")).toBe(line("task_call_limit"));
    expect(line("malformed, unsupported")).toBe(line("unsupported"));
    expect(line("malformed", 1)).toContain("found 1 things that must be fixed");
  });
  it("an unreadable answer beside a must-fix is no outage: it holds the head", () => {
    const entry = (detail: string) => ({ kind: "code_config", outcome: "failed", at: new Date(AT).toISOString(), detail: `check review level=standard head=${HEAD} ${detail}` }) as never;
    expect(isOutageEntry(entry(attempt("malformed", 1, true)))).toBe(true);
    expect(isOutageEntry(entry(attempt("malformed", 1, false)))).toBe(false);
    expect(isOutageEntry(entry("1 findings, 1 must be fixed; did not run (malformed); runs=1; ask=again"))).toBe(false);
  });
  it("a pass that could not run never writes over an answer that waits for a person, and does over one that is asked again", async () => {
    for (const [again, kept] of [[false, "malformed"], [true, "unavailable"]] as const) {
      const store = new MemoryDocumentStore();
      const task = { ...taskKey("t1"), entityType: "TASK", taskId: "t1", companyId: "org_corehost00000000000a", workflow: { flow: flowOf(attempt("malformed", 1, again)) } };
      await store.put({ item: task });
      await noteTierUnavailable({ store, companyId: "org_corehost00000000000a", now: () => new Date(AT), log: () => undefined } as never, task as never, { phase: "read_host", level: "standard", head: HEAD }, new Error("down"));
      const row = await store.get(taskKey("t1")) as unknown as { workflow: { flow: { quickChecks: Array<{ detail: string }> } } };
      expect(row.workflow.flow.quickChecks.map((check) => check.detail).join()).toContain(`did not run (${kept})`);
    }
  });
});
