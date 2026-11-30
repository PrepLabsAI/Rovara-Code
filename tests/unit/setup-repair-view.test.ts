// L4-U5: the "Setup needs repair" card as the web reads it, and what the admins' notice reads at delivery. A checked fix waiting for approval turns the one action into "Approve new setup"; a person who may not act gets
// the same words and no action. `readSetupApply` is replaced here (building a real checked candidate needs the whole setup flow, which its own tests cover); the card's own rows are real.
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";

import { readSetupBrokenNotice, setupRepairViewOf } from "../../packages/broker/src/core/setup-agent/repair-view.js";
import { recheckRowKey, repairNoticeKey } from "../../packages/broker/src/core/setup-agent/recheck-rows.js";
import { projectMetaKey } from "@agentx/contracts";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const OTHER = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const KEY = "a".repeat(48);
const STEP = "setup: npm ci - setup step 0 (npm ci) failed: exit 1";
const check = { workspaceId: "ws-1", revision: 1, startedAt: "2026-11-17T09:00:00.000Z", startedBy: "system" };

async function world(options: { revision?: number; org?: OrgId } = {}) {
  const store = new MemoryDocumentStore();
  const orgId = options.org ?? COMPANY;
  await store.put({ item: { ...projectMetaKey(orgId, "payments"), entityType: "PROJECT_META", setupCheck: check } });
  await store.put({ item: { ...recheckRowKey(orgId, "payments", KEY), entityType: "SETUP_RECHECK", orgId, project: "payments", key: KEY, setupRevision: 1, commits: {}, classes: ["lockfile", "compose"], state: "broken", attempt: 2, check, startedAt: check.startedAt, failedStep: STEP } });
  await store.put({ item: { ...repairNoticeKey(orgId, "payments"), entityType: "SETUP_REPAIR_NOTICE", orgId, project: "payments", key: KEY, failedStep: STEP, classes: ["lockfile", "compose"], at: "2026-11-17T09:05:00.000Z" } });
  const flow = { store, companyId: COMPANY, projects: { latest: async () => ({ definition: { revision: options.revision ?? 1 } }) } };
  return { store, deps: { flow: flow as never, store, companyId: COMPANY, now: () => 0 } };
}

// SETUP-AGENT-REMOVAL: a checked fix no longer waits for approval (the setup candidate flow is gone), so the card always offers "Fix setup" and the notice always says no fix is ready.
describe("the card the web reads", () => {
  it("offers 'Fix setup' to a person who manages the project, whatever else is stored (no fix can wait any more)", async () => {
    const w = await world();
    expect(await setupRepairViewOf(w.deps, "payments", { canManage: true })).toMatchObject({ fixReady: false, actions: [{ id: "fix_setup" }] });
  });

  it("gives a person who may not act the same words and no action", async () => {
    const w = await world();
    const reader = await setupRepairViewOf(w.deps, "payments", { canManage: false });
    const manager = await setupRepairViewOf(w.deps, "payments", { canManage: true });
    expect(reader).toMatchObject({ fixReady: false, actions: [] });
    expect({ ...reader, actions: undefined }).toEqual({ ...manager, actions: undefined });
  });

  it("is no card once a newer setup was approved, and never another company's", async () => {
    expect(await setupRepairViewOf((await world({ revision: 2 })).deps, "payments", { canManage: true })).toBeUndefined();
    const theirs = await world({ org: OTHER });
    expect(await setupRepairViewOf(theirs.deps, "payments", { canManage: true })).toBeUndefined();
  });
});

describe("what the admins' notice reads at delivery", () => {
  it("answers the re-check's key and the failing step; nothing once the setup is not broken", async () => {
    const w = await world();
    expect(await readSetupBrokenNotice(w.deps, "payments")).toEqual({ key: KEY, failedStep: STEP, fixReady: false });
    expect(await readSetupBrokenNotice((await world({ revision: 2 })).deps, "payments")).toBeUndefined();
    expect(await readSetupBrokenNotice((await world({ org: OTHER })).deps, "payments")).toBeUndefined();
  });
});
