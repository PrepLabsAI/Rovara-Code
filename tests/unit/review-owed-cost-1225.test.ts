// OP-HOLD 1225: what the hold costs. Counted per read of a task's proof (`readProofOfTask`, the Tasks list's and the task page's reader; `requirementProofOf`, the card's count): the store reads by the key's shape and the proof tables built
// (`buildProofTable`), for a task whose reviews are all settled (the steady state, every task most of its life), one whose review is owed (the window), one merged, and one with no kept row. The numbers are pinned; the same test on the base
// tree (1610f2ea1) gave the BEFORE numbers written in BEFORE. `tests/unit/task-list-read-counts-1225.test.ts` (the Tasks list page, 138/421 reads) is the page-level pin and is not edited.
import { describe, expect, it, vi } from "vitest";
import type * as ProofTableModule from "../../packages/broker/src/core/proof/proof-table.js";
import { requirementProofOf, readProofOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { descriptionInputsOf } from "../../packages/broker/src/core/build-step/changed-files.js";
import { lookAtVerifiedRow } from "../../packages/broker/src/core/build-step/verified-files.js";
import { answersFine, CODE, kindsOf, keyOf, P, world, type Reply, type Shape, type World } from "../support/review-owed-world-1225.js";
import { TierReviewCapError } from "../../packages/broker/src/core/build-step/tier-review-calls.js";

const built = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../packages/broker/src/core/proof/proof-table.js", async (original) => {
  const module = await original<typeof ProofTableModule>();
  return { ...module, buildProofTable: ((...args: Parameters<typeof module.buildProofTable>) => { built.count += 1; return module.buildProofTable(...args); }) as typeof module.buildProofTable };
});

const TWO: Shape = { checks: 2, tree: "flat", tag: "detail", page: false };
const ids = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;
const shapeOf = (key: unknown): string => JSON.stringify(key).replace(ids, "#").replace(/[0-9a-f]{64}/gu, "H").replace(/"(?:ws|task)-[^"]*"/gu, '"W"').replace(/proposed-\d|claim:[0-9.]+/gu, "K").slice(0, 90);

/** Counts what a function reads from the world's store (get, getMany, query) by key shape, and the tables it builds. */
async function measure(w: World, run: () => Promise<unknown>): Promise<{ reads: number; tables: number; byShape: Record<string, number> }> {
  const store = w.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const byShape: Record<string, number> = {};
  const originals: Array<[string, (...args: unknown[]) => Promise<unknown>]> = [];
  for (const name of ["get", "getMany", "query", "queryIndex"]) {
    const original = store[name]!;
    originals.push([name, original]);
    store[name] = function (this: unknown, ...args: unknown[]) {
      const request = args[0] as { key?: unknown; keys?: unknown[]; partitionKey?: unknown } | undefined;
      const shape = `${name} ${shapeOf(request?.keys !== undefined ? request.keys[0] : (request?.key ?? request))}`;
      byShape[shape] = (byShape[shape] ?? 0) + (name === "getMany" ? (request?.keys?.length ?? 1) : 1);
      return original.apply(w.store, args);
    };
  }
  built.count = 0;
  try { await run(); } finally { for (const [name, original] of originals) store[name] = original; }
  return { reads: Object.values(byShape).reduce((a, b) => a + b, 0), tables: built.count, byShape };
}
const proofRead = (w: World) => measure(w, async () => { await readProofOfTask(w.deps, w.task as never, w.task.workflow); });
const countRead = (w: World) => measure(w, async () => { await requirementProofOf(w.deps, w.task as never, w.task.workflow); });

const owedReply: Reply = (ids2, n, kind) => { if (kind) return kindsOf(ids2, "detail"); if (n === 2 || n === 3) throw new TierReviewCapError(); return JSON.stringify({ answers: ids2.map((id) => ({ id, ...(id === "1.2" ? P("detail", false) : P("behaviour")) })) }); };

/** [store reads, tables built] per read of a proof and per read of the card's count. BEFORE: measured on the base tree (1610f2ea1) by this same test file. NOW: this tree. The reads are the same everywhere (the kept row and the verified row were already read, and the
 *  hold reuses both: the verified row is read ONCE where it was read once, and handed on); the one more table is built only while a review is owed (the asker's own table over the owed reading), never for a settled, merged or closed task. */
const BEFORE = { settled: { proof: [4, 1], count: [4, 1] }, owed: { proof: [4, 1], count: [4, 1] }, merged: { proof: [4, 1], count: [4, 1] }, firstReview: { proof: [4, 1], count: [4, 1] } };
const NOW = { settled: { proof: [4, 1], count: [4, 1] }, owed: { proof: [4, 2], count: [4, 2] }, merged: { proof: [4, 1], count: [4, 1] }, firstReview: { proof: [4, 2], count: [4, 2] } };
const SHOW = process.env["SHOW_COSTS"] === "1";

async function worlds() {
  const settled = await world(answersFine, { shape: TWO }); await settled.pass();
  const owed = await world(owedReply, { shape: TWO }); await owed.minute();
  const merged = await world(answersFine, { shape: TWO, prState: "MERGED" }); await merged.keep(keyOf("1.2", "proposed-2"), "1.2", { ran: false, failure: "cap" }, 1);
  const firstReview = await world(answersFine, { shape: TWO });
  return { settled, owed, merged, firstReview };
}

describe("what the hold costs per read of a proof", () => {
  it("reads and tables per read: settled, in the window, merged, first review not yet asked", async () => {
    const w = await worlds();
    const now: Record<string, { proof: number[]; count: number[] }> = {};
    for (const [name, world2] of Object.entries(w)) {
      await proofRead(world2); // warm: a read writes nothing, so a second read is the same as the first
      const proof = await proofRead(world2);
      const count = await countRead(world2);
      now[name] = { proof: [proof.reads, proof.tables], count: [count.reads, count.tables] };
      if (SHOW) console.log(name, JSON.stringify(proof.byShape));
    }
    expect(now).toEqual(NOW);
    // The base tree's numbers are the settled ones (the hold changed no read): the difference is one table per read while a review is owed.
    for (const name of Object.keys(now)) expect(now[name]!.proof[0], name).toBe(BEFORE[name as keyof typeof BEFORE].proof[0]);
    expect(now["settled"]).toEqual(BEFORE.settled);
    expect(now["merged"]).toEqual(BEFORE.merged);
  });

  // Kills: a read count that grows with what is owed: one more requirement owed is no more reads and no more tables.
  it("the cost does not grow with the number of requirements owed", async () => {
    const small = await world(owedReply, { shape: TWO });
    await small.minute();
    const big = await world(owedReply, { shape: { ...TWO, tree: "nested" } });
    await big.minute();
    expect(await proofRead(big)).toMatchObject({ reads: (await proofRead(small)).reads, tables: (await proofRead(small)).tables });
  });
});

// Review finding 4: a verified row read and found MISSING was passed on as "not read" and read again. A read that found nothing is now a look of its own (`VerifiedLook`), handed to every reader. Store reads per read, on this tree,
// equal the base tree's (1610f2ea1, measured by this same test file there): a task's proof 4 and the card's count 4, the description 8 (the look handed on, as every caller in the code does), before the files are verified, after, and
// with a review owed or not. The tables built are the only difference (one more while a review is owed).
describe("the verified row is read once, whether it is found or missing", () => {
  const BASE_READS = { proof: 4, count: 4, description: 8 };
  // The callers in the code hold the look already (the merge job's verify read the row to know what to do; `lookOfRow(kept)`, `justVerified`): the description's own reads are counted, handed that look.
  const descriptionRead = async (w: World) => {
    const look = await lookAtVerifiedRow(w.deps, w.task.workspaceId, CODE.digest);
    return measure(w, async () => { await descriptionInputsOf(w.deps, w.task as never, w.task.workflow, CODE.digest, look); });
  };
  it.each([
    ["before the files are verified (no verified row)", async () => world(answersFine, { shape: { checks: 1, tree: "flat", tag: "detail", page: false, detailTested: false }, noVerifiedRow: true })],
    ["after the verify, the kind review owed", async () => world(answersFine, { shape: { checks: 1, tree: "flat", tag: "detail", page: false, detailTested: false } })],
    ["after the verify, every review settled", async () => { const w = await world(answersFine, { shape: TWO }); await w.pass(); return w; }],
    ["after the verify, the first test review owed", async () => world(answersFine, { shape: TWO })],
  ] as const)("%s: the same reads as the base tree", async (_label, make) => {
    const w = await make();
    expect((await proofRead(w)).reads).toBe(BASE_READS.proof);
    expect((await countRead(w)).reads).toBe(BASE_READS.count);
    expect((await descriptionRead(w)).reads).toBe(BASE_READS.description);
  });
});
