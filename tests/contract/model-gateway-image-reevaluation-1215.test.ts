// GATEWAY-GATE-1215: an image-only gateway change set lists the service's autoscaling target (ResourceId reads the service's Name)
// and its two policies (ScalingTargetId reads the target's Ref) as Modify, Replacement Conditional, though nothing they read changes
// (beta 2026-12-14: the same rows were listed, then executed with no update event on any of them). The gate accepts them only as
// Dynamic re-evaluations of an unreplaced cause; every real change to them still fails.
import type { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { parseChangeRows } from "../../scripts/model-gateway-release/change-rows.js";
import { modelGatewayCdkContext } from "../../scripts/model-gateway-release/context.js";
import { PROTECTED_PATH, acceptedReevaluations, checkProtected, parseProtected } from "../../scripts/model-gateway-release/protected.js";
import type { ChangeSetRecord } from "../../scripts/model-gateway-release/types.js";

const list = parseProtected(readFileSync(PROTECTED_PATH, "utf8"));
const TARGET = "ServiceTaskCountTarget23E25614";
const CPU = "ServiceTaskCountTargetCpuC81E254E";
const REQUESTS = "ServiceTaskCountTargetRequests7892773A";
const SERVICE = "ServiceD69D759B";

type Detail = { Target: { Attribute: string; Name?: string; RequiresRecreation?: string }; Evaluation: string; ChangeSource: string; CausingEntity?: string };
type Change = { Type: "Resource"; ResourceChange: { Action: string; LogicalResourceId: string; ResourceType: string; Replacement: string; Details: Detail[] } };

const change = (id: string, type: string, replacement: string, details: Detail[]): Change =>
  ({ Type: "Resource", ResourceChange: { Action: "Modify", LogicalResourceId: id, ResourceType: type, Replacement: replacement, Details: details } });
const own = (name: string, recreation = "Never"): Detail => ({ Target: { Attribute: "Properties", Name: name, RequiresRecreation: recreation }, Evaluation: "Static", ChangeSource: "DirectModification" });
const dynamic = (name: string, source: string, cause: string): Detail =>
  ({ Target: { Attribute: "Properties", Name: name, RequiresRecreation: "Always" }, Evaluation: "Dynamic", ChangeSource: source, CausingEntity: cause });

/** The 8 rows of the beta image-only change sets (2026-12-14 executed; 2026-12-15 refused), with CloudFormation's detail shape. */
function imageChangeSet(): Change[] {
  return [
    change("ServeTaskF1990141", "AWS::ECS::TaskDefinition", "True", [own("ContainerDefinitions", "Always")]),
    change("PriceFetchTask7EDA4B48", "AWS::ECS::TaskDefinition", "True", [own("ContainerDefinitions", "Always")]),
    change(SERVICE, "AWS::ECS::Service", "False", [dynamic("TaskDefinition", "ResourceReference", "ServeTaskF1990141")]),
    change("PriceFetchScheduleAD6AA82A", "AWS::Events::Rule", "False", [dynamic("Targets", "ResourceReference", "PriceFetchTask7EDA4B48")]),
    change("PriceFetchTaskEventsRoleDefaultPolicyE756D0DB", "AWS::IAM::Policy", "False", [dynamic("PolicyDocument", "ResourceReference", "PriceFetchTask7EDA4B48")]),
    change(TARGET, "AWS::ApplicationAutoScaling::ScalableTarget", "Conditional", [dynamic("ResourceId", "ResourceAttribute", `${SERVICE}.Name`)]),
    change(CPU, "AWS::ApplicationAutoScaling::ScalingPolicy", "Conditional", [dynamic("ScalingTargetId", "ResourceReference", TARGET)]),
    change(REQUESTS, "AWS::ApplicationAutoScaling::ScalingPolicy", "Conditional", [dynamic("ScalingTargetId", "ResourceReference", TARGET)]),
  ];
}

const record = (changes: Change[]): ChangeSetRecord => {
  const rows = parseChangeRows(changes);
  return {
    part: "gateway", stack: "rovara-cloud-beta-gateway", changeSetName: "rovara-pipeline-12345678",
    changeSetId: "arn:aws:cloudformation:us-east-1:111122223333:changeSet/x/1", noChanges: false,
    status: "CREATE_COMPLETE", executionStatus: "AVAILABLE", templateSha256: "f".repeat(64),
    rows, counts: { add: 0, modify: rows.length, remove: 0, replace: 5 }, previewedAt: "2026-12-15T16:36:00.000Z", executedAt: null, finalStatus: null,
  };
};
const failuresOf = (changes: Change[]) => checkProtected(list, record(changes), { imageOnly: true }).failures;
const find = (changes: Change[], id: string) => changes.find((c) => c.ResourceChange.LogicalResourceId === id)!.ResourceChange;

describe("image-only gateway change: autoscaling re-evaluations", () => {
  it("keeps each detail's evaluation, source and cause on the parsed row", () => {
    const [row] = parseChangeRows([imageChangeSet()[5]]);
    expect(row!.details).toEqual([{ target: "Properties:ResourceId", evaluation: "Dynamic", changeSource: "ResourceAttribute", causingEntity: `${SERVICE}.Name` }]);
    expect(row!.changedProperties).toEqual(["Properties:ResourceId"]);
  });

  it("passes the real image-only change set: the target and both policies are no-op re-evaluations of the unreplaced service", () => {
    expect(failuresOf(imageChangeSet())).toEqual([]);
    expect([...acceptedReevaluations(list, record(imageChangeSet()).rows)].sort()).toEqual([CPU, REQUESTS, TARGET].sort());
    expect(checkProtected(list, record(imageChangeSet()), { imageOnly: true }).notes.join(" ")).toContain("no-op Dynamic re-evaluations");
  });

  it("fails a real property change on the target or a policy (a Static detail), even beside the re-evaluation", () => {
    for (const [id, name] of [[TARGET, "MinCapacity"], [TARGET, "MaxCapacity"], [TARGET, "RoleARN"], [CPU, "TargetTrackingScalingPolicyConfiguration"], [REQUESTS, "PolicyName"]] as const) {
      const changes = imageChangeSet();
      find(changes, id).Details.push(own(name));
      expect(failuresOf(changes).join(" "), `${id} ${name}`).toContain(`gateway/${id} `);
    }
  });

  it("fails a Static ResourceId or ScalingTargetId (the template itself changed what they read)", () => {
    const changes = imageChangeSet();
    find(changes, TARGET).Details = [own("ResourceId", "Always")];
    const failures = failuresOf(changes).join(" ");
    expect(failures).toContain(`gateway/${TARGET} `);
    // the policies' cause (the target) is no longer accepted, so they fail too
    expect(failures).toContain(`gateway/${CPU} `);
    expect(failures).toContain(`gateway/${REQUESTS} `);
  });

  it("fails when the service would be replaced (its Name, so ResourceId, would really change)", () => {
    for (const replacement of ["True", "Conditional"]) {
      const changes = imageChangeSet();
      find(changes, SERVICE).Replacement = replacement;
      const failures = failuresOf(changes).join(" ");
      expect(failures, replacement).toContain(`gateway/${TARGET} `);
      expect(failures, replacement).toContain(`gateway/${CPU} `);
    }
  });

  it("fails when the cause is missing from the change set, is another resource, or another attribute", () => {
    const missing = imageChangeSet().filter((c) => c.ResourceChange.LogicalResourceId !== SERVICE);
    expect(failuresOf(missing).join(" ")).toContain(`gateway/${TARGET} `);
    for (const cause of ["ClusterEB0386A7", `${SERVICE}.Arn`, "LoadBalancerHttpsTasksGroup1371B33D.TargetGroupFullName", `${TARGET}.Name`]) {
      const changes = imageChangeSet();
      find(changes, TARGET).Details[0]!.CausingEntity = cause;
      expect(failuresOf(changes).join(" "), cause).toContain(`gateway/${TARGET} `);
    }
    const listener = imageChangeSet();
    find(listener, REQUESTS).Details.push(dynamic("TargetTrackingScalingPolicyConfiguration", "ResourceReference", "LoadBalancerHttps0C5C99D2"));
    expect(failuresOf(listener).join(" ")).toContain(`gateway/${REQUESTS} `);
  });

  it("fails a wrong change source, a missing cause, no details, Replacement True, or a non-Modify action", () => {
    const edits: Array<(c: Change[]) => void> = [
      (c) => { find(c, TARGET).Details[0]!.ChangeSource = "ResourceReference"; },
      // Static from the same cause: CloudFormation knows the value it reads really changes
      (c) => { find(c, TARGET).Details[0]!.Evaluation = "Static"; },
      (c) => { delete find(c, TARGET).Details[0]!.CausingEntity; },
      (c) => { find(c, TARGET).Details = []; },
      (c) => { find(c, TARGET).Replacement = "True"; },
      (c) => { find(c, TARGET).Action = "Remove"; },
      (c) => { find(c, TARGET).Details[0]!.Target.Name = "ScalableDimension"; },
    ];
    for (const edit of edits) {
      const changes = imageChangeSet();
      edit(changes);
      expect(failuresOf(changes).join(" ")).toContain(`gateway/${TARGET} `);
    }
  });

  it("does not let a policy vouch for itself or a look-alike resource borrow the allowance", () => {
    const self = imageChangeSet();
    find(self, CPU).Details[0]!.CausingEntity = CPU;
    expect(failuresOf(self).join(" ")).toContain(`gateway/${CPU} `);
    const other = imageChangeSet();
    other.push(change("ServiceTaskCountTargetMemABCD1234", "AWS::ApplicationAutoScaling::ScalingPolicy", "Conditional", [dynamic("ScalingTargetId", "ResourceReference", TARGET)]));
    expect(failuresOf(other).join(" ")).toContain("gateway/ServiceTaskCountTargetMemABCD1234 ");
    const typed = imageChangeSet();
    find(typed, TARGET).ResourceType = "AWS::IAM::Role";
    expect(failuresOf(typed).join(" ")).toContain(`gateway/${TARGET} `);
  });

  it("fails a Dynamic DirectModification or a ParameterReference on the read property (a template or parameter edit, not a re-evaluation)", () => {
    const edits: Array<(c: Change[]) => void> = [
      // CloudFormation's parameter-change shape: a Dynamic DirectModification beside a Static ParameterReference
      (c) => { find(c, TARGET).Details.push({ Target: { Attribute: "Properties", Name: "ResourceId", RequiresRecreation: "Always" }, Evaluation: "Dynamic", ChangeSource: "DirectModification" }); },
      (c) => { find(c, TARGET).Details = [{ Target: { Attribute: "Properties", Name: "ResourceId", RequiresRecreation: "Always" }, Evaluation: "Dynamic", ChangeSource: "DirectModification" }]; },
      (c) => { find(c, TARGET).Details = [dynamic("ResourceId", "ParameterReference", "ImageDigest")]; },
      (c) => { find(c, TARGET).Details.push(dynamic("MinCapacity", "ParameterReference", "ImageDigest")); },
      (c) => { find(c, TARGET).Details[0]!.Target = { Attribute: "Tags" }; },
    ];
    for (const [i, edit] of edits.entries()) {
      const changes = imageChangeSet();
      edit(changes);
      expect(failuresOf(changes).join(" "), `edit ${i}`).toContain(`gateway/${TARGET} `);
    }
  });

  it("fails when the change set gives no Details at all for a re-evaluation row", () => {
    const changes = imageChangeSet();
    delete (find(changes, TARGET) as Partial<Change["ResourceChange"]>).Details;
    expect(parseChangeRows(changes).find((row) => row.logicalId === TARGET)?.details).toBeUndefined();
    expect(failuresOf(changes).join(" ")).toContain(`gateway/${TARGET} `);
  });

  it("anchors every id and cause: look-alikes fail", () => {
    for (const cause of [`x${SERVICE}.Name`, `${SERVICE}.Name.x`, `${SERVICE}x.Name`, "Serviced69d759b.Name", `${SERVICE}.NameX`, `${SERVICE}\n.Name`]) {
      const changes = imageChangeSet();
      find(changes, TARGET).Details[0]!.CausingEntity = cause;
      expect(failuresOf(changes).join(" "), cause).toContain(`gateway/${TARGET} `);
    }
    for (const cause of [`${TARGET}.Arn`, `x${TARGET}`, `${TARGET}x`]) {
      const changes = imageChangeSet();
      find(changes, CPU).Details[0]!.CausingEntity = cause;
      expect(failuresOf(changes).join(" "), cause).toContain(`gateway/${CPU} `);
    }
    for (const id of [`${TARGET}0`, `x${TARGET}`, "ServiceTaskCountTargetCpuc81e254e", "ServiceTaskCountTargetCpuC81E254E1"]) {
      const changes = imageChangeSet();
      changes.push(change(id, "AWS::ApplicationAutoScaling::ScalingPolicy", "Conditional", [dynamic("ScalingTargetId", "ResourceReference", TARGET)]));
      expect(failuresOf(changes).join(" "), id).toContain(`gateway/${id} `);
    }
  });

  it("fails a replaced service in any image-only change, with or without autoscaling rows", () => {
    for (const replacement of ["True", "Conditional"]) {
      const changes = imageChangeSet().filter((c) => !c.ResourceChange.LogicalResourceId.startsWith("ServiceTaskCountTarget"));
      find(changes, SERVICE).Replacement = replacement;
      expect(failuresOf(changes).join(" "), replacement).toContain(`gateway/${SERVICE} (AWS::ECS::Service): an image-only change may change it only with Replacement=False, not ${replacement}`);
    }
    // the task definitions keep their normal Replacement True (a new revision)
    expect(failuresOf(imageChangeSet())).toEqual([]);
  });

  it("refuses a protected.json image row whose replacement is anything but False", () => {
    const raw = JSON.parse(readFileSync(PROTECTED_PATH, "utf8")) as { imageRows: Array<Record<string, unknown>> };
    raw.imageRows[0]!.replacement = "Conditional";
    expect(() => parseProtected(JSON.stringify(raw))).toThrow(/replacement may only be "False"/u);
  });

  it("changes nothing outside image-only mode: the general rules still judge these rows", () => {
    expect(checkProtected(list, record(imageChangeSet()), { imageOnly: false }).failures).toEqual([]);
    const changes = imageChangeSet();
    find(changes, TARGET).Details.push(own("MinCapacity"));
    expect(checkProtected(list, record(changes), { imageOnly: false }).failures).toEqual([]);
  });

  it("matches the synthesized gateway: the target reads the service's Name, the policies the target's Ref", () => {
    const app = buildAgentXApp({ ...modelGatewayCdkContext("beta", "us-east-1", "a".repeat(40)) });
    const resources = (Template.fromStack(app.node.findChild("RovaraModelGateway") as Stack).toJSON() as { Resources: Record<string, { Type: string; Properties?: Record<string, unknown> }> }).Resources;
    expect(resources[TARGET]?.Type).toBe("AWS::ApplicationAutoScaling::ScalableTarget");
    expect(JSON.stringify(resources[TARGET]?.Properties?.ResourceId)).toContain(JSON.stringify({ "Fn::GetAtt": [SERVICE, "Name"] }));
    for (const id of [CPU, REQUESTS]) {
      expect(resources[id]?.Type).toBe("AWS::ApplicationAutoScaling::ScalingPolicy");
      expect(resources[id]?.Properties?.ScalingTargetId).toEqual({ Ref: TARGET });
    }
    expect(resources[SERVICE]?.Type).toBe("AWS::ECS::Service");
    const autoscaling = Object.entries(resources).filter(([, r]) => r.Type.startsWith("AWS::ApplicationAutoScaling::")).map(([id]) => id).sort();
    expect(autoscaling).toEqual([CPU, REQUESTS, TARGET].sort());
  });
});
