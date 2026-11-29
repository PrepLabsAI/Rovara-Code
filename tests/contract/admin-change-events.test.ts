// EVENTS-3: how an admin change ends is an audit event (kept a year with the rest of the trail), staged in the same transaction as the step that ends it. What a person relies on: each ending leaves exactly one event, none is left
// when the ending did not happen, the event names the change and the admin but carries nothing of the change's input, and a change still ends when the install has no company to attribute the event to.
import { describe, expect, it, vi } from "vitest";
import { eventsOf } from "../support/staged-events.js";
import { createAdminChangeBroker } from "../support/admin-change-broker.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const LIMITS = { kind: "set_workspace_limits" as const, perPerson: 2 };
const idOf = (answer: { body: Record<string, unknown> }) => (answer.body.change as { changeId: string }).changeId;

describe("how an admin change ends is an audit event", () => {
  it("a confirmed change leaves one confirmed event naming the change, its kind, the admin and the method, and no input", async () => {
    const broker = await createAdminChangeBroker({ eventsCompany: COMPANY });
    const id = idOf(await broker.propose(LIMITS));
    expect(eventsOf(broker.db)).toEqual([]);
    // The event is an outbox row the relay reads from the State table, whichever table the change's own record is in.
    const sent = vi.spyOn(broker.db, "send");
    expect((await broker.apply(id)).body.change).toMatchObject({ status: "applied" });
    const outboxTables = sent.mock.calls.flatMap(([command]) => ((command as { input?: { TransactItems?: Array<{ Put?: { TableName: string; Item: Record<string, unknown> } }> } }).input?.TransactItems ?? []).flatMap((step) => (step.Put?.Item["entityType"] === "OUTBOX" ? [step.Put.TableName] : [])));
    expect(outboxTables).toEqual(["state"]);
    expect(eventsOf(broker.db)).toEqual([expect.objectContaining({
      company: COMPANY, action: "admin_change.confirmed", outcome: { result: "success" }, actor: { type: "person", id: "admin-subject" }, targets: [{ type: "admin_change", id }],
      changes: [{ key: "kind", after: "set_workspace_limits" }, { key: "method", after: "elicitation" }],
    })]);
    expect(JSON.stringify(eventsOf(broker.db))).not.toContain("perPerson");
    // The same confirmation again changes nothing and records nothing more.
    await broker.apply(id);
    expect(eventsOf(broker.db)).toHaveLength(1);
  });

  it("a declined change leaves one declined event, and an expired one leaves one expired event when the expiry is written", async () => {
    const broker = await createAdminChangeBroker({ eventsCompany: COMPANY });
    const declined = idOf(await broker.propose(LIMITS));
    await broker.decline(declined);
    const expired = idOf(await broker.propose({ kind: "revoke_signin", developer: "d".repeat(64) }));
    broker.clock.advance(11 * 60_000);
    await broker.get(expired);
    expect(eventsOf(broker.db).map((event) => [event.action, event.targets?.[0]?.id, event.outcome.result])).toEqual([["admin_change.declined", declined, "denied"], ["admin_change.expired", expired, "failure"]]);
  });

  it("a change that fails at the start (no way to confirm it) is recorded already failed, with its event, in one write", async () => {
    const broker = await createAdminChangeBroker({ elicitation: false, slackLinked: false, eventsCompany: COMPANY });
    await broker.propose(LIMITS, ["elicitation", "slack"]);
    expect(eventsOf(broker.db)).toEqual([expect.objectContaining({ action: "admin_change.failed", outcome: { result: "failure", reason: "confirmation_unavailable" }, company: COMPANY })]);
  });

  it("a change still ends when the install has no company to attribute the event to: no event, and the change is not held up", async () => {
    const broker = await createAdminChangeBroker();
    const id = idOf(await broker.propose(LIMITS));
    expect((await broker.apply(id)).body.change).toMatchObject({ status: "applied" });
    expect(eventsOf(broker.db)).toEqual([]);
  });
});
