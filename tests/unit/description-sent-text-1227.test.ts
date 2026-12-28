// The description's writer keeps the texts the host may hold: the one it held before a write, and every one sent whose call was not answered for (the host may take a write and still fail the call). A person's text is never taken for one.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PULL_REQUEST_NO_CI_RAN_LINE as LINE } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { changeDescription, pushDescription, type DescriptionSink } from "../../packages/broker/src/core/build-step/description-text.js";
import { pullRequestRecordKey, pullRequestRecordOf } from "../../packages/broker/src/core/build-step/records.js";
import { syncNoCiLine } from "../../packages/broker/src/core/merge/no-ci-line.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ROVARA_STATUS_END, ROVARA_STATUS_START } from "../../packages/broker/src/developer/pull-request-feedback-section.js";

const ORG = "org_testaaaaaaaaaaaaaaaa" as never;
const MIN = 60_000;
const text = (n: number): string => ["Quote.", "", ROVARA_STATUS_START, `**Proven** ${String(n)} of 99 proven.`, "**Risk** Low.", ROVARA_STATUS_END, "", "Closing."].join("\n");
const proven = (body: string): string | undefined => /\d+ of 99/.exec(body)?.[0];
const digest = (body: string): string => createHash("sha256").update(body).digest("hex").slice(0, 32);

async function world(start: string, extra: Record<string, unknown> = {}) {
  const memory = new MemoryDocumentStore();
  const at = { store: memory, companyId: ORG };
  const key = pullRequestRecordKey((await workspaceKeys(at, "ws-1")).workspaceKey, "app", 1);
  await memory.put({ item: { ...key, entityType: "PULL_REQUEST", repository: "app", number: 1, body: start, state: "open", ...extra } });
  /** `takes`: the host keeps the body but the call fails. `refuses`: the call fails and nothing is kept. `unreadable`: every read fails. */
  const w = { host: start, clock: Date.parse("2026-12-27T21:00:00.000Z"), takes: false, refuses: false, unreadable: false, reads: 0, writes: 0, sink: undefined as unknown as DescriptionSink,
    record: async () => (await pullRequestRecordOf(at, "ws-1", "app", 1))! };
  w.sink = {
    host: {
      getChangeRequest: async () => { w.reads += 1; if (w.unreadable) throw new Error("no read"); return { state: "open", body: w.host } as never; },
      updateChangeRequest: async (_ref: unknown, update: { body?: string }) => {
        w.writes += 1;
        if (w.takes) { w.host = update.body!; throw new Error("unknown"); }
        if (w.refuses) throw new Error("refused");
        w.host = update.body!;
      },
    },
    store: memory, companyId: ORG, workspaceId: "ws-1", repositoryId: "app", number: 1, scope: {} as never, ref: {} as never, now: () => w.clock,
  };
  return w;
}
type World = Awaited<ReturnType<typeof world>>;

/** The proof's text changes to number `n`, and the host is asked to hold it (a failed call is swallowed: the text stays owed). */
async function record(w: World, n: number, push = true): Promise<void> {
  await changeDescription(w.sink, () => ({ body: text(n) }));
  if (push) await pushDescription(w.sink).catch(() => undefined);
}
const settleAndLook = async (w: World, minutes = 6): Promise<void> => { w.clock += minutes * MIN; await pushDescription(w.sink); };

describe("a text sent whose call failed is still Rovara's own, however many texts are recorded after it", () => {
  it("is found again when every read of the host fails meanwhile (the host took the write, the call failed)", async () => {
    const w = await world(text(0));
    await record(w, 50);
    w.takes = true;
    await record(w, 51);
    w.takes = false;
    w.unreadable = true;
    for (let n = 1; n <= 30; n += 1) { w.clock += MIN; await record(w, n); }
    w.unreadable = false;
    expect(proven(w.host)).toBe("51 of 99");
    await settleAndLook(w);
    expect(proven(w.host)).toBe("30 of 99");
    expect((await w.record()).body).toBe(text(30));
  });

  it("covers each of several sends whose outcome is unknown, the host holding the first", async () => {
    const w = await world(text(0));
    await record(w, 50);
    w.takes = true;
    await record(w, 51);
    w.takes = false;
    w.refuses = true;
    await record(w, 52);
    await record(w, 53);
    expect(proven(w.host)).toBe("51 of 99");
    expect((await w.record()).textSent).toEqual([digest(text(51)), digest(text(52)), digest(text(53))]);
    w.unreadable = true;
    for (let n = 1; n <= 30; n += 1) { w.clock += MIN; await record(w, n); }
    w.unreadable = false;
    w.refuses = false;
    await settleAndLook(w);
    expect(proven(w.host)).toBe("30 of 99");
  });

  it("keeps only the newest few sends, so the record cannot grow without end", async () => {
    const w = await world(text(0));
    w.refuses = true;
    for (let n = 1; n <= 40; n += 1) { w.clock += MIN; await record(w, n); }
    const sent = (await w.record()).textSent ?? [];
    expect(sent).toHaveLength(8);
    expect(sent.at(-1)).toBe(digest(text(40)));
    expect(sent[0]).toBe(digest(text(33)));
  });

  it("is dropped from the sends once the call answered, and when the host is seen settled", async () => {
    const w = await world(text(0));
    w.takes = true;
    await record(w, 1);
    w.takes = false;
    expect((await w.record()).textSent).toEqual([digest(text(1))]);
    await record(w, 2);
    expect((await w.record()).textSent).toEqual([digest(text(1))]);
    expect((await w.record()).textHeld).toBe(digest(text(2)));
    await settleAndLook(w);
    const settled = await w.record();
    expect(settled.textOwedAt).toBeUndefined();
    expect(settled.textSent).toBeUndefined();
  });

  it("never takes a person's text for Rovara's", async () => {
    const w = await world(text(0));
    w.takes = true;
    await record(w, 1);
    w.takes = false;
    w.refuses = true;
    for (let n = 2; n <= 30; n += 1) await record(w, n);
    w.refuses = false;
    w.host = `${text(77)}\n\nA person's words.`;
    w.clock += 6 * MIN;
    expect(await pushDescription(w.sink)).toBe("edited");
    expect(w.host).toBe(`${text(77)}\n\nA person's words.`);
  });
});

describe("what the host held before a write, and what it holds after one", () => {
  it("is known before the write: an owed record that never kept it learns it when the write begins", async () => {
    const earlier = text(1);
    const w = await world(text(2), { textOwedAt: "2026-12-27T20:00:00.000Z", textsWritten: [digest(earlier), digest(text(2))] });
    w.host = earlier;
    w.refuses = true;
    await pushDescription(w.sink).catch(() => undefined);
    expect((await w.record()).textHeld).toBe(digest(earlier));
    for (let n = 10; n <= 30; n += 1) await record(w, n, false);
    w.refuses = false;
    w.clock += 6 * MIN;
    await pushDescription(w.sink);
    expect(proven(w.host)).toBe("30 of 99");
  });

  it("is only the text sent once the call answered: the one before is not Rovara's any more", async () => {
    const w = await world(text(1));
    await record(w, 2);
    expect(w.host).toBe(text(2));
    expect((await w.record()).textHeld).toBe(digest(text(2)));
    for (let n = 10; n <= 30; n += 1) await record(w, n, false);
    w.host = text(1);
    w.clock += 6 * MIN;
    expect(await pushDescription(w.sink)).toBe("edited");
    expect(w.host).toBe(text(1));
  });
});

describe("the wait after a write, and after a refused one", () => {
  it("holds a text owed for the five minutes in which an older write may still land", async () => {
    const w = await world(text(1));
    expect(await syncNoCiLine(w.sink, true)).toBe("written");
    const written = w.host;
    expect(written).toContain(LINE);
    w.clock += 2 * MIN;
    const looked = w.reads;
    expect(await syncNoCiLine(w.sink, true)).toBe("waiting");
    expect(w.reads).toBe(looked);
    w.clock += 2 * MIN;
    w.host = text(1);
    expect(await syncNoCiLine(w.sink, true)).toBe("waiting");
    w.clock += 2 * MIN;
    expect(await syncNoCiLine(w.sink, true)).toBe("written");
    expect(w.host).toBe(written);
  });

  it("asks again a minute after a refused write, not after the five minutes", async () => {
    const w = await world(text(1));
    w.refuses = true;
    expect(await syncNoCiLine(w.sink, true)).toBe("failed");
    w.refuses = false;
    w.clock += 30_000;
    const writes = w.writes;
    expect(await syncNoCiLine(w.sink, true)).toBe("waiting");
    expect(w.writes).toBe(writes);
    w.clock += 31_000;
    expect(await syncNoCiLine(w.sink, true)).toBe("written");
    expect(w.host).toContain(LINE);
  });
});
