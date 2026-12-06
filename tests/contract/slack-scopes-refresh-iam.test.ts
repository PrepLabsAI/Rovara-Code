// Every Lambda that builds the Slack company wiring (slack-company-wiring.ts) can refresh the install's recorded scopes from Slack's `x-oauth-scopes` header: one conditional UpdateItem on the
// company's install record (recordObservedScopes). A role with no State write refuses it, and the refresh is fire and forget, so nobody notices (the same class as the Slack intake that could not claim
// a direct message). This test runs the real chain (the header, the token reader, the write) against a recording store, then evaluates the recorded operation against the SYNTHESIZED policies of every
// control-plane function that builds the wiring, the way IAM does: the action matches a granted pattern, the resource is the State table, and the key (dynamodb:LeadingKeys) matches a granted pattern.
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";
import { companyInstallKey } from "../../packages/broker/src/aws/slack-company-install.js";
import { slackCompanyDependenciesFromEnvironment } from "../../packages/broker/src/aws/slack-company-wiring.js";
import { observeSlackScopes, setSlackScopesObserver } from "../../packages/broker/src/plugins/channel/slack/scopes-observer.js";

skipLambdaBundling();

type Resource = { Type: string; Properties: Record<string, unknown> };
type Statement = { Effect: string; Action: string | string[]; Resource: unknown; Condition?: Record<string, Record<string, unknown>> };
type TemplateJson = { Resources: Record<string, Resource> };
/** One State operation as IAM sees it: the action, the partition key, and (for an UpdateItem) every top-level attribute it names (dynamodb:Attributes: the keys, what it sets, what its condition reads) and its ReturnValues. */
type Operation = { action: string; pk: string; attributes?: string[]; returnValues?: string };

const EXPRESSION_WORDS = new Set(["SET", "REMOVE", "ADD", "DELETE", "AND", "OR", "NOT", "BETWEEN", "IN", "attribute_exists", "attribute_not_exists", "attribute_type", "begins_with", "contains", "size"]);
/** The top-level attribute names an UpdateCommand's input names, as DynamoDB counts them for dynamodb:Attributes (the table's keys always). */
function attributesNamed(input: Record<string, unknown>): string[] {
  const names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>;
  const found = new Set(Object.keys(input.Key as Record<string, unknown>));
  for (const expression of [input.UpdateExpression, input.ConditionExpression]) {
    if (typeof expression !== "string") continue;
    for (const [token] of expression.matchAll(/[#:]?[A-Za-z_][A-Za-z0-9_]*/gu)) {
      if (token.startsWith(":") || EXPRESSION_WORDS.has(token)) continue;
      found.add(token.startsWith("#") ? names[token]! : token);
    }
  }
  return [...found].sort();
}

const A = "org_aaaaaaaaaaaaaaaaaaaa";
const TEAM = "T0AAAAAAA";
const controlPlane = (env: string | undefined): TemplateJson => {
  const app = buildAgentXApp(env === undefined ? {} : { agentxEnv: env });
  const name = env === undefined ? "AgentXControlPlane" : `agentx-${env}-control-plane`;
  return Template.fromStack(app.node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === name)!).toJSON() as TemplateJson;
};
const logicalId = (id: string) => id.replace(/[0-9A-F]{8}$/u, "");
const glob = (pattern: string, flags = "u") => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, flags);

/** The control-plane functions that build the Slack company wiring: they have the State table, the environment's name and a Slack team (the three things the factory needs); the broker packs its names (ENV-ROOM 2), so it is added by name. */
function wiringFunctions(template: TemplateJson): string[] {
  return Object.entries(template.Resources).filter(([, resource]) => {
    if (resource.Type !== "AWS::Lambda::Function") return false;
    const variables = ((resource.Properties.Environment as { Variables?: Record<string, unknown> } | undefined)?.Variables ?? {});
    return "STATE_TABLE_NAME" in variables && "AGENTX_ENV" in variables && ("SLACK_TEAM_ID" in variables || "SLACK_ADAPTER_TEAM_ID" in variables);
  }).map(([id]) => id).concat(Object.entries(template.Resources).filter(([id, resource]) => resource.Type === "AWS::Lambda::Function" && logicalId(id) === "Broker").map(([id]) => id));
}

/** The Allow statements on the State table (or `*`) from every policy attached to the function's role. */
function statementsOf(template: TemplateJson, functionId: string): Array<{ policy: string; statement: Statement }> {
  const roleId = ((template.Resources[functionId]!.Properties.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"])[0];
  const stateId = Object.entries(template.Resources).find(([id, resource]) => logicalId(id) === "State" && resource.Type === "AWS::DynamoDB::Table")![0];
  const found: Array<{ policy: string; statement: Statement }> = [];
  for (const [id, resource] of Object.entries(template.Resources)) {
    if (resource.Type !== "AWS::IAM::Policy" || !(resource.Properties.Roles as Array<{ Ref: string }>).some((role) => role.Ref === roleId)) continue;
    for (const statement of (resource.Properties.PolicyDocument as { Statement: Statement[] }).Statement) {
      if (statement.Effect === "Allow" && (JSON.stringify(statement.Resource).includes(stateId) || [statement.Resource].flat().includes("*"))) found.push({ policy: logicalId(id), statement });
    }
  }
  return found;
}

/** Whether IAM would allow `action` on the State item with partition key `pk`; a statement with a condition this evaluator does not understand never counts as allowing. */
function allows(statements: ReadonlyArray<{ statement: Statement }>, action: string, pk: string, attributes?: readonly string[], returnValues?: string): boolean {
  return statements.some(({ statement }) => {
    if (![statement.Action].flat().some((pattern) => glob(pattern, "iu").test(action))) return false;
    const condition = statement.Condition ?? {};
    const understood = new Set(["ForAllValues:StringLike", "ForAllValues:StringEquals", "StringEqualsIfExists", "Null"]);
    if (Object.keys(condition).some((operator) => !understood.has(operator))) return false;
    const keys = condition["ForAllValues:StringLike"]?.["dynamodb:LeadingKeys"];
    if (keys !== undefined && ![keys].flat().some((pattern) => glob(pattern as string).test(pk))) return false;
    const allowedAttributes = condition["ForAllValues:StringEquals"]?.["dynamodb:Attributes"];
    if (Object.keys(condition["ForAllValues:StringEquals"] ?? {}).some((key) => key !== "dynamodb:Attributes")) return false;
    // Null "false" on dynamodb:Attributes: the request must name its attributes (an UpdateItem always does).
    if (allowedAttributes !== undefined && (attributes ?? []).some((name) => ![allowedAttributes].flat().includes(name))) return false;
    if (condition.Null?.["dynamodb:Attributes"] === "false" && attributes === undefined) return false;
    const ifExists = condition.StringEqualsIfExists ?? {};
    if (Object.keys(ifExists).some((key) => key !== "dynamodb:ReturnValues")) return false;
    const returns = ifExists["dynamodb:ReturnValues"];
    return returns === undefined || returnValues === undefined || [returns].flat().includes(returnValues);
  });
}

afterEach(() => { setSlackScopesObserver(undefined); });

/** The real chain: a Slack answer's header reaches the observer the wiring registered, the token reader's refresh runs, and the store sees what the role must allow. */
async function operationsOfARefresh(): Promise<{ operations: Operation[]; logs: Array<Record<string, unknown>> }> {
  const operations: Operation[] = [];
  const logs: string[] = [];
  const bot = slackTokens("a").bot;
  const binding = { pk: `SLACK_TEAM#${TEAM}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: TEAM, companyId: A, boundAt: "2026-11-01T00:00:00.000Z", boundBy: "a".repeat(64) };
  const documentClient = { async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
    const key = command.input.Key as { pk: string } | undefined;
    if (command.constructor.name === "UpdateCommand") {
      operations.push({ action: "dynamodb:UpdateItem", pk: key!.pk, attributes: attributesNamed(command.input), ...(typeof command.input.ReturnValues === "string" ? { returnValues: command.input.ReturnValues } : {}) });
      return {};
    }
    if (command.constructor.name === "GetCommand") { operations.push({ action: "dynamodb:GetItem", pk: key!.pk }); return { Item: key!.pk === binding.pk ? binding : undefined }; }
    return {};
  } };
  const wiring = slackCompanyDependenciesFromEnvironment({ STATE_TABLE_NAME: "State", AGENTX_ENV: "test", SLACK_TEAM_ID: TEAM },
    { documentClient: documentClient, dynamo: { send: async () => ({}) }, secrets: { send: async () => ({ SecretString: JSON.stringify({ botToken: bot }) }) } });
  const spy = (entry: unknown) => { logs.push(String(entry)); };
  const original = console.log;
  console.log = spy;
  try {
    expect(await wiring!.workspaces.tokenForCompany(A, TEAM)).toBe(bot);
    observeSlackScopes(bot, { headers: { get: (name: string) => (name === "x-oauth-scopes" ? "chat:write,commands" : null) } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally { console.log = original; }
  return { operations, logs: logs.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

let named: TemplateJson;
let legacy: TemplateJson;
let refresh: { operations: Operation[]; logs: Array<Record<string, unknown>> };
beforeAll(async () => {
  named = controlPlane("staging");
  legacy = controlPlane(undefined);
  refresh = await operationsOfARefresh();
}, 240_000);

describe("the header-driven scopes refresh", () => {
  it("is one UpdateItem on the company's install record (positive control for the checks below)", () => {
    const writes = refresh.operations.filter(({ action }) => action !== "dynamodb:GetItem");
    expect(writes).toEqual([{ action: "dynamodb:UpdateItem", pk: companyInstallKey(A).pk, attributes: ["pk", "scopes", "scopesAt", "sk", "status", "teamId"] }]);
    expect(refresh.logs).toEqual([]);
  });

  for (const [label, template] of [["a named environment", () => named], ["the deployment that predates environments", () => legacy]] as const) {
    it(`is allowed, by action and key, in every control-plane function that builds the Slack company wiring, in ${label}`, () => {
      const functions = wiringFunctions(template());
      // The six consumers of the factory: the broker, the Slack Lambda, the channel API, the task notifier, the sign-in function and the reconciler.
      expect(functions.map(logicalId).sort()).toEqual(["Broker", "ChannelApiIngress", "DeveloperSignInFunction", "DeveloperTaskNotifierFunction", "SessionsReconciler", "SlackIngress"]);
      for (const id of functions) {
        const statements = statementsOf(template(), id);
        const refused = refresh.operations.filter(({ action, pk, attributes, returnValues }) => !allows(statements, action, pk, attributes, returnValues));
        expect(refused, `${logicalId(id)}: State operations of the scopes refresh its role does not allow`).toEqual([]);
      }
    });

    it(`has the evaluator refuse the write for each role that needs the grant when the grant is absent, in ${label}`, () => {
      let needing = 0;
      for (const id of wiringFunctions(template())) {
        const statements = statementsOf(template(), id);
        const scoped = statements.filter(({ policy }) => /InstallScopes$/u.test(policy));
        if (scoped.length === 0) continue;
        needing += 1;
        const without = statements.filter(({ policy }) => !/InstallScopes$/u.test(policy));
        expect(refresh.operations.filter(({ action, pk, attributes, returnValues }) => !allows(without, action, pk, attributes, returnValues)).map(({ action }) => action), logicalId(id)).toEqual(["dynamodb:UpdateItem"]);
      }
      // The Slack Lambda, the channel API, the task notifier and the sign-in function; the broker and the reconciler hold the whole table.
      expect(needing).toBe(4);
    });

    it("grants exactly UpdateItem on the install record's key shape and nothing broader, to each of those four", () => {
      for (const id of wiringFunctions(template())) {
        for (const { policy, statement } of statementsOf(template(), id).filter(({ policy: name }) => /InstallScopes$/u.test(name))) {
          expect(statement.Action, policy).toBe("dynamodb:UpdateItem");
          expect(statement.Condition, policy).toStrictEqual({
            "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["ORG#org_????????????????????#SLACK_INSTALL"] },
            "ForAllValues:StringEquals": { "dynamodb:Attributes": ["pk", "sk", "teamId", "status", "scopes", "scopesAt"] },
            StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
            Null: { "dynamodb:LeadingKeys": "false", "dynamodb:Attributes": "false" },
          });
          const write = refresh.operations.find(({ action }) => action === "dynamodb:UpdateItem")!;
          expect(allows([{ statement }], "dynamodb:UpdateItem", companyInstallKey("org_demoaaaaaaaaaaaaaaaa").pk, write.attributes)).toBe(true);
          // The grant writes the scopes and nothing else on the record: no other attribute, and no read-back of the whole record.
          for (const other of ["connectedBy", "botUserId", "disconnectedAt", "installerSlackUserId", "companyId", "entityType"]) {
            expect(allows([{ statement }], "dynamodb:UpdateItem", companyInstallKey(A).pk, [...write.attributes!, other]), other).toBe(false);
          }
          expect(allows([{ statement }], "dynamodb:UpdateItem", companyInstallKey(A).pk, write.attributes, "ALL_OLD")).toBe(false);
          expect(allows([{ statement }], "dynamodb:UpdateItem", companyInstallKey(A).pk, undefined)).toBe(false);
          for (const action of ["dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:GetItem", "dynamodb:Query", "dynamodb:Scan"]) expect(allows([{ statement }], action, companyInstallKey(A).pk, write.attributes), action).toBe(false);
          for (const key of ["ORG#org_short#SLACK_INSTALL", "ORG#org_demoaaaaaaaaaaaaaaaa#SLACK_WORKSPACES", "ORG#org_demoaaaaaaaaaaaaaaaa#SLACK_BINDING#T0AAAAAAA", "SLACK_TEAM#T0AAAAAAA", "SLACK_INSTALL"]) {
            expect(allows([{ statement }], "dynamodb:UpdateItem", key, write.attributes), key).toBe(false);
          }
        }
      }
    });
  }
});
