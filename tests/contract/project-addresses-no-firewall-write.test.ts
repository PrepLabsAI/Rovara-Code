// NETWORK-B round 2 (review M4, owner decision 2026-11-30: no shared DNS-list union sync). The addresses a company owner, admin or project administrator allows are per project and per read. Nothing may copy them into the
// install's ONE DNS firewall list (rule 150 / the VPC-wide project list): one write there opens the host for every project and every company on the shared resolver. Two guards keep that true until the gateway path
// (slice 2) exists: (1) the code that reads or writes the addresses has no import path into the firewall or any infra code, and nothing in the product source calls the firewall's write API; (2) no runtime role holds
// `route53resolver:UpdateFirewallDomains` (the deploy role in the access stack does, to create the lists, and is not a runtime role).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Stack, type App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

const ROOT = resolve(import.meta.dirname, "../..");
const FIREWALL_WORDS = /route53resolver|UpdateFirewallDomains|FirewallDomain|agent-dns-firewall|ProjectAllowList|client-route53/iu;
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

  it("no product source (broker, code-api, contracts, cli, worker) calls the resolver firewall's write API or imports its client", () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist" || name === "generated") continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(?:ts|tsx|js|mjs|sh)$/u.test(name) && /UpdateFirewallDomains|client-route53resolver/u.test(readFileSync(path, "utf8"))) hits.push(path.replace(`${ROOT}/`, ""));
      }
    };
    for (const pkg of ["broker", "code-api", "contracts", "cli", "worker", "model-gateway"]) { const dir = join(ROOT, "packages", pkg); if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) walk(dir); }
    expect(hits).toEqual([]);
  });

  it("no runtime role of any stack (every stack but the access stack) can call route53resolver:UpdateFirewallDomains", () => {
    type Statement = { Effect: string; Action: string | string[] };
    type Resource = { Type: string; Properties: Record<string, unknown> };
    const app: App = buildAgentXApp({ agentxEnv: "staging", "agentx:autoRequalify": "enabled", "agentx:e2eQualificationTransport": "enabled" });
    const stacks = app.node.children.filter((child): child is Stack => Stack.isStack(child)).filter((stack) => !stack.stackName.endsWith("-access"));
    const statements = stacks.flatMap((stack) => Object.values(Template.fromStack(stack).toJSON().Resources as Record<string, Resource>).flatMap((resource): Statement[] => {
      if (resource.Type === "AWS::IAM::Role") return ((resource.Properties["Policies"] ?? []) as Array<{ PolicyDocument: { Statement: Statement[] } }>).flatMap((policy) => policy.PolicyDocument.Statement);
      if (resource.Type === "AWS::IAM::Policy") return (resource.Properties["PolicyDocument"] as { Statement: Statement[] }).Statement;
      return [];
    }));
    const covers = (pattern: string): boolean => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*")}$`, "iu").test("route53resolver:UpdateFirewallDomains");
    const granting = statements.filter((statement) => statement.Effect === "Allow").flatMap((statement) => [statement.Action].flat()).filter(covers);
    expect(granting).toEqual([]);
    expect(statements.length).toBeGreaterThan(10);
  }, 300_000);
});
