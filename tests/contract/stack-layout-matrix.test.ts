// H-HARNESS item 3 (FABLE-FIX-DESIGN-1207 section 6): the Slack paths on BOTH layouts. A customer reaches Rovara from Slack two ways, the direct path (Slack's events to the ingress) and the channel
// path (the channel adapter API and its event sender); legacy and named installs must both offer both, wired the same way. A difference between the layouts is allowed only where this file names the
// decision that wants it. The 12-06 failure was a difference nobody had decided (`SHARED_TASKS` off on legacy), pinned as correct by a test that checked one layout.
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

// Both control-plane layouts, synthesized once per file. An install is either the LEGACY layout (one stack, `AgentXControlPlane`, packed settings, no environment name) or a NAMED one
// (`agentx-<env>-control-plane`). This lives in the test file because a helper under tests/support that imports the CDK is a new non-test file the port guard refuses in the public repository.
const LAYOUTS = ["legacy", "named"] as const;
type Layout = (typeof LAYOUTS)[number];
type StackResource = { Type: string; Properties: Record<string, unknown> };
type StackTemplate = { Parameters: Record<string, Record<string, unknown>>; Resources: Record<string, StackResource> };

/** The CloudFormation name of each layout's control-plane stack. */
const CONTROL_PLANE_STACK: Record<Layout, string> = { legacy: "AgentXControlPlane", named: "agentx-staging-control-plane" };

const controlPlane = (app: ReturnType<typeof buildAgentXApp>, name: string): StackTemplate =>
  Template.fromStack(app.node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === name)!).toJSON() as StackTemplate;

let cached: Promise<Record<Layout, StackTemplate>> | undefined;

/** Synthesizes the legacy and the named control plane (once per file; call it from a beforeAll with a long timeout, a synth takes a while). Both are the whole templates (Slack company mode's addition is still in the named one, so the two can be compared). */
function synthLayouts(): Promise<Record<Layout, StackTemplate>> {
  cached ??= Promise.resolve().then(() => ({
    legacy: controlPlane(buildAgentXApp(), CONTROL_PLANE_STACK.legacy),
    named: controlPlane(buildAgentXApp({ agentxEnv: "staging" }), CONTROL_PLANE_STACK.named),
  }));
  return cached;
}

const withoutHash = (logicalId: string): string => logicalId.replace(/[0-9A-F]{8}$/u, "");
const resourcesOfType = (template: StackTemplate, type: string): Array<[string, StackResource]> => Object.entries(template.Resources).filter(([, resource]) => resource.Type === type);
/** A Lambda by its logical id without the hash suffix (`SlackIngress`, `ChannelApiIngress`). */
const functionNamed = (template: StackTemplate, prefix: string): StackResource | undefined => resourcesOfType(template, "AWS::Lambda::Function").find(([id]) => withoutHash(id) === prefix)?.[1];
const variablesOf = (resource: StackResource): Record<string, unknown> => ((resource.Properties["Environment"] as { Variables?: Record<string, unknown> } | undefined)?.Variables ?? {});
const routeKeys = (template: StackTemplate): string[] => resourcesOfType(template, "AWS::ApiGatewayV2::Route").map(([, resource]) => String(resource.Properties["RouteKey"])).sort();

skipLambdaBundling();

let templates: Record<Layout, StackTemplate>;
beforeAll(async () => { templates = await synthLayouts(); }, 300_000);

/** The Lambdas of the two Slack paths. */
const SLACK_FUNCTIONS = ["SlackIngress", "ChannelApiIngress", "ChannelApiEventSender"] as const;
/** The routes of the two Slack paths. */
const SLACK_ROUTES = ["POST /v1/slack/events", "POST /v1/slack/channel-events", "POST /v1/slack/channel-commands"] as const;

/**
 * Environment variables of the Slack functions that may differ between the layouts, each with the decision that says so. A variable that differs and is not here fails the test: add it only with the
 * decision's number and a reason a customer would accept ("a legacy install has no X").
 */
const MAY_DIFFER: Readonly<Record<string, string>> = {
  AGENTX_ENV: "a legacy install has no environment name (DEC 254zk: the channel API's company factory reads it only on a named install)",
  STATE_TABLE_NAME: "the table's name is a stack reference on legacy and a derived name on named installs (packed settings, #1149)",
};

/**
 * Environment variables whose LITERAL value differs between the layouts, each with the decision that wants it. A value that is a reference to a resource of the stack is not compared (it is the stack's own).
 * The environment's name inside a value ("production" on legacy, "staging" here) is the same value, and is read as one.
 */
const VALUE_MAY_DIFFER: Readonly<Record<string, string>> = {
  SHARED_TASKS: "NOT a decision: G1206-272, legacy set shared tasks off for the channel path and it reached a retired chat route that always refuses. fix/slack-shared-tasks-1207 turns it on for legacy; this entry is tolerated only so this file does not depend on that branch, and means nothing once it merges",
};
const sameEnvironment = (value: string): string => value.replace(/\b(?:production|staging)\b/gu, "<env>");

describe.each(LAYOUTS)("the Slack paths on the %s layout", (layout) => {
  it("has both paths' functions and routes", () => {
    for (const name of SLACK_FUNCTIONS) expect(functionNamed(templates[layout], name), `${name} on ${layout}`).toBeDefined();
    for (const key of SLACK_ROUTES) expect(routeKeys(templates[layout]), `${key} on ${layout}`).toContain(key);
  });

  it("has an event source for the channel path's sender, and a queue the direct path's ingress feeds", () => {
    const mappings = resourcesOfType(templates[layout], "AWS::Lambda::EventSourceMapping").map(([, resource]) => JSON.stringify(resource.Properties["FunctionName"]));
    expect(mappings.some((target) => target.includes("ChannelApiEventSender")), `an event source for ChannelApiEventSender on ${layout}`).toBe(true);
    expect(resourcesOfType(templates[layout], "AWS::SQS::Queue").length, `queues on ${layout}`).toBeGreaterThan(0);
  });
});

describe("the two layouts agree on the Slack functions", () => {
  it.each(SLACK_FUNCTIONS)("%s has the same environment variables on both layouts, except where a decision says otherwise", (name) => {
    const legacy = Object.keys(variablesOf(functionNamed(templates.legacy, name)!)).sort();
    const named = Object.keys(variablesOf(functionNamed(templates.named, name)!)).sort();
    const differing = [...legacy.filter((key) => !named.includes(key)), ...named.filter((key) => !legacy.includes(key))].filter((key) => !(key in MAY_DIFFER));
    expect(differing, `${name}: variables present on only one layout, with no decision naming them`).toEqual([]);
  });

  it.each(SLACK_FUNCTIONS)("%s has the same literal setting values on both layouts, except where a decision says otherwise", (name) => {
    const legacy = variablesOf(functionNamed(templates.legacy, name)!);
    const named = variablesOf(functionNamed(templates.named, name)!);
    const differing = Object.keys(legacy).filter((key) => typeof legacy[key] === "string" && typeof named[key] === "string" && sameEnvironment(legacy[key]) !== sameEnvironment(named[key]) && !(key in VALUE_MAY_DIFFER));
    expect(differing, `${name}: a setting with another value on one layout, with no decision naming it`).toEqual([]);
  });

  it("serves the same Slack routes", () => {
    const only = (a: Layout, b: Layout) => routeKeys(templates[a]).filter((key) => key.includes("/v1/slack/") && !routeKeys(templates[b]).includes(key));
    expect(only("legacy", "named"), "Slack routes only the legacy layout has").toEqual([]);
    expect(only("named", "legacy"), "Slack routes only the named layout has").toEqual([]);
  });
});
