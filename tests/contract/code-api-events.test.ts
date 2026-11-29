// The formats of the event log's two kinds of entry, in the Code API package (no store, no writer yet). The audit event (AuditEventV2) and the usage event (UsageEventV1) each have a strict
// schema (what a writer may send) and a tolerant reader (what a client keeps of whatever a newer Code wrote). The formats are not frozen until the package is published.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as codeApi from "@preplabsai/rovara-code-api";
import {
  AUDIT_ACTOR_TYPES, AUDIT_CLIENT_KINDS, AUDIT_OUTCOME_RESULTS, AuditEventReaderSchema, AuditEventV2Schema, CODE_AUDIT_ACTIONS, USAGE_KINDS, USAGE_PURPOSES,
  UsageEventReaderSchema, UsageEventV1Schema, isCodeAuditAction, readAuditEvent, readAuditEvents, readUsageEvent, readUsageEvents,
} from "@preplabsai/rovara-code-api";

const fixture = (name: string): Record<string, unknown>[] => JSON.parse(readFileSync(new URL(`../fixtures/code-api-events/${name}`, import.meta.url), "utf8")) as Record<string, unknown>[];
const auditGolden = fixture("audit-event-v2.golden.json");
const usageGolden = fixture("usage-event-v1.golden.json");
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const audit = (index = 0): Record<string, unknown> => clone(auditGolden[index]!);
const usage = (index = 0): Record<string, unknown> => clone(usageGolden[index]!);
const withMember = (base: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> => ({ ...base, [key]: value });
const without = (base: Record<string, unknown>, key: string): Record<string, unknown> => { const copy = { ...base }; delete copy[key]; return copy; };
const HEX = "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae";

describe("AuditEventV2: the strict schema", () => {
  it("accepts every golden event and round-trips it unchanged", () => {
    expect(auditGolden.length).toBeGreaterThanOrEqual(5);
    for (const event of auditGolden) {
      const parsed = AuditEventV2Schema.parse(event);
      expect(parsed).toEqual(event);
      expect(AuditEventV2Schema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(event);
    }
  });

  it("rejects an event that lacks a required member", () => {
    for (const key of ["v", "id", "company", "time", "action", "outcome", "actor"]) expect(AuditEventV2Schema.safeParse(without(audit(), key)).success, key).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "actor", { type: "person" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "actor", { id: "p" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "outcome", {})).success).toBe(false);
  });

  it("rejects a member it does not define: no storage key, no sequence or hash (the collector adds those), no stray name", () => {
    for (const key of ["entityType", "pk", "sk", "seq", "hash", "prevHash", "companyId", "eventId", "at", "subject", "details", "extra"]) expect(AuditEventV2Schema.safeParse(withMember(audit(), key, "x")).success, key).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "actor", { type: "person", id: "p", entityType: "PERSON" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "targets", [{ type: "task", id: "t", entityType: "TASK" }])).success).toBe(false);
  });

  it("holds the time to canonical UTC milliseconds and the ids to a safe alphabet", () => {
    for (const time of ["2026-11-29T10:15:30Z", "2026-11-29 10:15:30.123", "2026-11-29T10:15:30.123+01:00", "yesterday", "2026-13-40T00:00:00.000Z", ""]) expect(AuditEventV2Schema.safeParse(withMember(audit(), "time", time)).success, time).toBe(false);
    for (const id of ["", "has space", "slash/slash", "x".repeat(201)]) expect(AuditEventV2Schema.safeParse(withMember(audit(), "id", id)).success, id).toBe(false);
    for (const company of ["", "has space", "a/b", "x".repeat(65)]) expect(AuditEventV2Schema.safeParse(withMember(audit(), "company", company)).success, company).toBe(false);
  });

  it("takes an action only from Code's own list, written as dotted lower-case words", () => {
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "action", "task.teleported")).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "action", "Task.Started")).success).toBe(false);
    for (const action of CODE_AUDIT_ACTIONS) expect(AuditEventV2Schema.safeParse(withMember(audit(), "action", action)).success, action).toBe(true);
  });

  it("takes an outcome of success, failure or denied; a failure or a denial names a reason code, a success names none", () => {
    expect([...AUDIT_OUTCOME_RESULTS]).toEqual(["success", "failure", "denied"]);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "outcome", { result: "failure" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "outcome", { result: "denied" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "outcome", { result: "success", reason: "fine" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "outcome", { result: "denied", reason: "Spend Stop reached." })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "outcome", { result: "maybe" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "outcome", { result: "denied", reason: "spend_stop_reached" })).success).toBe(true);
  });

  it("takes the actor types and client kinds of the design, and no others", () => {
    expect([...AUDIT_ACTOR_TYPES]).toEqual(["person", "agent", "api_key", "system", "staff"]);
    expect([...AUDIT_CLIENT_KINDS]).toEqual(["web", "cli", "api", "slack"]);
    for (const type of AUDIT_ACTOR_TYPES) expect(AuditEventV2Schema.safeParse(withMember(audit(), "actor", { type, id: "x" })).success, type).toBe(true);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "actor", { type: "robot", id: "x" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "client", { kind: "fax" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "onBehalfOf", { type: "robot", id: "x" })).success).toBe(false);
  });

  it("limits the lists and the scope", () => {
    const target = { type: "task", id: "t" };
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "targets", Array.from({ length: 8 }, () => target))).success).toBe(true);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "targets", Array.from({ length: 9 }, () => target))).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "approvedBy", Array.from({ length: 9 }, () => ({ type: "person", id: "p" })))).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "scope", { project: "p", task: "t", team: "x" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(withMember(audit(), "targets", [{ type: "Task", id: "t" }])).success).toBe(false);
  });
});

describe("AuditEventV2: a sensitive change carries a fingerprint only", () => {
  const change = (value: Record<string, unknown>) => withMember(audit(), "changes", [value]);
  it("accepts a plain change with before and after, with or without a fingerprint", () => {
    expect(AuditEventV2Schema.safeParse(change({ key: "setup.limits.minutes", before: "a", after: "b" })).success).toBe(true);
    expect(AuditEventV2Schema.safeParse(change({ key: "setup.limits.minutes", before: null, after: false, fingerprint: HEX })).success).toBe(true);
  });
  it("accepts a sensitive change with a fingerprint and nothing readable", () => {
    expect(AuditEventV2Schema.safeParse(change({ key: "script_token.value", sensitive: true, fingerprint: HEX })).success).toBe(true);
  });
  it("rejects a sensitive change that names a before or an after value, or has no fingerprint", () => {
    expect(AuditEventV2Schema.safeParse(change({ key: "k", sensitive: true, fingerprint: HEX, before: "old" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(change({ key: "k", sensitive: true, fingerprint: HEX, after: "new" })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(change({ key: "k", sensitive: true })).success).toBe(false);
  });
  it("accepts a fingerprint only as 64 lower-case hex characters", () => {
    for (const fingerprint of ["abc", HEX.toUpperCase(), `${HEX}0`, "", "z".repeat(64)]) expect(AuditEventV2Schema.safeParse(change({ key: "k", sensitive: true, fingerprint })).success, fingerprint).toBe(false);
  });
  it("keeps a readable value short and plain (text, number, true/false or null)", () => {
    expect(AuditEventV2Schema.safeParse(change({ key: "k", after: "x".repeat(501) })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(change({ key: "k", after: { nested: 1 } })).success).toBe(false);
    expect(AuditEventV2Schema.safeParse(change({ key: "K Upper" })).success).toBe(false);
  });
  it("keeps every value a whole number (a fraction is written in a unit the key names), and one entry may change at most 20 settings", () => {
    expect(AuditEventV2Schema.safeParse(change({ key: "k_usd_micros", before: 1_500_000, after: 2_000_000 })).success).toBe(true);
    expect(AuditEventV2Schema.safeParse(change({ key: "k", after: 0.5 })).success).toBe(false);
    const many = (count: number) => withMember(audit(), "changes", Array.from({ length: count }, (_, index) => ({ key: `setting_${String(index)}`, after: index })));
    expect(AuditEventV2Schema.safeParse(many(20)).success).toBe(true);
    expect(AuditEventV2Schema.safeParse(many(21)).success).toBe(false);
  });
});

describe("AuditEventV2: the tolerant reader", () => {
  it("reads every golden event as the strict schema does", () => {
    for (const event of auditGolden) expect(readAuditEvent(event)).toMatchObject(event);
  });

  it("keeps an action it does not know as a string, and a result, actor type or client kind a newer Code adds", () => {
    const future = { ...audit(), action: "task.teleported", outcome: { result: "deferred", reason: "later" }, actor: { type: "robot", id: "r1" }, client: { kind: "fax" } };
    expect(AuditEventV2Schema.safeParse(future).success).toBe(false);
    expect(AuditEventReaderSchema.parse(future)).toMatchObject({ action: "task.teleported", outcome: { result: "deferred", reason: "later" }, actor: { type: "robot", id: "r1" }, client: { kind: "fax" } });
    expect(isCodeAuditAction("task.teleported")).toBe(false);
    expect(isCodeAuditAction("task.started")).toBe(true);
  });

  it("ignores a member it does not know, so a newer writer's addition is no failure", () => {
    const read = readAuditEvent({ ...audit(), v: 3, newFact: { a: 1 }, actor: { type: "person", id: "p", locale: "en" } })!;
    expect(read).toBeDefined();
    expect(read).not.toHaveProperty("newFact");
    expect(read.actor).toEqual({ type: "person", id: "p" });
  });

  it("never lets a storage key or an entity type through (a stored row is not an event)", () => {
    const stored = { ...audit(), pk: "ORG#co_alpha1#AUDIT", sk: "EVENT#evt", entityType: "AUDIT", digest: "d", actor: { type: "person", id: "p", entityType: "PERSON" }, targets: [{ type: "task", id: "t", entityType: "TASK" }] };
    const read = readAuditEvent(stored)!;
    expect(JSON.stringify(read)).not.toMatch(/entityType|"pk"|"sk"|digest/u);
  });

  it("carries the sequence number the read API adds, and nothing the collector keeps private", () => {
    expect(readAuditEvent({ ...audit(), seq: 41 })).toMatchObject({ seq: 41 });
    expect(readAuditEvent({ ...audit(), seq: 0 })).toBeUndefined();
    expect(readAuditEvent({ ...audit(), seq: 2, hash: HEX, prevHash: HEX })).not.toHaveProperty("hash");
  });

  it("reads an id, a company and a time a newer writer spells another way: only the writer is held to the patterns", () => {
    const loose = { ...audit(), id: "evt/with slash and space", company: "c".repeat(100), time: "2026-11-29T10:15:30Z" };
    expect(AuditEventV2Schema.safeParse(loose).success).toBe(false);
    expect(readAuditEvent(loose)).toMatchObject({ id: "evt/with slash and space", company: "c".repeat(100), time: "2026-11-29T10:15:30Z" });
    expect(readAuditEvent({ ...audit(), time: "2026-11-29T10:15:30+01:00" })).toBeDefined();
    expect(readAuditEvent({ ...audit(), id: "" })).toBeUndefined();
    expect(readAuditEvent({ ...audit(), id: "x".repeat(301) })).toBeUndefined();
  });

  it("never shows a value of a sensitive change, even one a bad writer sent", () => {
    const read = readAuditEvent({ ...audit(), changes: [{ key: "script_token.value", sensitive: true, fingerprint: HEX, before: "old-secret", after: "new-secret" }] })!;
    expect(read.changes).toEqual([{ key: "script_token.value", sensitive: true, fingerprint: HEX }]);
    expect(JSON.stringify(read)).not.toMatch(/secret/u);
  });

  it("reads nothing from a value that is not an event, and a list skips what does not read", () => {
    for (const value of [null, undefined, "x", 3, [], {}, without(audit(), "id"), without(audit(), "action"), withMember(audit(), "time", "yesterday")]) expect(readAuditEvent(value)).toBeUndefined();
    expect(readAuditEvents("not a list")).toEqual({ events: [], skipped: 0 });
    const list = readAuditEvents([audit(0), { junk: true }, audit(1), null]);
    expect(list.events.map((event) => event.id)).toEqual(["evt_task_started_0001", "evt_task_start_refused_0002"]);
    expect(list.skipped).toBe(2);
    expect(readAuditEvents([audit(0), audit(1)]).skipped).toBe(0);
  });
});

describe("UsageEventV1: the strict schema", () => {
  it("accepts every golden event and round-trips it unchanged", () => {
    expect(usageGolden.length).toBeGreaterThanOrEqual(3);
    for (const event of usageGolden) {
      const parsed = UsageEventV1Schema.parse(event);
      expect(parsed).toEqual(event);
      expect(UsageEventV1Schema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(event);
    }
  });

  it("lets one charge be revised from an estimate to a final amount under the same id, with a higher revision", () => {
    const [estimate, final] = [UsageEventV1Schema.parse(usage(0)), UsageEventV1Schema.parse(usage(1))];
    expect(estimate.id).toBe(final.id);
    expect([estimate.basis, final.basis]).toEqual(["estimate", "final"]);
    expect(final.revision).toBeGreaterThan(estimate.revision);
    expect(estimate.priceVersion).toBe(final.priceVersion);
    expect(estimate.amountUsdMicros).not.toBe(final.amountUsdMicros);
  });

  it("requires the revision (a whole number from 1), the basis, the price version and an amount in whole USD micros", () => {
    for (const key of ["v", "id", "revision", "basis", "company", "time", "kind", "purpose", "priceVersion", "amountUsdMicros"]) expect(UsageEventV1Schema.safeParse(without(usage(), key)).success, key).toBe(false);
    for (const revision of [0, -1, 1.5, "1", null]) expect(UsageEventV1Schema.safeParse(withMember(usage(), "revision", revision)).success, String(revision)).toBe(false);
    for (const amount of [-1, 1.5, "10", null, Number.MAX_SAFE_INTEGER + 2, Number.NaN]) expect(UsageEventV1Schema.safeParse(withMember(usage(), "amountUsdMicros", amount)).success, String(amount)).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "amountUsdMicros", 0)).success).toBe(true);
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "priceVersion", "")).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "basis", "guess")).success).toBe(false);
  });

  it("is a counter: it carries no sequence and no hash, and a writer cannot add one", () => {
    for (const key of ["seq", "hash", "prevHash", "entityType", "pk", "sk", "companyId", "extra"]) expect(UsageEventV1Schema.safeParse(withMember(usage(), key, "x")).success, key).toBe(false);
    expect(Object.keys(z.toJSONSchema(UsageEventV1Schema).properties ?? {})).not.toEqual(expect.arrayContaining(["seq"]));
    expect(JSON.stringify(z.toJSONSchema(UsageEventV1Schema))).not.toMatch(/prevHash|"hash"|"seq"/u);
  });

  it("is an AI call (provider, model, tokens) or machine time (machine size, whole seconds), never a mix", () => {
    expect([...USAGE_KINDS]).toEqual(["ai_call", "machine_time"]);
    for (const key of ["provider", "model", "tokens"]) expect(UsageEventV1Schema.safeParse(without(usage(0), key)).success, key).toBe(false);
    for (const key of ["machineSize", "seconds"]) expect(UsageEventV1Schema.safeParse(without(usage(2), key)).success, key).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(2), "tokens", { input: 1, output: 1 })).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(0), "seconds", 3)).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(0), "kind", "storage")).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(0), "tokens", { input: -1, output: 0 })).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(0), "tokens", { input: 1.5, output: 0 })).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(2), "seconds", -1)).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(2), "seconds", 1.5)).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(2), "seconds", Number.POSITIVE_INFINITY)).success).toBe(false);
  });

  it("takes the purposes of the design and scope members project, person, task and run (no team: there are no teams yet)", () => {
    expect([...USAGE_PURPOSES]).toEqual(["task", "getting_ready", "answer", "learning", "review", "eval"]);
    for (const purpose of USAGE_PURPOSES) expect(UsageEventV1Schema.safeParse(withMember(usage(), "purpose", purpose)).success, purpose).toBe(true);
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "purpose", "fun")).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "scope", { project: "p", unit: "u" })).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "scope", { project: "p", team: "t" })).success).toBe(false);
    expect(readUsageEvent(withMember(usage(), "scope", { project: "p", team: "t" }))?.scope).toEqual({ project: "p" });
  });

  it("limits the cost tags to ten short pairs", () => {
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "costTags", Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`t${String(i)}`, "v"])))).success).toBe(true);
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "costTags", Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${String(i)}`, "v"])))).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "costTags", { "Bad Key": "v" })).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "costTags", { k: "x".repeat(65) })).success).toBe(false);
    expect(UsageEventV1Schema.safeParse(withMember(usage(), "costTags", { k: 1 })).success).toBe(false);
  });
});

describe("UsageEventV1: the tolerant reader", () => {
  it("reads every golden event as the strict schema does", () => {
    for (const event of usageGolden) expect(readUsageEvent(event)).toMatchObject(event);
  });

  it("keeps a kind, purpose or basis a newer Code adds, and ignores members it does not know", () => {
    const future = { ...usage(2), v: 2, kind: "storage_time", purpose: "teaching", basis: "reconciled", gigabytes: 3 };
    expect(UsageEventV1Schema.safeParse(future).success).toBe(false);
    const read = readUsageEvent(future)!;
    expect(read).toMatchObject({ kind: "storage_time", purpose: "teaching", basis: "reconciled", revision: 1, amountUsdMicros: 21000 });
    expect(read).not.toHaveProperty("gigabytes");
    expect(UsageEventReaderSchema.safeParse(future).success).toBe(true);
  });

  it("reads an id, a company and a time a newer writer spells another way", () => {
    const loose = { ...usage(), id: "use/with slash", company: "c".repeat(100), time: "2026-11-29T10:20:00Z" };
    expect(UsageEventV1Schema.safeParse(loose).success).toBe(false);
    expect(readUsageEvent(loose)).toMatchObject({ id: "use/with slash", company: "c".repeat(100), time: "2026-11-29T10:20:00Z" });
    expect(readUsageEvent({ ...usage(), time: "yesterday" })).toBeUndefined();
  });

  it("never lets a storage key or an entity type through", () => {
    expect(JSON.stringify(readUsageEvent({ ...usage(), pk: "a", sk: "b", entityType: "USAGE" }))).not.toMatch(/entityType|"pk"|"sk"/u);
  });

  it("reads nothing from a value that is not a usage event, and a list skips what does not read", () => {
    for (const value of [null, "x", [], {}, without(usage(), "revision"), withMember(usage(), "amountUsdMicros", 1.5), withMember(usage(), "revision", 0)]) expect(readUsageEvent(value)).toBeUndefined();
    expect(readUsageEvents({})).toEqual({ events: [], skipped: 0 });
    const list = readUsageEvents([usage(0), 5, usage(1)]);
    expect(list.events.map((event) => event.revision)).toEqual([1, 2]);
    expect(list.skipped).toBe(1);
  });
});

describe("the action list", () => {
  it("is sorted, has no duplicate and writes each action as dotted lower-case words", () => {
    expect([...CODE_AUDIT_ACTIONS]).toEqual([...CODE_AUDIT_ACTIONS].sort());
    expect(new Set(CODE_AUDIT_ACTIONS).size).toBe(CODE_AUDIT_ACTIONS.length);
    for (const action of CODE_AUDIT_ACTIONS) expect(action, action).toMatch(/^[a-z][a-z0-9_]*(?:[.-][a-z0-9_]+)*$/u);
  });

  it("names only what Code itself emits (tests/contract/code-api-events-write-sites.test.ts reads the write sites against it)", () => {
    expect(CODE_AUDIT_ACTIONS.filter((action) => action.startsWith("lesson."))).toEqual([]);
    for (const action of ["task.started", "task.closed", "pull_request.opened", "pull_request.merged", "session.stopped", "member.removed"]) expect(CODE_AUDIT_ACTIONS).toContain(action);
  });
});

describe("the package and the formats", () => {
  const EVENTS = resolve("packages/code-api/src/events");
  const files = (directory: string): string[] => readdirSync(directory).flatMap((name) => (statSync(join(directory, name)).isDirectory() ? files(join(directory, name)) : name.endsWith(".ts") ? [join(directory, name)] : []));

  it("exports the formats from the package index", () => {
    for (const name of ["AuditEventV2Schema", "AuditEventReaderSchema", "UsageEventV1Schema", "UsageEventReaderSchema", "CODE_AUDIT_ACTIONS", "readAuditEvent", "readUsageEvent"]) expect(codeApi, name).toHaveProperty(name);
  });

  it("imports no broker code, no contracts, no node: module: zod and its own files only", () => {
    const sources = files(EVENTS);
    expect(sources.length).toBeGreaterThanOrEqual(4);
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      const specifiers = [...text.matchAll(/^\s*(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gmu)].map((match) => match[1]!);
      for (const specifier of specifiers) expect(specifier, file).toMatch(/^(zod|\.\/[a-z-]+\.js)$/u);
      expect(text, file).not.toMatch(/@agentx|@rovara|packages\/broker|\bBuffer\b|\bprocess\./u);
    }
  });

  it("has no entity type or storage key in either format's JSON Schema", () => {
    for (const schema of [AuditEventV2Schema, UsageEventV1Schema]) expect(JSON.stringify(z.toJSONSchema(schema))).not.toMatch(/entityType|"pk"|"sk"/u);
  });
});
