import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { E2E_MODEL_ROUTE_DEFAULT_BUDGETS, OrgIdSchema, type E2EModelDayBudgetRequest } from "@agentx/contracts";
import { handleE2EModelBudgetCallback, type E2EModelBudgetDependencies, type E2EModelBudgetOperation } from "../../packages/broker/src/e2e/model-budget-endpoint.js";
import { createBrokerE2EDayBudget } from "../../packages/broker/src/e2e/model-route-registry.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { TEST_ORG, testProjectPk } from "../support/orgs.js";

// Before 744b6e68 the production E2E AI navigation day budgets sat under the unscoped partition `PROJECT#<name>`; now they sit under
// `ORG#<org>#PROJECT#<name>`. Rows that were written before the move must still be read, and an open budget reservation must still settle, for Code's one implicit
// company; another company must never read them; and every new row goes under the new key.

const TABLE = "state";
const LEGACY_PK = "PROJECT#payments";
const OTHER_ORG = OrgIdSchema.parse("org_bbbbbbbbbbbbbbbbbbbb");

/** A client that remembers every key it was asked to read, so a test can show which partitions a call touched. */
function spied(db: FakeDynamoDb) {
  const reads: Array<{ pk: string; sk: string }> = [];
  const send = async (command: { input: Record<string, unknown> }) => {
    const key = command.input.Key as { pk: string; sk: string } | undefined;
    if (key !== undefined && command.constructor.name === "GetCommand") reads.push(key);
    return db.send(command);
  };
  return { reads, store: { documentClient: { send } as never, tableName: TABLE } };
}
const touchedLegacy = (reads: Array<{ pk: string }>) => reads.some((read) => read.pk === LEGACY_PK);

describe("the AI navigation day budget across the key move", () => {
  const DAY = Date.parse("2026-10-21T10:00:00.000Z");
  const DAY_KEY = "2026-10-21";
  const LIMITS = { maxInputTokens: 10_000, maxCalls: 5 };
  const legacyDay = (db: FakeDynamoDb, inputTokens: number, calls: number) =>
    db.set({ pk: LEGACY_PK, sk: `E2E_MODEL_BUDGET#${DAY_KEY}`, entityType: "E2E_MODEL_BUDGET", inputTokens, calls, indexExpiresAt: Math.floor(DAY / 1000) + 90_000 });
  const scopedDay = (db: FakeDynamoDb, orgPk = testProjectPk("payments")) => db.get(orgPk, `E2E_MODEL_BUDGET#${DAY_KEY}`);
  const route = (db: FakeDynamoDb, orgId = TEST_ORG) => ({ documentClient: { send: db.send } as never, tableName: TABLE, orgId, projectName: "payments", now: DAY });

  it("reserves under the new key only, within the room the old row leaves, and never touches the old row", async () => {
    const db = new FakeDynamoDb();
    legacyDay(db, 7_000, 3);
    const budget = createBrokerE2EDayBudget({ ...route(db), now: () => DAY });
    expect(await budget.reserve(3_001, LIMITS)).toBeNull();
    expect(await budget.reserve(3_000, LIMITS)).not.toBeNull();
    expect(scopedDay(db)).toMatchObject({ inputTokens: 3_000, calls: 1 });
    expect(await budget.reserve(1, { maxInputTokens: 10_000, maxCalls: 4 })).toBeNull();
    expect(db.get(LEGACY_PK, `E2E_MODEL_BUDGET#${DAY_KEY}`)).toMatchObject({ inputTokens: 7_000, calls: 3 });
  });
});

describe("the day budget callback across the key move", () => {
  const NOW = Date.parse("2026-10-21T10:00:00.000Z");
  const DAY = "2026-10-21";
  const TASK = "11111111-aaaa-4bbb-8ccc-111111111111";
  const GROUP = "22222222-aaaa-4bbb-8ccc-222222222222";
  const CAPS = { tokens: E2E_MODEL_ROUTE_DEFAULT_BUDGETS.maxInputTokensPerProjectDay, calls: E2E_MODEL_ROUTE_DEFAULT_BUDGETS.maxCallsPerProjectDay };
  const scopedPk = (org: string) => `ORG#${org}#PROJECT#payments`;

  function fixture(org: typeof TEST_ORG = TEST_ORG) {
    const db = new FakeDynamoDb();
    db.set({ pk: `DEVTASK#${TASK}`, sk: "META", entityType: "DEVTASK", workspaceId: "ws-1", project: "payments" });
    const operation: E2EModelBudgetOperation = { id: "op-1", workspaceId: "ws-1", kind: "task", workflowMode: "CHECKS", status: "RUNNING", workflowE2EAdmission: { taskId: TASK, groupRunIds: [GROUP], agentSteps: true } };
    const watched = spied(db);
    const dependencies: E2EModelBudgetDependencies = { documentClient: watched.store.documentClient, tableName: TABLE, now: () => NOW, orgOf: async () => org };
    const call = (body: unknown) => handleE2EModelBudgetCallback(dependencies, operation, body);
    return { db, call, reads: watched.reads };
  }
  const base = (reservationId: string) => ({ schemaVersion: "rovara-e2e-model-budget/v1", reservationId });
  const reserveBody = (id: string, inputTokens = 4_000) => ({ ...base(id), stage: "reserve", groupRunId: GROUP, inputTokens }) as E2EModelDayBudgetRequest;
  const settleBody = (id: string, actual: number) => ({ ...base(id), stage: "settle", actualInputTokens: actual }) as E2EModelDayBudgetRequest;
  const releaseBody = (id: string) => ({ ...base(id), stage: "release" }) as E2EModelDayBudgetRequest;
  const legacyReservation = (db: FakeDynamoDb, id: string, tokens = 4_000, status = "open") => {
    db.set({ pk: LEGACY_PK, sk: `E2E_MODEL_BUDGET#${DAY}`, entityType: "E2E_MODEL_BUDGET", inputTokens: tokens + 1_000, calls: 2 });
    db.set({ pk: LEGACY_PK, sk: `E2E_MODEL_BUDGET_RESERVATION#${id}`, entityType: "E2E_MODEL_BUDGET_RESERVATION", schemaVersion: 1, status, day: DAY, reservedInputTokens: tokens, groupRunId: GROUP, operationId: "op-1" });
  };
  const legacyRows = (db: FakeDynamoDb) => db.find((row) => row.pk === LEGACY_PK);
  const scopedRows = (db: FakeDynamoDb, org: string) => db.find((row) => row.pk === scopedPk(org));

  it("settles a reservation that is still open under the old key: the old reservation row and the old day row move, and no new row appears", async () => {
    const { db, call } = fixture();
    const id = randomUUID();
    legacyReservation(db, id);
    expect(await call(settleBody(id, 1_500))).toMatchObject({ reservationId: id, status: "settled" });
    expect(db.get(LEGACY_PK, `E2E_MODEL_BUDGET_RESERVATION#${id}`)).toMatchObject({ status: "settled", settledInputTokens: 1_500 });
    expect(db.get(LEGACY_PK, `E2E_MODEL_BUDGET#${DAY}`)).toMatchObject({ inputTokens: 5_000 - 4_000 + 1_500, calls: 2 });
    expect(scopedRows(db, TEST_ORG)).toEqual([]);
    // A second settle is a no-op, as it is for a new reservation.
    expect(await call(settleBody(id, 1_500))).toMatchObject({ status: "settled" });
    expect(db.get(LEGACY_PK, `E2E_MODEL_BUDGET#${DAY}`)).toMatchObject({ inputTokens: 2_500 });
  });

  it("answers a repeated reserve of a reservation made under the old key from that row, without charging a second time", async () => {
    const { db, call } = fixture();
    const id = randomUUID();
    legacyReservation(db, id);
    expect(await call(reserveBody(id))).toMatchObject({ reservationId: id, status: "reserved" });
    expect(db.get(LEGACY_PK, `E2E_MODEL_BUDGET#${DAY}`)).toMatchObject({ inputTokens: 5_000, calls: 2 });
    expect(scopedRows(db, TEST_ORG)).toEqual([]);
    legacyReservation(db, id, 4_000, "settled");
    expect(await call(reserveBody(id))).toMatchObject({ status: "settled" });
    // The same id for another request is still refused.
    await expect(call(reserveBody(id, 5_000))).rejects.toMatchObject({ code: "CALLBACK_FORBIDDEN" });
  });

  it("refuses company B a reservation that exists only under the old key, and does not touch or read it", async () => {
    const { db, call, reads } = fixture(OTHER_ORG);
    const id = randomUUID();
    legacyReservation(db, id);
    const before = structuredClone(legacyRows(db));
    await expect(call(settleBody(id, 1_500))).rejects.toMatchObject({ code: "CALLBACK_FORBIDDEN" });
    await expect(call(releaseBody(id))).rejects.toMatchObject({ code: "CALLBACK_FORBIDDEN" });
    expect(legacyRows(db)).toEqual(before);
    expect(touchedLegacy(reads)).toBe(false);
  });

  it("reserves a new call under the new key, within the room the old day row leaves", async () => {
    const { db, call } = fixture();
    db.set({ pk: LEGACY_PK, sk: `E2E_MODEL_BUDGET#${DAY}`, entityType: "E2E_MODEL_BUDGET", inputTokens: CAPS.tokens - 3_999, calls: 1 });
    expect(await call(reserveBody(randomUUID(), 4_000))).toMatchObject({ status: "exhausted" });
    expect(scopedRows(db, TEST_ORG)).toEqual([]);
    const id = randomUUID();
    expect(await call(reserveBody(id, 3_999))).toMatchObject({ status: "reserved" });
    expect(db.get(scopedPk(TEST_ORG), `E2E_MODEL_BUDGET#${DAY}`)).toMatchObject({ inputTokens: 3_999, calls: 1 });
    expect(db.get(scopedPk(TEST_ORG), `E2E_MODEL_BUDGET_RESERVATION#${id}`)).toMatchObject({ status: "open" });
    expect(db.get(LEGACY_PK, `E2E_MODEL_BUDGET#${DAY}`)).toMatchObject({ inputTokens: CAPS.tokens - 3_999, calls: 1 });
    // The new reservation settles under the new key.
    expect(await call(settleBody(id, 1_000))).toMatchObject({ status: "settled" });
    expect(db.get(scopedPk(TEST_ORG), `E2E_MODEL_BUDGET#${DAY}`)).toMatchObject({ inputTokens: 1_000 });
    expect(db.get(LEGACY_PK, `E2E_MODEL_BUDGET#${DAY}`)).toMatchObject({ inputTokens: CAPS.tokens - 3_999 });
  });

  it("gives company B the whole day: an old day row at its cap does not exhaust it, and nothing is read from the old key", async () => {
    const { db, call, reads } = fixture(OTHER_ORG);
    db.set({ pk: LEGACY_PK, sk: `E2E_MODEL_BUDGET#${DAY}`, entityType: "E2E_MODEL_BUDGET", inputTokens: CAPS.tokens, calls: CAPS.calls });
    const id = randomUUID();
    expect(await call(reserveBody(id, 4_000))).toMatchObject({ status: "reserved" });
    expect(db.get(scopedPk(OTHER_ORG), `E2E_MODEL_BUDGET#${DAY}`)).toMatchObject({ inputTokens: 4_000, calls: 1 });
    expect(touchedLegacy(reads)).toBe(false);
  });
});
