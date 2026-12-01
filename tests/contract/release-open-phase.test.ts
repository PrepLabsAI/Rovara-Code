// INFRA-BETA-1130: the legacy install's recorded open phase (infra/lib/open-phase-resolver.ts). Beta and production are both the legacy install, so the switch is a context key given once on a
// hand foundation deploy, recorded as a foundation output, and read back by every release (the #1277 pattern, tests/contract/release-dns-firewall.test.ts). On: the open-phase resolver in the
// foundation and the egress gateway on the workers. Absent (production): no output, no resolver, the gateway setting stays the WorkerSandboxEgress parameter.
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { WORKER_SANDBOX_EGRESS_SETTING_VARIABLE } from "../../packages/contracts/src/index.js";
import { DNS_FIREWALL_CONTEXT_KEY, EGRESS_ALLOW_DOMAINS_CONTEXT_KEY } from "../../infra/lib/agent-dns-firewall.js";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { OPEN_PHASE_CONTEXT_KEY, OPEN_PHASE_ENABLED, OPEN_PHASE_OUTPUT } from "../../infra/lib/open-phase-resolver.js";
import { foundationFirewallContext } from "../../scripts/release-production.js";
import type { StackDescription } from "../../scripts/release-common.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; Properties?: Record<string, unknown> };
type TemplateJson = { Resources: Record<string, Resource>; Outputs?: Record<string, { Value: unknown }> };
function templates(context: Record<string, unknown>): { foundation: TemplateJson; controlPlane: TemplateJson } {
  const app = buildAgentXApp(context);
  const stacks = app.node.children.filter((child): child is Stack => Stack.isStack(child));
  const find = (id: string) => {
    const stack = stacks.find((candidate) => candidate.node.id === id);
    if (stack === undefined) throw new Error(`no ${id}`);
    return Template.fromStack(stack).toJSON() as TemplateJson;
  };
  return { foundation: find("AgentXProductionFoundation"), controlPlane: find("AgentXControlPlane") };
}
function deployed(template: TemplateJson): StackDescription {
  return { Outputs: Object.entries(template.Outputs ?? {}).map(([key, output]) => ({ OutputKey: key, OutputValue: typeof output.Value === "string" ? output.Value : "resolved" })) };
}
function asContext(args: readonly string[]): Record<string, string> {
  const context: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 2) {
    expect(args[index]).toBe("-c");
    const [key, ...value] = args[index + 1]!.split("=");
    context[key!] = value.join("=");
  }
  return context;
}
/** Every value the control plane's functions carry for the worker sandbox egress setting. */
function sandboxEgressValues(template: TemplateJson): unknown[] {
  return Object.values(template.Resources)
    .filter((resource) => resource.Type === "AWS::Lambda::Function")
    .map((resource) => (resource.Properties?.Environment as { Variables?: Record<string, unknown> } | undefined)?.Variables?.[WORKER_SANDBOX_EGRESS_SETTING_VARIABLE])
    .filter((value) => value !== undefined);
}
const ofType = (template: TemplateJson, type: string) => Object.values(template.Resources).filter((resource) => resource.Type === type);

const firewall = { [DNS_FIREWALL_CONTEXT_KEY]: "block", [EGRESS_ALLOW_DOMAINS_CONTEXT_KEY]: "gateway.example.dev,packagist.org" };

describe("the legacy install's recorded open phase (INFRA-BETA-1130)", () => {
  it("on (beta): the foundation gets the resolver and records the switch; the control plane puts the workers behind the gateway; a release synthesizes the identical templates", () => {
    const live = templates({ ...firewall, [OPEN_PHASE_CONTEXT_KEY]: OPEN_PHASE_ENABLED });
    expect(live.foundation.Outputs?.[OPEN_PHASE_OUTPUT]?.Value).toBe(OPEN_PHASE_ENABLED);
    expect(ofType(live.foundation, "AWS::Route53Resolver::ResolverEndpoint")).toHaveLength(1);
    expect(ofType(live.foundation, "AWS::EC2::VPCPeeringConnection")).toHaveLength(1);
    expect(sandboxEgressValues(live.controlPlane)).toEqual(["gateway"]);
    const context = asContext(foundationFirewallContext(deployed(live.foundation)));
    expect(context).toEqual({ ...firewall, [OPEN_PHASE_CONTEXT_KEY]: OPEN_PHASE_ENABLED });
    const replayed = templates(context);
    expect(replayed.foundation).toEqual(live.foundation);
    expect(replayed.controlPlane).toEqual(live.controlPlane);
  });

  it("absent (production): no output, no resolver, the gateway setting stays the WorkerSandboxEgress parameter, and the release carries nothing new", () => {
    const live = templates(firewall);
    expect(Object.keys(live.foundation.Outputs ?? {})).not.toContain(OPEN_PHASE_OUTPUT);
    expect(ofType(live.foundation, "AWS::Route53Resolver::ResolverEndpoint")).toHaveLength(0);
    expect(JSON.stringify(live.foundation)).not.toContain("10.43.");
    expect(sandboxEgressValues(live.controlPlane)).toEqual([{ Ref: "WorkerSandboxEgress" }]);
    const args = foundationFirewallContext(deployed(live.foundation));
    expect(args.join(" ")).not.toContain(OPEN_PHASE_CONTEXT_KEY);
    expect(templates(asContext(args))).toEqual(live);
  });

  it("port 80: the worker security group gets TCP 80 egress only with the open phase; production (absent) has none and a release replays nothing new", () => {
    const http = (template: TemplateJson) => Object.values(template.Resources).filter((resource) => resource.Type === "AWS::EC2::SecurityGroupEgress"
      && resource.Properties?.IpProtocol === "tcp" && resource.Properties.FromPort === 80 && resource.Properties.ToPort === 80);
    const on = templates({ ...firewall, [OPEN_PHASE_CONTEXT_KEY]: OPEN_PHASE_ENABLED });
    expect(http(on.foundation)).toHaveLength(1);
    expect(http(on.foundation)[0]!.Properties).toMatchObject({ CidrIp: "0.0.0.0/0" });
    const off = templates(firewall);
    expect(http(off.foundation)).toHaveLength(0);
    // No inline 80 rule either: the group's own egress is the one HTTPS rule it always had.
    expect(JSON.stringify(off.foundation)).not.toMatch(/"FromPort":80[,}]/u);
    expect(templates(asContext(foundationFirewallContext(deployed(off.foundation)))).foundation).toEqual(off.foundation);
  });

  it("refuses a value other than enabled, a named environment, and an install with no DNS firewall", () => {
    expect(() => templates({ ...firewall, [OPEN_PHASE_CONTEXT_KEY]: "on" })).toThrow(/must be enabled or absent/u);
    expect(() => templates({ agentxEnv: "staging", [OPEN_PHASE_CONTEXT_KEY]: OPEN_PHASE_ENABLED })).toThrow(/only for the legacy install/u);
    expect(() => templates({ [OPEN_PHASE_CONTEXT_KEY]: OPEN_PHASE_ENABLED })).toThrow(/needs the DNS firewall/u);
  });

  it("a release refuses a recorded value it does not know, instead of guessing", () => {
    expect(() => foundationFirewallContext({ Outputs: [{ OutputKey: "DnsFirewallMode", OutputValue: "block" }, { OutputKey: OPEN_PHASE_OUTPUT, OutputValue: "on" }] }))
      .toThrow(/OpenPhase must be enabled or absent/u);
  });
});
