// AUTOREQUALIFY in the release (owner 2026-12-13): the web/API runtime renews itself on beta and production. What this holds, with no AWS:
//  - the release data turns the renewal on, the same in both environments (and parity sees no difference);
//  - the synthesized legacy install, with each environment's release context, has the machine, the daily schedule ENABLED, the four alarms wired to the operator topic, no `recordAmi` state and no write right on the pin;
//  - the release role (production's, and beta's in its own account) may invoke exactly the renewal's function, and the progress report may read the runtime stack and no other new stack;
//  - the release step starts the `due` check right after the control plane deploy, never fails the release, and says what happened.
import { readFileSync, writeFileSync } from "node:fs";
import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { requalifyStepsFunctionName } from "@agentx/contracts";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { BetaReleaseAccessStack } from "../../infra/lib/beta-release-access.js";
import { ReleasePipelineStack } from "../../infra/lib/release-pipeline.js";
import { legacyNaming } from "../../infra/lib/naming.js";
import { CONTROL_PLANE_RELEASE_CONTEXT, RELEASE_ENVIRONMENTS, controlPlaneContextArguments, type ReleaseEnvironment } from "../../scripts/release-data/control-plane.js";
import { checkParity, diffReleaseData, loadAllowList, releaseDataFor } from "../../scripts/release-data/parity.js";
import { REQUALIFY_NOT_STARTED, releaseRequalifyDueStep, type RequalifyAws } from "../../scripts/release-requalify.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; Properties: Record<string, unknown> };
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource: unknown; Condition?: Record<string, Record<string, unknown>> };
const KEYS = { "agentx:autoRequalify": "enabled", "agentx:autoRequalifyPin": "machine-image", "agentx:autoRequalifySchedule": "enabled", "agentx:e2eQualificationTransport": "enabled" };
const FUNCTION_NAME = "agentx-production-runtime-requalify-steps";

const legacyControlPlane = (context: Record<string, unknown>): Record<string, Resource> => {
  const stack = buildAgentXApp(context).node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === "AgentXControlPlane")!;
  return Template.fromStack(stack).toJSON().Resources as Record<string, Resource>;
};
const statementsOf = (resources: Record<string, Resource>, roleLogicalId: string): Statement[] => Object.values(resources)
  .filter((resource) => resource.Type === "AWS::IAM::Policy" && JSON.stringify(resource.Properties["Roles"]).includes(roleLogicalId))
  .flatMap((resource) => (resource.Properties["PolicyDocument"] as { Statement: Statement[] }).Statement);
const allStatements = (template: Template): Statement[] => Object.values(template.findResources("AWS::IAM::Policy")).flatMap((resource) => ((resource as Resource).Properties["PolicyDocument"] as { Statement: Statement[] }).Statement);

describe("the release data turns the automatic renewal on, the same in beta and production", () => {
  it("passes the four context keys on both environments, with the pin left to the machine image", () => {
    for (const env of RELEASE_ENVIRONMENTS) {
      expect(CONTROL_PLANE_RELEASE_CONTEXT[env], env).toMatchObject(KEYS);
      expect(controlPlaneContextArguments(env), env).toEqual(expect.arrayContaining(Object.entries(KEYS).flatMap(([key, value]) => ["-c", `${key}=${value}`])));
    }
    const strip = (env: ReleaseEnvironment) => Object.fromEntries(Object.entries(CONTROL_PLANE_RELEASE_CONTEXT[env]).filter(([key]) => key.startsWith("agentx:")));
    expect(strip("beta")).toEqual(strip("production"));
  });

  it("the parity check sees no new difference between them", () => {
    const beta = releaseDataFor("beta");
    const production = releaseDataFor("production");
    for (const key of Object.keys(KEYS)) expect(beta[`controlPlane.context.${key}`]).toBe(production[`controlPlane.context.${key}`]);
    expect(checkParity(beta, production, loadAllowList())).toMatchObject({ failures: [], staleAllowRows: [], badAllowRows: [] });
    expect(diffReleaseData(beta, production).filter((difference) => /autoRequalify|e2eQualificationTransport/u.test(difference.key))).toEqual([]);
  });
});

describe("the install the release deploys, in each environment", () => {
  const stacks = new Map<ReleaseEnvironment, Record<string, Resource>>();
  beforeAll(() => {
    for (const env of RELEASE_ENVIRONMENTS) stacks.set(env, legacyControlPlane({ ...CONTROL_PLANE_RELEASE_CONTEXT[env] }));
  }, 300_000);

  it.each(RELEASE_ENVIRONMENTS)("%s: the machine, the Lambda under its fixed name, the ENABLED daily schedule and all four alarms wired to the operator topic", (env) => {
    const resources = stacks.get(env)!;
    const lambda = Object.entries(resources).find(([id, resource]) => resource.Type === "AWS::Lambda::Function" && id.startsWith("RuntimeRequalifySteps") && !id.includes("Logs"))!;
    expect(lambda[1].Properties["FunctionName"]).toBe(FUNCTION_NAME);
    expect(requalifyStepsFunctionName(legacyNaming().resourcePrefix)).toBe(FUNCTION_NAME);
    expect((lambda[1].Properties["Environment"] as { Variables: Record<string, unknown> }).Variables["REQUALIFY_PIN"]).toBe("machine-image");
    const schedule = Object.values(resources).find((resource) => resource.Type === "AWS::Scheduler::Schedule" && JSON.stringify(resource).includes("RuntimeRequalify"))!;
    expect(schedule.Properties["State"]).toBe("ENABLED");
    expect(schedule.Properties["ScheduleExpression"]).toBe("cron(0 6 * * ? *)");
    const alarms = Object.values(resources).filter((resource) => resource.Type === "AWS::CloudWatch::Alarm" && JSON.stringify(resource.Properties).includes("RuntimeRequalify"));
    expect(alarms.map((alarm) => String(JSON.stringify(alarm.Properties["AlarmName"]).match(/RuntimeRequalify[A-Za-z]+/u)?.[0])).sort()).toEqual(["RuntimeRequalifyAgeUnreadable", "RuntimeRequalifyMachineFailures", "RuntimeRequalifyStale", "RuntimeRequalifyStepErrors"]);
    for (const alarm of alarms) expect((alarm.Properties["AlarmActions"] as unknown[]).length, JSON.stringify(alarm.Properties["AlarmName"])).toBeGreaterThan(0);
    // The runner's transport the renewal rides on is on too.
    expect(Object.keys(resources)).toContain("E2eQualificationTransport");
  });

  it.each(RELEASE_ENVIRONMENTS)("%s: the machine has no recordAmi state and the Lambda's role cannot write the worker AMI pin, only read it and launch machine images", (env) => {
    const resources = stacks.get(env)!;
    const machine = Object.values(resources).find((resource) => resource.Type === "AWS::StepFunctions::StateMachine" && JSON.stringify(resource.Properties).includes("RuntimeRequalify"))!;
    expect(JSON.stringify(machine.Properties)).not.toMatch(/RecordAmi|recordAmi/u);
    expect(JSON.stringify(machine.Properties)).toContain("RetireGrace");
    const lambda = Object.entries(resources).find(([id, resource]) => resource.Type === "AWS::Lambda::Function" && id.startsWith("RuntimeRequalifySteps") && !id.includes("Logs"))!;
    const role = (lambda[1].Properties["Role"] as { "Fn::GetAtt": [string] })["Fn::GetAtt"][0];
    const statements = statementsOf(resources, role);
    const actions = statements.flatMap((statement) => [statement.Action].flat());
    expect(actions).not.toContain("ssm:PutParameter");
    const pin = statements.find((statement) => statement.Sid === "ReadWorkerAmiPin")!;
    expect([pin.Action].flat()).toEqual(["ssm:GetParameter"]);
    expect(JSON.stringify(pin.Resource)).toContain("/worker-qualified-ami-x86");
    expect([pin.Resource].flat()).toHaveLength(1);
    const launch = statements.find((statement) => statement.Sid === "LaunchMachineImages")!;
    expect([launch.Action].flat()).toEqual(["ec2:RunInstances"]);
    expect(JSON.stringify(launch.Resource)).toMatch(/::image\/\*/u);
    expect(launch.Condition?.["StringEquals"]).toMatchObject({ "ec2:ResourceTag/rovara:purpose": "machine-image", "ec2:Owner": { Ref: "AWS::AccountId" } });
    // The image it may launch from is its own account's machine images and Amazon's, never another account's.
    expect(statements.find((statement) => statement.Sid === "LaunchAmazonImages")!.Condition?.["StringEquals"]).toEqual({ "ec2:Owner": "amazon" });
  });

  it("only the exact value leaves the pin to the machine image; any other keeps the renewal writing it, as before", () => {
    const resources = legacyControlPlane({ "agentx:autoRequalify": "enabled", "agentx:autoRequalifyPin": true });
    const machine = Object.values(resources).find((resource) => resource.Type === "AWS::StepFunctions::StateMachine" && JSON.stringify(resource.Properties).includes("RuntimeRequalify"))!;
    expect(JSON.stringify(machine.Properties)).toContain("RecordAmi");
    const lambda = Object.entries(resources).find(([id, resource]) => resource.Type === "AWS::Lambda::Function" && id.startsWith("RuntimeRequalifySteps") && !id.includes("Logs"))!;
    expect((lambda[1].Properties["Environment"] as { Variables: Record<string, unknown> }).Variables["REQUALIFY_PIN"]).toBe("none");
    // An install that does not set the pin (the test environment's) keeps the generated function name: naming an existing function would be a replacement its Add-only deploy units refuse.
    expect(lambda[1].Properties["FunctionName"]).toBeUndefined();
  }, 120_000);
});

describe("the release roles", () => {
  const pipeline = Template.fromStack(new ReleasePipelineStack(new App(), "RequalifyPipeline", { env: { region: "us-east-1" } }));
  const betaAccess = Template.fromStack(new BetaReleaseAccessStack(new App(), "RequalifyBetaAccess", { env: { region: "us-east-1" } }));

  it.each([["production's release role", pipeline], ["beta's release role", betaAccess]] as const)("%s may invoke the renewal Lambda and no other function", (_name, template) => {
    const invoke = allStatements(template).filter((statement) => [statement.Action].flat().some((action) => action.startsWith("lambda:")));
    expect(invoke).toHaveLength(1);
    expect(invoke[0]!.Sid).toBe("InvokeRequalifyDueCheck");
    expect(invoke[0]!.Effect).toBe("Allow");
    expect([invoke[0]!.Action].flat()).toEqual(["lambda:InvokeFunction"]);
    expect(JSON.stringify(invoke[0]!.Resource)).toContain(`function:${FUNCTION_NAME}"`);
    expect([invoke[0]!.Resource].flat()).toHaveLength(1);
  });

  it("the report project reads the control plane stack and the runtime stack, each by its own statement, and no other stack", () => {
    const report = allStatements(pipeline).filter((statement) => statement.Sid === "ReadControlPlaneParameters" || statement.Sid === "ReadRuntimeParameters");
    expect(report.map((statement) => statement.Sid).sort()).toEqual(["ReadControlPlaneParameters", "ReadRuntimeParameters"]);
    for (const statement of report) expect([statement.Action].flat()).toEqual(["cloudformation:DescribeStacks"]);
    expect(JSON.stringify(report.find((statement) => statement.Sid === "ReadRuntimeParameters")!.Resource)).toContain("stack/AgentXProductionRuntime/*");
    expect(JSON.stringify(report.find((statement) => statement.Sid === "ReadRuntimeParameters")!.Resource)).not.toContain("AgentXControlPlane");
  });
});

describe("the release step that starts the due check", () => {
  /** A fake `aws` that records its calls and answers `lambda invoke` as scripted; it writes the Lambda's answer to the output file named last, as the CLI does. */
  const fake = (answer: { status?: number; stdout?: string; stderr?: string; body?: unknown }): { runner: RequalifyAws; calls: string[][] } => {
    const calls: string[][] = [];
    return {
      calls,
      runner: {
        aws: (args) => {
          calls.push([...args]);
          if (answer.body !== undefined) writeFileSync(args[args.length - 1]!, JSON.stringify(answer.body));
          return { status: answer.status ?? 0, stdout: answer.stdout ?? "[200, null]", stderr: answer.stderr ?? "" };
        },
      },
    };
  };
  const run = (answer: Parameters<typeof fake>[0]) => {
    const { runner, calls } = fake(answer);
    const log: string[] = [];
    const result = releaseRequalifyDueStep({ runner, region: "us-east-1", resourcePrefix: "agentx-production", log: (line) => log.push(line) });
    return { result, calls, log };
  };

  it("invokes the one function with the daily check's own payload, and says that a renewal was started", () => {
    const { result, calls, log } = run({ body: { started: true, reason: "images-changed" } });
    expect(result).toEqual({ status: "started", reason: "images-changed" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 2)).toEqual(["lambda", "invoke"]);
    expect(calls[0]![calls[0]!.indexOf("--function-name") + 1]).toBe(FUNCTION_NAME);
    expect(calls[0]![calls[0]!.indexOf("--payload") + 1]).toBe('{"action":"due"}');
    expect(log.join("\n")).toMatch(/REQUALIFY-DUE: a renewal of the browser and API test machine was started \(images-changed\)/u);
  });

  it("says plainly when nothing is due or today's renewal already started", () => {
    expect(run({ body: { started: false, reason: "not-due" } }).result).toEqual({ status: "not-due", reason: "not-due" });
    expect(run({ body: { started: false, reason: "already-started" } }).result).toEqual({ status: "already-started", reason: "already-started" });
  });

  it("where the renewal is not installed, it only says so", () => {
    const { result, log } = run({ status: 254, stderr: "An error occurred (ResourceNotFoundException) when calling the Invoke operation: Function not found" });
    expect(result).toEqual({ status: "not-installed" });
    expect(log.join("\n")).toContain("not installed on this stack");
  });

  it.each([
    ["the release role cannot invoke it (the access stack was not redeployed)", { status: 254, stderr: "An error occurred (AccessDeniedException) when calling the Invoke operation: not authorized" }],
    ["the function raised an error", { stdout: '[200, "Unhandled"]', body: {} }],
    ["the answer is not what the check returns", { body: "nonsense" }],
  ])("never fails the release when %s: it logs %s and the daily check takes over", (_name, answer) => {
    const { result, log } = run(answer);
    expect(result.status).toBe("not-started");
    expect(log.join("\n")).toContain(REQUALIFY_NOT_STARTED);
    expect(log.join("\n")).toContain("06:00 UTC");
  });

  it("is wired right after the control plane deploy (never while that deploy replaces the renewal under a running execution), and never fails the release", () => {
    const source = readFileSync("scripts/release-production.ts", "utf8");
    const deploy = source.indexOf('"cdk.out/agentx-production-runtime-outputs.json"');
    const step = source.indexOf('import("./release-requalify.js")');
    const machineImage = source.indexOf("deployMachineImageStack(runner, options, foundation)");
    const controlPlane = source.indexOf("deployControlPlane(runner, options, foundation,");
    expect(deploy).toBeGreaterThan(0);
    expect(deploy).toBeLessThan(machineImage);
    expect(machineImage).toBeLessThan(controlPlane);
    expect(step).toBeGreaterThan(controlPlane);
    expect(step).toBeLessThan(source.indexOf("const slackOrchestratorImage = await releaseSlackOrchestrator("));
    expect(source).toContain(".catch((error: unknown) => process.stdout.write(`\\nREQUALIFY-NOT-STARTED:");
    expect(source).toContain('resourcePrefix: "agentx-production"');
    expect(legacyNaming().resourcePrefix).toBe("agentx-production");
  });
});
