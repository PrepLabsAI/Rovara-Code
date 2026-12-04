import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  E2EApplicationAccountDefinitionSchema, E2EApplicationPlanIntentSchema, E2EApplicationSelectionRecordSchema, WORKFLOW_APPLICATION_ACCOUNTS_CHANGED_PREFIX,
  canonicalJson, createE2ESyntheticAccountDefinition, deriveE2EApplicationRuntimeAccountRef, deriveE2ESyntheticRuntimeAccountRef, e2eApplicationAccountDefinitionDigest,
  e2eSyntheticAccountContractDigest, resolveE2ELatestAccountRef, workflowApplicationRetryOffered, WorkflowSnapshotSchema,
} from "@agentx/contracts";
import {
  E2EAccountRegistryError, e2eAccountDefinitionKey, e2eAccountLatestKey, latestAccountRef, parseAccountEntry, pickAccountEntry, planSyntheticAccountWrites,
  type E2EAccountRegistryEntry,
} from "../../packages/broker/src/e2e/application-account-registry.js";
import { evaluateApplicationPlanApproval } from "../../packages/broker/src/e2e/application-plan-approval.js";
import { taskPageStage } from "../../packages/broker/src/aws/developer-tasks.js";
import { createSingleAnswerPlanBroker } from "../support/developer-task-broker.js";
import { call } from "../support/slack-broker.js";
import { disposeRealCandidates } from "../support/e2e-application-candidate.js";
import { NOW, binding, planFixture, snapshotOf, webApiRow } from "../support/e2e-application-plan-fixtures.js";
import { ORDERS_APPLICATION_ID, contractOf, ordersManifestWith, registryFor, sha256Hex, withOwnerB, withViewerRole } from "../support/e2e-account-registry-fixtures.js";
import { TEST_ORG, testProjectPk } from "../support/orgs.js";

// Task 3.1 (owner decision D5): synthetic account definitions are written automatically when a setup is approved, versioned per (application, profile), and expire
// after 90 days. The recipe-derived stand-in of M1.2 (Ruling AT) is read only for M1.2 records; a new APPROVE never accepts it.

afterEach(disposeRealCandidates);

const T0 = Date.parse("2026-10-20T00:00:00.000Z");
const DAY = 86_400_000;
const four = contractOf(ordersManifestWith(withOwnerB));
const fourWritten = () => planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior: [], now: T0 });
const entriesOf = (writes: ReturnType<typeof fourWritten>): E2EAccountRegistryEntry[] => writes.map((write) => ({ definition: write.definition, latest: write.latest }));

describe("a synthetic account definition", () => {
  it("carries the values the registry writes, and the binding check accepts it for the approved contract", () => {
    const definition = createE2ESyntheticAccountDefinition({ contract: four, applicationId: ORDERS_APPLICATION_ID, profileId: "orders-viewer", revision: 1, now: T0 });
    expect(definition).toEqual({
      schemaVersion: "e2e-application-account-definition/v1", applicationId: ORDERS_APPLICATION_ID, profileId: "orders-viewer", revision: 1,
      contractDigest: e2eSyntheticAccountContractDigest(four, "orders-viewer"), authProfileId: "orders-auth/v1", seedProfileId: "orders-seed/v1",
      subjectIdDigest: createHash("sha256").update(`rovara-synthetic-subject/v1\0${ORDERS_APPLICATION_ID}\0orders-viewer`).digest("hex"),
      tenantIdDigest: sha256Hex(canonicalJson("tenant-a")), roleRef: "viewer", credentialHandleId: null, connectionRef: null, expiresAt: "2027-01-18T00:00:00.000Z",
    });
    expect(E2EApplicationAccountDefinitionSchema.parse(definition)).toEqual(definition);
    const ref = resolveE2ELatestAccountRef({ contract: four, definition, latest: { revision: 1, definitionDigest: e2eApplicationAccountDefinitionDigest(definition) }, now: T0 });
    expect(ref).toEqual(deriveE2EApplicationRuntimeAccountRef(definition));
  });

  it("gives a profile in another tenant another tenant digest and another subject digest", () => {
    const owner = createE2ESyntheticAccountDefinition({ contract: four, applicationId: ORDERS_APPLICATION_ID, profileId: "orders-owner", revision: 1, now: T0 });
    const ownerB = createE2ESyntheticAccountDefinition({ contract: four, applicationId: ORDERS_APPLICATION_ID, profileId: "orders-owner-b", revision: 1, now: T0 });
    expect(owner.tenantIdDigest).not.toBe(ownerB.tenantIdDigest);
    expect(ownerB.tenantIdDigest).toBe(sha256Hex(canonicalJson("tenant-b")));
    expect(owner.subjectIdDigest).not.toBe(ownerB.subjectIdDigest);
  });

  it("refuses to define an account the approved contract does not declare as synthetic", () => {
    expect(() => createE2ESyntheticAccountDefinition({ contract: four, applicationId: ORDERS_APPLICATION_ID, profileId: "nobody", revision: 1, now: T0 })).toThrow();
  });

  it("is refused when its tenant digest is not the contract's, even when the latest pointer carries the tampered digest (registry tampering)", () => {
    const honest = createE2ESyntheticAccountDefinition({ contract: four, applicationId: ORDERS_APPLICATION_ID, profileId: "orders-owner-b", revision: 1, now: T0 });
    const tampered = { ...honest, tenantIdDigest: sha256Hex(canonicalJson("tenant-a")) };
    const latest = { revision: 1, definitionDigest: e2eApplicationAccountDefinitionDigest(tampered) };
    expect(() => resolveE2ELatestAccountRef({ contract: four, definition: tampered, latest, now: T0 })).toThrow(/does not match the current source contract/);
    expect(() => latestAccountRef({ contract: four, entries: [{ definition: tampered, latest }], applicationId: ORDERS_APPLICATION_ID, profileId: "orders-owner-b", now: T0 }))
      .toThrow(/accounts-changed-reapprove/);
  });

  it("is refused when its role is not the contract's, when it is expired, and when the latest pointer is not its own digest", () => {
    const owner = createE2ESyntheticAccountDefinition({ contract: four, applicationId: ORDERS_APPLICATION_ID, profileId: "orders-owner", revision: 1, now: T0 });
    const latestOf = (definition: typeof owner) => ({ revision: definition.revision, definitionDigest: e2eApplicationAccountDefinitionDigest(definition) });
    const escalated = { ...owner, roleRef: "admin" };
    expect(() => resolveE2ELatestAccountRef({ contract: four, definition: escalated, latest: latestOf(escalated), now: T0 })).toThrow();
    expect(() => resolveE2ELatestAccountRef({ contract: four, definition: owner, latest: latestOf(owner), now: T0 + 90 * DAY })).toThrow();
    expect(() => resolveE2ELatestAccountRef({ contract: four, definition: owner, latest: latestOf(owner), now: T0 + 90 * DAY - 1 })).not.toThrow();
    expect(() => resolveE2ELatestAccountRef({ contract: four, definition: owner, latest: { revision: 2, definitionDigest: latestOf(owner).definitionDigest }, now: T0 })).toThrow(/latest/);
    expect(() => resolveE2ELatestAccountRef({ contract: four, definition: owner, latest: { revision: 1, definitionDigest: "0".repeat(64) }, now: T0 })).toThrow(/latest/);
  });

  it("binds its contract digest to its own profile and the launch recipe, so another profile's change leaves it as it was", () => {
    const viewerRoleChanged = contractOf(ordersManifestWith((e2e) => { withOwnerB(e2e); withViewerRole("auditor")(e2e); }));
    expect(e2eSyntheticAccountContractDigest(viewerRoleChanged, "orders-owner")).toBe(e2eSyntheticAccountContractDigest(four, "orders-owner"));
    expect(e2eSyntheticAccountContractDigest(viewerRoleChanged, "orders-viewer")).not.toBe(e2eSyntheticAccountContractDigest(four, "orders-viewer"));
    const relaunched = contractOf(ordersManifestWith((e2e) => { withOwnerB(e2e); (e2e.recipe as unknown as { launch: { start: { args: string[] } } }).launch.start.args = ["other.mjs"]; }));
    expect(e2eSyntheticAccountContractDigest(relaunched, "orders-owner")).not.toBe(e2eSyntheticAccountContractDigest(four, "orders-owner"));
  });
});

describe("what a registration writes", () => {
  it("writes revision 1 of each of the four synthetic profiles of the fixture contract", () => {
    const writes = fourWritten();
    expect(writes.map((write) => write.definition.profileId).sort()).toEqual(["orders-owner", "orders-owner-b", "orders-viewer", "synthetic"]);
    for (const write of writes) {
      expect(write.definition.revision).toBe(1);
      expect(write.previousRevision).toBeNull();
      expect(write.latest).toEqual({ revision: 1, definitionDigest: e2eApplicationAccountDefinitionDigest(write.definition) });
    }
  });

  it("writes nothing when the same contract is approved again, even on a later day", () => {
    expect(planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior: entriesOf(fourWritten()), now: T0 + 30 * DAY })).toEqual([]);
  });

  it("writes revision 2 for orders-viewer only when its roleRef changes", () => {
    const changed = contractOf(ordersManifestWith((e2e) => { withOwnerB(e2e); withViewerRole("auditor")(e2e); }));
    const writes = planSyntheticAccountWrites({ contract: changed, applicationId: ORDERS_APPLICATION_ID, prior: entriesOf(fourWritten()), now: T0 + DAY });
    expect(writes.map((write) => [write.definition.profileId, write.definition.revision, write.previousRevision])).toEqual([["orders-viewer", 2, 1]]);
    expect(writes[0]!.definition.roleRef).toBe("auditor");
    expect(writes[0]!.latest.revision).toBe(2);
  });

  it("writes a new revision of a profile whose definition has expired, with a fresh expiry, and of no other", () => {
    const writes = planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior: entriesOf(fourWritten()), now: T0 + 91 * DAY });
    expect(writes).toHaveLength(4);
    for (const write of writes) {
      expect(write.definition.revision).toBe(2);
      expect(write.definition.expiresAt).toBe(new Date(T0 + 181 * DAY).toISOString());
    }
    const oneExpired = entriesOf(fourWritten()).map((entry) => (entry.definition.profileId === "orders-owner"
      ? { ...entry, definition: { ...entry.definition, expiresAt: new Date(T0 - 1).toISOString() } } : entry));
    // The expired definition no longer matches its latest pointer, so it is written again; the others are left alone.
    const rewritten = planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior: oneExpired, now: T0 });
    expect(rewritten.map((write) => write.definition.profileId)).toEqual(["orders-owner"]);
  });

  it("writes nothing for an external-test profile: its definition needs a credential handle and a connection that this registry never invents", () => {
    const withExternal = contractOf(ordersManifestWith((e2e) => {
      e2e.accountProfiles.push({ profileId: "partner-a", scope: "external-test", authProfileId: "partner-auth/v1", seedProfileId: "orders-seed/v1", tenantRef: "partner",
        roleRef: "viewer", identityProbeId: "partner-identity/v1" });
      e2e.recipe.accountProfileIds.push("partner-a");
    }));
    const writes = planSyntheticAccountWrites({ contract: withExternal, applicationId: ORDERS_APPLICATION_ID, prior: [], now: T0 });
    expect(writes.map((write) => write.definition.profileId).sort()).toEqual(["orders-owner", "orders-viewer", "synthetic"]);
  });

  it("renews a definition with fourteen days or fewer left, and leaves one with more alone (day 75, day 89, day 91)", () => {
    const written = entriesOf(fourWritten());
    const plan = (days: number) => planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior: written, now: T0 + days * DAY });
    expect(plan(75)).toEqual([]);
    expect(plan(76).map((write) => write.definition.revision)).toEqual([2, 2, 2, 2]);
    expect(plan(89)).toHaveLength(4);
    expect(plan(89)[0]!.definition.expiresAt).toBe(new Date(T0 + 179 * DAY).toISOString());
    expect(plan(91)).toHaveLength(4);
  });

  it("refuses a change from a setup approved earlier than the one that wrote the account, and still renews the same definition from it", () => {
    const newer = (profile: string) => planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior: [], now: T0, setup: { approvedAt: "2026-10-02T00:00:00.000Z" } })
      .find((write) => write.definition.profileId === profile)!;
    const prior = ["orders-viewer", "orders-owner"].map((profile) => ({ definition: newer(profile).definition, latest: newer(profile).latest, setupApprovedAt: "2026-10-02T00:00:00.000Z" }));
    const changed = contractOf(ordersManifestWith((e2e) => { withOwnerB(e2e); withViewerRole("auditor")(e2e); }));
    expect(() => planSyntheticAccountWrites({ contract: changed, applicationId: ORDERS_APPLICATION_ID, prior, now: T0, setup: { approvedAt: "2026-10-01T00:00:00.000Z" } }))
      .toThrow(/newer approved setup.*orders-viewer.*roll the account back/s);
    // The same definition from the older setup is a renewal, not a rollback; and a newer setup writes.
    const renewed = planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior, now: T0 + 80 * DAY, setup: { approvedAt: "2026-10-01T00:00:00.000Z" } })
      .filter((write) => write.previousRevision !== null);
    expect(renewed.map((write) => write.definition.profileId).sort()).toEqual(["orders-owner", "orders-viewer"]);
    expect(renewed.every((write) => write.definition.revision === 2 && write.setupApprovedAt === "2026-10-02T00:00:00.000Z")).toBe(true);
    expect(planSyntheticAccountWrites({ contract: changed, applicationId: ORDERS_APPLICATION_ID, prior, now: T0, setup: { approvedAt: "2026-10-03T00:00:00.000Z" } })
      .filter((write) => write.previousRevision !== null && write.touch !== true).map((write) => [write.definition.profileId, write.definition.revision])).toEqual([["orders-viewer", 2]]);
  });

  it("writes over an account whose rows cannot be read, at the revision after the highest there is", () => {
    const repaired = planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior: [], now: T0,
      repairs: [{ applicationId: ORDERS_APPLICATION_ID, profileId: "orders-viewer", nextRevision: 4 }] });
    const viewer = repaired.find((write) => write.definition.profileId === "orders-viewer")!;
    expect(viewer).toMatchObject({ repair: true, previousRevision: null, definition: { revision: 4 } });
    expect(repaired.filter((write) => write.definition.profileId !== "orders-viewer").every((write) => write.definition.revision === 1)).toBe(true);
  });

  it("raises the setup approval an account records when a newer setup registers it unchanged, and backfills one that records none", () => {
    const written = fourWritten().map((write) => ({ definition: write.definition, latest: write.latest, setupApprovedAt: "2026-10-01T00:00:00.000Z" }));
    const plan = (prior: readonly E2EAccountRegistryEntry[], approvedAt: string) => planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior, now: T0, setup: { approvedAt } });
    // The same setup again, or an older one: nothing to record.
    expect(plan(written, "2026-10-01T00:00:00.000Z")).toEqual([]);
    expect(plan(written, "2026-09-01T00:00:00.000Z")).toEqual([]);
    // A newer setup with the same definitions: the pointer is raised, no new definition.
    const raised = plan(written, "2026-10-03T00:00:00.000Z");
    expect(raised).toHaveLength(4);
    expect(raised.every((write) => write.touch === true && write.previousRevision === 1 && write.definition.revision === 1 && write.setupApprovedAt === "2026-10-03T00:00:00.000Z")).toBe(true);
    // A pointer that records no setup approval is the oldest: any setup backfills it.
    const unrecorded = written.map((entry) => ({ definition: entry.definition, latest: entry.latest }));
    expect(plan(unrecorded, "2026-09-01T00:00:00.000Z").every((write) => write.touch === true && write.setupApprovedAt === "2026-09-01T00:00:00.000Z")).toBe(true);
  });

  it("refuses to repair an unreadable account from a setup approved earlier than the one its pointer still names", () => {
    const repair = { applicationId: ORDERS_APPLICATION_ID, profileId: "orders-viewer", nextRevision: 3, setupApprovedAt: "2026-10-02T00:00:00.000Z" };
    expect(() => planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior: [], now: T0, setup: { approvedAt: "2026-10-01T00:00:00.000Z" }, repairs: [repair] }))
      .toThrow(/newer approved setup.*orders-viewer.*roll the account back/s);
    const repaired = planSyntheticAccountWrites({ contract: four, applicationId: ORDERS_APPLICATION_ID, prior: [], now: T0, setup: { approvedAt: "2026-10-03T00:00:00.000Z" }, repairs: [repair] });
    expect(repaired.find((write) => write.repair === true)?.setupApprovedAt).toBe("2026-10-03T00:00:00.000Z");
  });

  it("names an unreadable row specifically and parses the others", () => {
    const [good] = entriesOf(fourWritten());
    const goodRows = { latest: { ...e2eAccountLatestKey(TEST_ORG, "payments", ORDERS_APPLICATION_ID, good!.definition.profileId), entityType: "E2E_ACCOUNT_LATEST", ...good!.latest },
      definition: { ...e2eAccountDefinitionKey(TEST_ORG, "payments", ORDERS_APPLICATION_ID, good!.definition.profileId, 1), entityType: "E2E_ACCOUNT", ...good!.definition } };
    expect(parseAccountEntry(TEST_ORG, "payments", ORDERS_APPLICATION_ID, good!.definition.profileId, goodRows.latest, goodRows.definition).definition).toEqual(good!.definition);
    expect(() => parseAccountEntry(TEST_ORG, "payments", ORDERS_APPLICATION_ID, good!.definition.profileId, { ...goodRows.latest, revision: "garbage" }, goodRows.definition))
      .toThrow(new RegExp(`account profile ${good!.definition.profileId} of application .* cannot be read; an administrator must register the project's setup again`));
    expect(() => parseAccountEntry(TEST_ORG, "payments", ORDERS_APPLICATION_ID, good!.definition.profileId, goodRows.latest, undefined)).toThrow(/cannot be read/);
  });

  it("keeps an older line of definitions for a contract the latest was not registered for", () => {
    const changed = contractOf(ordersManifestWith((e2e) => { withOwnerB(e2e); withViewerRole("auditor")(e2e); }));
    const first = entriesOf(fourWritten()).find((entry) => entry.definition.profileId === "orders-viewer")!;
    const second = planSyntheticAccountWrites({ contract: changed, applicationId: ORDERS_APPLICATION_ID, prior: [first], now: T0 + DAY }).find((write) => write.definition.profileId === "orders-viewer")!;
    const entry = { definition: second.definition, latest: second.latest, earlier: [first.definition] };
    const args = { entries: [entry], applicationId: ORDERS_APPLICATION_ID, profileId: "orders-viewer", now: T0 + DAY };
    expect(latestAccountRef({ ...args, contract: changed }).revision).toBe(2);
    expect(latestAccountRef({ ...args, contract: four }).revision).toBe(1);
    expect(() => latestAccountRef({ ...args, contract: four, now: T0 + 90 * DAY })).toThrow(/accounts-changed-reapprove.*newer setup.*start the task again/s);
    expect(() => latestAccountRef({ ...args, entries: [{ ...entry, earlier: [] }], contract: four })).toThrow(/newer setup/);
  });

  it("keys a definition and its latest pointer in the project's partition, as the plan lays them out", () => {
    expect(e2eAccountDefinitionKey(TEST_ORG, "payments", "orders-app", "orders-viewer", 3)).toEqual({ pk: testProjectPk("payments"), sk: "E2E_ACCOUNT#orders-app#orders-viewer#REV#3" });
    expect(e2eAccountLatestKey(TEST_ORG, "payments", "orders-app", "orders-viewer")).toEqual({ pk: testProjectPk("payments"), sk: "E2E_ACCOUNT_LATEST#orders-app#orders-viewer" });
    expect(() => e2eAccountLatestKey(TEST_ORG, "payments", "orders#app", "orders-viewer")).toThrow();
  });
});

describe("one application with two accounts (an owner and a viewer)", () => {
  const entries = entriesOf(fourWritten());

  it("looks each account up by its application and profile, and finds the one that was asked for", () => {
    const owner = pickAccountEntry(entries, ORDERS_APPLICATION_ID, "orders-owner");
    const viewer = pickAccountEntry(entries, ORDERS_APPLICATION_ID, "orders-viewer");
    expect(owner.definition.profileId).toBe("orders-owner");
    expect(viewer.definition.profileId).toBe("orders-viewer");
    expect(owner.definition.roleRef).toBe("owner");
    expect(viewer.definition.roleRef).toBe("viewer");
    const ownerRef = latestAccountRef({ contract: four, entries, applicationId: ORDERS_APPLICATION_ID, profileId: "orders-owner", now: T0 });
    const viewerRef = latestAccountRef({ contract: four, entries, applicationId: ORDERS_APPLICATION_ID, profileId: "orders-viewer", now: T0 });
    expect(ownerRef.profileId).toBe("orders-owner");
    expect(viewerRef.profileId).toBe("orders-viewer");
    expect(ownerRef.definitionDigest).not.toBe(viewerRef.definitionDigest);
  });

  it("refuses an account with no definition and an account with more than one, by name, and never falls back to the application's first", () => {
    expect(() => pickAccountEntry(entries.filter((entry) => entry.definition.profileId !== "orders-viewer"), ORDERS_APPLICATION_ID, "orders-viewer"))
      .toThrow(new E2EAccountRegistryError("account-not-registered", `no account definition is registered for account profile orders-viewer of application ${ORDERS_APPLICATION_ID}`));
    const duplicated = [...entries, { ...entries.find((entry) => entry.definition.profileId === "orders-viewer")! }];
    expect(() => pickAccountEntry(duplicated, ORDERS_APPLICATION_ID, "orders-viewer"))
      .toThrow(`more than one account definition is registered for account profile orders-viewer of application ${ORDERS_APPLICATION_ID}`);
    expect(() => pickAccountEntry(entries, "another-application", "orders-viewer")).toThrow(E2EAccountRegistryError);
  });
});

// ---- plan approval, dispatch and verification against the registry (the pure derivation both use) ----

describe("approving a plan against the account registry", () => {
  const evaluate = (options: { registry?: E2EAccountRegistryEntry[]; accountRef?: { revision?: number; definitionDigest?: string }; mode?: "approve" | "reapprove" | "current";
    pinned?: ReturnType<typeof deriveE2ESyntheticRuntimeAccountRef>[]; now?: number; mutateIntent?: (intent: ReturnType<typeof planFixture>["intent"]) => unknown } = {}) => {
    const fx = planFixture(options.accountRef === undefined ? {} : { accountRef: options.accountRef });
    const intent = options.mutateIntent === undefined ? fx.intent : E2EApplicationPlanIntentSchema.parse(options.mutateIntent(fx.intent));
    return { fx, result: evaluateApplicationPlanApproval({ intent, taskId: "11111111-1111-4111-8111-111111111111", artifact: { id: "feature-plan", sha256: "1".repeat(64) },
      snapshot: fx.snapshot, setupProposal: fx.setup.proposal, setupApproval: fx.setup.setupApproval, policy: fx.policy, registeredRuntimes: [webApiRow("web")],
      runtimeCatalogId: "catalog", runtimeBinding: binding, now: options.now ?? NOW,
      accounts: { entries: options.registry ?? fx.registry, mode: options.mode ?? "approve", pinned: options.pinned ?? [] } }) };
  };
  const reasonOf = (result: ReturnType<typeof evaluate>["result"]) => (result.ok ? "approved" : result.reason);
  const bump = (entries: E2EAccountRegistryEntry[]): E2EAccountRegistryEntry[] => entries.map((entry) => {
    const definition = { ...entry.definition, revision: entry.definition.revision + 1 };
    return { definition, latest: { revision: definition.revision, definitionDigest: e2eApplicationAccountDefinitionDigest(definition) } };
  });

  it("approves the latest registered ref and pins it in the selection", () => {
    const { fx, result } = evaluate();
    expect(result.ok, reasonOf(result)).toBe(true);
    if (!result.ok) return;
    expect(result.accountRefs).toEqual([fx.accountRef]);
    expect(E2EApplicationSelectionRecordSchema.parse(result.selection).accountRefs).toEqual([fx.accountRef]);
  });

  it("refuses a stale revision with accounts-changed-reapprove", () => {
    const { fx, result } = evaluate({ registry: bump(planFixture({}).registry) });
    expect(fx.accountRef.revision).toBe(1);
    expect(result).toMatchObject({ ok: false, scope: "accounts" });
    expect(reasonOf(result)).toContain("accounts-changed-reapprove");
  });

  it("refuses the M1.2 stand-in ref: a new approval never accepts it", () => {
    const fx = planFixture({});
    const standIn = deriveE2ESyntheticRuntimeAccountRef({ applicationId: fx.application.applicationId, accountProfileId: fx.target.accountProfileId, recipeDigest: fx.application.recipe!.recipeDigest });
    const { result } = evaluate({ accountRef: { revision: standIn.revision, definitionDigest: standIn.definitionDigest } });
    expect(result).toMatchObject({ ok: false, scope: "accounts" });
    expect(reasonOf(result)).toContain("accounts-changed-reapprove");
  });

  it("refuses an expired definition", () => {
    const { result } = evaluate({ now: NOW + 91 * DAY });
    expect(result).toMatchObject({ ok: false, scope: "accounts" });
    expect(reasonOf(result)).toMatch(/accounts-changed-reapprove.*expired/);
  });

  it("refuses a definition whose tenant digest is not the contract's, although its digest is the latest", () => {
    const fx = planFixture({});
    const registry = fx.registry.map((entry) => {
      const definition = { ...entry.definition, tenantIdDigest: "f".repeat(64) };
      return { definition, latest: { revision: definition.revision, definitionDigest: e2eApplicationAccountDefinitionDigest(definition) } };
    });
    const tampered = deriveE2EApplicationRuntimeAccountRef(registry[0]!.definition);
    const { result } = evaluate({ registry, accountRef: { definitionDigest: tampered.definitionDigest } });
    expect(result).toMatchObject({ ok: false, scope: "accounts" });
    expect(reasonOf(result)).toContain("accounts-changed-reapprove");
  });

  it("refuses an account that has no definition, saying which account", () => {
    const { fx, result } = evaluate({ registry: [] });
    expect(result).toMatchObject({ ok: false, scope: "accounts" });
    expect(reasonOf(result)).toContain(`account profile ${fx.target.accountProfileId} of application ${fx.application.applicationId}`);
  });

  it("verifies a stored plan that leaves out the keys the schema defaults, by comparing the parsed refs", () => {
    const fx = planFixture({});
    // The planner's plan does not carry the optional members; the account ref is compared as the schema reads it, not as the stored JSON spells it.
    const { portableOperationRefs: _a, mockFixtureRefs: _b, unavailableTargetRefs: _c, ...stored } = fx.intent;
    void _a; void _b; void _c;
    const { result } = evaluate({ mutateIntent: () => stored });
    expect(result.ok, reasonOf(result)).toBe(true);
    const current = evaluate({ mutateIntent: () => stored, mode: "current", pinned: [fx.accountRef] }).result;
    expect(current.ok, reasonOf(current)).toBe(true);
  });

  describe("after approval (re-approval, dispatch and verification)", () => {
    it("dispatch accepts the pinned ref while the registry still holds it", () => {
      const fx = planFixture({});
      const { result } = evaluate({ mode: "current", pinned: [fx.accountRef] });
      expect(result.ok, reasonOf(result)).toBe(true);
    });

    it("dispatch refuses a changed ref with accounts-changed-reapprove, and the refusal says which account", () => {
      const fx = planFixture({});
      const { result } = evaluate({ mode: "current", pinned: [fx.accountRef], registry: bump(fx.registry) });
      expect(result).toMatchObject({ ok: false, scope: "accounts" });
      expect(reasonOf(result)).toMatch(/accounts-changed-reapprove/);
      expect(reasonOf(result)).toContain(fx.target.accountProfileId);
    });

    it("dispatch refuses a definition whose tenant digest is not the contract's, even when it is the latest and the pinned one (registry tampering)", () => {
      const fx = planFixture({});
      const registry = fx.registry.map((entry) => {
        const definition = { ...entry.definition, tenantIdDigest: "f".repeat(64) };
        return { definition, latest: { revision: definition.revision, definitionDigest: e2eApplicationAccountDefinitionDigest(definition) } };
      });
      const tampered = deriveE2EApplicationRuntimeAccountRef(registry[0]!.definition);
      const { result } = evaluate({ mode: "current", pinned: [tampered], registry, accountRef: { definitionDigest: tampered.definitionDigest } });
      expect(result).toMatchObject({ ok: false, scope: "accounts" });
      expect(reasonOf(result)).toContain("accounts-changed-reapprove");
    });

    it("dispatch never reads the stand-in for an account the record pinned nothing for, once it pinned any other (an M1.3 record)", () => {
      const fx = planFixture({});
      const standIn = deriveE2ESyntheticRuntimeAccountRef({ applicationId: fx.application.applicationId, accountProfileId: fx.target.accountProfileId, recipeDigest: fx.application.recipe!.recipeDigest });
      const elsewhere = { applicationId: fx.application.applicationId, profileId: "orders-viewer", revision: 1, definitionDigest: "4".repeat(64) };
      const { result } = evaluate({ mode: "current", pinned: [elsewhere], registry: [], accountRef: standIn });
      expect(result).toMatchObject({ ok: false, scope: "accounts" });
      expect(reasonOf(result)).toContain("no pinned account reference");
    });

    it("dispatch refuses when the pinned ref's definition is gone from the registry", () => {
      const fx = planFixture({});
      const { result } = evaluate({ mode: "current", pinned: [fx.accountRef], registry: [] });
      expect(result).toMatchObject({ ok: false, scope: "accounts" });
    });

    it("re-approval pins the latest ref although the stored plan still carries the one it was approved with", () => {
      const fx = planFixture({});
      const registry = bump(fx.registry);
      const { result } = evaluate({ mode: "reapprove", pinned: [fx.accountRef], registry });
      expect(result.ok, reasonOf(result)).toBe(true);
      if (!result.ok) return;
      expect(result.accountRefs).toEqual([deriveE2EApplicationRuntimeAccountRef(registry[0]!.definition)]);
      expect(result.accountRefs[0]!.revision).toBe(2);
    });

    it("reads an M1.2 record as it is: the recipe-derived ref is accepted at dispatch while the registry holds nothing for the account", () => {
      const fx = planFixture({});
      const standIn = deriveE2ESyntheticRuntimeAccountRef({ applicationId: fx.application.applicationId, accountProfileId: fx.target.accountProfileId, recipeDigest: fx.application.recipe!.recipeDigest });
      const { result } = evaluate({ mode: "current", pinned: [], registry: [], accountRef: standIn });
      expect(result.ok, reasonOf(result)).toBe(true);
      // A ref that is neither the registry's nor the stand-in is not an M1.2 record.
      expect(evaluate({ mode: "current", pinned: [], registry: [], accountRef: { definitionDigest: "9".repeat(64) } }).result).toMatchObject({ ok: false });
      // And once the registry holds the account, the old record has to be approved again.
      const registered = evaluate({ mode: "current", pinned: [], accountRef: standIn }).result;
      expect(registered).toMatchObject({ ok: false, scope: "accounts" });
    });
  });
});

describe("the retry offered when the test accounts changed", () => {
  const blocked = (blockReason: string) => WorkflowSnapshotSchema.parse({ schemaVersion: 1, definitionId: "agentx-task-to-pr", definitionVersion: "1.0.0", taskId: "11111111-1111-4111-8111-111111111111",
    ownerId: "a".repeat(64), path: "QUICK", revision: 6, stage: "VERIFY", state: "BLOCKED", createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(),
    artifacts: [], decisions: [], blockReason, e2e: { contractDigest: "a".repeat(64), policyDigest: "b".repeat(64), bundleDigest: "c".repeat(64), executionPlanDigest: "d".repeat(64),
      required: true, currentGroupRunIds: [], resultRefs: [], applicationSelection: undefined } });

  it("tells the owner in Slack and on the page to approve the checks again", () => {
    const workflow = blocked(`${WORKFLOW_APPLICATION_ACCOUNTS_CHANGED_PREFIX}the account for orders-viewer changed`);
    const slack = taskPageStage(workflow, false, true);
    expect(slack.nextStep).toMatch(/^The test accounts changed; approve the checks again/);
    expect(slack.nextStep).not.toMatch(/send it back/i);
    expect(WORKFLOW_APPLICATION_ACCOUNTS_CHANGED_PREFIX).toMatch(/^The test accounts changed; approve the checks again/);
  });

  it("is offered like a requalified runtime: one retry approves the plan again", () => {
    const base = { stage: "VERIFY", state: "BLOCKED", blockReason: `${WORKFLOW_APPLICATION_ACCOUNTS_CHANGED_PREFIX}x`, e2e: { required: true, applicationSelection: {} } };
    expect(workflowApplicationRetryOffered(base)).toBe(true);
    expect(workflowApplicationRetryOffered({ ...base, blockReason: "something else" })).toBe(false);
  });
});

// ---- through the broker ----

// #1650: every project belongs to a company, and a company's registration refuses a setup approval sent with it (its setup goes through the project's setup flow,
// tests/contract/company-project-names.test.ts). #1673: the install administrator's registration route that wrote these accounts is gone (no admin route serves
// it), and writes none.
describe("the broker's project registration and the accounts (Task 3.1, owner decision D5)", () => {
  const admin = { subject: "admin-subject", admin: true };
  type Proposal = { ref: string; sha: string; policy: unknown };
  async function brokerWith(initial: ReturnType<typeof snapshotOf>) {
    const harness = await createSingleAnswerPlanBroker({ brokerExtra: { projectSetupSource: { capture: async () => initial }, e2eFeatureRuntimeCatalogId: "catalog", projectSetupRuntimeCatalogId: "setup-catalog" } });
    const projectRows = () => harness.db.find((row) => row.entityType === "PROJECT" && (row.definition as { name?: string } | undefined)?.name === "payments");
    const propose = async (): Promise<Proposal> => {
      const response = await call(harness.handler, { method: "POST", path: "/v1/admin/projects/setup-proposals", user: admin, body: { repositoryUrl: "https://github.com/example/demo.git", ref: "main" } });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return { ref: String(response.body.proposalRef), sha: String(response.body.proposalSha256), policy: response.body.policy };
    };
    const approve = async (proposal: Proposal) => {
      const response = await call(harness.handler, { method: "POST", path: "/v1/admin/projects/setup-approvals", user: admin,
        body: { projectName: "payments", proposalRef: proposal.ref, proposalSha256: proposal.sha, decision: "approve" } });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    };
    const register = (proposal: Proposal) => {
      const latest = projectRows()[0]!;
      const definition = latest.definition as Record<string, unknown> & { revision: number };
      return call(harness.handler, { method: "POST", path: "/v1/admin/projects", user: admin,
        body: { definition: { ...definition, revision: definition.revision + 1, e2e: proposal.policy }, runtimeBinding: latest.runtimeBinding,
          setupApproval: { proposalRef: proposal.ref, proposalSha256: proposal.sha, decision: "approve" } } });
    };
    const rows = () => harness.db.find((row) => String(row.sk).startsWith("E2E_ACCOUNT")).map((row) => String(row.sk)).sort();
    return { harness, propose, approve, register, rows, projectRows };
  }
  const fourSnapshot = () => snapshotOf({ "package.json": ordersManifestWith(withOwnerB) });

  it("changes nothing when a setup is approved but not registered", async () => {
    const broker = await brokerWith(fourSnapshot());
    await broker.approve(await broker.propose());
    expect(broker.rows()).toEqual([]);
  });

  it("writes no definition for a declined setup", async () => {
    const broker = await brokerWith(fourSnapshot());
    const proposal = await broker.propose();
    const declined = await call(broker.harness.handler, { method: "POST", path: "/v1/admin/projects/setup-approvals", user: admin,
      body: { projectName: "payments", proposalRef: proposal.ref, proposalSha256: proposal.sha, decision: "decline" } });
    expect(declined.status).toBe(200);
    expect(broker.rows()).toEqual([]);
  });

  it("has no install administrator's registration of an approved setup, and writes no account and no project revision", async () => {
    const broker = await brokerWith(fourSnapshot());
    const proposal = await broker.propose();
    await broker.approve(proposal);
    const revisions = broker.projectRows().length;
    const refused = await broker.register(proposal);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error).toMatchObject({ code: "FORBIDDEN", message: "Rovara developer workflows run in the project's Slack channel; this endpoint serves administration only" });
    expect(broker.rows()).toEqual([]);
    expect(broker.projectRows()).toHaveLength(revisions);
  });
});



describe("the registry rows", () => {
  it("are what the fixtures build for a source: one revision-1 definition per synthetic profile", () => {
    const entries = registryFor(snapshotOf({ "package.json": ordersManifestWith(withOwnerB) }), T0);
    expect(entries.map((entry) => entry.definition.profileId).sort()).toEqual(["orders-owner", "orders-owner-b", "orders-viewer", "synthetic"]);
    expect(entries.every((entry) => entry.definition.revision === 1)).toBe(true);
  });
});
