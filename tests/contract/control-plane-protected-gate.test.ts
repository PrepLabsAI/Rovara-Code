// PLATFORM-SAFETY finding 10: the control plane's stateful resources are protected at deploy (the gateway's change-set judge, protected.json `controlPlane`), retained, deletion-protected and recoverable.
// Uses fake runner output and the synthesized templates: no AWS.
import { readFileSync } from "node:fs";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { PROTECTED_PATH, parseProtected } from "../../scripts/model-gateway-release/protected.js";
import { assertNoProtectedChange, assertVcpuQuotaCoversCap } from "../../scripts/release-protected-gate.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

const listText = readFileSync(PROTECTED_PATH, "utf8");
const list = parseProtected(listText);
type Resource = { Type: string; DeletionPolicy?: string; UpdateReplacePolicy?: string; Properties?: Record<string, unknown> };
const app = buildAgentXApp({ agentxDeploymentMode: "ec2-ebs", agentxRegion: "us-east-1" });
const controlPlane = (Template.fromStack(app.node.findChild("AgentXControlPlane") as never).toJSON() as { Resources: Record<string, Resource> }).Resources;

describe("the control plane's stateful resources", () => {
  it("every protected control plane id exists with its exact type, and every stateful resource of the stack is on the list", () => {
    for (const [id, type] of Object.entries(list.parts.controlPlane!)) expect(controlPlane[id]?.Type, id).toBe(type);
    const stateful = new Set(list.statefulTypes);
    const unlisted = Object.entries(controlPlane).filter(([id, r]) => stateful.has(r.Type) && !(id in list.parts.controlPlane!)).map(([id]) => id);
    expect(unlisted).toEqual([]);
  });

  it("is retained on delete and on replacement, and every table has point-in-time recovery", () => {
    for (const id of Object.keys(list.parts.controlPlane!)) {
      expect(controlPlane[id]!.DeletionPolicy, id).toMatch(/^Retain/u);
      expect(controlPlane[id]!.UpdateReplacePolicy, id).toMatch(/^Retain/u);
    }
    for (const [id, r] of Object.entries(controlPlane).filter(([, each]) => each.Type === "AWS::DynamoDB::Table")) {
      expect(r.Properties?.PointInTimeRecoverySpecification, id).toEqual({ PointInTimeRecoveryEnabled: true });
    }
  });

  it("every table that holds state has deletion protection, so DynamoDB itself refuses a delete or replacement (the event log keeps its own first-create cleanup)", () => {
    const tables = Object.entries(controlPlane).filter(([, each]) => each.Type === "AWS::DynamoDB::Table").map(([id]) => id);
    expect(tables.length).toBeGreaterThanOrEqual(6);
    for (const id of tables.filter((each) => !each.startsWith("EventLogTable"))) expect(controlPlane[id]!.Properties?.DeletionProtectionEnabled, id).toBe(true);
  });
});

interface Call { command: string; args: readonly string[] }
function fakeRunner(changes: unknown[] | "none" | "missing", options: { stackExists?: boolean } = {}) {
  const calls: Call[] = [];
  const runner = {
    run: (command: string, args: readonly string[]) => { calls.push({ command, args }); return ""; },
    capture: () => ({ status: 0, stdout: "", stderr: "" }),
    aws: (args: readonly string[]) => {
      calls.push({ command: "aws", args });
      if (args[1] === "describe-stacks") return options.stackExists === false ? { status: 255, stdout: "", stderr: "does not exist" } : { status: 0, stdout: "{}", stderr: "" };
      if (args[1] === "describe-change-set") {
        if (changes === "missing") return { status: 254, stdout: "", stderr: "An error occurred (ChangeSetNotFound) when calling the DescribeChangeSet operation" };
        return { status: 0, stdout: JSON.stringify({ Status: "CREATE_COMPLETE", Changes: changes === "none" ? [] : changes }), stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  };
  return { runner: runner as never, calls };
}
const row = (logicalId: string, type: string, action: string, replacement: string) => ({ ResourceChange: { Action: action, LogicalResourceId: logicalId, ResourceType: type, Replacement: replacement, Details: [{ Target: { Attribute: "Properties", Name: "Tags" } }] } });
const gate = (runner: never) => assertNoProtectedChange({ runner, region: "us-east-1", stack: "AgentXControlPlane", part: "controlPlane", deployArguments: ["cdk", "deploy", "AgentXControlPlane"], listText, now: () => 1 });

describe("the control plane deploy gate", () => {
  it("passes a change set that only modifies in place, previews with --no-execute and discards the preview", () => {
    const { runner, calls } = fakeRunner([row("State1C20CC9A", "AWS::DynamoDB::Table", "Modify", "False"), row("BrokerFunction1", "AWS::Lambda::Function", "Modify", "False")]);
    expect(gate(runner)).toBe(2);
    const deploy = calls.find((c) => c.command === "npx")!;
    expect(deploy.args).toEqual(expect.arrayContaining(["--no-execute", "--change-set-name", "rovara-protected-gate-1"]));
    expect(calls.some((c) => c.command === "aws" && c.args[1] === "delete-change-set")).toBe(true);
  });

  it.each([
    ["replaces the State table", row("State1C20CC9A", "AWS::DynamoDB::Table", "Modify", "True"), /State1C20CC9A.*replaced/u],
    ["conditionally replaces the State table", row("State1C20CC9A", "AWS::DynamoDB::Table", "Modify", "Conditional"), /replaced/u],
    ["removes the Slack secret", row("SlackSecretEA96F13F", "AWS::SecretsManager::Secret", "Remove", "False"), /removed/u],
    ["removes a table nobody listed (a renamed construct)", row("RenamedStateTable9ABC", "AWS::DynamoDB::Table", "Remove", "False"), /stateful type/u],
    ["rewrites a secret's value in place", { ResourceChange: { Action: "Modify", LogicalResourceId: "GithubWebhookSecret", ResourceType: "AWS::SecretsManager::Secret", Replacement: "False", Details: [{ Target: { Attribute: "Properties", Name: "SecretString" } }] } }, /rewrites or drops its data/u],
    ["removes a bucket", row("Artifacts82DD59A1", "AWS::S3::Bucket", "Remove", "False"), /removed/u],
  ])("refuses a change set that %s, and still discards the preview", (_name, change, message) => {
    const { runner, calls } = fakeRunner([change]);
    expect(() => gate(runner)).toThrow(message);
    expect(calls.some((c) => c.command === "aws" && c.args[1] === "delete-change-set")).toBe(true);
  });

  it("lets a new table through (an Add is not a loss) and skips a stack that does not exist yet", () => {
    expect(gate(fakeRunner([row("NewTable1", "AWS::DynamoDB::Table", "Add", "False")]).runner)).toBe(1);
    const missing = fakeRunner([], { stackExists: false });
    expect(gate(missing.runner)).toBe(0);
    expect(missing.calls.some((c) => c.command === "npx")).toBe(false);
  });

  it("passes when cdk found no changes (no change set exists)", () => {
    expect(gate(fakeRunner("missing").runner)).toBe(0);
  });
});

describe("the vCPU quota preflight", () => {
  const quota = (value: string | undefined) => ({ aws: () => (value === undefined ? { status: 254, stdout: "", stderr: "AccessDenied" } : { status: 0, stdout: `${value}\n`, stderr: "" }) }) as never;
  it("refuses a cap above the live quota, accepts one inside it, and only warns when the quota cannot be read", () => {
    expect(() => assertVcpuQuotaCoversCap(quota("128.0"), "us-east-1", 240)).toThrow(/above this account's EC2 running-vCPU quota \(128\)/u);
    expect(() => assertVcpuQuotaCoversCap(quota("256.0"), "us-east-1", 240)).not.toThrow();
    expect(() => assertVcpuQuotaCoversCap(quota(undefined), "us-east-1", 240)).not.toThrow();
  });
});
