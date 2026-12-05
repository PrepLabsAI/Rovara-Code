// #1886 (Opus review): a comment stored before kinds were stored (no `kind`) is never trusted as a review. It is read from its author's access now: the owner or a People member who may comment, not
// erased; anyone else's is a note. A kind the schema does not know never parses.
import { describe, expect, it } from "vitest";
import { TaskCommentSchema, commentIsOpenForRovara, commentKindOf, type TaskComment } from "@agentx/contracts";
import { commentKindsOf, legacyReviewers } from "../../packages/broker/src/developer/comment-kind.js";
import { personErasedKey } from "../../packages/broker/src/core/people/erase.js";

const TASK = "11111111-1111-4111-8111-111111111111";
const COMPANY = "org_corehost00000000000a";
const CREATOR = "c".repeat(64), MEMBER = "e".repeat(64), VIEWER = "f".repeat(64), ERASED = "1".repeat(64), DENIED = "2".repeat(64);

function comment(developerId: string, extra: Partial<TaskComment> = {}): TaskComment {
  return TaskCommentSchema.parse({ schemaVersion: 1, taskId: TASK, commentId: `aaaaaaaa-aaaa-4aaa-8aaa-${developerId.slice(0, 12)}`, document: "plan", version: 1, target: { kind: "document" },
    author: { kind: "person", developerId, name: "Person", owner: false }, text: "Words", createdAt: "2026-12-01T00:00:00.000Z", rev: 1, ...extra });
}
const entry = (developerId: string, role: string) => ({ developerId, name: "Person", method: "oidc", role });
function rows(people?: unknown, erased: readonly string[] = []) {
  const map = new Map<string, Record<string, unknown>>();
  if (people !== undefined) map.set(`DEVTASK#${TASK}|PEOPLE`, { pk: `DEVTASK#${TASK}`, sk: "PEOPLE", schemaVersion: 1, revision: 1, orphaned: false, people });
  for (const id of erased) { const key = personErasedKey(COMPANY, id); map.set(`${key.pk}|${key.sk}`, { ...key }); }
  const reads: string[] = [];
  return { reads, read: async (key: { pk: string; sk: string }) => { reads.push(key.sk); return map.get(`${key.pk}|${key.sk}`); } };
}
const task = { taskId: TASK, developerId: CREATOR, companyId: COMPANY };
const all = [CREATOR, MEMBER, VIEWER, ERASED, DENIED].map((id) => comment(id));

describe("a kindless comment's kind", () => {
  it("no People list: only the creator's is a review", async () => {
    const kindOf = await commentKindsOf(rows().read, task, all);
    expect(all.map(kindOf)).toEqual(["review", "note", "note", "note", "note"]);
  });

  it("a People list: owner and commenter entries are reviews; a viewer, a denied entry, an erased person and a creator the list leaves off are notes", async () => {
    const store = rows([entry(MEMBER, "owner"), entry(VIEWER, "viewer"), entry(ERASED, "commenter"), entry(DENIED, "denied")], [ERASED]);
    const kindOf = await commentKindsOf(store.read, task, all);
    expect(all.map(kindOf)).toEqual(["note", "review", "note", "note", "note"]);
  });

  it("a People list that does not read names nobody", async () => {
    const kindOf = await commentKindsOf(rows("not a list").read, task, all);
    expect(all.map(kindOf)).toEqual(["note", "note", "note", "note", "note"]);
  });

  it("a stored kind stands, and nothing is read when every comment has one", async () => {
    const store = rows();
    const stored = [comment(VIEWER, { kind: "review" }), comment(CREATOR, { kind: "note" })];
    const mayReview = await legacyReviewers(store.read, task, stored);
    expect(stored.map((c) => commentKindOf(c, mayReview))).toEqual(["review", "note"]);
    expect(store.reads).toEqual([]);
  });

  it("an unknown kind never parses, so it is never read as a review; a resolved or deleted review is not open for Rovara", () => {
    const base = { ...comment(CREATOR) } as Record<string, unknown>;
    expect(TaskCommentSchema.safeParse({ ...base, kind: "approve" }).success).toBe(false);
    expect(TaskCommentSchema.safeParse({ ...base, kind: "REVIEW" }).success).toBe(false);
    const yes = () => true;
    expect(commentIsOpenForRovara(comment(CREATOR), yes)).toBe(true);
    expect(commentIsOpenForRovara(comment(CREATOR), () => false)).toBe(false);
    expect(commentIsOpenForRovara(comment(CREATOR, { resolution: { by: CREATOR, at: "2026-12-01T00:00:00.000Z" } }), yes)).toBe(false);
    expect(commentIsOpenForRovara(comment(CREATOR, { kind: "note" }), yes)).toBe(false);
  });
});
