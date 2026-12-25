// OP-CUT 1225 (F1): the asker's first write of `gave_up` answers loses its answer ops in a test's world (the rest of the write lands). Shared by the tests that stand for "the asker's own end is lost to the table".
import { TEST_REVIEW_GAVE_UP } from "../../packages/broker/src/core/build-step/test-review-run.js";

type Ops = Array<{ path?: unknown; value?: unknown }>;
/**
 * The asker's first write of `gave_up` answers loses its answer ops (the rest of the write lands): as one `update` and, since the asker's final write is one transaction that also checks its claim (OP-REASK M1), inside that
 * transaction too. `lost()` says whether the write was lost.
 */
export function loseTheEnd(w: { store: unknown }): { lost: () => boolean } {
  const store = w.store as { update: (input: { key: { sk: string }; ops: Ops }) => Promise<unknown>; transact: (items: Array<{ kind: string; key: { sk: string }; ops?: Ops }>) => Promise<unknown> };
  const real = store.update.bind(store), realTransact = store.transact.bind(store);
  let blind = true;
  const isEnd = (key: { sk: string }, ops: Ops): boolean => {
    const answers = ops.filter((op) => Array.isArray(op.path) && op.path[0] === "reviews");
    return blind && key.sk.startsWith("TEST_REVIEWS#") && answers.length > 0 && answers.every((op) => (op.value as { failure?: string }).failure === TEST_REVIEW_GAVE_UP);
  };
  const blinded = (ops: Ops): Ops => ops.filter((op) => !(Array.isArray(op.path) && ["reviews", "attempts", "askedTexts"].includes(op.path[0] as string)));
  store.update = async (input) => {
    if (!isEnd(input.key, input.ops)) return real(input);
    blind = false;
    return real({ ...input, ops: blinded(input.ops) });
  };
  store.transact = async (items) => {
    const at = items.findIndex((item) => item.kind === "update" && isEnd(item.key, item.ops ?? []));
    if (at < 0) return realTransact(items);
    blind = false;
    return realTransact(items.map((item, index) => (index === at ? { ...item, ops: blinded(item.ops ?? []) } : item)));
  };
  return { lost: () => !blind };
}
