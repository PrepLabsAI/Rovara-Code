// A sign-in outcome is an audit event (EVENTS-3). Nothing changes beside it, so the staged outbox row is the whole save: it must land in the State table (the one the relay reads), under the one id prefix the sign-in role may write,
// bound for the audit queue and nothing else, and carry no credential material.
import { expect, it } from "vitest";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { EVENTS_AUDIT_QUEUE, OUTBOX_PENDING_INDEX } from "@agentx/contracts";
import { COMPANY_SIGN_IN_METHODS, createCompanySignInAuditWriter } from "../../packages/broker/src/developer/company-signin-audit.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const capture = () => {
  const sent: Array<{ table: string; item: Record<string, unknown> }> = [];
  const writer = createCompanySignInAuditWriter({ tableName: "state-table", now: () => Date.parse("2026-11-19T18:00:00.000Z"), documentClient: { async send(command: unknown) {
    expect(command).toBeInstanceOf(PutCommand);
    sent.push({ table: (command as PutCommand).input.TableName!, item: (command as PutCommand).input.Item as Record<string, unknown> });
    return {};
  } } });
  return { sent, writer };
};

it("stages one outbox row in the State table for the audit queue, with a `signin_` id, and no sign-in credential material", async () => {
  const { sent, writer } = capture();
  await writer({ companyId: COMPANY, developerId: "a".repeat(64), method: "web", outcome: "succeeded", token: "credential-canary" } as never);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.table).toBe("state-table");
  expect(sent[0]!.item).toMatchObject({ entityType: "OUTBOX", queue: EVENTS_AUDIT_QUEUE, status: "PENDING", companyId: COMPANY, id: expect.stringMatching(/^signin_[0-9a-f-]{36}$/u) as unknown, pk: expect.stringMatching(/^ORG#org_aaaaaaaaaaaaaaaaaaaa#OUTBOX#signin_/u) as unknown, [OUTBOX_PENDING_INDEX.partitionAttribute]: `EVENTS#${COMPANY}` });
  expect(sent[0]!.item["body"]).toMatchObject({ v: 2, company: COMPANY, time: "2026-11-19T18:00:00.000Z", action: "signin.succeeded", outcome: { result: "success" }, actor: { type: "person", id: "a".repeat(64) }, client: { kind: "web", via: "web" } });
  const serialized = JSON.stringify(sent);
  expect(serialized).not.toContain("credential-canary");
  for (const field of ["token", "code", "cookie", "secret", "email", "ip", "authorization"]) expect(serialized.toLowerCase()).not.toContain(`"${field}"`);
});

it("records only a fixed cause for a failed sign-in", async () => {
  const { sent, writer } = capture();
  await writer({ companyId: COMPANY, developerId: "a".repeat(64), method: "invite", outcome: "refused", cause: "not_invited" });
  expect(sent[0]!.item["body"]).toMatchObject({ action: "signin.refused", outcome: { result: "denied", reason: "not_invited" }, client: { via: "invite" } });
});

it("records success and failure for every supported sign-in method", async () => {
  const { sent, writer } = capture();
  for (const method of COMPANY_SIGN_IN_METHODS) {
    await writer({ companyId: COMPANY, developerId: "a".repeat(64), method, outcome: "succeeded" });
    await writer({ companyId: COMPANY, developerId: "a".repeat(64), method, outcome: "refused", cause: "sign_in_failed" });
  }
  const bodies = sent.map((one) => one.item["body"] as { action: string; client: { via: string } });
  expect(bodies).toHaveLength(COMPANY_SIGN_IN_METHODS.length * 2);
  for (const method of COMPANY_SIGN_IN_METHODS) expect(bodies.filter((body) => body.client.via === method).map((body) => body.action)).toEqual(["signin.succeeded", "signin.refused"]);
});

it("refuses input it does not recognise before writing anything", async () => {
  const { sent, writer } = capture();
  for (const bad of [{ companyId: "org_x" }, { developerId: "short" }, { method: "carrier-pigeon" }, { outcome: "refused" }, { outcome: "succeeded", cause: "not_invited" }]) {
    await expect(writer({ companyId: COMPANY, developerId: "a".repeat(64), method: "web", outcome: "succeeded", ...bad } as never)).rejects.toThrow(TypeError);
  }
  expect(sent).toEqual([]);
});
