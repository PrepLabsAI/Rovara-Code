// OP-FIX-PROOFWORDS 1227 (item 2, review): the customer's eval line goes through the ONE writer of a description (`description-text.ts`): what the line is to be is recorded with the text in one conditional step (a line taken out too), the
// host is brought to the record's text and stays owed until seen to hold it, a text a person edited is brought in step on Rovara's own lines (BOTH of them) and nothing else, and a rewrite of the whole description keeps the line as the
// record says it. Each case below is a way the steps of the passes can fall.
import { describe, expect, it } from "vitest";
import { PULL_REQUEST_NO_CI_RAN_LINE as NO_CI, evalCiLine, type DocumentStore } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { bodyWithKeptLines, bodyWithNoCiLine, changeDescription, pushDescription, type DescriptionSink } from "../../packages/broker/src/core/build-step/description-text.js";
import { pullRequestRecordKey, pullRequestRecordOf } from "../../packages/broker/src/core/build-step/records.js";
import { withdrawEvalLine, writeEvalDescription } from "../../packages/broker/src/core/ci-evidence/eval-ci.js";
import { syncNoCiLine } from "../../packages/broker/src/core/merge/no-ci-line.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ROVARA_STATUS_END, ROVARA_STATUS_START } from "../../packages/broker/src/developer/pull-request-feedback-section.js";

const ORG = "org_testaaaaaaaaaaaaaaaa" as never;
const BODY = ["Quote.", "", ROVARA_STATUS_START, "**Proven** 1 of 1 proven.", "**Risk** Low.", ROVARA_STATUS_END, "", "Closing."].join("\n");
const NEWER = BODY.replace("1 of 1", "0 of 1");
const PASSED = evalCiLine({ outcome: "passed" });
const FAILED = evalCiLine({ outcome: "failed" });
const PERSON = "\nA person's words.";
const count = (body: string, line: string): number => body.split(`  - ${line}`).length - 1;

interface Options {
  /** The record's text, and its fields. */
  record?: Record<string, unknown>;
  /** The text on the host (default: the record's). */
  host?: string;
}

async function setup(options: Options = {}) {
  const memory = new MemoryDocumentStore();
  const at = { store: memory, companyId: ORG };
  const key = pullRequestRecordKey((await workspaceKeys(at, "ws-1")).workspaceKey, "app", 1);
  const body = (options.record?.["body"] as string | undefined) ?? BODY;
  await memory.put({ item: { ...key, entityType: "PULL_REQUEST", repository: "app", number: 1, state: "open", body, ...options.record } });
  let clock = Date.parse("2026-12-27T21:00:00.000Z");
  const state = { host: options.host ?? body, patches: 0, refuse: 0, onGet: undefined as ((reads: number) => void) | undefined, reads: 0, failUpdate: undefined as ((ops: string) => boolean) | undefined };
  const host = {
    getChangeRequest: async () => { state.reads += 1; state.onGet?.(state.reads); return { state: "open", body: state.host } as never; },
    updateChangeRequest: async (_ref: unknown, update: { body?: string }) => {
      if (state.refuse > 0) { state.refuse -= 1; throw new Error("refused"); }
      state.patches += 1;
      state.host = update.body!;
    },
  };
  const store: DocumentStore = new Proxy(memory, { get: (target, name) => {
    const found = Reflect.get(target, name) as unknown;
    if (typeof found !== "function") return found;
    return async (...args: unknown[]) => {
      if (name === "update" && state.failUpdate?.(JSON.stringify((args[0] as { ops: unknown }).ops)) === true) throw new Error("the store failed");
      return (found as (...a: unknown[]) => unknown).apply(target, args);
    };
  } });
  const sink: DescriptionSink = { host: host as never, store, companyId: ORG, workspaceId: "ws-1", repositoryId: "app", number: 1, scope: { orgId: ORG }, now: () => clock, ref: { repository: { url: "https://github.com/acme/app" }, id: "1", url: "" } };
  const record = async () => (await pullRequestRecordOf(at, "ws-1", "app", 1))!;
  /** A rewrite of the whole description (the proof's text is NEWER), as `writeDescription` makes it: the lines the record keeps are put back. */
  const rewrite = async () => { await changeDescription(sink, (now) => { const next = bodyWithKeptLines(NEWER, now); return next === now.body ? undefined : { body: next }; }); await pushDescription(sink); };
  /** The merge passes that follow, minutes apart: each brings the description in step with any text still owed. */
  const later = async (said: boolean, passes = 3) => { for (let pass = 0; pass < passes; pass += 1) { clock += 5 * 60_000; await syncNoCiLine({ ...sink, ...{} } as never, said).catch(() => undefined); } };
  return { memory, key, sink, state, record, rewrite, later, advance: (ms: number) => { clock += ms; } };
}

describe("the eval line is recorded with the text, and the host is brought to it", () => {
  it("written: the record holds the line and the field in one step, and the host the same text", async () => {
    const t = await setup();
    expect(await writeEvalDescription(t.sink, PASSED)).toBe("written");
    const record = await t.record();
    expect(count(record.body, PASSED)).toBe(1);
    expect(record).toMatchObject({ evalCiLine: PASSED });
    expect(t.state.host).toBe(record.body);
  });

  it("P1 a person edits between the pass's read and its write: their words stay, and the line is brought in", async () => {
    const t = await setup();
    // The pass reads, then reads again right before it writes; the person's edit lands between the two reads.
    t.state.onGet = (reads) => { if (reads === 2) t.state.host += PERSON; };
    await writeEvalDescription(t.sink, PASSED);
    expect(t.state.host).toContain("A person's words.");
    expect(count(t.state.host, PASSED)).toBe(1);
  });

  it("P2 a newer rewrite lands in the gap between the record and the host write: the host ends with the newest text and the line", async () => {
    const t = await setup();
    let rewritten = false;
    t.state.onGet = () => { if (!rewritten) { rewritten = true; void t.rewrite(); } };
    await writeEvalDescription(t.sink, PASSED);
    await t.later(false);
    const record = await t.record();
    expect(t.state.host).toBe(record.body);
    expect(t.state.host).toContain("0 of 1 proven");
    expect(count(t.state.host, PASSED)).toBe(1);
  });

  it("P3 the store fails before the text is recorded: nothing is half done (the host is not written, the record is as it was)", async () => {
    const t = await setup();
    t.state.failUpdate = (ops) => ops.includes("evalCiLine");
    await expect(writeEvalDescription(t.sink, PASSED)).rejects.toThrow();
    expect(t.state.patches).toBe(0);
    expect(count((await t.record()).body, PASSED)).toBe(0);
  });

  it("P3 the host write is done and the record's settling fails: the text stays owed, and a later pass finishes it with no second write", async () => {
    const t = await setup();
    await writeEvalDescription(t.sink, PASSED);
    t.state.failUpdate = (ops) => ops.includes("textOwedAt") && ops.includes('"remove"');
    await t.later(false, 1);
    t.state.failUpdate = undefined;
    const patches = t.state.patches;
    await t.later(false, 3);
    expect(t.state.patches).toBe(patches);
    expect((await t.record()).textOwedAt).toBeUndefined();
  });

  it("a host that refuses leaves the text recorded and owed: a later pass writes it", async () => {
    const t = await setup();
    t.state.refuse = 1;
    await expect(writeEvalDescription(t.sink, PASSED)).rejects.toThrow("refused");
    expect(count((await t.record()).body, PASSED)).toBe(1);
    expect((await t.record()).textOwedAt).toBeDefined();
    expect(count(t.state.host, PASSED)).toBe(0);
    await t.later(false);
    expect(count(t.state.host, PASSED)).toBe(1);
  });
});

describe("a line taken out stays out", () => {
  it("P4 the host refuses the withdrawal and the description is written again: the rewrite does not bring the line back, and the host loses it", async () => {
    const t = await setup();
    await writeEvalDescription(t.sink, PASSED);
    t.state.refuse = 1;
    await expect(writeEvalDescription(t.sink, undefined)).rejects.toThrow("refused");
    expect(await t.record()).toMatchObject({ evalCiLine: "" });
    expect(count((await t.record()).body, PASSED)).toBe(0);
    expect(count(t.state.host, PASSED)).toBe(1);
    await t.rewrite();
    expect(count((await t.record()).body, PASSED)).toBe(0);
    expect(count(t.state.host, PASSED)).toBe(0);
    expect(t.state.host).toContain("0 of 1 proven");
  });
  it("S1 the settings no longer name an eval check: the old line is withdrawn once, then nothing is asked of the host", async () => {
    // A text from before this release: the line is in the record's text and there is no field.
    const t = await setup({ record: { body: BODY.replace("**Proven** 1 of 1 proven.", `**Proven** 1 of 1 proven.\n  - ${PASSED}`) } });
    expect(count((await t.record()).body, PASSED)).toBe(1);
    await withdrawEvalLine({ describe: (line) => writeEvalDescription(t.sink, line) });
    expect(count(t.state.host, PASSED)).toBe(0);
    const patches = t.state.patches;
    const reads = t.state.reads;
    await withdrawEvalLine({ describe: (line) => writeEvalDescription(t.sink, line) });
    expect(t.state.patches).toBe(patches);
    // The record already says "taken out": the host is read at most once to see it holds that text, and written never.
    expect(t.state.reads - reads).toBeLessThanOrEqual(2);
    expect(await t.record()).toMatchObject({ evalCiLine: "" });
  });
});

describe("the line as the record says it", () => {
  const proven = (line: string) => BODY.replace("**Proven** 1 of 1 proven.", `**Proven** 1 of 1 proven.\n  - ${line}`);
  it("P5 an older build changed the line in the text (the field says another): the text is the newer word, and a rewrite keeps the text's line", async () => {
    const t = await setup({ record: { body: proven(FAILED), evalCiLine: PASSED } });
    await t.rewrite();
    expect(count(t.state.host, FAILED)).toBe(1);
    expect(count(t.state.host, PASSED)).toBe(0);
    expect(t.state.host).toContain("0 of 1 proven");
  });
  it("P5 an older build took the line out of the text (the field still says it): the rewrite does not bring it back", async () => {
    const t = await setup({ record: { body: BODY, evalCiLine: PASSED } });
    await t.rewrite();
    expect(count(t.state.host, PASSED)).toBe(0);
  });
  it("P6 a text from before this release (the line is in the record's text, no field): a rewrite keeps it", async () => {
    const t = await setup({ record: { body: proven(PASSED) } });
    await t.rewrite();
    expect(count(t.state.host, PASSED)).toBe(1);
  });
  it("P6 a text a person edited, which holds a line the record's text never had (written before this release, never recorded): it is left as it is by every pass", async () => {
    const edited = `${proven(PASSED)}${PERSON}`;
    const t = await setup({ record: { body: BODY }, host: edited });
    await t.later(false);
    await t.later(true);
    expect(t.state.host).toContain(PASSED);
    expect(t.state.host).toContain("A person's words.");
  });
});

describe("a text a person edited is brought in step on BOTH of Rovara's own lines, by whichever pass pushes", () => {
  const edited = (extra = "") => `${BODY}${PERSON}${extra}`;
  const both = (body: string) => bodyWithNoCiLine(body.replace("**Proven** 1 of 1 proven.", `**Proven** 1 of 1 proven.\n  - ${PASSED}`), true);
  it("C1 the eval pass writes while the 'No CI ran' line is owed: it finishes that line too", async () => {
    const t = await setup({ record: { body: bodyWithNoCiLine(BODY, true), noCiLine: true, textOwedAt: "2026-12-27T20:00:00.000Z" }, host: edited() });
    await writeEvalDescription(t.sink, PASSED);
    expect(t.state.host).toContain("A person's words.");
    expect(count(t.state.host, PASSED)).toBe(1);
    expect(count(t.state.host, NO_CI)).toBe(1);
  });
  it("C2 the 'No CI ran' pass pushes while the eval line is owed: it finishes that line too", async () => {
    const t = await setup({ record: { body: both(BODY), noCiLine: true, evalCiLine: PASSED, textOwedAt: "2026-12-27T20:00:00.000Z" }, host: edited() });
    await syncNoCiLine(t.sink as never, true);
    expect(t.state.host).toContain("A person's words.");
    expect(count(t.state.host, PASSED)).toBe(1);
    expect(count(t.state.host, NO_CI)).toBe(1);
  });
  it("C3 both lines taken out and owed: one push takes both out of the person's text", async () => {
    const t = await setup({ record: { body: BODY, noCiLine: false, evalCiLine: "", textOwedAt: "2026-12-27T20:00:00.000Z" }, host: edited().replace("**Proven** 1 of 1 proven.", `**Proven** 1 of 1 proven.\n  - ${NO_CI}\n  - ${PASSED}`) });
    await syncNoCiLine(t.sink as never, false);
    expect(t.state.host).toContain("A person's words.");
    expect(count(t.state.host, PASSED)).toBe(0);
    expect(count(t.state.host, NO_CI)).toBe(0);
  });
  it("a rewrite keeps both lines, once each", async () => {
    const t = await setup({ record: { body: both(BODY), noCiLine: true, evalCiLine: PASSED } });
    await t.rewrite();
    expect(count(t.state.host, PASSED)).toBe(1);
    expect(count(t.state.host, NO_CI)).toBe(1);
    expect(t.state.host).toContain("0 of 1 proven");
  });
});
