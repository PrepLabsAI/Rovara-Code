// NETWORK-B round 3 (review R2): the checks behind tests/contract/project-addresses-no-firewall-write.test.ts, kept here so a fixture can apply the reviewer's mutation to the SAME functions and show they fail.
// Two questions: (1) does any file under the given roots call or name the VPC DNS firewall's write API (CLI, SDK, raw API, either resolver service), and (2) does any IAM statement grant one of its write actions
// (an Allow with `Action`, or an Allow with `NotAction`, which grants everything the list does not name).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Every way a file can name the firewall write path: the SDK clients and CLI services (`route53resolver`, `route53globalresolver`), the write calls in each spelling, and the list id every list write takes. */
export const FIREWALL_WRITE_WORDS = /route53(?:global)?resolver|(?:Update|Import|Create|Delete|Batch(?:Create|Update|Delete))Firewall(?:Domains?|DomainList|Rule|RuleGroup)|(?:update|import|create|delete)-firewall-(?:domains?|domain-list|rule|rule-group)|AssociateFirewallRuleGroup|FirewallDomainListId/iu;

/** Files under a root whose text names the firewall write path, as paths under the root. `allowed` are paths (under the root) that may, each one a deliberate exception. */
export function findFirewallWriteFiles(roots: readonly string[], allowed: readonly string[] = []): string[] {
  const hits: string[] = [];
  const walk = (root: string, dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === ".git") continue;
      const path = join(dir, name);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(root, path);
      else if (/\.(?:ts|tsx|mts|cts|js|mjs|cjs|sh|py|json|ya?ml)$/u.test(name) && FIREWALL_WRITE_WORDS.test(readFileSync(path, "utf8"))) {
        const relative = path.slice(root.length + 1);
        if (!allowed.some((entry) => relative === entry || relative.endsWith(`/${entry}`))) hits.push(relative);
      }
    }
  };
  for (const root of roots) if (statSync(root, { throwIfNoEntry: false })?.isDirectory()) walk(root, root);
  return hits;
}

/** The firewall's write actions in both resolver services: whatever one of them can change, the resolver lets through or stops letting through. Reads (`Get*`, `List*`) are not here. */
export const FIREWALL_WRITE_ACTIONS: readonly string[] = [
  "UpdateFirewallDomains", "ImportFirewallDomains", "CreateFirewallDomainList", "DeleteFirewallDomainList", "CreateFirewallRule", "UpdateFirewallRule", "DeleteFirewallRule", "CreateFirewallRuleGroup", "DeleteFirewallRuleGroup",
  "AssociateFirewallRuleGroup", "DisassociateFirewallRuleGroup", "UpdateFirewallRuleGroupAssociation", "UpdateFirewallConfig", "PutFirewallRuleGroupPolicy", "BatchCreateFirewallRule", "BatchUpdateFirewallRule", "BatchDeleteFirewallRule",
].flatMap((action) => [`route53resolver:${action}`, `route53globalresolver:${action}`]);

export interface PolicyStatement { Effect?: string; Action?: string | string[]; NotAction?: string | string[] }

const patternRegExp = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, "iu");
const listOf = (value: string | string[] | undefined): string[] => (value === undefined ? [] : [value].flat());

/** The firewall write actions the statements GRANT: an Allow whose `Action` pattern covers one, or an Allow whose `NotAction` list leaves one uncovered. A Deny is ignored (an Allow elsewhere would still grant). */
export function grantedFirewallWrites(statements: readonly PolicyStatement[]): string[] {
  const granted = new Set<string>();
  for (const statement of statements) {
    if (statement.Effect !== "Allow") continue;
    if (statement.NotAction !== undefined) {
      const excluded = listOf(statement.NotAction).map(patternRegExp);
      for (const action of FIREWALL_WRITE_ACTIONS) if (!excluded.some((shape) => shape.test(action))) granted.add(action);
    }
    for (const pattern of listOf(statement.Action)) for (const action of FIREWALL_WRITE_ACTIONS) if (patternRegExp(pattern).test(action)) granted.add(action);
  }
  return [...granted];
}

/** AWS-managed policies that carry the firewall's write actions (an administrator, a power user, the resolver's own full-access policy). */
export const FIREWALL_WRITE_MANAGED_POLICIES = /policy\/(?:AdministratorAccess|PowerUserAccess|AmazonRoute53FullAccess|AmazonRoute53Resolver\w*)\b/iu;

export interface TemplateResource { Type: string; Properties: Record<string, unknown> }
const statementsOf = (document: unknown): PolicyStatement[] => [(document as { Statement?: PolicyStatement | PolicyStatement[] } | undefined)?.Statement ?? []].flat();

/** The policy statements one CloudFormation resource carries: inline policies of a role, user or group, and the document of a policy or a managed policy. */
export function iamStatementsOf(resource: TemplateResource): PolicyStatement[] {
  if (resource.Type === "AWS::IAM::Role" || resource.Type === "AWS::IAM::User" || resource.Type === "AWS::IAM::Group") return ((resource.Properties["Policies"] ?? []) as Array<{ PolicyDocument: unknown }>).flatMap((policy) => statementsOf(policy.PolicyDocument));
  // A standalone inline policy (CfnRolePolicy, CfnUserPolicy, CfnGroupPolicy) and a plain or managed policy all carry a `PolicyDocument`.
  if (["AWS::IAM::Policy", "AWS::IAM::ManagedPolicy", "AWS::IAM::RolePolicy", "AWS::IAM::UserPolicy", "AWS::IAM::GroupPolicy"].includes(resource.Type)) return statementsOf(resource.Properties["PolicyDocument"]);
  return [];
}

/** The managed-policy arns (as text) attached to a resource that carry the firewall's write actions. */
export const attachedWriteManagedPolicies = (resource: TemplateResource): string[] => ((resource.Properties["ManagedPolicyArns"] ?? []) as unknown[]).map((arn) => JSON.stringify(arn)).filter((arn) => FIREWALL_WRITE_MANAGED_POLICIES.test(arn));
