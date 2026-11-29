// Port lane P6 (item L2, owner decision 60), rebuilt for the event log (EVENTS-3): Code's audit sink. The record COMMITS WITH THE CHANGE (an event staged into the caller's own transaction), the event the log keeps is what the
// write site said, and the `audit-sink` plug-in loads it over the registry's storage.
import { describe, expect, it } from "vitest";
import { AUDIT_DETAILS_MAX_BYTES, AuditLogError, DocumentStoreError, OUTBOX_PENDING_INDEX, PLUGIN_POINT_CARDINALITY, isAllowedModuleSpecifier, when, type AuditEvent, type AuditSink } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry, loadAdapters, parsePluginConfig, registerCodeDefaults, type ModuleImporter } from "../../packages/broker/src/ports/index.js";
import * as pluginModule from "../../packages/broker/src/plugins/audit-sink/document/module.js";
import { DocumentAuditSink } from "../../packages/broker/src/plugins/audit-sink/document/sink.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { pendingEvents } from "../support/staged-events.js";

const COMPANY = "org_testaaaaaaaaaaaaaaaa";
const event = (n: number, extra: Partial<AuditEvent> = {}): AuditEvent => ({
  eventId: `evt-${String(n)}`, companyId: COMPANY, at: `2026-11-10T00:00:0${String(n)}.000Z`, actor: { type: "person", id: "local-owner" }, action: "task.closed",
  subject: { type: "task", id: `task-${String(n)}` }, details: { reason: "test", n }, ...extra,
});
const make = () => {
  const store = new MemoryDocumentStore({ indexes: [OUTBOX_PENDING_INDEX] });
  return { store, sink: new DocumentAuditSink({ store: () => store, log: () => undefined }) };
};

describe("DocumentAuditSink: the record commits with the change", () => {
  it("a transaction that fails for a store fault leaves no event, so the retry makes the only one", async () => {
    const { store, sink } = make();
    store.injectFault(new DocumentStoreError("unavailable", "down"));
    await expect(store.transact([...sink.stage(event(1))])).rejects.toThrow();
    expect(await pendingEvents(store, COMPANY)).toEqual([]);
    expect((await store.transact([...sink.stage(event(1))])).applied).toBe(true);
    expect((await pendingEvents(store, COMPANY)).map((one) => one.id)).toEqual(["evt-1"]);
  });

  it("a change that loses its race leaves no event beside it", async () => {
    const { store, sink } = make();
    await store.put({ item: { pk: "X", sk: "X", v: 1 } });
    expect((await store.transact([{ kind: "put", item: { pk: "X", sk: "X", v: 2 }, condition: when.absent() }, ...sink.stage(event(1))])).applied).toBe(false);
    expect(await pendingEvents(store, COMPANY)).toEqual([]);
  });

  it("record writes the event on its own, accepts the same facts again (even at a later moment), and rejects an event id used for other facts", async () => {
    const { store, sink } = make();
    await sink.record(event(1));
    await sink.record(event(1));
    await sink.record(event(1, { at: "2026-11-11T00:00:00.000Z" }));
    await expect(sink.record(event(1, { action: "task.started" }))).rejects.toBeInstanceOf(AuditLogError);
    await expect(sink.record(event(1, { details: { n: 99 } }))).rejects.toBeInstanceOf(AuditLogError);
    expect((await pendingEvents(store, COMPANY)).map((one) => one.id)).toEqual(["evt-1"]);
  });

  it("refuses a bad event before anything is written", async () => {
    const { store, sink } = make();
    const bad: AuditEvent[] = [
      event(1, { eventId: "" }), event(1, { companyId: "" }), event(1, { companyId: "has space" }), event(1, { at: "yesterday" }), event(1, { action: "Task Closed" as never }),
      event(1, { actor: { type: "robot" as never, id: "x" } }), event(1, { actor: { type: "agent", id: "" } }), event(1, { details: { big: "x".repeat(AUDIT_DETAILS_MAX_BYTES) } }),
      event(1, { eventId: "lone\ud800surrogate" }),
    ];
    for (const one of bad) {
      await expect(sink.record(one)).rejects.toBeInstanceOf(AuditLogError);
      expect(() => sink.stage(one)).toThrow(AuditLogError);
    }
    expect(await pendingEvents(store, COMPANY)).toEqual([]);
  });

  it("an action outside Code's list is refused when the event is staged (a cast defeating the type must not slip through)", () => {
    const { sink } = make();
    expect(() => sink.stage(event(1, { action: "lessons.added" as never }))).toThrow(AuditLogError);
  });
});

describe("what the event log keeps of an event", () => {
  const stored = async (extra: Partial<AuditEvent>) => {
    const { store, sink } = make();
    await sink.record(event(1, extra));
    return (await pendingEvents(store, COMPANY))[0]!;
  };

  it("keeps who, what, on what, in which project, through which caller, and the plain facts (their values only as after-values)", async () => {
    const one = await stored({ actor: { type: "agent", id: "agent-7" }, subject: { type: "project", id: "billing" }, details: { via: "client:web-app", tier: 2, soleOwner: false, runId: "run-1", taskId: "t-9", noteText: "ok" } });
    expect(one).toMatchObject({
      v: 2, id: "evt-1", company: COMPANY, time: "2026-11-10T00:00:01.000Z", action: "task.closed", outcome: { result: "success" }, actor: { type: "agent", id: "agent-7" },
      targets: [{ type: "project", id: "billing" }], scope: { project: "billing", task: "t-9" }, runId: "run-1", client: { kind: "api", via: "client:web-app" },
    });
    expect(one.changes).toEqual([{ key: "note_text", after: "ok" }, { key: "sole_owner", after: false }, { key: "tier", after: 2 }]);
  });

  it("calls a refusal denied, with the reason code it gave, or `unspecified` when it gave none or a sentence", async () => {
    expect((await stored({ action: "lesson.refused", details: { reason: "not_allowed" } })).outcome).toEqual({ result: "denied", reason: "not_allowed" });
    expect((await stored({ action: "task.start_refused", details: {} })).outcome).toEqual({ result: "denied", reason: "unspecified" });
    expect((await stored({ action: "lesson.refused", details: { reason: "idle-slack" } })).outcome).toEqual({ result: "denied", reason: "unspecified" });
  });

  it("joins a list of plain values into one text, and says which facts it could not carry (names only)", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const store = new MemoryDocumentStore({ indexes: [OUTBOX_PENDING_INDEX] });
    const sink = new DocumentAuditSink({ store: () => store, log: (line) => logs.push(line) });
    await sink.record(event(1, { details: { reasons: ["a", "b", 3] as never, nested: { x: 1 }, amount: 1.5 } }));
    const one = (await pendingEvents(store, COMPANY))[0]!;
    expect(one.changes).toEqual([{ key: "reasons", after: "a, b, 3" }]);
    expect(logs).toEqual([{ companyId: COMPANY, event: "audit.detail_dropped", action: "task.closed", keys: ["amount", "nested"] }]);
    expect(JSON.stringify(logs)).not.toContain("1.5");
  });

  it("keeps at most twenty facts, in key order, and says what it cut; an id the log cannot hold is hashed", async () => {
    const details = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`fact${String(index).padStart(2, "0")}`, index]));
    const one = await stored({ details, eventId: "has#odd/chars" });
    expect(one.changes).toHaveLength(20);
    expect(one.changes![0]).toEqual({ key: "fact00", after: 0 });
    expect(one.id).toMatch(/^x_[0-9a-f]{40}$/u);
  });
});

describe("the audit-sink plug-in and Code's defaults", () => {
  const importer: ModuleImporter = async (specifier) => {
    if (specifier !== "@agentx/broker/plugins/audit-sink-document") throw new Error("no such module");
    return pluginModule;
  };

  it("loads from a config entry over the registry's storage and replaces the default sink that writes nothing", async () => {
    expect(isAllowedModuleSpecifier("@agentx/broker/plugins/audit-sink-document")).toBe(true);
    expect(PLUGIN_POINT_CARDINALITY["audit-sink"]).toBe("one");
    const store = new MemoryDocumentStore({ indexes: [OUTBOX_PENDING_INDEX] });
    const registry = createAdapterRegistry();
    registry.register("storage", "memory", store);
    registerCodeDefaults(registry, { owner: testOwnerPrincipal(), priceTable: { currency: "USD", models: {} } });
    expect(registry.names("audit-sink")).toEqual(["none"]);
    await loadAdapters(parsePluginConfig({ version: 1, companyId: COMPANY, plugins: [{ point: "audit-sink", name: "document", module: "@agentx/broker/plugins/audit-sink-document" }] }), { registry, importModule: importer });
    expect(registry.names("audit-sink")).toEqual(["document"]);
    const sink: AuditSink = registry.require("audit-sink");
    await sink.record(event(1));
    expect((await pendingEvents(store, COMPANY)).map((one) => one.id)).toEqual(["evt-1"]);
  });
});

