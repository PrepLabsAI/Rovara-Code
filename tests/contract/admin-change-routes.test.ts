// tests/contract/admin-change-routes.test.ts
// Spec 025 FR-039 to FR-041, FR-051, FR-052, SC-005 and SC-011 at the routes: a change is planned,
// stored and audited, and applies at most once, only after a valid confirmation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminChangePendingRecordSchema, type ChannelInfoRequest, type ChannelMembersRequest } from "@agentx/contracts";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { SLACK_WEB_SIGNIN_NOTICE } from "../../packages/broker/src/aws/slack-action-classes.js";
import { adminChangeOutcomeMessage } from "../../packages/broker/src/developer/change-messages.js";
import { ADMIN_SLACK, TRACE, createAdminChangeBroker } from "../support/admin-change-broker.js";
import { adminCall, createAdminBroker } from "../support/admin-broker.js";
import { MAYA } from "../support/developer-task-broker.js";
import { SLACK_CHANNEL, SLACK_TEAM } from "../support/slack-broker.js";

// #1650: a channel binding, grant or revision change names its project by name alone, so it is refused (see "a project change"); the change flow itself is driven by
// install-wide changes: the workspace limits (LIMITS), and ending a sign-in (OTHER) where a second, different change is needed.
const LIMITS = { kind: "set_workspace_limits" as const, perPerson: 2 };
const OTHER = { kind: "revoke_signin" as const, developer: MAYA.developerId };
const limits = (db: { get(pk: string, sk: string): unknown }) => db.get("SETTINGS", "WORKSPACE_LIMITS") as { perPerson?: number } | undefined;
const changeId = (answer: { body: Record<string, unknown> }) => (answer.body.change as { changeId: string }).changeId;
const PLANTED = `ghp_${"P".repeat(36)}`;
/** #1650: an admin change's Slack buttons were the no-company install's; every press is refused now, before the change is read. */
const PRESS_REFUSED = { error: { code: "FORBIDDEN", message: SLACK_WEB_SIGNIN_NOTICE } };
let lines: string[] = [];
beforeEach(() => { lines = []; vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(String(line)); }); });
afterEach(() => vi.restoreAllMocks());
const logged = (event: string) => lines.map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return {}; } }).filter((entry) => entry.event === event);

describe("planning a change (FR-039)", () => {

  it("offers only the methods the environment and the admin allow, and refuses when none is left (FR-041)", async () => {
    const off = await createAdminChangeBroker({ elicitation: false, slackLinked: false });
    const refused = await off.propose(LIMITS, ["elicitation", "slack"]);
    expect(refused.body.error).toEqual({ code: "CONFIRMATION_UNAVAILABLE", message: "no confirmation method is available: the environment does not allow the pop-up, and your admin sign-in matches no Slack user; use agentx admin commands instead" });
    const audited = off.db.find((item) => item.entityType === "ADMIN_CHANGE_AUDIT");
    expect(audited).toEqual([expect.objectContaining({ status: "failed", outcome: "failed", error: expect.objectContaining({ code: "CONFIRMATION_UNAVAILABLE" }) as unknown })]);
    expect(off.db.find((item) => item.entityType === "ADMIN_CHANGE")).toEqual([]);
    const slackOnly = await createAdminChangeBroker({ elicitation: false });
    expect((await slackOnly.propose(LIMITS, ["elicitation", "slack"])).body.change).toMatchObject({ methodsOffered: ["slack"] });
    const noSlack = await createAdminChangeBroker({ slack: false });
    expect((await noSlack.propose(LIMITS, ["slack"])).body.error).toEqual({ code: "CONFIRMATION_UNAVAILABLE", message: "no confirmation method is available: Slack confirmation is not set up in this environment; use agentx admin commands instead" });
  });

  it("refuses a malformed request before anything is stored", async () => {
    const broker = await createAdminChangeBroker();
    const answer = await broker.admin("POST", "/v1/admin/changes", { body: { requestId: "not-a-uuid", change: LIMITS, client: { cliVersion: "0.0.7" }, methods: ["elicitation"] } });
    expect(answer.body.error).toMatchObject({ code: "CONFIG_INVALID", message: expect.stringContaining("requestId") as unknown });
    expect(broker.db.find((item) => String(item.entityType).startsWith("ADMIN_CHANGE"))).toEqual([]);
  });
});

describe("confirming by the pop-up (FR-040, SC-005)", () => {
  it("applies once through the existing handler, and refuses the reused confirmation", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS));
    const applied = await broker.apply(id);
    expect(applied.body.change).toMatchObject({ status: "applied", methodUsed: "elicitation" });
    expect(limits(broker.db)).toMatchObject({ perPerson: 2 });
    expect(broker.audit(id)).toMatchObject({ status: "applied", outcome: "confirmed", methodUsed: "elicitation", appliedAt: expect.any(String) as unknown, answeredAt: expect.any(String) as unknown });
    expect(broker.metrics).toEqual(["confirmed"]);
    const again = await broker.apply(id);
    expect(again.body.error).toMatchObject({ code: "CONFIRMATION_EXPIRED", message: expect.stringContaining(`change ${id} was already applied`) as unknown });
    expect((broker.audit(id)?.refusedAttempts as unknown[])).toEqual([expect.objectContaining({ reason: "not_pending" })]);
    expect(logged("admin_change.applied")).toEqual([expect.objectContaining({ changeId: id, traceId: TRACE })]);
    expect(AdminChangePendingRecordSchema.safeParse(broker.pending(id)).success).toBe(true);
  });

  // #1650: the Slack press racing them is refused before it reads the change, so it records no attempt.
  it("applies at most once when two confirmations race", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS, ["elicitation", "cli", "slack"]));
    await broker.slack(id);
    const answers = await Promise.all([broker.apply(id), broker.apply(id, "cli"), broker.press(id, "confirm")]);
    const applied = answers.filter((answer) => "body" in answer ? (answer.body.change as { status?: string } | undefined)?.status === "applied" : answer.outcome === "applied");
    expect(applied).toHaveLength(1);
    expect(answers[2]).toMatchObject(PRESS_REFUSED);
    expect(limits(broker.db)).toMatchObject({ perPerson: 2 });
    expect(broker.metrics).toEqual(["confirmed"]);
    expect(logged("admin_change.claimed")).toHaveLength(1);
    expect(broker.audit(id)).toMatchObject({ status: "applied", outcome: "confirmed" });
    expect((broker.audit(id)?.refusedAttempts as unknown[])).toHaveLength(1);
  });

  it("refuses another admin's apply, decline and Slack step, recording each, and leaves the change pending", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS, ["elicitation", "slack"]));
    expect((await broker.apply(id, "elicitation", "another-admin")).body.error).toEqual({ code: "FORBIDDEN", message: "only the admin who asked for this change can confirm or decline it" });
    expect((await broker.decline(id, "declined", "another-admin")).body.error).toMatchObject({ code: "FORBIDDEN" });
    expect((await broker.slack(id, "another-admin")).body.error).toMatchObject({ code: "FORBIDDEN" });
    expect(limits(broker.db)).toBeUndefined();
    expect(broker.audit(id)).toMatchObject({ status: "pending", refusedAttempts: [expect.objectContaining({ reason: "another_admin" }), expect.objectContaining({ reason: "another_admin" }), expect.objectContaining({ reason: "another_admin" })] });
    // Any admin may read it.
    expect((await broker.get(id, "another-admin")).body.change).toMatchObject({ status: "pending" });
  });

  it("marks a declined change declined, and a later apply is refused", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS));
    expect((await broker.decline(id)).body.change).toMatchObject({ status: "declined" });
    expect(broker.audit(id)).toMatchObject({ outcome: "declined", methodUsed: "elicitation" });
    expect((await broker.apply(id)).body.error).toMatchObject({ code: "CONFIRMATION_DECLINED" });
    expect(limits(broker.db)).toBeUndefined();
    expect(broker.metrics).toEqual(["declined"]);
  });

  it("expires after 10 minutes: an apply is refused, and every read shows it expired", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS));
    broker.clock.advance(10 * 60_000 + 1);
    expect((await broker.get(id)).body.change).toMatchObject({ status: "expired" });
    expect((await broker.apply(id)).body.error).toMatchObject({ code: "CONFIRMATION_EXPIRED" });
    expect(broker.audit(id)).toMatchObject({ outcome: "expired", expiredAt: expect.any(String) as unknown, refusedAttempts: [expect.objectContaining({ reason: "expired" })] });
    expect(limits(broker.db)).toBeUndefined();
    expect(broker.metrics).toEqual(["expired"]);
  });

  it("says what changed in the limits, to what, how and when, in the answer and in the Slack message (#216)", async () => {
    const broker = await createAdminChangeBroker();
    broker.db.set({ pk: "SETTINGS", sk: "WORKSPACE_LIMITS", entityType: "SETTING", perPerson: 1, perOrganization: 20, updatedBy: { issuer: "x", subject: "admin-subject" }, updatedAt: "2026-10-02T12:00:00.000Z" });
    const id = changeId(await broker.propose({ kind: "set_workspace_limits", perPerson: 2 }));
    broker.db.set({ pk: "SETTINGS", sk: "WORKSPACE_LIMITS", entityType: "SETTING", perPerson: 4, perOrganization: 20, updatedBy: { issuer: "x", subject: "someone-else" }, via: "cli", updatedAt: "2026-10-02T13:04:00.000Z" });
    const answer = await broker.apply(id);
    expect(answer.body.error).toEqual({ code: "CHANGE_STALE", message: "the per-person limit was changed to 4 (from 1) by another administrator from the CLI at 1:04 PM UTC, after you asked; ask again if you still want 2 per person" });
    // The Slack message's edit reads the stored error: what changed, and no change ID.
    const slack = adminChangeOutcomeMessage(AdminChangePendingRecordSchema.parse({ ...broker.pending(id), dm: { channel: "D0ADA00001", ts: "1.2", postedAt: "2026-10-02T13:05:00.000Z" } }))!;
    expect(slack.text).toContain("It was not applied: the per-person limit was changed to 4 (from 1) by another administrator from the CLI at 1:04 PM UTC, after you asked; ask again if you still want 2 per person");
    expect(slack.text).not.toContain(id);
  });

  it("says what the change would do now when the planner cannot say what changed (#216)", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose({ kind: "set_workspace_limits", perPerson: 2 }));
    // An older stored change whose details name no current limits.
    broker.db.set({ ...broker.pending(id)!, details: {} });
    broker.db.set({ pk: "SETTINGS", sk: "WORKSPACE_LIMITS", entityType: "SETTING", perPerson: 4, perOrganization: 20, updatedAt: "2026-10-02T13:04:00.000Z" });
    const message = String(((await broker.apply(id)).body.error as { message: string }).message);
    expect(message).toMatch(/^what this change was planned against has changed since you asked\. Planned again now: Set the workspace limits to 2 per person \(now 4\) and 20 for the organization \(unchanged\)\..* Ask for the change again if you still want it\.$/u);
    expect(message).not.toContain(id);
  });

  it("names the deployment's defaults, not a person, when no setting decides the limits (review)", async () => {
    const broker = await createAdminChangeBroker();
    broker.db.set({ pk: "SETTINGS", sk: "WORKSPACE_LIMITS", entityType: "SETTING", perPerson: 1, perOrganization: 20, updatedBy: { issuer: "x", subject: "s" }, via: "cli", updatedAt: "2026-10-02T12:00:00.000Z" });
    const id = changeId(await broker.propose({ kind: "set_workspace_limits", perPerson: 2 }));
    broker.db.delete("SETTINGS", "WORKSPACE_LIMITS");
    const message = String(((await broker.apply(id)).body.error as { message: string }).message);
    expect(message).toBe("the per-person limit was changed to 3 (from 1) in the deployment's default limits, after you asked; ask again if you still want 2 per person");
  });

  it("says what the change would do now when the setting was written again with the same values (review)", async () => {
    const broker = await createAdminChangeBroker();
    broker.db.set({ pk: "SETTINGS", sk: "WORKSPACE_LIMITS", entityType: "SETTING", perPerson: 1, perOrganization: 20, updatedAt: "2026-10-02T12:00:00.000Z" });
    const id = changeId(await broker.propose({ kind: "set_workspace_limits", perPerson: 2 }));
    broker.db.set({ pk: "SETTINGS", sk: "WORKSPACE_LIMITS", entityType: "SETTING", perPerson: 1, perOrganization: 20, updatedAt: "2026-10-02T13:00:00.000Z" });
    const message = String(((await broker.apply(id)).body.error as { message: string }).message);
    expect(message).toMatch(/^what this change was planned against has changed since you asked\. Planned again now: Set the workspace limits to 2 per person \(now 1\)/u);
  });

  it("records how a limits change was confirmed, so a stale one names it (#216)", async () => {
    const broker = await createAdminChangeBroker();
    const mine = changeId(await broker.propose({ kind: "set_workspace_limits", perPerson: 2, perOrganization: 30 }));
    const other = changeId(await broker.propose({ kind: "set_workspace_limits", perPerson: 4, perOrganization: 12 }, ["cli"]));
    expect((await broker.apply(other, "cli")).status).toBe(200);
    expect(broker.db.get("SETTINGS", "WORKSPACE_LIMITS")).toMatchObject({ perPerson: 4, perOrganization: 12, via: "cli" });
    const message = String(((await broker.apply(mine)).body.error as { message: string }).message);
    expect(message).toMatch(/^the per-person limit was changed to 4 \(from 3\) and the organization limit to 12 \(from 20\) by you from the CLI at \d{1,2}:\d{2} (AM|PM) UTC, after you asked; ask again if you still want 2 per person and 30 for the organization$/u);
  });

  it("refuses a method the change never offered", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS, ["elicitation"]));
    expect((await broker.apply(id, "cli")).body.error).toMatchObject({ code: "CONFIRMATION_UNAVAILABLE" });
    expect((await broker.apply(id, "slack")).body.error).toMatchObject({ code: "CONFIG_INVALID" });
    expect(limits(broker.db)).toBeUndefined();
    expect(broker.audit(id)).toMatchObject({ status: "pending", refusedAttempts: [expect.objectContaining({ reason: "method_not_offered" }), expect.objectContaining({ reason: "method_not_offered" })] });
  });

  it("refuses a decline by a method the change never offered, and leaves it pending", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS, ["elicitation"]));
    const answer = await broker.admin("POST", `/v1/admin/changes/${id}/decline`, { headers: { "x-agentx-trace-id": TRACE }, body: { method: "cli", reason: "declined" } });
    expect(answer.body.error).toMatchObject({ code: "CONFIRMATION_UNAVAILABLE", message: expect.stringContaining(`change ${id}`) as unknown });
    expect(broker.pending(id)).toMatchObject({ status: "pending" });
    expect(broker.pending(id)).not.toHaveProperty("methodUsed");
    expect(broker.audit(id)).toMatchObject({ status: "pending", refusedAttempts: [expect.objectContaining({ reason: "method_not_offered" })] });
    expect(broker.audit(id)).not.toHaveProperty("methodUsed");
    expect((await broker.decline(id)).body.change).toMatchObject({ status: "declined", methodUsed: "elicitation" });
  });

  // #1650: driven by the pop-up and the CLI now; the Slack press that also met the failed claim is refused before it reads the change (see "the Slack button").
  it("answers unavailable, never not_pending, when the claim's write fails and the change is still pending", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS, ["elicitation", "cli"]));
    const send = broker.db.send;
    const claim = (command: { constructor: { name: string }; input: unknown }) => command.constructor.name === "TransactWriteCommand" && JSON.stringify(command.input).includes(":applying");
    broker.db.send = async (command) => {
      if (claim(command)) throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
      return send(command);
    };
    expect((await broker.apply(id, "cli")).body.error).toEqual({ code: "RUNTIME_UNAVAILABLE", message: `change ${id} could not be confirmed just now; try again` });
    expect((await broker.apply(id)).body.error).toEqual({ code: "RUNTIME_UNAVAILABLE", message: `change ${id} could not be confirmed just now; try again` });
    expect(broker.pending(id)).toMatchObject({ status: "pending" });
    expect(limits(broker.db)).toBeUndefined();
    // An ambiguous failure: the claim was written, but its answer was lost. It never applies twice, or at all here.
    broker.db.send = async (command) => {
      const result = await send(command);
      if (claim(command)) throw Object.assign(new Error("socket hang up"), { name: "TimeoutError" });
      return result;
    };
    expect((await broker.apply(id)).body.error).toEqual({ code: "CONFIRMATION_EXPIRED", message: `change ${id} is being applied now; read it again in a moment` });
    broker.db.send = send;
    expect(broker.pending(id)).toMatchObject({ status: "applying" });
    expect(limits(broker.db)).toBeUndefined();
    broker.clock.advance(2 * 60_000 + 1);
    expect((await broker.get(id)).body.change).toMatchObject({ status: "failed" });
    expect(logged("admin_change.claim_unavailable")).toHaveLength(3);
  });

  it("records a handler's failure as failed, with the error's code only", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS));
    const send = broker.db.send;
    broker.db.send = async (command) => {
      if (command.constructor.name !== "GetCommand" && command.constructor.name !== "QueryCommand" && JSON.stringify(command.input).includes("WORKSPACE_LIMITS")) {
        throw Object.assign(new Error(`internal detail ${PLANTED}`), { name: "InternalServerError" });
      }
      return send(command);
    };
    const answer = await broker.apply(id);
    expect(answer.body.error).toEqual({ code: "RUNTIME_UNAVAILABLE", message: `change ${id} failed: the change could not be applied; check the state, then ask again` });
    expect(broker.audit(id)).toMatchObject({ status: "failed", outcome: "failed", error: { code: "RUNTIME_UNAVAILABLE", message: "the change could not be applied; check the state, then ask again" } });
    expect(logged("admin_change.failed")).toEqual([expect.objectContaining({ changeId: id, error: "RUNTIME_UNAVAILABLE" })]);
    expect(lines.join("\n")).not.toContain(PLANTED);
    expect(broker.metrics).toEqual(["failed"]);
  });
});

describe("confirming by the Slack button (FR-041, E13, E14)", () => {

  // #1650: the Slack buttons were the no-company install's. Every press (the admin's, another person's, another team's, one without a team, one for no change) is refused
  // with the web sign-in notice before the change is read: nothing is applied, declined or recorded, and the change stays pending for the pop-up or the CLI.
  it("refuses every press with the web sign-in notice, and leaves the change pending with nothing recorded", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS, ["slack"]));
    await broker.slack(id);
    const presses: Array<[string, "confirm" | "cancel", string, string | null]> = [
      [id, "confirm", ADMIN_SLACK, SLACK_TEAM], [id, "cancel", ADMIN_SLACK, SLACK_TEAM], [id, "confirm", "U0BOB00002", SLACK_TEAM], [id, "confirm", ADMIN_SLACK, "T0OTHERTEAM"],
      [id, "cancel", ADMIN_SLACK, null], ["77777777-7777-4777-8777-777777777777", "confirm", ADMIN_SLACK, SLACK_TEAM],
    ];
    for (const [change, click, slackUserId, teamId] of presses) expect(await broker.press(change, click, slackUserId, teamId)).toMatchObject(PRESS_REFUSED);
    expect(limits(broker.db)).toBeUndefined();
    expect(broker.pending(id)).toMatchObject({ status: "pending" });
    expect(broker.audit(id)).toMatchObject({ status: "pending" });
    expect(broker.audit(id)?.refusedAttempts ?? []).toEqual([]);
    expect(broker.metrics).toEqual([]);
  });

  it("refuses the Slack step when it was not offered", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS, ["elicitation"]));
    expect((await broker.slack(id)).body.error).toMatchObject({ code: "CONFIRMATION_UNAVAILABLE" });
    expect(broker.pending(id)).not.toHaveProperty("slackRequestedAt");
    // #1650: a press is refused before it reads the change, so only the Slack step's refusal is recorded.
    expect(await broker.press(id, "confirm")).toMatchObject(PRESS_REFUSED);
    expect(limits(broker.db)).toBeUndefined();
    expect(broker.audit(id)).toMatchObject({ status: "pending", refusedAttempts: [expect.objectContaining({ reason: "method_not_offered" })] });
  });
});

describe("a private channel in the confirmation (B4, R4, Q7)", () => {
  const channelInfo = async (request: ChannelInfoRequest) => ({ ok: true as const, channels: request.channelIds.map((channelId) => ({ channelId, name: channelId === "C0PRIVATE01" ? "secret-launch" : "payments-dev", isPrivate: channelId === "C0PRIVATE01" })) });
  const channelMembers = async (request: ChannelMembersRequest) => ({ ok: true as const, memberOf: request.slackUserId === ADMIN_SLACK ? request.channelIds.filter((id) => id === "C0PRIVATE01") : [] });

  it("names it by ID in a plan's refusal, which the audit keeps", async () => {
    const broker = await createAdminChangeBroker({ channelInfo, channelMembers });
    const refused = await broker.propose({ kind: "unbind_channel", channel: "C0PRIVATE01" });
    expect(refused.body.error).toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining("C0PRIVATE01 (a private channel)") as unknown });
    // #1650: a bind names its project by name alone and is refused; the refusal shows no private name either.
    const bind = await broker.propose({ kind: "bind_channel", channel: "C0PRIVATE01", project: "payments" });
    expect(bind.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    const shown = [refused.body, bind.body, ...broker.db.find((item) => item.entityType === "ADMIN_CHANGE_AUDIT"), (await broker.list()).body];
    expect(JSON.stringify(shown)).not.toContain("secret-launch");
  });
});

describe("reading the records (FR-052)", () => {
  it("lists records newest first, filters them, and shows an expired one as expired", async () => {
    const broker = await createAdminChangeBroker();
    const applied = changeId(await broker.propose(LIMITS));
    await broker.apply(applied);
    broker.clock.advance(1_000);
    const waiting = changeId(await broker.propose(OTHER));
    broker.clock.advance(10 * 60_000 + 1);
    const since = encodeURIComponent(new Date(broker.clock.now() - 3_600_000).toISOString());
    const list = await broker.list(`?since=${since}`);
    expect((list.body.changes as Array<{ changeId: string; outcome?: string }>).map((change) => [change.changeId, change.outcome])).toEqual([[waiting, "expired"], [applied, "confirmed"]]);
    expect(broker.audit(waiting)).toMatchObject({ outcome: "expired" });
    expect((await broker.list(`?outcome=confirmed&since=${since}`)).body.changes).toHaveLength(1);
    expect((await broker.list(`?limit=1&since=${since}`)).body).toMatchObject({ changes: [expect.objectContaining({ changeId: waiting })], cursor: expect.any(String) as unknown });
  });

  it("finds an untouched expired change under outcome=expired, and records it", async () => {
    const broker = await createAdminChangeBroker();
    const waiting = changeId(await broker.propose(LIMITS));
    broker.clock.advance(1_000);
    const declined = changeId(await broker.propose(OTHER));
    await broker.decline(declined);
    broker.clock.advance(10 * 60_000 + 1);
    const since = encodeURIComponent(new Date(broker.clock.now() - 3_600_000).toISOString());
    const listed = await broker.list(`?outcome=expired&since=${since}`);
    expect((listed.body.changes as Array<{ changeId: string; outcome?: string }>).map((change) => [change.changeId, change.outcome])).toEqual([[waiting, "expired"]]);
    expect(broker.audit(waiting)).toMatchObject({ status: "expired", outcome: "expired" });
    expect(broker.pending(waiting)).toMatchObject({ status: "expired" });
    expect((await broker.list(`?outcome=declined&since=${since}`)).body.changes).toEqual([expect.objectContaining({ changeId: declined })]);
  });

  it("finds a change stuck applying under outcome=failed, and records it", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS));
    const fresh = changeId(await broker.propose(OTHER));
    // As the claim leaves them: both the change and its audit record say applying.
    broker.db.set({ ...broker.pending(id)!, status: "applying", claimedAt: new Date(broker.clock.now()).toISOString() });
    broker.db.set({ ...broker.audit(id)!, status: "applying" });
    broker.clock.advance(2 * 60_000 + 1);
    const since = encodeURIComponent(new Date(broker.clock.now() - 3_600_000).toISOString());
    const listed = await broker.list(`?outcome=failed&since=${since}`);
    expect(listed.body.changes).toEqual([expect.objectContaining({ changeId: id, outcome: "failed", error: expect.objectContaining({ code: "RUNTIME_UNAVAILABLE" }) as unknown })]);
    // A change still within its 10 minutes is left pending.
    expect(broker.pending(fresh)).toMatchObject({ status: "pending" });
    expect((await broker.list(`?outcome=failed&limit=1&since=${since}`)).body.changes).toHaveLength(1);
  });

  it("refuses a bad query with what to send instead", async () => {
    const broker = await createAdminChangeBroker();
    expect((await broker.list("?since=2026-02-31T00:00:00.000Z")).body.error).toMatchObject({ code: "CONFIG_INVALID", message: expect.stringContaining("since must be an ISO 8601 time") as unknown });
    expect((await broker.list("?limit=0")).body.error).toMatchObject({ code: "CONFIG_INVALID", message: "limit must be a whole number from 1 to 100" });
    expect((await broker.list("?outcome=maybe")).body.error).toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("answers NOT_FOUND for an unknown change and an unknown change route", async () => {
    const broker = await createAdminChangeBroker();
    expect((await broker.get("77777777-7777-4777-8777-777777777777")).body.error).toEqual({ code: "NOT_FOUND", message: "no change 77777777-7777-4777-8777-777777777777; list the changes with agentx admin changes" });
    expect((await broker.admin("POST", "/v1/admin/changes/77777777-7777-4777-8777-777777777777/other", { body: {} })).body.error).toMatchObject({ code: "NOT_FOUND" });
  });

});

describe("the legacy deployment", () => {
  it("answers NOT_FOUND for the change routes", async () => {
    const { handler } = await createAdminBroker();
    expect((await adminCall(handler, { method: "GET", path: "/v1/admin/changes" })).body.error).toEqual({ code: "NOT_FOUND", message: "admin changes are not set up in this deployment" });
    // #1650: a Slack press is refused in every deployment, before it asks whether admin changes are set up.
    const press = await handler({ source: "agentx.slack-ingress", action: "admin-change-press", changeId: "77777777-7777-4777-8777-777777777777", click: "confirm", slackUserId: ADMIN_SLACK, teamId: SLACK_TEAM });
    expect(press.statusCode).toBe(403);
    expect(JSON.parse(press.body)).toMatchObject(PRESS_REFUSED);
  });
});

describe("the final review's fixes (phase 25e)", () => {
  const REQUEST = "77777777-7777-4777-8777-777777777777";
  const audits = (broker: { db: { find(match: (item: Record<string, unknown>) => boolean): Array<Record<string, unknown>> } }) => broker.db.find((item) => item.entityType === "ADMIN_CHANGE_AUDIT");

  it("refuses a reused request ID with a different change, audits the refusal, and still answers the first change (I2)", async () => {
    const broker = await createAdminChangeBroker();
    const first = await broker.propose(LIMITS, ["elicitation"], REQUEST);
    const other = await broker.propose(OTHER, ["elicitation"], REQUEST);
    expect(other.body.error).toEqual({ code: "IDEMPOTENCY_CONFLICT", message: `request ID ${REQUEST} was already used for a different change; use a new request_id or leave it out` });
    expect(broker.db.find((item) => item.entityType === "ADMIN_CHANGE")).toHaveLength(1);
    expect(audits(broker)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "revoke_signin", status: "failed", outcome: "failed", error: expect.objectContaining({ code: "IDEMPOTENCY_CONFLICT" }) as unknown })]));
    expect(logged("admin_change.request_conflict")).toEqual([expect.objectContaining({ traceId: TRACE, kind: "revoke_signin" })]);
    expect(changeId(await broker.propose(LIMITS, ["elicitation"], REQUEST))).toBe(changeId(first));
    // A pointer written before the hash existed still answers its change.
    const pointer = broker.db.find((item) => item.entityType === "ADMIN_CHANGE_REQUEST")[0]!;
    const { changeHash: _hash, ...older } = pointer;
    expect(typeof _hash).toBe("string");
    broker.db.set(older);
    expect(changeId(await broker.propose(OTHER, ["elicitation"], REQUEST))).toBe(changeId(first));
  });

  it("keeps a client's confirmation times only between the proposal and now, else records the server's time (M2)", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS));
    const proposedAt = String(broker.audit(id)?.proposedAt);
    broker.clock.advance(5_000);
    const now = new Date(broker.clock.now()).toISOString();
    await broker.admin("POST", `/v1/admin/changes/${id}/apply`, { headers: { "x-agentx-trace-id": TRACE }, body: { method: "elicitation", requestedAt: "2000-01-01T00:00:00.000Z", answeredAt: "2999-01-01T00:00:00.000Z" } });
    expect(broker.audit(id)).toMatchObject({ status: "applied", confirmationRequestedAt: now, answeredAt: now });
    const kept = changeId(await broker.propose(OTHER));
    const inside = new Date(broker.clock.now()).toISOString();
    broker.clock.advance(5_000);
    await broker.admin("POST", `/v1/admin/changes/${kept}/apply`, { headers: { "x-agentx-trace-id": TRACE }, body: { method: "elicitation", requestedAt: inside, answeredAt: inside } });
    expect(broker.audit(kept)).toMatchObject({ status: "applied", confirmationRequestedAt: inside, answeredAt: inside });
    expect(Date.parse(proposedAt)).toBeLessThanOrEqual(Date.parse(now));
  });

  it("audits a proposal whose final write failed, and answers try again (M5)", async () => {
    const broker = await createAdminChangeBroker();
    const send = broker.db.send;
    broker.db.send = async (command) => {
      if (command.constructor.name === "TransactWriteCommand" && JSON.stringify(command.input).includes("ADMIN_CHANGE_REQUEST#")) throw Object.assign(new Error(`internal detail ${PLANTED}`), { name: "InternalServerError" });
      return send(command);
    };
    const answer = await broker.propose(LIMITS);
    broker.db.send = send;
    expect(answer.body.error).toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringMatching(/the change could not be planned; try again$/) as unknown });
    expect(broker.db.find((item) => item.entityType === "ADMIN_CHANGE")).toEqual([]);
    expect(audits(broker)).toEqual([expect.objectContaining({ status: "failed", outcome: "failed", error: { code: "RUNTIME_UNAVAILABLE", message: "the change could not be planned; try again" } })]);
    expect(broker.metrics).toEqual(["failed"]);
    expect(logged("admin_change.propose_unavailable")).toEqual([expect.objectContaining({ traceId: TRACE, error: "InternalServerError" })]);
    expect(lines.join("\n")).not.toContain(PLANTED);
  });

  it("never keeps a channel name the admin typed in the audit or a plan's refusal; the resolved ID instead (M6)", async () => {
    const broker = await createAdminChangeBroker();
    const refused = await broker.propose({ kind: "bind_channel", channel: "#hush-hush", project: "payments" });
    expect(refused.body.error).toEqual({ code: "NOT_FOUND", message: "no public channel with that name in this Slack workspace; give a private channel by its ID" });
    // #1650: a bind of a public channel's name is refused once resolved (its project is named by name alone); its audit keeps the resolved ID only.
    const resolved = await broker.propose({ kind: "bind_channel", channel: "#ledger-dev", project: "payments" });
    expect(resolved.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    const records = audits(broker);
    expect(JSON.stringify([refused.body, resolved.body, records, lines])).not.toContain("hush-hush");
    expect(JSON.stringify(records.map((record) => record.change))).not.toContain("ledger-dev");
    expect(records.find((record) => record.kind === "bind_channel" && record.status === "failed" && (record.error as { code: string }).code === "NOT_FOUND")).toMatchObject({ change: { channel: "a channel name" } });
  });

  it("says AgentX could not check the Slack link, not that none matches, when the lookup failed (M7)", async () => {
    const broker = await createAdminChangeBroker({ elicitation: false, slackLookupDown: true });
    expect((await broker.propose(LIMITS, ["slack"])).body.error).toEqual({ code: "CONFIRMATION_UNAVAILABLE", message: "no confirmation method is available: Rovara could not check your Slack link just now; try again, or use agentx admin commands instead" });
  });

  it("reads a pending audit record whose change item is gone, past its 10 minutes, as expired (T7)", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS));
    broker.db.delete(`ADMIN_CHANGE#${id}`, "META");
    broker.clock.advance(10 * 60_000 + 1);
    const since = encodeURIComponent(new Date(broker.clock.now() - 3_600_000).toISOString());
    expect((await broker.list(`?since=${since}`)).body.changes).toEqual([expect.objectContaining({ changeId: id, status: "expired", outcome: "expired" })]);
    expect(broker.audit(id)).toMatchObject({ status: "expired", outcome: "expired", expiredAt: expect.any(String) as unknown });
    expect(broker.metrics).toEqual(["expired"]);
  });

});

describe("the scoped re-review's fixes (phase 25e)", () => {
  const unexpected = () => Object.assign(new Error(`internal detail ${PLANTED}`), { name: "InternalServerError" });
  const writesLimits = (command: { constructor: { name: string }; input?: unknown }) => command.constructor.name !== "GetCommand" && command.constructor.name !== "QueryCommand" && JSON.stringify(command.input).includes("WORKSPACE_LIMITS");

  it("answers applied when the change applied but its applied record could not be written, and a retry applies nothing again", async () => {
    const broker = await createAdminChangeBroker();
    const requestId = "99999999-9999-4999-8999-999999999999";
    const id = changeId(await broker.propose(LIMITS, ["elicitation"], requestId));
    const send = broker.db.send;
    let limitsWrites = 0;
    broker.db.send = async (command) => {
      if (writesLimits(command)) limitsWrites += 1;
      if (command.constructor.name === "TransactWriteCommand" && JSON.stringify(command.input).includes('":to":"applied"')) throw unexpected();
      return send(command);
    };
    const applied = await broker.apply(id);
    expect(applied.status).toBe(200);
    expect(applied.body.change).toMatchObject({ changeId: id, status: "applied", methodUsed: "elicitation" });
    expect(limits(broker.db)).toMatchObject({ perPerson: 2 });
    expect(limitsWrites).toBe(1);
    expect(logged("admin_change.applied_unrecorded")).toEqual([expect.objectContaining({ changeId: id, traceId: TRACE, error: "InternalServerError" })]);
    // A retry of the same apply, or of the same request, makes no second change.
    expect((await broker.apply(id)).body.error).toMatchObject({ code: expect.any(String) as unknown });
    const again = await broker.propose(LIMITS, ["elicitation"], requestId);
    expect(changeId(again)).toBe(id);
    broker.db.send = send;
    expect(limitsWrites).toBe(1);
    expect(JSON.stringify([applied.body, lines])).not.toContain(PLANTED);
  });

  it("never echoes an unexpected error's own words from a change route: fixed words, and its name in the log", async () => {
    const broker = await createAdminChangeBroker();
    const id = changeId(await broker.propose(LIMITS));
    const send = broker.db.send;
    broker.db.send = async (command) => {
      if (command.constructor.name === "GetCommand" && JSON.stringify(command.input).includes(`ADMIN_CHANGE#${id}`)) throw unexpected();
      return send(command);
    };
    const answer = await broker.apply(id);
    broker.db.send = send;
    expect(answer.status).toBe(503);
    expect(answer.body.error).toEqual({ code: "RUNTIME_UNAVAILABLE", message: "Rovara met an unexpected error on this change request, so it may or may not have taken effect; check the change records before asking again" });
    expect(logged("admin_change.route_failed")).toEqual([expect.objectContaining({ traceId: TRACE, error: "InternalServerError" })]);
    expect(JSON.stringify([answer.body, lines])).not.toContain(PLANTED);
    expect(limits(broker.db)).toBeUndefined();
  });
});

// #1650: a change that names a project by name alone (a channel binding, a grant or a revision) reaches no project: it is refused when planned, and nothing is stored
// or written. A company's people make these changes on the company's own routes; #1662 removes these planners.
describe("a project change", () => {
  // #1650 (Slack): a binding is read only in the team's company's partition, through the company's Slack workspace (the unscoped `SLACK_BINDING#<team>` row is gone);
  // this harness has no company workspace, so the unbind finds no binding of the test channel and answers NOT_FOUND, before any administrator check.
  it("refuses a bind with NO_COMPANY_REFUSED and an unbind as not bound, audits both, and stores no change", async () => {
    const broker = await createAdminChangeBroker();
    const bindings = () => broker.db.find((item) => String(item.pk).includes("SLACK_BINDING#"));
    const before = bindings();
    const bind = await broker.propose({ kind: "bind_channel", channel: "C0LEDGER01", project: "payments" }, ["elicitation", "slack"]);
    expect(bind.status).toBe(403);
    expect(bind.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    const unbind = await broker.propose({ kind: "unbind_channel", channel: SLACK_CHANNEL }, ["elicitation", "slack"]);
    expect(unbind.status).toBe(404);
    expect(unbind.body.error).toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining("is not bound to any project") as unknown });
    expect(broker.db.find((item) => item.entityType === "ADMIN_CHANGE")).toEqual([]);
    expect(broker.db.find((item) => item.entityType === "ADMIN_CHANGE_AUDIT")).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "bind_channel", status: "failed", outcome: "failed", error: expect.objectContaining({ code: "FORBIDDEN" }) as unknown }),
      expect.objectContaining({ kind: "unbind_channel", status: "failed", outcome: "failed", error: expect.objectContaining({ code: "NOT_FOUND" }) as unknown }),
    ]));
    expect(bindings()).toEqual(before);
  });
});
