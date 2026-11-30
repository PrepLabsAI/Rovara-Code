// NETWORK-B round 2 (review M4, owner decision 2026-11-30: no shared DNS-list union sync). The addresses a company owner, admin or project administrator allows are per project and per read. Nothing may copy them into the
// install's ONE DNS firewall list (rule 150 / the VPC-wide project list): one write there opens the host for every project and every company on the shared resolver. Two guards keep that true until the gateway path
// (slice 2) exists: (1) the code that reads or writes the addresses has no import path into the firewall or any infra code, and nothing in the product source calls the firewall's write API; (2) no runtime role holds
// any of the resolver firewall's write actions (the deploy role in the access stack does, to create the lists, and is not a runtime role).
// Round 3 (review R2): the checks live in tests/support/firewall-write-guard.ts and are shown to FAIL on the reviewer's mutation (a CLI `import-firewall-domains` call and an SDK call, in the product source, and a managed policy
// or a NotAction Allow in a stack), so a pass means something.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Stack, type App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { FIREWALL_WRITE_ACTIONS, FIREWALL_WRITE_MANAGED_POLICIES, attachedWriteManagedPolicies, findFirewallWriteFiles, grantedFirewallWrites, iamStatementsOf, type PolicyStatement, type TemplateResource } from "../support/firewall-write-guard.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

const ROOT = resolve(import.meta.dirname, "../..");
const FIREWALL_WORDS = /route53(?:global)?resolver|FirewallDomain|firewall-domains|agent-dns-firewall|ProjectAllowList|client-route53/iu;
/** The only files of the product source and the scripts that may name the resolver firewall: the deploy role's policy (the access stack creates the lists), the catalog of AWS services, the CloudFormation checker's schema table. */
const FIREWALL_NAMING_ALLOWED: Record<"packages" | "scripts", string[]> = {
  packages: ["contracts/src/access-policies.ts", "contracts/src/generated/aws-emulator-not-implemented.json", "contracts/src/generated/aws-emulator-services.json", "contracts/src/generated/aws-emulator-services.ts"],
  scripts: ["collision-check.ts"],
};
const ENTRY_FILES = ["packages/broker/src/core/addresses/store.ts", "packages/broker/src/core/addresses/host-rules.ts", "packages/broker/src/aws/addresses-routes.ts"];

/** The files a source file reaches through its relative imports (and `export ... from`), as absolute paths; package imports are returned as their specifiers. */
function importsOf(file: string): { files: string[]; packages: string[] } {
  const text = readFileSync(file, "utf8");
  const specifiers = [...text.matchAll(/(?:import|export)\s[^;]*?from\s+"([^"]+)"/gu)].map((match) => match[1]!);
  const files: string[] = [], packages: string[] = [];
  for (const specifier of specifiers) {
    if (!specifier.startsWith(".")) { packages.push(specifier); continue; }
    files.push(resolve(dirname(file), specifier.replace(/\.js$/u, ".ts")));
  }
  return { files, packages };
}

describe("the project's allowed addresses never reach the install's DNS firewall list", () => {
  it("nothing the address store and its route import (transitively, inside the product source) names the firewall, infra code or the resolver client", () => {
    const seen = new Set<string>();
    const queue = ENTRY_FILES.map((file) => join(ROOT, file));
    const problems: string[] = [];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const { files, packages } = importsOf(file);
      for (const name of packages) if (FIREWALL_WORDS.test(name) || name.includes("/infra")) problems.push(`${file} imports ${name}`);
      for (const target of files) { if (target.includes("/infra/")) problems.push(`${file} imports ${target}`); else if (statSync(target, { throwIfNoEntry: false })?.isFile()) queue.push(target); }
      if (FIREWALL_WORDS.test(readFileSync(file, "utf8"))) problems.push(`${file} mentions the firewall`);
    }
    expect(problems.map((line) => line.replace(`${ROOT}/`, "").replaceAll(`${ROOT}/`, ""))).toEqual([]);
    expect(seen.size).toBeGreaterThan(5);
  });

  it("no package or script (all of packages/*, and scripts/) calls the resolver firewall's write API, in the CLI, SDK or raw form, or names its client, apart from the deliberate files", () => {
    const hits = (["packages", "scripts"] as const).flatMap((root) => findFirewallWriteFiles([join(ROOT, root)], FIREWALL_NAMING_ALLOWED[root]).map((file) => `${root}/${file}`));
    expect(hits).toEqual([]);
    // The deliberate files still exist (a rename must move the exception, not leave a dead one behind).
    for (const root of ["packages", "scripts"] as const) for (const file of FIREWALL_NAMING_ALLOWED[root]) expect(statSync(join(ROOT, root, file)).isFile(), file).toBe(true);
  });

  it("no runtime role, policy, managed policy, user or group of any stack (every stack but the access stack) is allowed any resolver firewall write action, by Action or NotAction, or holds a managed policy that carries them", () => {
    const app: App = buildAgentXApp({ agentxEnv: "staging", "agentx:autoRequalify": "enabled", "agentx:e2eQualificationTransport": "enabled" });
    const stacks = app.node.children.filter((child): child is Stack => Stack.isStack(child)).filter((stack) => !stack.stackName.endsWith("-access"));
    const resources = stacks.flatMap((stack) => Object.values(Template.fromStack(stack).toJSON().Resources as Record<string, TemplateResource>));
    const statements = resources.flatMap(iamStatementsOf);
    expect(grantedFirewallWrites(statements)).toEqual([]);
    expect(resources.flatMap(attachedWriteManagedPolicies)).toEqual([]);
    expect(statements.length).toBeGreaterThan(10);
  }, 300_000);
});

// The reviewer's mutation, applied to fixtures: every one of these must make the guard fail. (The real tree is clean, so these show the guard CAN fail; a regex that matched nothing would pass both ways.)
describe("the guard fails on every way of writing the VPC DNS firewall (review R2 mutation probes)", () => {
  const withFixture = (files: Record<string, string>, run: (root: string) => void): void => {
    const root = mkdtempSync(join(tmpdir(), "nb-firewall-guard-"));
    try {
      for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text); }
      run(root);
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
  const mutations: Record<string, string> = {
    "broker/src/core/addresses/zz-cli.ts": 'import { execFile } from "node:child_process";\nexecFile("aws", ["route53resolver", "import-firewall-domains", "--operation", "REPLACE", "--firewall-domain-list-id", "x"]);\n',
    "broker/src/core/addresses/zz-sdk.ts": 'import { Route53ResolverClient, UpdateFirewallDomainsCommand } from "@aws-sdk/client-route53resolver";\nawait new Route53ResolverClient({}).send(new UpdateFirewallDomainsCommand({ FirewallDomainListId: "x", Operation: "ADD", Domains: ["a.example.com"] }));\n',
    "broker/src/core/addresses/zz-sdk-import.ts": 'const send = (c: unknown) => c; send(new ImportFirewallDomainsCommand({ FirewallDomainListId: "x", Operation: "REPLACE" }));\n',
    "broker/src/core/addresses/zz-global.ts": 'import { Route53GlobalResolverClient } from "@aws-sdk/client-route53globalresolver";\n',
    "broker/src/core/addresses/zz-shell.sh": "aws route53resolver update-firewall-domains --firewall-domain-list-id x --operation ADD --domains a.example.com\n",
    "broker/src/core/addresses/zz-module.mts": 'await client.send(new UpdateFirewallDomainsCommand({ FirewallDomainListId: "x" }));\n',
    "broker/src/core/addresses/zz-common.cts": 'module.exports = require("@aws-sdk/client-route53resolver");\n',
    "broker/src/core/addresses/zz-rule.ts": 'client.send(new CreateFirewallRuleCommand({}));\n',
  };
  it.each(Object.entries(mutations))("the product-source scan flags %s", (name, text) => {
    withFixture({ [name]: text, "broker/src/clean.ts": "export const clean = 1;\n" }, (root) => expect(findFirewallWriteFiles([root]), name).toEqual([name]));
  });
  it("a deliberate exception is honoured by exact path and nothing else", () => {
    withFixture({ "contracts/src/access-policies.ts": "route53resolver:*", "broker/src/other.ts": "route53resolver" }, (root) => expect(findFirewallWriteFiles([root], ["contracts/src/access-policies.ts"])).toEqual(["broker/src/other.ts"]));
  });

  const grants = (statement: PolicyStatement): string[] => grantedFirewallWrites([statement]);
  it("the policy check flags a granting Allow in every form, and not a read, a Deny or an unrelated action", () => {
    for (const action of ["route53resolver:UpdateFirewallDomains", "route53resolver:ImportFirewallDomains", "route53resolver:CreateFirewallRule", "route53resolver:UpdateFirewallRule", "route53resolver:CreateFirewallDomainList", "route53resolver:AssociateFirewallRuleGroup", "route53globalresolver:UpdateFirewallDomains", "route53resolver:*", "route53resolver:Update*", "route53resolver:*Firewall*", "route53*:*", "*"]) {
      expect(grants({ Effect: "Allow", Action: action }).length, action).toBeGreaterThan(0);
      expect(grants({ Effect: "Allow", Action: ["s3:GetObject", action] }).length, action).toBeGreaterThan(0);
    }
    expect(grants({ Effect: "Allow", NotAction: "s3:*" }).length, "NotAction grants everything it does not name").toBe(FIREWALL_WRITE_ACTIONS.length);
    expect(grants({ Effect: "Allow", NotAction: ["route53resolver:*", "route53globalresolver:*"] })).toEqual([]);
    expect(grants({ Effect: "Allow", NotAction: ["route53resolver:UpdateFirewallDomains"] }).includes("route53resolver:ImportFirewallDomains")).toBe(true);
    for (const harmless of [{ Effect: "Allow", Action: ["route53resolver:ListFirewallDomains", "route53resolver:GetFirewallRuleGroup", "s3:*", "route53:ChangeResourceRecordSets"] }, { Effect: "Deny", Action: "route53resolver:*" }, { Effect: "Deny", NotAction: "s3:*" }]) expect(grants(harmless), JSON.stringify(harmless)).toEqual([]);
  });
  it("the template reader sees a role's inline policy, a policy, a MANAGED policy, a user's and a group's policy, a standalone role, user and group policy, and an attached managed policy arn", () => {
    const allow = { Effect: "Allow", Action: "route53resolver:ImportFirewallDomains", Resource: "*" };
    const document = { Version: "2012-10-17", Statement: [allow] };
    const resources: TemplateResource[] = [
      { Type: "AWS::IAM::Role", Properties: { Policies: [{ PolicyName: "p", PolicyDocument: document }] } }, { Type: "AWS::IAM::Policy", Properties: { PolicyDocument: document } },
      { Type: "AWS::IAM::ManagedPolicy", Properties: { PolicyDocument: document } }, { Type: "AWS::IAM::User", Properties: { Policies: [{ PolicyName: "p", PolicyDocument: document }] } },
      { Type: "AWS::IAM::Group", Properties: { Policies: [{ PolicyName: "p", PolicyDocument: { Statement: allow } }] } },
      { Type: "AWS::IAM::RolePolicy", Properties: { PolicyName: "p", RoleName: "r", PolicyDocument: document } }, { Type: "AWS::IAM::UserPolicy", Properties: { PolicyName: "p", UserName: "u", PolicyDocument: document } },
      { Type: "AWS::IAM::GroupPolicy", Properties: { PolicyName: "p", GroupName: "g", PolicyDocument: document } },
    ];
    for (const resource of resources) expect(grantedFirewallWrites(iamStatementsOf(resource)), resource.Type).toContain("route53resolver:ImportFirewallDomains");
    expect(iamStatementsOf({ Type: "AWS::S3::Bucket", Properties: {} })).toEqual([]);
    expect(attachedWriteManagedPolicies({ Type: "AWS::IAM::Role", Properties: { ManagedPolicyArns: ["arn:aws:iam::aws:policy/AdministratorAccess"] } })).toHaveLength(1);
    expect(attachedWriteManagedPolicies({ Type: "AWS::IAM::Role", Properties: { ManagedPolicyArns: [{ "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":iam::aws:policy/PowerUserAccess"]] }] } })).toHaveLength(1);
  });
  it("the managed-policy check flags the administrator, power user and resolver policies", () => {
    for (const arn of ["arn:aws:iam::aws:policy/AdministratorAccess", "arn:aws:iam::aws:policy/PowerUserAccess", "arn:aws:iam::aws:policy/AmazonRoute53ResolverFullAccess"]) expect(FIREWALL_WRITE_MANAGED_POLICIES.test(arn), arn).toBe(true);
    expect(FIREWALL_WRITE_MANAGED_POLICIES.test("arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole")).toBe(false);
  });
});
