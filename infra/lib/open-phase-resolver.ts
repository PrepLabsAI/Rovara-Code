import { CfnOutput, type CfnTag, RemovalPolicy, aws_ec2 as ec2, aws_logs as logs, aws_route53resolver as resolver } from "aws-cdk-lib";
import { Construct } from "constructs";
import { EGRESS_RESOLVER_ADDRESSES, EGRESS_RESOLVER_SUBNETS, EGRESS_RESOLVER_VPC_CIDR } from "@agentx/contracts";

export interface OpenPhaseResolverProps {
  /** The named environment (or the legacy install's tag value), for the resource names and the query log group. */
  env: string;
  tags(name: string): CfnTag[];
  /** The install's VPC (the one the DNS firewall governs), its CIDR, the route tables of the subnets the workers run in, and those subnets' CIDRs. */
  workerVpcId: string;
  workerVpcCidr: string;
  workerRouteTableIds: readonly string[];
  /** The workers' security group (same stack): the only source the endpoint's security group admits. */
  workerSecurityGroupId: string;
  availabilityZoneIds: readonly string[];
}

/**
 * The open-phase resolver path (NETWORK-B slice 2, round 3; owner 2026-11-30: the same AWS infrastructure in beta and prod, no third-party DNS).
 *
 * Why this shape: the DNS firewall is associated with a VPC and judges EVERY query that reaches that VPC's Resolver, whoever sent it, so no rule can let the egress gateway of one machine ask for names the rest of the VPC may not
 * (and a list that is changed per project would widen every project, which the owner ruled out). A query that goes to an IP address instead of the VPC's Resolver is not seen by it. So:
 *   - a SEPARATE small VPC (10.43.0.0/24), peered with the install's VPC, with NO firewall rule group association: its Resolver answers any public name;
 *   - a Route 53 Resolver INBOUND endpoint in it, with two fixed addresses (one per zone) that the gateway container asks directly (contracts EGRESS_RESOLVER_ADDRESSES);
 *   - routes both ways over the peering, nothing else routed; the endpoint's security group takes DNS (53, UDP and TCP) only from the workers' security group; the workers' security group gets the matching egress (ec2-workers.ts, same stack property), and nothing
 *     else in the install's VPC has an egress rule to these addresses (a test pins that);
 *   - every query the endpoint answers is written to /agentx/<env>/open-phase-dns (30 days): the names a Get ready run asked for are in the logs.
 * The install's own Resolver and its firewall are NOT touched: the sandbox's restricted lookups, the Lambdas and the Fargate tasks resolve exactly as before. A sandbox cannot reach the endpoint at all (it only reaches the gateway).
 *
 * [unverified, to confirm with `cdk diff` and a beta deploy before the infra go]: that a same-account, same-region peering connection created by CloudFormation is accepted without a separate step, and that an inbound endpoint in a VPC with no
 * firewall association answers queries from the peered VPC unfiltered. Cost, from the Route 53 Resolver price list as recalled (not re-checked): about two endpoint network interfaces, around 180 US dollars a month per environment, plus query charges.
 */
export class OpenPhaseResolver extends Construct {
  readonly vpc: ec2.CfnVPC;
  readonly securityGroup: ec2.CfnSecurityGroup;
  readonly endpoint: resolver.CfnResolverEndpoint;
  readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: OpenPhaseResolverProps) {
    super(scope, id);
    this.vpc = new ec2.CfnVPC(this, "Vpc", {
      cidrBlock: EGRESS_RESOLVER_VPC_CIDR,
      enableDnsHostnames: false,
      enableDnsSupport: true,
      instanceTenancy: "default",
      tags: props.tags(`agentx-${props.env}-open-phase-resolver`),
    });

    const subnets = EGRESS_RESOLVER_SUBNETS.map((entry, index) => new ec2.CfnSubnet(this, `Subnet${String(index + 1)}`, {
      availabilityZoneId: props.availabilityZoneIds[index]!,
      cidrBlock: entry.cidr,
      mapPublicIpOnLaunch: false,
      vpcId: this.vpc.ref,
      tags: props.tags(`agentx-${props.env}-open-phase-resolver-${String(index + 1)}`),
    }));
    const routeTable = new ec2.CfnRouteTable(this, "RouteTable", { vpcId: this.vpc.ref, tags: props.tags(`agentx-${props.env}-open-phase-resolver`) });
    subnets.forEach((subnet, index) => new ec2.CfnSubnetRouteTableAssociation(this, `Association${String(index + 1)}`, { routeTableId: routeTable.ref, subnetId: subnet.ref }));

    // The peering with the install's VPC, and the one route each way. No internet gateway, no NAT, no other route: the Resolver service reaches the public DNS on its own.
    const peering = new ec2.CfnVPCPeeringConnection(this, "Peering", { vpcId: this.vpc.ref, peerVpcId: props.workerVpcId, tags: props.tags(`agentx-${props.env}-open-phase-resolver`) });
    new ec2.CfnRoute(this, "ReturnRoute", { routeTableId: routeTable.ref, destinationCidrBlock: props.workerVpcCidr, vpcPeeringConnectionId: peering.ref });
    props.workerRouteTableIds.forEach((routeTableId, index) => new ec2.CfnRoute(this, `WorkerRoute${String(index + 1)}`, { routeTableId, destinationCidrBlock: EGRESS_RESOLVER_VPC_CIDR, vpcPeeringConnectionId: peering.ref }));

    // Only the workers' security group may send DNS here (round 4, N3): the rule names the group, not the subnets, so a Lambda, a Fargate task or any future group in the same subnets is not admitted whatever its own egress says.
    // The rule is added after the peering is active (a security group in a peered VPC can be named in a rule only then). [unverified until a beta deploy]
    this.securityGroup = new ec2.CfnSecurityGroup(this, "SecurityGroup", {
      groupDescription: "AgentX open-phase resolver: DNS from the worker security group only",
      groupName: `agentx-${props.env}-open-phase-resolver`,
      vpcId: this.vpc.ref,
      tags: props.tags(`agentx-${props.env}-open-phase-resolver`),
    });
    (["udp", "tcp"] as const).forEach((protocol) => {
      const rule = new ec2.CfnSecurityGroupIngress(this, `WorkersDns${protocol.toUpperCase()}`, {
        groupId: this.securityGroup.attrGroupId,
        ipProtocol: protocol, fromPort: 53, toPort: 53,
        sourceSecurityGroupId: props.workerSecurityGroupId,
        description: `DNS (${protocol}) from the worker security group`,
      });
      rule.addDependency(peering);
    });

    this.endpoint = new resolver.CfnResolverEndpoint(this, "InboundEndpoint", {
      name: `agentx-${props.env}-open-phase-resolver`,
      direction: "INBOUND",
      securityGroupIds: [this.securityGroup.attrGroupId],
      ipAddresses: EGRESS_RESOLVER_SUBNETS.map((entry, index) => ({ subnetId: subnets[index]!.ref, ip: entry.address })),
    });
    this.endpoint.addDependency(peering);

    // Every name asked of this resolver is logged: where the open phase's destinations can be listed from the DNS side (the gateway's own `allowed` lines are the other side).
    this.logGroup = new logs.LogGroup(this, "QueryLogs", {
      logGroupName: `/agentx/${props.env}/open-phase-dns`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const queryLogging = new resolver.CfnResolverQueryLoggingConfig(this, "QueryLogging", { name: `agentx-${props.env}-open-phase-dns`, destinationArn: this.logGroup.logGroupArn });
    new resolver.CfnResolverQueryLoggingConfigAssociation(this, "QueryLoggingAssociation", { resolverQueryLogConfigId: queryLogging.attrId, resourceId: this.vpc.ref });
  }
}

/** The security group egress rules the workers need to ask the endpoint: DNS, UDP and TCP, to exactly the two addresses. (Added to the worker security group by ec2-workers.ts when the context key is set.) */
export const OPEN_PHASE_RESOLVER_WORKER_EGRESS: ReadonlyArray<{ ipProtocol: "udp" | "tcp"; port: 53; cidrIp: string }> = EGRESS_RESOLVER_ADDRESSES.flatMap((address) => (["udp", "tcp"] as const).map((ipProtocol) => ({ ipProtocol, port: 53 as const, cidrIp: `${address}/32` })));

/** The property needs the DNS firewall it sits beside (round 4, N4a): an install without one (the legacy install by default) has nothing to bypass, and switching the property on would add only the workers' DNS rules and no resolver. */
export function assertOpenPhaseResolverHasFirewall(openPhaseResolver: boolean | undefined, firewallMode: string): void {
  if (openPhaseResolver === true && firewallMode === "off") throw new Error("openPhaseResolver needs the DNS firewall: the legacy install must also set agentxDnsFirewall to watch or block");
}

/** Adds the resolver path to a foundation when the property is on, and does nothing otherwise (so the foundation's template is exactly what it was). */
export function addOpenPhaseResolver(scope: Construct, openPhaseResolver: boolean | undefined, props: OpenPhaseResolverProps): void {
  if (openPhaseResolver === true) new OpenPhaseResolver(scope, "OpenPhaseResolver", props);
}

/**
 * INFRA-BETA-1130 (owner 2026-11-30): the legacy install's recorded switch for the open phase, the #1277 pattern (like agentxDnsFirewall). The beta and production installs are both the
 * legacy install (one app, no account in any file), so a per-install switch cannot be a line in app.ts: it is this context key, given once on a hand foundation deploy, recorded as the
 * foundation's OPEN_PHASE_OUTPUT, and read back by every release (scripts/release-production.ts foundationFirewallContext) into the same context for every stack it deploys.
 * `enabled` turns on, together: the open-phase resolver (the foundation's `openPhaseResolver`) and the egress gateway on the workers (the control plane's session steps carry `gateway`
 * whatever the WorkerSandboxEgress parameter holds), because the open phase needs both and the resolver must be in place before a gateway asks it. Absent: every template is unchanged.
 * Not a parameter row: a new parameter would change the template of every install that leaves it off (production must stay byte-identical).
 */
export const OPEN_PHASE_CONTEXT_KEY = "agentxOpenPhase";
export const OPEN_PHASE_OUTPUT = "OpenPhase";
export const OPEN_PHASE_ENABLED = "enabled";

/** The switch from its context value: absent is off; only `enabled` is on, and only for the legacy install (a named environment sets the stack property in its own app path). Fixed refusal text. */
export function openPhaseFromContext(value: unknown, legacyInstall: boolean): boolean {
  if (value === undefined) return false;
  if (value !== OPEN_PHASE_ENABLED) throw new Error(`${OPEN_PHASE_CONTEXT_KEY} must be ${OPEN_PHASE_ENABLED} or absent`);
  if (!legacyInstall) throw new Error(`${OPEN_PHASE_CONTEXT_KEY} is only for the legacy install (beta, production); a named environment does not record it`);
  return true;
}

/** The foundation's and the control plane's properties for the switch (kept out of app.ts, which only reads the key): off gives none, so both templates are unchanged. */
export function foundationOpenPhaseProps(openPhase: boolean): { openPhaseResolver?: true; recordOpenPhase?: true } {
  return openPhase ? { openPhaseResolver: true, recordOpenPhase: true } : {};
}
export function controlPlaneOpenPhaseProps(openPhase: boolean): { workerSandboxEgress?: "gateway" } {
  return openPhase ? { workerSandboxEgress: "gateway" } : {};
}

/** The legacy install records the switch it was deployed with, for the release to read back; a named environment records nothing. */
export function recordOpenPhaseOutput(scope: Construct, record: boolean | undefined, legacyInstall: boolean): void {
  if (record === true && legacyInstall) new CfnOutput(scope, OPEN_PHASE_OUTPUT, { value: OPEN_PHASE_ENABLED });
}
