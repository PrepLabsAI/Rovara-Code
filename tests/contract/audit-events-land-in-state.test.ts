// EVENTS-3: an audit event is an outbox row, and the relay reads one table (the State table). A write site whose own change is in another table (the sign-in table: members, invites, company records, sign-in links) must still stage its event
// in the State table, in the same transaction; staged anywhere else it would never be sent and the audit would be lost without a sound. One check per kind of site, and a store that does not know the State table refuses to write at all.
import { describe, expect, it } from "vitest";
import { COMPANY_A } from "../../packages/testing/src/isolation/two-company.js";
import { CompanySignInStore } from "../../packages/broker/src/developer/company-membership.js";
import { CompanyImportStore } from "../../packages/broker/src/developer/company-import.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { eventsOf } from "../support/staged-events.js";

const A = COMPANY_A.orgId;
const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const OPERATOR = "o".repeat(64);

/** A client that notes the table of every step of every transaction it sends. */
function watched() {
  const db = new FakeDynamoDb({ seed: 7 });
  const tables: Array<{ table: string; outbox: boolean }> = [];
  const client = { send: async (command: unknown) => {
    const items = ((command as { input?: { TransactItems?: Array<Record<string, { TableName: string; Item?: Record<string, unknown> }>> } }).input?.TransactItems) ?? [];
    for (const step of items) { const write = Object.values(step)[0]!; tables.push({ table: write.TableName, outbox: write.Item?.["entityType"] === "OUTBOX" }); }
    return db.send(command as never);
  } };
  return { db, tables, client };
}

describe("a change in the sign-in table stages its audit event in the State table, in the same transaction", () => {
  it("an operator's company change (the member store)", async () => {
    const w = watched();
    const store = new CompanySignInStore({ documentClient: w.client, tableName: "SignIn", stateTableName: "State", now: () => NOW });
    await store.create(A, "Acme", "owner@example.test", 24);
    expect(w.tables.filter((step) => step.outbox).map((step) => step.table)).toEqual(["State"]);
    expect(w.tables.filter((step) => !step.outbox).every((step) => step.table === "SignIn")).toBe(true);
    expect(eventsOf(w.db, "company.created")).toEqual([expect.objectContaining({ company: A, actor: { type: "system", id: "operator" } })]);
  });

  it("an import (the import store)", async () => {
    const w = watched();
    const store = new CompanyImportStore({ documentClient: w.client, tableName: "SignIn", stateTableName: "State", now: () => NOW });
    await store.importCompany({ kind: "company-import", companyId: A, name: "Acme", writeCompany: true, members: [{ personId: "a".repeat(64), role: "owner" }], createdBy: OPERATOR });
    expect(w.tables.filter((step) => step.outbox).map((step) => step.table)).toEqual(["State"]);
    expect(eventsOf(w.db, "company.imported")).toHaveLength(1);
  });

  it("a store that does not know the State table refuses to write, rather than stage the event where nothing reads it", async () => {
    const w = watched();
    const store = new CompanySignInStore({ documentClient: w.client, tableName: "SignIn", now: () => NOW });
    await expect(store.create(A, "Acme", "owner@example.test", 24)).rejects.toThrow();
    expect(w.tables).toEqual([]);
    expect(w.db.items.size).toBe(0);
  });
});
