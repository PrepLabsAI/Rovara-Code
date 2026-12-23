// FX4 item 3: the beta-only parked volumes test bound reaches the BROKER function through the release's context, and production (and a self-hosted deploy) can never carry it. Synth only: no deploy, no AWS call.
// COMPANY below is a made-up id with the right shape for the synth cases; the release data names the real beta test company (RovaraBeta, owner 2026-12-22).
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { OrgIdSchema } from "@agentx/contracts";
import { IMPLICIT_COMPANY_ID } from "../../packages/contracts/src/ports/company-scope.js";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { PARKED_VOLUMES_TEST_BOUND_CONTEXT_KEY, PARKED_VOLUMES_TEST_BOUND_VARIABLE, parkedVolumesTestBoundFromContext } from "../../infra/lib/parked-volumes-test-bound.js";
import { RELEASE_ENVIRONMENT_CONTEXT_KEY } from "../../infra/lib/release-environment.js";
import { CONTROL_PLANE_RELEASE_CONTEXT } from "../../scripts/release-data/control-plane.js";
import { PARKED_VOLUMES_MAX, PARKED_VOLUMES_TEST_BOUND_VARIABLE as BROKER_VARIABLE, parkedVolumesTestBoundOf } from "../../packages/broker/src/core/task-flow/parked-volumes.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

const COMPANY = "org_a1b2c3d4e5f6g7h8i9j0";
const VALUE = `beta:${COMPANY}:2`;
type Resources = Record<string, { Type: string; Properties?: { Environment?: { Variables?: Record<string, unknown> } } }>;
const controlPlane = (context: Record<string, unknown>): { Resources: Resources } => {
  const app = buildAgentXApp(context);
  const stack = app.node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === "AgentXControlPlane")!;
  return Template.fromStack(stack).toJSON() as { Resources: Resources };
};
const carriers = (template: { Resources: Resources }): Array<[string, unknown]> =>
  Object.entries(template.Resources).flatMap(([id, r]) => (r.Type === "AWS::Lambda::Function" && r.Properties?.Environment?.Variables?.[PARKED_VOLUMES_TEST_BOUND_VARIABLE] !== undefined ? [[id.replace(/[0-9A-F]{8}$/u, ""), r.Properties.Environment.Variables[PARKED_VOLUMES_TEST_BOUND_VARIABLE]]] : []));

describe("the parked volumes test bound through infra", () => {
  let none: { Resources: Resources };
  let beta: { Resources: Resources };
  beforeAll(() => {
    none = controlPlane({});
    beta = controlPlane({ [RELEASE_ENVIRONMENT_CONTEXT_KEY]: "beta", [PARKED_VOLUMES_TEST_BOUND_CONTEXT_KEY]: VALUE });
  });

  it("the variable and the value the stack sets are the ones the broker reads", () => {
    expect(PARKED_VOLUMES_TEST_BOUND_VARIABLE).toBe(BROKER_VARIABLE);
    expect(parkedVolumesTestBoundOf({ [PARKED_VOLUMES_TEST_BOUND_VARIABLE]: VALUE })).toEqual({ companyId: COMPANY, bound: 2 });
    // The company id grammar and the broker's bound the infra check copies are the real ones.
    expect(OrgIdSchema.safeParse(COMPANY).success).toBe(true);
    expect(OrgIdSchema.safeParse(IMPLICIT_COMPANY_ID).success).toBe(true);
    for (const n of [1, 24]) expect(parkedVolumesTestBoundFromContext(`beta:${COMPANY}:${String(n)}`, "beta")).toBeDefined();
    expect(() => parkedVolumesTestBoundFromContext(`beta:${COMPANY}:${String(PARKED_VOLUMES_MAX)}`, "beta")).toThrow();
  });

  // PRODUCTION HAS NONE: the default synth, a production release and a release naming no environment carry no such variable on any function.
  it("without the context no function carries it", () => {
    expect(carriers(none)).toEqual([]);
  });

  it("the production release's own context synthesizes with none", () => {
    expect(carriers(controlPlane({ ...CONTROL_PLANE_RELEASE_CONTEXT.production }))).toEqual([]);
  });

  it("beta's release data passes it for the beta test company with bound 2, and production's never does", () => {
    expect(CONTROL_PLANE_RELEASE_CONTEXT.beta[PARKED_VOLUMES_TEST_BOUND_CONTEXT_KEY]).toBe("beta:org_88isms2r7kmihd3t3beq:2");
    expect(parkedVolumesTestBoundFromContext(CONTROL_PLANE_RELEASE_CONTEXT.beta[PARKED_VOLUMES_TEST_BOUND_CONTEXT_KEY], "beta")).toBe("beta:org_88isms2r7kmihd3t3beq:2");
    expect(Object.keys(CONTROL_PLANE_RELEASE_CONTEXT.production)).not.toContain(PARKED_VOLUMES_TEST_BOUND_CONTEXT_KEY);
    const found = carriers(controlPlane({ ...CONTROL_PLANE_RELEASE_CONTEXT.beta }));
    expect(found.map(([id]) => id.replace(/[^A-Za-z].*$/u, "").slice(0, 6))).toEqual(["Broker"]);
    expect(found[0]![1]).toBe("beta:org_88isms2r7kmihd3t3beq:2");
    expect(carriers(controlPlane({ ...CONTROL_PLANE_RELEASE_CONTEXT.production }))).toEqual([]);
  });

  it("a beta release that names it puts it on the broker alone, and nothing else in the template changes", () => {
    const found = carriers(beta);
    expect(found).toHaveLength(1);
    expect(found[0]![0]).toMatch(/^Broker/u);
    expect(found[0]![1]).toBe(VALUE);
    const betaOnly = controlPlane({ [RELEASE_ENVIRONMENT_CONTEXT_KEY]: "beta" });
    const stripped = JSON.parse(JSON.stringify(beta).replace(new RegExp(`"${PARKED_VOLUMES_TEST_BOUND_VARIABLE}":"${VALUE}",?`, "gu"), "").replace(/,\}/gu, "}")) as unknown;
    expect(stripped).toEqual(betaOnly);
  });

  // Kills: a release that carries it into production by mistake (production, a self-hosted deploy, or a release that names no environment).
  it("refuses it at synth unless the release names itself beta", () => {
    for (const context of [{ [RELEASE_ENVIRONMENT_CONTEXT_KEY]: "production" }, {}]) {
      expect(() => controlPlane({ ...context, [PARKED_VOLUMES_TEST_BOUND_CONTEXT_KEY]: VALUE })).toThrow(/beta release only/u);
    }
  });

  it("refuses anything but the exact form: a missing or foreign prefix, a malformed or implicit company, a bound outside 1 to 24", () => {
    for (const bad of [COMPANY, `prod:${COMPANY}:2`, `beta:${COMPANY}`, `beta:${COMPANY}:2:x`, "beta::2", `beta:${COMPANY.toUpperCase()}:2`, "beta:org_short:2", `beta:${IMPLICIT_COMPANY_ID}:2`, `beta:${COMPANY}:0`, `beta:${COMPANY}:25`, `beta:${COMPANY}:02`, `beta:${COMPANY}:x`, "", 2, true])
      expect(() => parkedVolumesTestBoundFromContext(bad, "beta"), String(bad)).toThrow(/agentxParkedVolumesTestBound/u);
    expect(parkedVolumesTestBoundFromContext(undefined, undefined)).toBeUndefined();
  });

  // The infra check and the broker's parser agree on every value either accepts at synth.
  it("a value the stack accepts is a value the broker's parser takes, with the same company and bound", () => {
    for (const n of ["1", "2", "9", "10", "24"]) expect(parkedVolumesTestBoundOf({ [BROKER_VARIABLE]: parkedVolumesTestBoundFromContext(`beta:${COMPANY}:${n}`, "beta")! })).toEqual({ companyId: COMPANY, bound: Number(n) });
  });
});
