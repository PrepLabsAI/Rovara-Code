// Review 2 of the "No CI ran" line: several passes write a pull request's description at the same time, and the code host has no conditional write. The orders the steps of two writers can fall in are played here, with the real functions:
// whatever the order, the newest text and a true line are what the host ends with, and a person's words are kept.
import { describe, expect, it } from "vitest";
import { PULL_REQUEST_NO_CI_RAN_LINE as LINE, change, evalCiLine, when, type DocumentStore } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { DESCRIPTION_SETTLE_MS, bodyWithKeptLines, bodyWithNoCiLine, changeDescription, pushDescription, type DescriptionSink } from "../../packages/broker/src/core/build-step/description-text.js";
import { pullRequestRecordKey, pullRequestRecordOf } from "../../packages/broker/src/core/build-step/records.js";
import { writeEvalDescription } from "../../packages/broker/src/core/ci-evidence/eval-ci.js";
import { syncNoCiLine } from "../../packages/broker/src/core/merge/no-ci-line.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ROVARA_STATUS_END, ROVARA_STATUS_START } from "../../packages/broker/src/developer/pull-request-feedback-section.js";

const ORG = "org_testaaaaaaaaaaaaaaaa" as never;
const BODY = ["Quote.", "", ROVARA_STATUS_START, "**Proven** 1 of 1 proven.", "**Risk** Low.", ROVARA_STATUS_END, "", "Closing."].join("\n");
const NEWER = BODY.replace("1 of 1", "0 of 1");
const EVAL = evalCiLine({ outcome: "passed" });
const PERSON = "\nA person's words.";
type Writer = "rewrite" | "older_build" | "eval" | "eval_then_rewrite" | "rewrite_then_eval";
interface Setting { said: boolean; writer: Writer; /** The person edits right after this many steps; 0: never. */ person: number; refuseFirst?: boolean }

/** One order: `sched` says which writer moves at each point where both could (0: the line's pass, 1: the other); 0 past its end. */
async function play(sched: readonly number[], o: Setting) {
  const memory = new MemoryDocumentStore();
  const at = { store: memory, companyId: ORG };
  const key = pullRequestRecordKey((await workspaceKeys(at, "ws-1")).workspaceKey, "app", 1);
  const start = bodyWithNoCiLine(BODY, !o.said);
  await memory.put({ item: { ...key, entityType: "PULL_REQUEST", repository: "app", number: 1, body: start, state: "open", ...(o.said ? {} : { noCiLine: true }) } });
  let clock = Date.parse("2026-12-27T21:00:00.000Z");
  let host = start;
  let steps = 0;
  const trace: string[] = [];
  /** The host's text at each writer's last read: a person's edit after it and before the write cannot be seen on any code host. */
  const seen = ["", ""];
  let unseen = false;
  let refused = o.refuseFirst !== true;
  const waiting: { who: number; go: () => void }[] = [];
  const gate = (who: number, what: string) => new Promise<void>((resolve) => waiting.push({ who, go: () => {
    steps += 1;
    trace.push(`${String(who)}:${what}`);
    if (steps === o.person) { host += PERSON; trace.push("PERSON"); }
    resolve();
  } }));
  const hostOf = (who: number, gated: boolean) => ({
    getChangeRequest: async () => { if (gated) await gate(who, "GET"); seen[who] = host; return { state: "open", body: host } as never; },
    updateChangeRequest: async (_ref: unknown, update: { body?: string }) => {
      if (gated) await gate(who, "PATCH");
      if (!refused) { refused = true; throw new Error("refused"); }
      if (host.includes(PERSON) && !seen[who]!.includes(PERSON)) unseen = true;
      host = update.body!;
    },
  });
  const storeOf = (who: number): DocumentStore => new Proxy(memory, { get: (target, name) => {
    const found = Reflect.get(target, name) as unknown;
    if (typeof found !== "function") return found;
    return async (...args: unknown[]) => { if (name === "update") await gate(who, "RECORD"); return (found as (...a: unknown[]) => unknown).apply(target, args); };
  } });
  const sink = (who: number, gated: boolean): DescriptionSink => ({
    host: hostOf(who, gated), store: gated ? storeOf(who) : memory, companyId: ORG, workspaceId: "ws-1", repositoryId: "app", number: 1, scope: { orgId: ORG }, now: () => clock,
    ref: { repository: { url: "https://github.com/acme/app" }, id: "1", url: "" },
  });
  const other = async (): Promise<void> => {
    const mine = sink(1, true);
    if (o.writer === "eval") { await writeEvalDescription(mine, EVAL); return; }
    // OP-FIX-PROOFWORDS 1227: the customer's eval line and a rewrite of the whole description together with the "No CI ran" pass: the one that comes first runs alone, the other meets the "No CI ran" pass in every order.
    const rewriteKeeping = async (sinkOf: DescriptionSink): Promise<void> => { await changeDescription(sinkOf, (record) => ({ body: bodyWithKeptLines(NEWER, record) })); await pushDescription(sinkOf); };
    if (o.writer === "eval_then_rewrite") { await writeEvalDescription(sink(1, false), EVAL); await rewriteKeeping(mine); return; }
    if (o.writer === "rewrite_then_eval") { await rewriteKeeping(sink(1, false)); await writeEvalDescription(mine, EVAL); return; }
    if (o.writer === "rewrite") {
      await changeDescription(mine, (record) => ({ body: bodyWithNoCiLine(NEWER, record.noCiLine === true) }));
      await pushDescription(mine);
      return;
    }
    // A broker from before this file: the host first, then the record, with no word of the line.
    const record = (await pullRequestRecordOf(at, "ws-1", "app", 1))!;
    for (let read = 0; read < 2; read += 1) if (((await mine.host.getChangeRequest(mine.ref, mine.scope)).body) !== record.body) return;
    await mine.host.updateChangeRequest(mine.ref, { body: NEWER }, mine.scope);
    await mine.store.update({ key, ops: [change.set("body", NEWER)], condition: when.present() });
  };
  let left = 2;
  const running = [syncNoCiLine(sink(0, true), o.said), other().catch(() => undefined)].map((one) => one.finally(() => { left -= 1; }));
  const taken: number[] = [];
  let choice = 0;
  while (left > 0) {
    await new Promise((resolve) => setImmediate(resolve));
    if (waiting.length === 0) continue;
    const who = new Set(waiting.map((entry) => entry.who)).size === 1 ? waiting[0]!.who : (taken.push(sched[choice] ?? 0), sched[choice++] ?? 0);
    waiting.splice(waiting.findIndex((entry) => entry.who === who), 1)[0]!.go();
  }
  await Promise.all(running);
  // The merge passes that follow, minutes apart.
  for (let pass = 0; pass < 4; pass += 1) { clock += 6 * 60_000; await syncNoCiLine(sink(0, false), o.said); }
  const record = (await pullRequestRecordOf(at, "ws-1", "app", 1))!;
  return { host, record, trace: trace.join(" "), taken, unseen, edited: trace.includes("PERSON") };
}

/** The orders of the two writers' steps: every one, or `ORDERS_MAX` of them picked the same way each run. */
const ORDERS_MAX = 400;
async function playOrders(o: Setting, check: (result: Awaited<ReturnType<typeof play>>) => void): Promise<number> {
  const stack: number[][] = [[]];
  let played = 0;
  let seed = 1_227;
  while (stack.length > 0 && played < ORDERS_MAX) {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    const sched = stack.splice(seed % stack.length, 1)[0]!;
    const result = await play(sched, o);
    played += 1;
    check(result);
    for (let index = sched.length; index < result.taken.length; index += 1) stack.push([...result.taken.slice(0, index), 1]);
  }
  return played;
}

const lines = (body: string): number => body.split(LINE).length - 1;

describe("two writers of one description, in any order", () => {
  for (const said of [true, false]) for (const writer of ["rewrite", "older_build", "eval", "eval_then_rewrite", "rewrite_then_eval"] as const) {
    it(`the line is ${said ? "written" : "taken out"} while ${writer} writes: the newest text and a true line are the last word, and nothing stays owed`, async () => {
      const played = await playOrders({ said, writer, person: 0 }, ({ host, record, trace }) => {
        expect(lines(host), trace).toBe(said ? 1 : 0);
        expect(record.body, trace).toBe(host);
        expect(record.textOwedAt, trace).toBeUndefined();
        // An older build that finds the line's pass in the middle takes it for a person's edit and leaves its text for its own next pass; it never loses one it wrote.
        if (writer === "rewrite" || (writer === "older_build" && trace.includes("1:PATCH"))) expect(host, trace).toContain("0 of 1 proven");
        if (writer === "eval") expect(host, trace).toContain(EVAL);
        if (writer === "eval_then_rewrite" || writer === "rewrite_then_eval") {
          expect(host, trace).toContain(EVAL);
          expect(host.split(EVAL).length - 1, trace).toBe(1);
          expect(host, trace).toContain("0 of 1 proven");
        }
      });
      expect(played).toBeGreaterThan(20);
    }, 240_000);
  }
  it("a refused write in any order is finished by a later pass", async () => {
    for (const said of [true, false]) await playOrders({ said, writer: "rewrite", person: 0, refuseFirst: true }, ({ host, record, trace }) => {
      expect(lines(host), trace).toBe(said ? 1 : 0);
      expect(host, trace).toContain("0 of 1 proven");
      expect(record.body, trace).toBe(host);
    });
  }, 240_000);
  it("a person's edit at any moment keeps their words, but for one made between a writer's last look and its write", async () => {
    let kept = 0;
    for (const said of [true, false]) for (const person of [3, 6, 9]) await playOrders({ said, writer: "rewrite", person }, ({ host, trace, unseen, edited }) => {
      if (!edited) return;
      if (!unseen) { kept += 1; expect(host, trace).toContain("A person's words."); }
      expect(lines(host), trace).toBe(said ? 1 : 0);
    });
    expect(kept).toBeGreaterThan(100);
  }, 600_000);
});

describe("Rovara always knows its own text", () => {
  async function world(body = BODY) {
    const store = new MemoryDocumentStore();
    const at = { store, companyId: ORG };
    const key = pullRequestRecordKey((await workspaceKeys(at, "ws-1")).workspaceKey, "app", 1);
    await store.put({ item: { ...key, entityType: "PULL_REQUEST", repository: "app", number: 1, body, state: "open" } });
    const w = { host: body, clock: Date.parse("2026-12-27T21:00:00.000Z"), refuse: false, reads: 0 };
    const sink: DescriptionSink = {
      store, companyId: ORG, workspaceId: "ws-1", repositoryId: "app", number: 1, scope: { orgId: ORG }, now: () => w.clock, ref: { repository: { url: "https://github.com/acme/app" }, id: "1", url: "" },
      host: { getChangeRequest: async () => { w.reads += 1; return { state: "open", body: w.host } as never; }, updateChangeRequest: async (_ref, update) => { if (w.refuse) throw new Error("refused"); w.host = update.body!; } },
    };
    const write = async (text: string) => { await changeDescription(sink, () => ({ body: text })); await pushDescription(sink); };
    const later = async (minutes = 6) => { w.clock += minutes * 60_000; await syncNoCiLine(sink, false); };
    return { w, sink, store, key, write, later, record: async () => (await pullRequestRecordOf(at, "ws-1", "app", 1))! };
  }
  const text = (n: number) => BODY.replace("1 of 1", `${String(n)} of 99`);

  it("a text it comes back to is never forgotten, however many others were written in between", async () => {
    for (let cycles = 8; cycles <= 16; cycles += 1) {
      const { w, sink, write, later, record } = await world(text(0));
      for (let run = 1; run <= cycles; run += 1) {
        await writeEvalDescription(sink, evalCiLine({ outcome: "passed", url: `https://ci.example/${String(run)}` }));
        await later();
        await writeEvalDescription(sink, undefined);
        await later();
      }
      expect(w.host).toBe(text(0));
      await write(text(8));
      await later();
      expect(w.host, String(cycles)).toBe(text(8));
      expect(await record()).toMatchObject({ body: text(8) });
    }
  });
  it("the text the host holds is known however many it refused since", async () => {
    for (const refused of [5, 11, 12, 13, 30]) {
      const { w, write, later } = await world(text(0));
      await write(text(1));
      w.refuse = true;
      for (let n = 2; n < 2 + refused; n += 1) await write(text(n)).catch(() => undefined);
      w.refuse = false;
      await later(120);
      expect(w.host, String(refused)).toBe(text(1 + refused));
    }
  });
  it("a slower writer's older text that lands inside the settling time is put right, and the text is owed until that time is over", async () => {
    const { w, write, later, record } = await world(text(0));
    await write(text(1));
    await write(text(2));
    // Another look inside the time settles nothing, whoever looks.
    w.clock += DESCRIPTION_SETTLE_MS - 1_000;
    await write(text(2));
    expect((await record()).textOwedAt).toBeDefined();
    w.host = text(1);
    await later();
    expect(w.host).toBe(text(2));
    await later();
    expect((await record()).textOwedAt).toBeUndefined();
    const reads = w.reads;
    await later();
    expect(w.reads).toBe(reads);
  });
  it("a change recorded while the host is looked at stays owed", async () => {
    const { w, sink, store, write, record } = await world(text(0));
    await write(text(1));
    w.clock += 2 * DESCRIPTION_SETTLE_MS;
    // Another writer records its text after this one's last read of the record and before it says nothing is owed.
    let once = true;
    const racing = new Proxy(store, { get: (target, name) => {
      const found = Reflect.get(target, name) as (...a: unknown[]) => unknown;
      if (name !== "update") return typeof found === "function" ? found.bind(target) : found;
      return async (...args: unknown[]) => { if (once) { once = false; await changeDescription(sink, () => ({ body: text(2) })); } return found.apply(target, args); };
    } });
    await pushDescription({ ...sink, store: racing });
    expect(await record()).toMatchObject({ body: text(2) });
    expect((await record()).textOwedAt).toBeDefined();
  });
  it("a line written into a person's text is owed until it is seen there, though the record itself did not change", async () => {
    const { w, sink, later, record } = await world("No block of Rovara's.");
    w.host = `${BODY}${PERSON}`;
    expect(await writeEvalDescription(sink, EVAL)).toBe("written");
    expect(w.host).toContain(EVAL);
    expect(w.host).toContain("A person's words.");
    expect((await record()).textOwedAt).toBeDefined();
    await later();
    expect((await record()).textOwedAt).toBeUndefined();
    expect(w.host).toContain(EVAL);
  });
});
