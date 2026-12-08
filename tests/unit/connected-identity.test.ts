// The one resolver's contract (identity-linking design 5.2, build PR C1): five answers, a reader per tool, a failed read is `unavailable` and never a refusal, and `not_member` is reserved
// (C1 reads no email, so it cannot tell a non-member from an account nobody linked).
import { describe, expect, it } from "vitest";
import type { ActorRef, OrgId, Principal } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import {
  answeredOrThrow, chatIdentityReader, connectedGithubAccountOf, githubIdentityReader, linearIdentityReader, resolveConnectedIdentity,
} from "../../packages/broker/src/core/people/connected-identity.js";
import { linkAccount } from "../../packages/broker/src/core/people/account-links.js";
import { linkGithubAccount, githubLinkReaderOver } from "../../packages/broker/src/core/people/github-links.js";
import { issueChannelLinkCode, redeemChannelLinkCode } from "../../packages/broker/src/core/channel/links.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const PERSON = "dev-a";
const WORKSPACE = "11111111-1111-4111-8111-1111111111aa";
const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const principal = (personId: string, companyId: OrgId = A): Principal => ({ companyId, personId, displayName: "Dana", roles: ["member"], provider: "hosted" });
const live = async (companyId: OrgId, personId: string) => (personId === PERSON ? principal(personId, companyId) : undefined);

describe("resolveConnectedIdentity", () => {
  it("answers `unavailable`, never a guess, for a tool the host does not serve", async () => {
    const answer = await resolveConnectedIdentity({}, { tool: "github", company: A, account: "7" });
    expect(answer.answer).toBe("unavailable");
  });

  it("thrown as it was, a failed read is the caller's to retry; every other answer passes through", () => {
    const cause = new Error("Rate exceeded");
    expect(() => answeredOrThrow({ answer: "unavailable", cause })).toThrow(cause);
    expect(answeredOrThrow({ answer: "needs_confirm", companyId: A })).toEqual({ answer: "needs_confirm", companyId: A });
  });
});

describe("the Linear reader", () => {
  const connected = { connection: async () => ({ status: "connected", organizationId: WORKSPACE }) };
  const account = (tenant = WORKSPACE) => ({ provider: "linear", tenant, accountId: "lin-user" });
  const link = (store: MemoryDocumentStore) => linkAccount(store, { companyId: A, provider: "linear", tenant: WORKSPACE, accountId: "lin-user", personId: PERSON, display: "Dana", linkedAt: "2026-12-07T10:00:00.000Z" });
  const ask = (store: MemoryDocumentStore, over: Partial<Parameters<typeof linearIdentityReader>[0]> = {}) =>
    resolveConnectedIdentity({ linear: linearIdentityReader({ store, connections: connected, principalOf: live, ...over }) }, { tool: "linear", company: A, account: account() });

  it("is linked for a live member of the connected workspace, with the person and the link time", async () => {
    const store = new MemoryDocumentStore(); await link(store);
    expect(await ask(store)).toEqual({ answer: "linked", companyId: A, personId: PERSON, via: "link", principal: principal(PERSON), linkedAt: "2026-12-07T10:00:00.000Z" });
  });

  it("needs a confirm for an account nobody linked, for a removed member and for a company that is not connected", async () => {
    const store = new MemoryDocumentStore(); await link(store);
    expect((await ask(new MemoryDocumentStore())).answer).toBe("needs_confirm");
    expect((await ask(store, { principalOf: async () => undefined })).answer).toBe("needs_confirm");
    expect((await ask(store, { connections: { connection: async () => ({ status: "disconnected", organizationId: WORKSPACE }) } })).answer).toBe("needs_confirm");
    expect((await ask(store, { connections: { connection: async () => undefined } })).answer).toBe("needs_confirm");
  });

  it("is an outsider for an account of another workspace, and a link made after the act is nobody for that act", async () => {
    const store = new MemoryDocumentStore(); await link(store);
    const read = { linear: linearIdentityReader({ store, connections: connected, principalOf: live }) };
    expect((await resolveConnectedIdentity(read, { tool: "linear", company: A, account: account("22222222-2222-4222-8222-2222222222bb") })).answer).toBe("outsider");
    expect((await resolveConnectedIdentity(read, { tool: "linear", company: A, account: account(), actAt: "2026-12-07T09:00:00.000Z" })).answer).toBe("needs_confirm");
    expect((await resolveConnectedIdentity(read, { tool: "linear", company: A, account: account(), actAt: "2026-12-07T11:00:00.000Z" })).answer).toBe("linked");
  });

  it("is `unavailable` with the cause when a read fails", async () => {
    const cause = new Error("Rate exceeded");
    const answer = await ask(new MemoryDocumentStore(), { store: { get: async () => { throw cause; } } });
    expect(answer).toEqual({ answer: "unavailable", cause });
  });
});

describe("the GitHub reader", () => {
  it("is linked for a live member, needs a confirm for an unlinked or removed one, and is `unavailable` on a failed read", async () => {
    const store = new MemoryDocumentStore();
    await linkGithubAccount(store, { companyId: A, githubUserId: "7", login: "dana", personId: PERSON, linkedAt: "2026-12-07T10:00:00.000Z" });
    const reader = (over: Partial<Parameters<typeof githubIdentityReader>[0]> = {}) => ({ github: githubIdentityReader({ links: githubLinkReaderOver(store), principalOf: live, ...over }) });
    expect(await resolveConnectedIdentity(reader(), { tool: "github", company: A, account: "7" })).toMatchObject({ answer: "linked", personId: PERSON, principal: principal(PERSON) });
    expect((await resolveConnectedIdentity(reader(), { tool: "github", company: A, account: "8" })).answer).toBe("needs_confirm");
    expect((await resolveConnectedIdentity(reader({ principalOf: async () => undefined }), { tool: "github", company: A, account: "7" })).answer).toBe("needs_confirm");
    const cause = new Error("Rate exceeded");
    expect(await resolveConnectedIdentity(reader({ links: { personOf: async () => { throw cause; } } }), { tool: "github", company: A, account: "7" })).toEqual({ answer: "unavailable", cause });
  });

  it("names a person's GitHub account only while they are a member", async () => {
    const store = new MemoryDocumentStore();
    await linkGithubAccount(store, { companyId: A, githubUserId: "7", login: "dana", personId: PERSON, linkedAt: "2026-12-07T10:00:00.000Z" });
    const links = githubLinkReaderOver(store);
    expect(await connectedGithubAccountOf({ accountOf: (c, p) => links.accountOf(c, p), principalOf: live }, A, PERSON)).toBe("7");
    expect(await connectedGithubAccountOf({ accountOf: (c, p) => links.accountOf(c, p), principalOf: async () => undefined }, A, PERSON)).toBeUndefined();
  });
});

describe("the chat adapter reader", () => {
  const actor: ActorRef = { channel: "examplechat", tenant: "teamA", userId: "user1" };
  it("is linked through the owner-made link, or through the host's own rule, and needs a confirm otherwise", async () => {
    const store = new MemoryDocumentStore();
    const deps = { store, orgId: A, now: () => NOW };
    const read = (personOf?: (orgId: OrgId, who: ActorRef) => Promise<string | undefined>) => resolveConnectedIdentity({ chat: chatIdentityReader({ store, now: () => NOW, personOf }) }, { tool: "chat", company: A, actor });
    expect((await read()).answer).toBe("needs_confirm");
    const { code } = await issueChannelLinkCode(deps, actor);
    await redeemChannelLinkCode(deps, "a".repeat(64), code);
    expect(await read()).toEqual({ answer: "linked", companyId: A, personId: "a".repeat(64), via: "link" });
    expect(await read(async () => "host-person")).toMatchObject({ answer: "linked", personId: "host-person" });
    expect((await read(async () => undefined)).answer).toBe("needs_confirm");
    const cause = new Error("Rate exceeded");
    expect(await read(async () => { throw cause; })).toEqual({ answer: "unavailable", cause });
  });
});
