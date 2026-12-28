// Review 2 of the "No CI ran" line: several passes write a pull request's description at the same time, and the code host has no conditional write. Every order the steps of two writers can fall in is played here, with the real functions:
// whatever the order, the newest text and a true line are what the host ends with, and a person's words are kept.
import { describe, expect, it } from "vitest";
import { PULL_REQUEST_NO_CI_RAN_LINE as LINE, change, evalCiLine, when, type DocumentStore } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { bodyWithKeptLines, bodyWithNoCiLine, changeDescription, pushDescription, type DescriptionSink } from "../../packages/broker/src/core/build-step/description-text.js";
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
  for (let pass = 0; pass < 4; pass += 1) { clock += 5 * 60_000; await syncNoCiLine(sink(0, false), o.said); }
  const record = (await pullRequestRecordOf(at, "ws-1", "app", 1))!;
  return { host, record, trace: trace.join(" "), taken, unseen, edited: trace.includes("PERSON") };
}

/** Every order of the two writers' steps. */
async function everyOrder(o: Setting, check: (result: Awaited<ReturnType<typeof play>>) => void): Promise<number> {
  const stack: number[][] = [[]];
  let played = 0;
  while (stack.length > 0) {
    const sched = stack.pop()!;
    const result = await play(sched, o);
    played += 1;
    check(result);
    for (let index = sched.length; index < result.taken.length; index += 1) stack.push([...result.taken.slice(0, index), 1]);
  }
  return played;
}

const lines = (body: string): number => body.split(LINE).length - 1;

describe("two writers of one description, in every order", () => {
  for (const said of [true, false]) for (const writer of ["rewrite", "older_build", "eval", "eval_then_rewrite", "rewrite_then_eval"] as const) {
    it(`the line is ${said ? "written" : "taken out"} while ${writer} writes: the newest text and a true line are the last word, and nothing stays owed`, async () => {
      const played = await everyOrder({ said, writer, person: 0 }, ({ host, record, trace }) => {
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
    for (const said of [true, false]) await everyOrder({ said, writer: "rewrite", person: 0, refuseFirst: true }, ({ host, record, trace }) => {
      expect(lines(host), trace).toBe(said ? 1 : 0);
      expect(host, trace).toContain("0 of 1 proven");
      expect(record.body, trace).toBe(host);
    });
  }, 240_000);
  it("a person's edit at any moment keeps their words, but for one made between a writer's last look and its write", async () => {
    let kept = 0;
    for (const said of [true, false]) for (const person of [2, 4, 6, 8, 10]) await everyOrder({ said, writer: "rewrite", person }, ({ host, trace, unseen, edited }) => {
      if (!edited) return;
      if (!unseen) { kept += 1; expect(host, trace).toContain("A person's words."); }
      expect(lines(host), trace).toBe(said ? 1 : 0);
    });
    expect(kept).toBeGreaterThan(100);
  }, 600_000);
});
