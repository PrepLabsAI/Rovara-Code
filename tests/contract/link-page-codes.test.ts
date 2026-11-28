// The link page's codes (link-page-codes.ts): a company's own Slack codes first, then, where the deployment registered channel adapters, the install's adapter codes. Kept
// from the per-team split's tests when the split was removed (#1650).
import { describe, expect, it, vi } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { companyThenInstallLinkCodes, installAdapterLinkCodes } from "../../packages/broker/src/aws/link-page-codes.js";
import { issueLinkCode } from "../../packages/broker/src/aws/channel-links.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { loadSlackBroker, SLACK_TEAM } from "../support/slack-broker.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa";

describe("the link page's codes in the company handler", () => {
  it("serves the install's adapter codes exactly as the legacy page does", async () => {
    const links = { documentClient: new FakeDynamoDb() as never, stateTableName: "state", now: () => Date.parse("2026-11-17T12:00:00.000Z") };
    const { code } = await issueLinkCode(links, { channel: "acme", tenant: "tenant-1", userId: "user-1" });
    const install = installAdapterLinkCodes(links);
    const codes = companyThenInstallLinkCodes({ preview: async () => undefined, redeem: async () => { throw new Error("not company"); } }, install);
    expect(await codes.preview("person", code)).toMatchObject({ channel: "acme" });
    expect(await codes.redeem("person", code)).toMatchObject({ developerId: "person", actor: { channel: "acme", tenant: "tenant-1", userId: "user-1" } });
    expect(await codes.preview("person", code)).toBeUndefined();
  });

  const found = { channel: "slack", maskedUserId: "U0…00" };
  it("finds the company's own code first, then the install's adapter code, never both", async () => {
    const company = { preview: vi.fn(async (_p: string, code: string) => code === "company" ? found : undefined), redeem: vi.fn(async () => "company-link") };
    const install = { preview: vi.fn(async (code: string) => code === "install" ? { channel: "teams", maskedUserId: "x" } : undefined), redeem: vi.fn(async () => "install-link") };
    const codes = companyThenInstallLinkCodes(company, install);
    expect(await codes.preview("p", "company")).toEqual(found);
    expect(await codes.preview("p", "install")).toEqual({ channel: "teams", maskedUserId: "x" });
    expect(await codes.preview("p", "none")).toBeUndefined();
    expect(await codes.redeem("p", "company")).toBe("company-link");
    expect(install.redeem).not.toHaveBeenCalled();
    expect(await codes.redeem("p", "install")).toBe("install-link");
    expect(company.redeem).toHaveBeenCalledTimes(1);
  });
});

/** Company dependencies for the broker: SLACK_TEAM is company A's workspace. */
function companyWorld() {
  const store = new MemoryDocumentStore();
  return {
    workspaces: { store, getProject: async () => ({ companyId: A }), linkUrl: (code: string) => `https://example.test/review/link/${code}`,
      requireCompany: async (team: string): Promise<string> => { if (team === SLACK_TEAM) return A; throw Error("private"); } },
    companies: { companyOf: async () => undefined },
  };
}

describe("the broker's link page sources", () => {
  it("in company mode, serves the company's codes and, where adapters exist, the install's adapter codes", async () => {
    await loadSlackBroker();
    // The same module the harness loaded (its environment is set), typed.
    const module = await import("../../packages/broker/src/aws/broker.js");
    const db = new FakeDynamoDb();
    const links = { documentClient: db as never, stateTableName: "state", now: Date.now };
    const { code } = await issueLinkCode(links, { channel: "acme", tenant: "tenant-1", userId: "user-1" });
    const deps = { ...companyWorld(), documentClient: db, tableName: "state", channelAdapters: {} };
    const sources = module.channelLinkRouteDependencies(deps as never);
    expect(sources.channelLinks).toBeUndefined();
    expect(await sources.channelLinkCodes!.preview("person", code)).toMatchObject({ channel: "acme" });
    const { channelAdapters: _none, ...withoutAdapters } = deps; void _none;
    expect(await module.channelLinkRouteDependencies(withoutAdapters as never).channelLinkCodes!.preview("person", code)).toBeUndefined();
  });
});
