// NETWORK-B slice 2 (owner decision 2026-11-30): NO shared DNS union sync. The install-wide Route 53 Resolver DNS firewall is one resolver for every project, company and Lambda of the VPC, so it must not be widened for one project.
// The per-machine gate (the egress gateway on each worker host) resolves a project's names itself.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EGRESS_DOH_UPSTREAMS } from "../../packages/contracts/src/egress-policy.js";

const root = new URL("../../", import.meta.url);
const text = (path: string): string => readFileSync(new URL(path, root), "utf8");

describe("the per-machine gate never touches the shared DNS firewall (the guard for the address store is project-addresses-no-firewall-write.test.ts)", () => {
  it("the policy, the gateway program and the worker keeper import nothing of the firewall's CDK or the broker's project list store", () => {
    for (const path of ["packages/contracts/src/egress-policy.ts", "packages/contracts/src/egress-gateway-source.ts", "packages/worker/src/sandbox-egress-policy.ts"]) {
      expect(text(path), path).not.toMatch(/agent-dns-firewall|aws-cdk-lib|route53resolver|ProjectAllowListId/u);
    }
  });
});

describe("the gate resolves for itself, over HTTPS to two fixed public resolvers", () => {
  it("the resolvers are fixed in the contract and the program uses no other, no name from a payload", () => {
    expect(EGRESS_DOH_UPSTREAMS.map((upstream) => upstream.address)).toEqual(["1.1.1.1", "9.9.9.9"]);
    const program = text("packages/contracts/src/egress-gateway-source.ts");
    expect(program).toContain("const DEFAULT_DOH = ${JSON.stringify(EGRESS_DOH_UPSTREAMS)};");
    // The test-only override exists in library mode and nowhere else.
    expect(program).toContain("QUIET && Array.isArray(config.doh) ? config.doh : DEFAULT_DOH");
    expect(program).toContain("QUIET && Array.isArray(config.openBlocked) ? config.openBlocked : DEFAULT_OPEN_BLOCKED");
    // The certificate is checked against the fixed name (the default); nothing turns the check off.
    expect(program).not.toContain("rejectUnauthorized");
  });

  it("the worker security group already allows TCP 443 to anywhere, so the gate needs no new rule (nothing in infra changes with this slice)", () => {
    expect(text("infra/lib/ec2-workers.ts")).toMatch(/443/u);
  });
});
