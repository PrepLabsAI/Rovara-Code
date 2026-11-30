// NETWORK-B slice 2, round 3 (owner 2026-11-30): the open-phase resolver is the install's own AWS resolver path, defined in the CDK, not a third-party DNS. A separate small VPC with a Route 53 Resolver INBOUND endpoint, peered with the
// install's VPC, with no DNS firewall association, so the egress gateway's lookups of project hosts and open-phase names are answered while the install's own resolver and firewall (and so the sandbox's restricted lookups, the Lambdas and the
// Fargate tasks) stay exactly as they are. Where the context key is absent the templates are unchanged. Nothing is deployed.
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { EGRESS_RESOLVER_ADDRESSES, EGRESS_RESOLVER_SUBNETS, EGRESS_RESOLVER_VPC_CIDR } from "@agentx/contracts";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { OPEN_PHASE_RESOLVER_CONTEXT_KEY, openPhaseResolverEnabled } from "../../infra/lib/open-phase-resolver.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; Properties: Record<string, unknown> };
type Resources = Record<string, Resource>;
const stacks = (context: Record<string, unknown>): Stack[] => buildAgentXApp(context).node.children.filter((child): child is Stack => Stack.isStack(child));
const foundationOf = (context: Record<string, unknown>): Resources => {
  const stack = stacks(context).find((candidate) => /foundation/i.test(candidate.stackName));
  if (stack === undefined) throw new Error("no foundation stack");
  return Template.fromStack(stack).toJSON().Resources as Resources;
};
const ofType = (resources: Resources, type: string): Array<[string, Resource]> => Object.entries(resources).filter(([, resource]) => resource.Type === type);
const ENABLED = { [OPEN_PHASE_RESOLVER_CONTEXT_KEY]: "enabled", agentxEnv: "staging" } as Record<string, unknown>;
const LEGACY_ENABLED = { [OPEN_PHASE_RESOLVER_CONTEXT_KEY]: "enabled", agentxDnsFirewall: "block" } as Record<string, unknown>;

describe("the switch", () => {
  it("is exactly `enabled`", () => {
    expect(openPhaseResolverEnabled("enabled")).toBe(true);
    for (const value of [undefined, "", "true", "Enabled", true, 1]) expect(openPhaseResolverEnabled(value), String(value)).toBe(false);
  });

  it("absent, a named environment's foundation and the legacy one have no resolver VPC, peering, endpoint or extra security rule (the templates are unchanged)", () => {
    for (const context of [{ agentxEnv: "staging" }, {}, { agentxDnsFirewall: "block" }]) {
      const resources = foundationOf(context as Record<string, unknown>);
      expect(ofType(resources, "AWS::EC2::VPCPeeringConnection")).toEqual([]);
      expect(ofType(resources, "AWS::Route53Resolver::ResolverEndpoint")).toEqual([]);
      expect(JSON.stringify(resources)).not.toContain("open-phase");
      expect(JSON.stringify(resources)).not.toContain("10.43.");
    }
  });
});

describe.each([["a named environment", ENABLED], ["the legacy install, with its firewall on", LEGACY_ENABLED]])("the resolver path of %s", (_label, context) => {
  const resources = foundationOf(context);

  it("is a separate VPC of the contract's CIDR with one subnet per zone and no internet gateway, NAT or default route", () => {
    const vpcs = ofType(resources, "AWS::EC2::VPC").filter(([, resource]) => resource.Properties.CidrBlock === EGRESS_RESOLVER_VPC_CIDR);
    expect(vpcs.length).toBe(1);
    const vpcId = vpcs[0]![0];
    const subnets = ofType(resources, "AWS::EC2::Subnet").filter(([, resource]) => JSON.stringify(resource.Properties.VpcId).includes(vpcId));
    expect(subnets.map(([, resource]) => resource.Properties.CidrBlock).sort()).toEqual(EGRESS_RESOLVER_SUBNETS.map((subnet) => subnet.cidr).sort());
    const routes = ofType(resources, "AWS::EC2::Route").filter(([, resource]) => resource.Properties.DestinationCidrBlock === "0.0.0.0/0" && JSON.stringify(resource.Properties).includes("Resolver"));
    expect(routes).toEqual([]);
    expect(JSON.stringify(ofType(resources, "AWS::EC2::InternetGatewayAttachment"))).not.toContain(vpcId);
    expect(JSON.stringify(ofType(resources, "AWS::EC2::VPCGatewayAttachment"))).not.toContain(vpcId);
  });

  it("is peered with the install's VPC, with a route each way and nothing else routed", () => {
    expect(ofType(resources, "AWS::EC2::VPCPeeringConnection").length).toBe(1);
    const peeringRoutes = ofType(resources, "AWS::EC2::Route").filter(([, resource]) => resource.Properties.VpcPeeringConnectionId !== undefined);
    // One return route in the resolver VPC, and one per private route table of the install's VPC (two zones).
    expect(peeringRoutes.map(([, resource]) => resource.Properties.DestinationCidrBlock).sort()).toEqual(["10.42.0.0/16", EGRESS_RESOLVER_VPC_CIDR, EGRESS_RESOLVER_VPC_CIDR]);
  });

  it("has an inbound endpoint with exactly the contract's two fixed addresses, one in each subnet", () => {
    const endpoints = ofType(resources, "AWS::Route53Resolver::ResolverEndpoint");
    expect(endpoints.length).toBe(1);
    const properties = endpoints[0]![1].Properties;
    expect(properties.Direction).toBe("INBOUND");
    const ips = (properties.IpAddresses as Array<{ Ip: string }>).map((entry) => entry.Ip);
    expect(ips).toEqual([...EGRESS_RESOLVER_ADDRESSES]);
  });

  it("takes DNS (53, UDP and TCP) only from the workers' subnets, and from nothing else", () => {
    const groups = ofType(resources, "AWS::EC2::SecurityGroup").filter(([, resource]) => String(resource.Properties.GroupName).includes("open-phase-resolver"));
    expect(groups.length).toBe(1);
    const ingress = groups[0]![1].Properties.SecurityGroupIngress as Array<Record<string, unknown>>;
    expect(ingress.every((rule) => rule.FromPort === 53 && rule.ToPort === 53 && ["udp", "tcp"].includes(String(rule.IpProtocol)))).toBe(true);
    expect([...new Set(ingress.map((rule) => rule.CidrIp))].sort()).toEqual(["10.42.128.0/20", "10.42.144.0/20"]);
    expect(ingress.length).toBe(4);
  });

  it("has NO DNS firewall association on the resolver VPC (that is the point), and leaves the install's firewall association as it was", () => {
    const resolverVpcId = ofType(resources, "AWS::EC2::VPC").find(([, resource]) => resource.Properties.CidrBlock === EGRESS_RESOLVER_VPC_CIDR)![0];
    const associations = ofType(resources, "AWS::Route53Resolver::FirewallRuleGroupAssociation");
    expect(associations.length).toBe(1);
    expect(JSON.stringify(associations[0]![1].Properties)).not.toContain(resolverVpcId);
    expect(ofType(resources, "AWS::Route53Resolver::FirewallRuleGroup").length).toBe(1);
    // The firewall's lists are the install's own: nothing of the open phase or of a project was added to them.
    const lists = ofType(resources, "AWS::Route53Resolver::FirewallDomainList").map(([, resource]) => resource.Properties);
    expect(JSON.stringify(lists)).not.toContain("10.43");
  });

  it("logs every query the endpoint answers, in its own log group", () => {
    const groups = ofType(resources, "AWS::Logs::LogGroup").filter(([, resource]) => String(resource.Properties.LogGroupName).endsWith("/open-phase-dns"));
    expect(groups.length).toBe(1);
    const associations = ofType(resources, "AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation");
    const resolverVpcId = ofType(resources, "AWS::EC2::VPC").find(([, resource]) => resource.Properties.CidrBlock === EGRESS_RESOLVER_VPC_CIDR)![0];
    expect(associations.some(([, resource]) => JSON.stringify(resource.Properties.ResourceId).includes(resolverVpcId))).toBe(true);
  });
});

describe("the workers' side", () => {
  const egressRules = (context: Record<string, unknown>): Array<Record<string, unknown>> => ofType(foundationOf(context), "AWS::EC2::SecurityGroupEgress").map(([, resource]) => resource.Properties);

  it("with the key set the worker security group may send DNS to exactly the two addresses, UDP and TCP; without it there is no such rule", () => {
    const toResolver = egressRules(ENABLED).filter((rule) => String(rule.CidrIp).startsWith("10.43."));
    expect(toResolver.map((rule) => `${String(rule.IpProtocol)} ${String(rule.CidrIp)} ${String(rule.FromPort)}`).sort()).toEqual(EGRESS_RESOLVER_ADDRESSES.flatMap((address) => [`tcp ${address}/32 53`, `udp ${address}/32 53`]).sort());
    expect(egressRules({ agentxEnv: "staging" }).filter((rule) => String(rule.CidrIp).startsWith("10.43."))).toEqual([]);
  });

  it("no other security group of the foundation or the control plane has an egress rule that reaches the resolver VPC", () => {
    for (const stack of stacks(ENABLED)) {
      const resources = Template.fromStack(stack).toJSON().Resources as Resources;
      for (const [id, resource] of ofType(resources, "AWS::EC2::SecurityGroup")) {
        const egress = (resource.Properties.SecurityGroupEgress ?? []) as Array<Record<string, unknown>>;
        for (const rule of egress) expect(String(rule.CidrIp ?? ""), `${stack.stackName} ${id}`).not.toMatch(/^10\.43\./u);
      }
      for (const [id, resource] of ofType(resources, "AWS::EC2::SecurityGroupEgress")) {
        if (String(resource.Properties.CidrIp ?? "").startsWith("10.43.")) expect(JSON.stringify(resource.Properties.GroupId), `${stack.stackName} ${id}`).toContain("WorkerSecurityGroup");
      }
    }
  });
});
