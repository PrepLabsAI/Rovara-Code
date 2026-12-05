// The Slack Lambda's role must allow every State-table write (and read) the direct message path performs, by key prefix. A direct message (slack-direct-front.ts) claims its event with a conditional put and gives the claim back
// with a delete; the role once held reads only, so every direct message was a 500 with nothing in the log. This test runs the real front against a recording store, in each way a direct message can go (taken, repeated, not taken by
// the broker, from a person Rovara does not know), then evaluates every recorded operation against the SYNTHESIZED role policies the way IAM does: the action matches a granted pattern, the resource is the State table, and the
// key (dynamodb:LeadingKeys) matches a granted StringLike pattern. It fails when a statement is missing, and the same evaluator is shown to refuse when the claim grant is taken away.
import { createHmac } from "node:crypto";
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DocumentStoreError, type DocumentKey, type DocumentStore, type TransactItem } from "@agentx/contracts";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createSlackAdapterFront } from "../../packages/broker/src/aws/slack-ingress.js";
import { slackRequestWorkspace } from "../../packages/broker/src/aws/slack-person.js";
import { developerIdForSlackUser } from "../../packages/broker/src/aws/admin-actions.js";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";

skipLambdaBundling();

type Resource = { Type: string; Properties: Record<string, unknown> };
type Statement = { Effect: string; Action: string | string[]; Resource: unknown; Condition?: Record<string, Record<string, unknown>> };
type TemplateJson = { Resources: Record<string, Resource> };
type Operation = { action: string; pk: string; sk?: string };

const controlPlane = (env: string | undefined): TemplateJson => {
  const app = buildAgentXApp(env === undefined ? {} : { agentxEnv: env });
  const name = env === undefined ? "AgentXControlPlane" : `agentx-${env}-control-plane`;
  return Template.fromStack(app.node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === name)!).toJSON() as TemplateJson;
};
const logicalId = (id: string) => id.replace(/[0-9A-F]{8}$/u, "");
const only = (template: TemplateJson, prefix: string, type: string): string => {
  const found = Object.entries(template.Resources).filter(([id, resource]) => logicalId(id) === prefix && resource.Type === type).map(([id]) => id);
  expect(found, prefix).toHaveLength(1);
  return found[0]!;
};
const glob = (pattern: string, flags = "u") => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, flags);

/** The Slack Lambda's Allow statements on the State table (or on `*`), from every policy attached to its role, with the policy each came from. */
function ingressStatements(template: TemplateJson): Array<{ policy: string; statement: Statement }> {
  const roleId = ((template.Resources[only(template, "SlackIngress", "AWS::Lambda::Function")]!.Properties.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"])[0];
  const stateId = only(template, "State", "AWS::DynamoDB::Table");
  const found: Array<{ policy: string; statement: Statement }> = [];
  for (const [id, resource] of Object.entries(template.Resources)) {
    if (resource.Type !== "AWS::IAM::Policy" || !(resource.Properties.Roles as Array<{ Ref: string }>).some((role) => role.Ref === roleId)) continue;
    for (const statement of (resource.Properties.PolicyDocument as { Statement: Statement[] }).Statement) {
      if (statement.Effect === "Allow" && (JSON.stringify(statement.Resource).includes(stateId) || [statement.Resource].flat().includes("*"))) found.push({ policy: logicalId(id), statement });
    }
  }
  return found;
}

/**
 * Whether IAM would allow `action` on the State item with partition key `pk` under these statements. A statement counts only when its whole condition is one this evaluator understands (LeadingKeys StringLike with
 * the Null guard); a statement with any other condition (an attribute projection, say) is never taken as allowing, so a read or write it does not fit is reported as not covered.
 */
function allows(statements: ReadonlyArray<{ statement: Statement }>, action: string, pk: string): boolean {
  return statements.some(({ statement }) => {
    if (![statement.Action].flat().some((pattern) => glob(pattern, "iu").test(action))) return false;
    const condition = statement.Condition ?? {};
    const operators = Object.keys(condition);
    if (operators.some((operator) => operator !== "ForAllValues:StringLike" && operator !== "Null")) return false;
    const keys = condition["ForAllValues:StringLike"]?.["dynamodb:LeadingKeys"];
    if (keys === undefined) return true;
    return [keys].flat().some((pattern) => glob(pattern as string).test(pk));
  });
}

const A = "org_aaaaaaaaaaaaaaaaaaaa";
const TEAM = "T0AAAAAAA", USER = "U0SHARED00", DM = "D0DIRECT00", BOT = "U0ROVARABOT";
const TS = "1700000000.000001";
const NOW = Date.parse("2026-11-15T12:00:00.000Z"), SECRET = "direct-message-signature";
const native = developerIdForSlackUser(USER);

const READS = ["get", "getMany"] as const;
const WRITES = ["put", "update", "delete"] as const;

/** A memory store that records the DynamoDB action and partition key of everything the front asks of it. */
function recordingStore(): { store: DocumentStore; operations: Operation[] } {
  const inner = new MemoryDocumentStore();
  const operations: Operation[] = [];
  const transactAction: Record<TransactItem["kind"], string> = { put: "dynamodb:PutItem", update: "dynamodb:UpdateItem", delete: "dynamodb:DeleteItem", check: "dynamodb:ConditionCheckItem" };
  const store = new Proxy(inner, { get(target, field) {
    const value = (target as unknown as Record<PropertyKey, unknown>)[field];
    if (typeof value !== "function") return value;
    const run = value.bind(target) as (...args: unknown[]) => unknown;
    if ((READS as readonly PropertyKey[]).includes(field)) return (arg: DocumentKey | DocumentKey[]) => { for (const key of [arg].flat()) operations.push({ action: "dynamodb:GetItem", pk: key.pk }); return run(arg); };
    if ((WRITES as readonly PropertyKey[]).includes(field)) return (request: { item?: DocumentKey; key?: DocumentKey }) => { operations.push({ action: `dynamodb:${{ put: "PutItem", update: "UpdateItem", delete: "DeleteItem" }[String(field) as "put"]}`, pk: (request.item ?? request.key)!.pk, sk: (request.item ?? request.key)!.sk }); return run(request); };
    if (field === "transact") return (items: readonly TransactItem[]) => { for (const item of items) operations.push({ action: transactAction[item.kind], pk: ("item" in item ? item.item : item.key).pk }); return run(items); };
    return run;
  } }) as DocumentStore;
  return { store, operations };
}

function signed(payload: unknown) {
  const body = JSON.stringify(payload);
  const timestamp = String(NOW / 1000);
  return { body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}` }, requestContext: { http: { method: "POST" } } };
}

/** The front as the Slack Lambda wires it: the link notice is the broker's to write (no State write here), so it is given as a delegated notice. */
function frontWith(options: { linked: boolean; handOff: () => Promise<{ outcome: "captured"; notice: "note_saved" }>; checkFails?: boolean }) {
  const { store, operations } = recordingStore();
  const members = new Map(options.linked ? [[native, A]] : []);
  const workspaces = { store, getProject: async () => ({ companyId: A }), linkUrl: (code: string) => `https://example.test/review/link/${code}`, linkNotice: async () => "link your account: Open in Rovara: https://example.test/review/link/x",
    requireCompany: async (): Promise<string> => { if (options.checkFails === true && slackRequestWorkspace.getStore() !== undefined) throw new Error("directory down"); return A; }, tokenForEvent: async () => ({ companyId: A, token: slackTokens(TEAM).bot }) };
  const handler = createSlackAdapterFront({ workspaces, companies: { companyOf: async (id: string) => members.get(id) }, secrets: async () => ({ signingSecret: SECRET }), now: () => NOW, isRovaraThread: async () => false,
    handOff: async () => undefined, direct: { handOff: options.handOff, post: vi.fn(async () => undefined) }, log: () => undefined });
  const send = (eventId: string) => handler(signed({ type: "event_callback", event_id: eventId, team_id: TEAM, api_app_id: "A0ROVARA", authorizations: [{ user_id: BOT, is_bot: true }],
    event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "also log the request id" } }));
  return { operations, send };
}

/** Every way a direct message goes, so every write the path can make is recorded. */
async function directMessageOperations(): Promise<Operation[]> {
  const taken = frontWith({ linked: true, handOff: async () => ({ outcome: "captured", notice: "note_saved" }) });
  expect((await taken.send("EvIAM0001")).statusCode).toBe(200);
  expect((await taken.send("EvIAM0001")).statusCode).toBe(200);
  const refused = frontWith({ linked: true, handOff: async () => { throw new Error("broker down"); } });
  expect((await refused.send("EvIAM0002")).statusCode).toBe(500);
  const unknown = frontWith({ linked: false, handOff: async () => ({ outcome: "captured", notice: "note_saved" }) });
  expect((await unknown.send("EvIAM0003")).statusCode).toBe(200);
  const unchecked = frontWith({ linked: true, handOff: async () => ({ outcome: "captured", notice: "note_saved" }), checkFails: true });
  expect((await unchecked.send("EvIAM0004")).statusCode).toBe(200);
  return [...taken.operations, ...refused.operations, ...unknown.operations, ...unchecked.operations];
}

let named: TemplateJson;
let legacy: TemplateJson;
let operations: Operation[];
beforeAll(async () => {
  named = controlPlane("staging");
  legacy = controlPlane(undefined);
  operations = await directMessageOperations();
}, 240_000);

describe("the Slack Lambda's role covers every State-table operation of the direct message path", () => {
  it("performs the claim and its release, and nothing else that writes, on one key family (positive control for the checks below)", () => {
    const writes = operations.filter(({ action }) => action !== "dynamodb:GetItem");
    expect([...new Set(writes.map(({ action }) => action))].sort()).toEqual(["dynamodb:DeleteItem", "dynamodb:PutItem"]);
    expect(new Set(writes.map(({ pk }) => pk.replace(/#[A-Za-z0-9._-]+$/u, "#<event>")))).toEqual(new Set([`ORG#${A}#CHANNEL_CLAIM#slack/DIRECT_EVENT#<event>`]));
    // The failure reply's once-only marker (sort key REPLY) is put beside the claim, in the same partition, after a refused hand-off and after a person who could not be checked.
    const markers = writes.filter(({ sk }) => sk === "REPLY");
    expect(markers.map(({ action }) => action)).toEqual(["dynamodb:PutItem", "dynamodb:PutItem"]);
    expect(markers.map(({ pk }) => pk).sort()).toEqual([`ORG#${A}#CHANNEL_CLAIM#slack/DIRECT_EVENT#EvIAM0002`, `ORG#${A}#CHANNEL_CLAIM#slack/DIRECT_EVENT#EvIAM0004`]);
    // The person's link row is the one thing it reads from the store.
    expect(new Set(operations.filter(({ action }) => action === "dynamodb:GetItem").map(({ pk }) => pk))).toEqual(new Set([`ORG#${A}#CHANNEL_LINK#slack/${TEAM}`]));
  });

  for (const [label, template] of [["a named environment", () => named], ["the deployment that predates environments", () => legacy]] as const) {
    it(`allows each recorded write and read, by action and key prefix, in ${label}`, () => {
      const statements = ingressStatements(template());
      expect(statements.length).toBeGreaterThan(0);
      const refused = operations.filter(({ action, pk }) => !allows(statements, action, pk));
      expect(refused, "State operations of the direct message path the Slack Lambda's role does not allow").toEqual([]);
    });

    it(`has the evaluator refuse those writes when the direct claim grant is absent, in ${label} (it would have caught the silent 500)`, () => {
      const without = ingressStatements(template()).filter(({ policy }) => policy !== "SlackCompanyModeSlackIngressDirectClaims");
      expect(without.length).toBeLessThan(ingressStatements(template()).length);
      const refused = operations.filter(({ action, pk }) => !allows(without, action, pk));
      expect([...new Set(refused.map(({ action }) => action))].sort()).toEqual(["dynamodb:DeleteItem", "dynamodb:PutItem"]);
    });
  }

  it("grants exactly PutItem and DeleteItem on the direct event claim prefix, by key, and no other write on any key", () => {
    const writes = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem", "dynamodb:TransactWriteItems", "dynamodb:ConditionCheckItem", "dynamodb:PartiQLInsert", "dynamodb:PartiQLUpdate", "dynamodb:PartiQLDelete"];
    for (const template of [named, legacy]) {
      const statements = ingressStatements(template);
      const writing = statements.filter(({ statement }) => writes.some((write) => [statement.Action].flat().some((pattern) => glob(pattern, "iu").test(write))));
      // The other write is the header-driven scopes refresh's one UpdateItem on the install record (slack-scopes-refresh-iam.test.ts pins it); the claim grant is this one's own.
      expect(writing.map(({ policy }) => policy)).toEqual(["SlackCompanyModeSlackIngressDirectClaims", "SlackCompanyModeSlackIngressInstallScopes"]);
      const claims = writing.filter(({ policy }) => policy === "SlackCompanyModeSlackIngressDirectClaims");
      const statement = claims[0]!.statement;
      expect(statement.Action).toEqual(["dynamodb:PutItem", "dynamodb:DeleteItem"]);
      expect(statement.Condition).toStrictEqual({ "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["ORG#org_????????????????????#CHANNEL_CLAIM#slack/DIRECT_EVENT#*"] }, Null: { "dynamodb:LeadingKeys": "false" } });
      // What the pattern lets in: this company-id shape's direct event claims, and no other claim family, row or partition.
      expect(allows(claims, "dynamodb:PutItem", "ORG#org_demoaaaaaaaaaaaaaaaa#CHANNEL_CLAIM#slack/DIRECT_EVENT#Ev0123")).toBe(true);
      expect(allows(claims, "dynamodb:DeleteItem", "ORG#org_demoaaaaaaaaaaaaaaaa#CHANNEL_CLAIM#slack/DIRECT_EVENT#Ev0123")).toBe(true);
      expect(allows(claims, "dynamodb:UpdateItem", "ORG#org_demoaaaaaaaaaaaaaaaa#CHANNEL_CLAIM#slack/DIRECT_EVENT#Ev0123")).toBe(false);
      for (const key of ["ORG#org_demoaaaaaaaaaaaaaaaa#CHANNEL_CLAIM#slack/LINK_NOTICE#T0AAAAAAA/U0SHARED00", "ORG#org_demoaaaaaaaaaaaaaaaa#CHANNEL_CLAIM#slack/OUTSIDER_NOTICE#T0AAAAAAA/C0/1.2",
        "ORG#org_demoaaaaaaaaaaaaaaaa#CHANNEL_LINK#slack/T0AAAAAAA", "ORG#org_short#CHANNEL_CLAIM#slack/DIRECT_EVENT#Ev0123", "CHANNEL_CLAIM#slack/DIRECT_EVENT#Ev0123", "SLACK_TEAM#T0AAAAAAA", "TASK_ENGINE#t1"]) {
        expect(allows(claims, "dynamodb:PutItem", key), key).toBe(false);
        expect(allows(claims, "dynamodb:DeleteItem", key), key).toBe(false);
      }
    }
  });
});

describe("a claim the store refuses is logged (it was a 500 with nothing in the log)", () => {
  it("logs the error's name, code and AWS error name, and nothing from the message, a token or the claim's key", async () => {
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const refusing = new Proxy(new MemoryDocumentStore(), { get(target, field) {
      if (field === "put") return async () => { throw new DocumentStoreError("unavailable", "the put failed: AccessDeniedException"); };
      const value = (target as unknown as Record<PropertyKey, unknown>)[field];
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    } }) as DocumentStore;
    const members = new Map([[native, A]]);
    const workspaces = { store: refusing, getProject: async () => ({ companyId: A }), linkUrl: () => "https://example.test/x", requireCompany: async (): Promise<string> => A, tokenForEvent: async () => ({ companyId: A, token: slackTokens(TEAM).bot }) };
    const handOff = vi.fn(async () => ({ outcome: "captured" as const, notice: "note_saved" as const }));
    const handler = createSlackAdapterFront({ workspaces, companies: { companyOf: async (id: string) => members.get(id) }, secrets: async () => ({ signingSecret: SECRET }), now: () => NOW, isRovaraThread: async () => false,
      handOff: async () => undefined, direct: { handOff, post: vi.fn(async () => undefined) }, log: (event, fields) => logs.push({ event, fields }) });
    const answer = await handler(signed({ type: "event_callback", event_id: "EvLOG0001", team_id: TEAM, api_app_id: "A0ROVARA", authorizations: [{ user_id: BOT, is_bot: true }],
      event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "private words xoxb-not-for-logs" } }));
    expect(answer.statusCode).toBe(500);
    expect(handOff).not.toHaveBeenCalled();
    const failure = logs.find(({ event }) => event === "direct.claim_failed");
    expect(failure?.fields).toStrictEqual({ eventId: "EvLOG0001", errorName: "DocumentStoreError", errorCode: "unavailable", awsError: "AccessDeniedException" });
    expect(JSON.stringify(logs)).not.toContain("xoxb-not-for-logs");
    expect(JSON.stringify(logs)).not.toContain("private words");
  });
});
