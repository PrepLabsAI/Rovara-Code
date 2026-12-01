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

  it("takes DNS (53, UDP and TCP) only from the worker SECURITY GROUP (not from subnets), and from nothing else", () => {
    const groups = ofType(resources, "AWS::EC2::SecurityGroup").filter(([, resource]) => String(resource.Properties.GroupName).includes("open-phase-resolver"));
    expect(groups.length).toBe(1);
    const [groupId, group] = groups[0]!;
    expect(group.Properties.SecurityGroupIngress).toBeUndefined();
    const ingress = ofType(resources, "AWS::EC2::SecurityGroupIngress").filter(([, resource]) => JSON.stringify(resource.Properties.GroupId).includes(groupId)).map(([, resource]) => resource.Properties);
    expect(ingress.map((rule) => `${String(rule.IpProtocol)} ${String(rule.FromPort)}-${String(rule.ToPort)}`).sort()).toEqual(["tcp 53-53", "udp 53-53"]);
    for (const rule of ingress) {
      expect(rule.CidrIp).toBeUndefined();
      expect(JSON.stringify(rule.SourceSecurityGroupId)).toContain("WorkerSecurityGroup");
    }
    // Added after the peering exists.
    for (const [, resource] of ofType(resources, "AWS::EC2::SecurityGroupIngress")) if (JSON.stringify(resource.Properties.GroupId).includes(groupId)) expect(JSON.stringify((resource as { DependsOn?: unknown }).DependsOn)).toContain("Peering");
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

  it("every security group rule description of the foundation uses only the characters EC2 accepts (an apostrophe made the beta deploy fail and roll back on 12-01)", () => {
    const allowed = /^[a-zA-Z0-9. _\-:/()#,@[\]+=&;{}!$*]{0,255}$/u;
    const resources = foundationOf("legacy", true);
    const rules = [...ofType(resources, "AWS::EC2::SecurityGroupEgress"), ...ofType(resources, "AWS::EC2::SecurityGroupIngress")];
    expect(rules.some(([id]) => id.includes("OpenPhaseHttpEgress"))).toBe(true);
    for (const [id, rule] of rules) {
      const description = rule.Properties.Description;
      if (typeof description === "string") expect(description, id).toMatch(allowed);
    }
    for (const [id, group] of ofType(resources, "AWS::EC2::SecurityGroup")) {
      for (const key of ["SecurityGroupEgress", "SecurityGroupIngress"]) {
        const inline = group.Properties[key];
        if (!Array.isArray(inline)) continue;
        for (const rule of inline as Array<Record<string, unknown>>) if (typeof rule.Description === "string") expect(rule.Description, `${id} ${key}`).toMatch(allowed);
      }
    }
  });

  /** Whether an IPv4 CIDR contains an address. */
  const covers = (cidr: string, address: string): boolean => {
    const [base, bits] = cidr.split("/");
    if (base === undefined || bits === undefined) return false;
    const number = (text: string): number => text.split(".").reduce((total, part) => total * 256 + Number(part), 0);
    const size = 2 ** (32 - Number(bits));
    return Math.floor(number(base) / size) === Math.floor(number(address) / size);
  };
  /** An egress rule that could carry DNS to a resolver address: its range covers the address and its ports and protocol include 53 (all protocols, or udp/tcp ranges around 53). */
  const reachesResolver = (rule: Record<string, unknown>): boolean => {
    const cidr = cidrOf(rule.CidrIp);
    if (cidr === "" || !EGRESS_RESOLVER_ADDRESSES.some((address) => covers(cidr, address))) return false;
    const protocol = String(rule.IpProtocol);
    if (protocol === "-1") return true;
    return ["tcp", "udp", "6", "17"].includes(protocol) && Number(rule.FromPort ?? 0) <= 53 && Number(rule.ToPort ?? 65535) >= 53;
  };

  it("no security group of the foundation has an egress rule that could carry DNS to the resolver addresses, except the worker group's own four /32 rules (a wide rule, even 0.0.0.0/0 on every port, is caught)", () => {
    const resources = foundationOf("named", true);
    const offenders: string[] = [];
    for (const [id, resource] of ofType(resources, "AWS::EC2::SecurityGroup")) {
      for (const rule of (resource.Properties.SecurityGroupEgress ?? []) as Array<Record<string, unknown>>) if (reachesResolver(rule)) offenders.push(`${id} ${JSON.stringify(rule)}`);
    }
    for (const [id, resource] of ofType(resources, "AWS::EC2::SecurityGroupEgress")) {
      if (!reachesResolver(resource.Properties)) continue;
      const own = JSON.stringify(resource.Properties.GroupId).includes("WorkerSecurityGroup") && cidrOf(resource.Properties.CidrIp).endsWith("/32");
      if (!own) offenders.push(`${id} ${JSON.stringify(resource.Properties)}`);
    }
    expect(offenders).toEqual([]);
  });

  it("the detector itself catches a wide rule: all traffic to anywhere, TCP/UDP ranges around 53, and the resolver VPC range", () => {
    for (const rule of [{ CidrIp: "0.0.0.0/0", IpProtocol: "-1" }, { CidrIp: "10.0.0.0/8", IpProtocol: "udp", FromPort: 0, ToPort: 65535 }, { CidrIp: "10.43.0.0/24", IpProtocol: "tcp", FromPort: 53, ToPort: 53 }]) expect(reachesResolver(rule)).toBe(true);
    for (const rule of [{ CidrIp: "0.0.0.0/0", IpProtocol: "tcp", FromPort: 443, ToPort: 443 }, { CidrIp: "10.42.0.0/16", IpProtocol: "-1" }, { CidrIp: "10.43.0.200/32", IpProtocol: "udp", FromPort: 53, ToPort: 53 }]) expect(reachesResolver(rule)).toBe(false);
  });

  it("refuses the property where the install has no DNS firewall (the legacy install by default): it would add only the workers' DNS rules and no resolver", () => {
    expect(() => new ProductionFoundationStack(new App(), "NoFirewall", { deploymentRegion: "us-east-1", openPhaseResolver: true })).toThrow(/needs the DNS firewall/u);
  });

  it("the other stacks of the app (built without the property) have no rule toward the resolver VPC, and none can get one: only the foundation knows the property", () => {
    for (const stack of buildAgentXApp({}).node.children.filter((child): child is Stack => Stack.isStack(child) && !/foundation/iu.test(child.stackName))) expect(JSON.stringify(Template.fromStack(stack).toJSON().Resources)).not.toContain("10.43.");
  });
});
