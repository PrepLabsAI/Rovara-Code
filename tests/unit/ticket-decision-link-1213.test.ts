// CONNECTORS (owner decision 2026-12-13): a Jira account link an ADMIN made serves intake and attribution (who asked for the work), never a decision. Approve, reject, ask for changes, answer, merge and stop from a ticket comment need a link the member made
// or confirmed. Held here: the link rows (confirm sets both rows, only the member's own, stale confirms change nothing), the press (an unconfirmed link presses nothing and says so in fixed words; the door is never asked), the hosted intake end to end
// (an admin link cannot approve, a confirmed one can, a self link can, intake's own reading of the account still names the member).
import { describe, expect, it, vi } from "vitest";
import type { OrgId, Principal } from "@agentx/contracts";
import { OUTBOX_PENDING_INDEX } from "@agentx/contracts";
import { pendingEvents } from "../support/staged-events.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { accountLinkOf, confirmAccountLink, linkAccount, linkMayDecide, personAccountLink } from "../../packages/broker/src/core/people/account-links.js";
import { NOT_CONFIRMED_WORDS, pressFromTicketComment, type PressCaller } from "../../packages/broker/src/core/sources/ticket-press.js";
import { jiraAccountResolver } from "../../packages/broker/src/core/sources/jira-identity.js";
import { createHostedIntake, intakeFenceKeyOf, type HostedIntakeCompany } from "../../packages/broker/src/aws/hosted-intake.js";

vi.mock("../../packages/broker/src/core/sessions/bindings.js", async (original) => ({ ...(await original<object>()), sessionForSurface: async () => ({ sessionId: "ses_1", subject: { kind: "task", taskId: "11111111-2222-4333-8444-555555555555" } }) }));

const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const SITE = "acme.atlassian.net";
const AT = "2026-12-13T10:00:00.000Z";
const LATER = "2026-12-13T11:00:00.000Z";
const MAYA = "a".repeat(64);
const BO = "b".repeat(64);
const ACCT = { provider: "jira", tenant: SITE, accountId: "712020:maya" };
const link = (store: MemoryDocumentStore, over: Partial<Parameters<typeof linkAccount>[1]> = {}) => linkAccount(store, { companyId: A, ...ACCT, personId: MAYA, display: "Maya", linkedAt: AT, ...over });
const newStore = () => new MemoryDocumentStore({ indexes: [OUTBOX_PENDING_INDEX] });

describe("the link rows", () => {
  it("a link the member made decides; an admin's does not until the member confirms it, on both rows, once, audited by person ids only", async () => {
    const store = newStore();
    await link(store, { via: "admin" });
    const before = (await accountLinkOf(store, A, ACCT))!;
    expect(before).toMatchObject({ via: "admin" });
    expect(linkMayDecide(before)).toBe(false);
    expect(await confirmAccountLink(store, A, MAYA, "jira", { at: LATER, actor: MAYA })).toBe("confirmed");
    expect(linkMayDecide((await accountLinkOf(store, A, ACCT))!)).toBe(true);
    expect(linkMayDecide((await personAccountLink(store, A, MAYA, "jira"))!)).toBe(true);
    expect(await confirmAccountLink(store, A, MAYA, "jira", { at: LATER, actor: MAYA })).toBe("already");
    const events = await pendingEvents(store, A);
    expect(events.filter((event) => event.action === "tracker.account_confirmed").map((event) => [event.actor.id, event.targets?.[0]?.id])).toEqual([[MAYA, MAYA]]);
    expect(JSON.stringify(events)).not.toContain("712020:maya");
  });

  it("a member's own link needs no confirm; a person with no link has nothing to confirm; another member's confirm reaches nothing of Maya's", async () => {
    const store = newStore();
    await link(store, { via: "self" });
    expect(linkMayDecide((await accountLinkOf(store, A, ACCT))!)).toBe(true);
    expect(await confirmAccountLink(store, A, MAYA, "jira", { at: LATER, actor: MAYA })).toBe("already");
    expect(await confirmAccountLink(store, A, BO, "jira", { at: LATER, actor: BO })).toBe("none");
    const other = newStore();
    await link(other, { via: "admin" });
    expect(await confirmAccountLink(other, A, BO, "jira", { at: LATER, actor: BO })).toBe("none");
    expect(linkMayDecide((await accountLinkOf(other, A, ACCT))!)).toBe(false);
  });

  it("a confirm on one row alone (copied or left over) decides nothing: both rows must agree", async () => {
    const store = newStore();
    await link(store, { via: "admin" });
    const key = { pk: `ORG#${A}#ACCOUNT_LINK`, sk: `ACCT#jira#${SITE}#712020:maya` };
    const row = (await store.get(key))!;
    await store.put({ item: { ...row, confirmedAt: LATER } });
    expect(await personAccountLink(store, A, MAYA, "jira")).toBeUndefined();
  });
});

describe("the press", () => {
  const door = () => {
    const calls: string[] = [];
    return { calls, door: { taskActions: async () => { calls.push("offers"); return []; }, taskAction: async () => { calls.push("action"); throw new Error("never"); } } };
  };
  const input = (over = {}) => ({ connector: "jira", tenant: SITE, accountId: "712020:maya", taskId: "11111111-2222-4333-8444-555555555555", ticket: { key: "PAY-7", container: "PAY" }, commentId: "10001", text: "approve", caller: undefined as PressCaller | undefined, ...over });

  it.each(["approve", "reject: no", "changes: smaller", "answer: yes", "merge confirm", "stop"])("an unconfirmed link presses nothing for %j, says so in the fixed words, and the door is never asked", async (text) => {
    const w = door();
    expect(await pressFromTicketComment(w.door, input({ text, unconfirmed: true }))).toEqual({ outcome: "refused", reason: "not_confirmed", said: NOT_CONFIRMED_WORDS });
    expect(w.calls).toEqual([]);
  });

  it("an account nobody linked still says it is not linked", async () => {
    const w = door();
    expect(await pressFromTicketComment(w.door, input())).toMatchObject({ outcome: "refused", reason: "not_linked" });
  });
});

describe("the hosted intake: who may decide from a Jira comment", () => {
  async function world(via: "self" | "admin", confirm: boolean) {
    const store = newStore();
    await link(store, { via });
    if (confirm) await confirmAccountLink(store, A, MAYA, "jira", { at: LATER, actor: MAYA });
    const maya = { personId: MAYA, companyId: A, displayName: "Maya" } as unknown as Principal;
    const principalOf = async (_org: string, personId: string) => (personId === MAYA ? maya : undefined);
    const connections = { connection: async () => ({ state: "working", tenantId: SITE }) as never };
    const resolver = jiraAccountResolver({ store, connections, principalOf });
    const performed: Array<{ actor: unknown; actionId: string; mode: string }> = [];
    const company: HostedIntakeCompany = { store, access: { checkStart: async () => ({ allowed: true }) }, flow: { deps: {} as never, start: (async () => ({})) as never }, identity: { getPrincipal: async (_org: OrgId, personId: string) => principalOf("", personId) }, audit: { record: async () => undefined } };
    const intake = createHostedIntake({
      connections: { connection: async () => undefined }, fenceKey: intakeFenceKeyOf("k"), now: () => Date.parse(LATER), log: () => undefined, companyFor: async () => company,
      accountResolvers: { jira: async (companyId, account, principals, readStore) => await jiraAccountResolver({ store: readStore, connections, principalOf: principals })(companyId, account) },
      door: () => ({
        taskActions: async () => [{ id: "plan.approve", label: "Approve", risk: "routine", needsDialog: false, binding: { revision: 1 } }] as never,
        taskAction: async (_caller: unknown, press: { mode: string; actionId: string; actor: unknown }) => {
          performed.push({ mode: press.mode, actionId: press.actionId, actor: press.actor });
          return press.mode === "describe" ? { mode: "describe", description: { status: "ok", label: "Approve", spec: { fields: [] }, binding: { revision: 1 } } } : { mode: "perform", result: { status: "done", said: "Plan approved." } };
        },
      }) as never,
    });
    const press = () => intake.pressFromComment(A, { connector: "jira", tenant: SITE, accountId: "712020:maya", ticket: { id: "PAY-7", url: `https://${SITE}/browse/PAY-7`, container: "PAY" }, commentId: "10001", text: "approve" });
    return { press, performed, resolver, intake };
  }

  it("an admin's link cannot approve: refused in the fixed words, nothing is pressed; yet the same account still names the member for intake and attribution", async () => {
    const w = await world("admin", false);
    expect(await w.press()).toEqual({ outcome: "refused", reason: "not_confirmed", said: NOT_CONFIRMED_WORDS });
    expect(w.performed).toEqual([]);
    expect((await w.resolver(A, ACCT))?.personId).toBe(MAYA);
    expect(await w.intake.intakeFor(A)).toBeDefined();
  });

  it("the same link, once the member has confirmed it, approves as that member", async () => {
    const w = await world("admin", true);
    expect(await w.press()).toEqual({ outcome: "done", said: "Plan approved." });
    expect(w.performed.map((call) => [call.mode, call.actionId])).toEqual([["describe", "plan.approve"], ["perform", "plan.approve"]]);
  });

  it("a link the member made themselves approves without a confirm", async () => {
    const w = await world("self", false);
    expect(await w.press()).toMatchObject({ outcome: "done" });
  });
});
