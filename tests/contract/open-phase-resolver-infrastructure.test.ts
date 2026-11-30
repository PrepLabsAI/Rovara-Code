// NETWORK-B slice 2, round 3 (owner 2026-11-30): the open-phase resolver is the install's own AWS resolver path, defined in the CDK, not a third-party DNS. A separate small VPC with a Route 53 Resolver INBOUND endpoint, peered with the
// install's VPC, with no DNS firewall association, so the egress gateway's lookups of project hosts and open-phase names are answered while the install's own resolver and firewall (and so the sandbox's restricted lookups, the Lambdas and the
// Fargate tasks) stay exactly as they are. Where the context key is absent the templates are unchanged. Nothing is deployed.
import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { EGRESS_RESOLVER_ADDRESSES, EGRESS_RESOLVER_SUBNETS, EGRESS_RESOLVER_VPC_CIDR } from "@agentx/contracts";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { environmentNaming } from "../../infra/lib/naming.js";
import { ProductionFoundationStack } from "../../infra/lib/production-foundation.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; Properties: Record<string, unknown> };
type Resources = Record<string, Resource>;
/** The foundation of a named environment, or of the legacy install with its firewall on (the only legacy shape that has a firewall to sit beside), with or without the open-phase resolver. */
function foundationOf(shape: "named" | "legacy", openPhaseResolver: boolean): Resources {
  const app = new App(shape === "legacy" ? { context: { agentxDnsFirewall: "block" } } : {});
  const stack = new ProductionFoundationStack(app, "Foundation", { deploymentRegion: "us-east-1", ...(shape === "named" ? { naming: environmentNaming("staging") } : {}), ...(openPhaseResolver ? { openPhaseResolver: true } : {}) });
  return Template.fromStack(stack).toJSON().Resources as Resources;
}
const ofType = (resources: Resources, type: string): Array<[string, Resource]> => Object.entries(resources).filter(([, resource]) => resource.Type === type);
const cidrOf = (value: unknown): string => (typeof value === "string" ? value : "");

describe("the switch", () => {
  it("absent (the default), neither shape has a resolver VPC, peering, endpoint, log group or extra security rule: the templates are unchanged", () => {
    for (const shape of ["named", "legacy"] as const) {
      const resources = foundationOf(shape, false);
      expect(ofType(resources, "AWS::EC2::VPCPeeringConnection")).toEqual([]);
      expect(ofType(resources, "AWS::Route53Resolver::ResolverEndpoint")).toEqual([]);
      expect(JSON.stringify(resources)).not.toContain("open-phase");
      expect(JSON.stringify(resources)).not.toContain("10.43.");
    }
  });

  it("it is not a CDK context key and not a hand-made parameter (the settings lints allow neither for a new flag): the full stacks of the app carry no such resource", () => {
    for (const stack of buildAgentXApp({}).node.children.filter((child): child is Stack => Stack.isStack(child))) expect(JSON.stringify(Template.fromStack(stack).toJSON())).not.toContain("open-phase");
  });
});

describe.each([["a named environment", "named"], ["the legacy install, with its firewall on", "legacy"]] as const)("the resolver path of %s", (_label, shape) => {
  const resources = foundationOf(shape, true);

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
  const egressRules = (resources: Resources): Array<Record<string, unknown>> => ofType(resources, "AWS::EC2::SecurityGroupEgress").map(([, resource]) => resource.Properties);

  it("with the property set the worker security group may send DNS to exactly the two addresses, UDP and TCP; without it there is no such rule", () => {
    const toResolver = egressRules(foundationOf("named", true)).filter((rule) => cidrOf(rule.CidrIp).startsWith("10.43."));
    expect(toResolver.map((rule) => `${String(rule.IpProtocol)} ${cidrOf(rule.CidrIp)} ${String(rule.FromPort)}`).sort()).toEqual(EGRESS_RESOLVER_ADDRESSES.flatMap((address) => [`tcp ${address}/32 53`, `udp ${address}/32 53`]).sort());
    expect(egressRules(foundationOf("named", false)).filter((rule) => cidrOf(rule.CidrIp).startsWith("10.43."))).toEqual([]);
  });

  it("no other security group of the foundation has an egress rule that reaches the resolver VPC, and the one rule group association is still the install's own", () => {
    const resources = foundationOf("named", true);
    for (const [id, resource] of ofType(resources, "AWS::EC2::SecurityGroup")) {
      const egress = (resource.Properties.SecurityGroupEgress ?? []) as Array<Record<string, unknown>>;
      for (const rule of egress) expect(cidrOf(rule.CidrIp), id).not.toMatch(/^10\.43\./u);
    }
    for (const [id, resource] of ofType(resources, "AWS::EC2::SecurityGroupEgress")) {
      if (cidrOf(resource.Properties.CidrIp).startsWith("10.43.")) expect(JSON.stringify(resource.Properties.GroupId), id).toContain("WorkerSecurityGroup");
    }
  });

  it("the control plane stack, with the property set on the foundation, has no rule toward the resolver VPC either (the property is the foundation's alone)", () => {
    for (const stack of buildAgentXApp({}).node.children.filter((child): child is Stack => Stack.isStack(child) && !/foundation/iu.test(child.stackName))) expect(JSON.stringify(Template.fromStack(stack).toJSON().Resources)).not.toContain("10.43.");
  });
});
