// Spec 062 FR-020, FR-024: registering channel adapters and binding their spaces, administrators only.
// #1650: the adapter and binding routes find each project by name alone (no company), so a registration, a binding and a delete that reach a project are refused
// (NO_COMPANY_REFUSED) until they move to the company layout; what is checked before any project is read still answers as it did.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerChannelAdapter } from "../../packages/broker/src/aws/channel-adapters.js";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { call, createBroker, loadSlackBroker } from "../support/slack-broker.js";

const admin = { subject: "admin-subject", admin: true };
const developer = { subject: "admin-subject", admin: false };
const registration = {
  callbackUrl: "https://adapter.example.com/rovara",
  capabilities: { threads: false, buttons: 3, edits: false, maxTextLength: 4096, proactive: false },
  projects: ["payments"],
};
/** An adapter registered for payments before #1650, as the state table holds it. */
const storedAdapter = {
  pk: "CHANNEL_ADAPTERS", sk: "CHANNEL#whatsapp", entityType: "CHANNEL_ADAPTER", channel: "whatsapp", ...registration, stepUp: ["plan_approval", "admin"],
  secretName: "agentx/test/channel-adapter/whatsapp", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", updatedBy: "admin",
};

beforeAll(async () => { await loadSlackBroker(); });

function setup(options: { channelAdapters?: boolean } = {}) {
  const secrets = new Map<string, string>();
  const put = vi.fn(async (name: string, value: string) => { secrets.set(name, value); });
  const harness = createBroker(options.channelAdapters === false ? {} : { extra: { channelAdapters: { secretPrefix: "agentx/test/", secrets: { put } } } });
  const as = (user: typeof admin, method: string, path: string, body?: unknown) => call(harness.handler, { method, path, user, ...(body === undefined ? {} : { body }) });
  return { ...harness, secrets, put, as };
}

describe("registering an adapter (FR-020)", () => {
  it("is not found in a deployment without channel adapters", async () => {
    const { as } = setup({ channelAdapters: false });
    expect((await as(admin, "PUT", "/v1/admin/channels/whatsapp", registration)).status).toBe(404);
  });

  it("refuses a registration, a space binding and a delete that name a project by name alone (#1650), and writes nothing", async () => {
    const { as, db, put } = setup();
    const refused = await as(admin, "PUT", "/v1/admin/channels/whatsapp", registration);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    expect(db.get("CHANNEL_ADAPTERS", "CHANNEL#whatsapp")).toBeUndefined();
    db.set(storedAdapter);
    for (const [method, path, body] of [
      ["PUT", "/v1/admin/channels/whatsapp/bindings/%2B14155550100/group%3DAbC-12_x", { projectName: "payments" }],
      ["DELETE", "/v1/admin/channels/whatsapp", undefined],
    ] as const) {
      const answer = await as(admin, method, path, body);
      expect(answer.status, `${method} ${path}`).toBe(403);
      expect(answer.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    }
    expect(put).not.toHaveBeenCalled();
    expect(db.get("CHANNEL_ADAPTERS", "CHANNEL#whatsapp")).toEqual(storedAdapter);
    expect(db.find((item) => item.entityType === "CHANNEL_BINDING")).toEqual([]);
  });

  it.each([
    ["a person without the administrator claim", developer, registration, 403],
    ["an http callback", admin, { ...registration, callbackUrl: "http://adapter.example.com/rovara" }, 400],
  ])("refuses %s", async (_name, user, body, status) => {
    const { as, put } = setup();
    expect((await as(user, "PUT", "/v1/admin/channels/whatsapp", body)).status).toBe(status);
    expect(put).not.toHaveBeenCalled();
  });

  it("refuses to register slack, which is built in", async () => {
    const { as } = setup();
    expect((await as(admin, "PUT", "/v1/admin/channels/slack", registration)).status).toBe(400);
  });
});

describe("binding an adapter's space (FR-024)", () => {
  it("refuses a space of an unregistered adapter, and a project the adapter is not registered for", async () => {
    const { as, db } = setup();
    const path = "/v1/admin/channels/whatsapp/bindings/%2B14155550100/group%3DAbC-12_x";
    expect((await as(admin, "PUT", path, { projectName: "payments" })).status).toBe(404);
    db.set(storedAdapter);
    expect((await as(admin, "PUT", path, { projectName: "other" })).status).toBe(403);
  });

  it("refuses a tenant or space with a slash", async () => {
    const { as } = setup();
    expect((await as(admin, "PUT", "/v1/admin/channels/whatsapp/bindings/a%2Fb/space", { projectName: "payments" })).status).toBe(400);
  });
});

describe("registering concurrently and failing part-way", () => {
  const deps = (documentClient: unknown, put: (name: string, value: string) => Promise<void>) => ({
    documentClient: documentClient as never, tableName: "state", channelAdapters: { secretPrefix: "agentx/test/", secrets: { put } },
    requireAdministrator: async () => undefined, requireProject: async () => undefined,
  });

  it("never overwrites the secret another administrator was just given", async () => {
    const db = new FakeDynamoDb();
    const put = vi.fn(async () => undefined);
    // The racing registration read no adapter, and the winner's record landed before its write.
    const stale = { send: async (command: { constructor: { name: string }; input: { Key?: { pk?: string } } }) =>
      (command.constructor.name === "GetCommand" && command.input.Key?.pk === "CHANNEL_ADAPTERS" ? {} : db.send(command)) };
    db.set({ pk: "CHANNEL_ADAPTERS", sk: "CHANNEL#whatsapp", entityType: "CHANNEL_ADAPTER", channel: "whatsapp", winner: true });
    await expect(registerChannelAdapter(deps(stale, put), { isAdministrator: true, ownerKey: "admin" } as never, "whatsapp", registration)).rejects.toMatchObject({ code: "CHANGE_STALE" });
    expect(put).not.toHaveBeenCalled();
    expect(db.get("CHANNEL_ADAPTERS", "CHANNEL#whatsapp")).toMatchObject({ winner: true });
  });

  it("says how to recover when the record is saved but the secret write fails", async () => {
    const db = new FakeDynamoDb();
    const put = vi.fn(async () => { throw new Error("AccessDenied"); });
    await expect(registerChannelAdapter(deps(db, put), { isAdministrator: true, ownerKey: "admin" } as never, "whatsapp", registration))
      .rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringContaining("rotate=true") as unknown });
    expect(db.get("CHANNEL_ADAPTERS", "CHANNEL#whatsapp")).toMatchObject({ channel: "whatsapp", projects: ["payments"] });
  });
});
