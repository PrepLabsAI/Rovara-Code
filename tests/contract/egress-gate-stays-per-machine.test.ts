// NETWORK-B slice 2 (owner decision 2026-11-30): NO shared DNS union sync. The install-wide Route 53 Resolver DNS firewall is one resolver for every project, company and Lambda of the VPC, so it must not be widened for one project.
// The per-machine gate (the egress gateway on each worker host) resolves a project's names itself.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync as writeFileSyncNode } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EGRESS_REFUSED_PORTS, EGRESS_RESOLVER_ADDRESSES } from "../../packages/contracts/src/egress-policy.js";

const root = new URL("../../", import.meta.url);
const text = (path: string): string => readFileSync(new URL(path, root), "utf8");

describe("the per-machine gate never touches the shared DNS firewall (the guard for the address store is project-addresses-no-firewall-write.test.ts)", () => {
  it("the policy, the gateway program and the worker keeper import nothing of the firewall's CDK or the broker's project list store", () => {
    for (const path of ["packages/contracts/src/egress-policy.ts", "packages/contracts/src/egress-gateway-source.ts", "packages/worker/src/sandbox-egress-policy.ts"]) {
      expect(text(path), path).not.toMatch(/agent-dns-firewall|aws-cdk-lib|route53resolver|ProjectAllowListId/u);
    }
  });
});

// INFRA-BETA-1130: the gateway answers the other common ports with words, but the sandbox wall let only 53, 80 and 443 reach it, so on beta `github.com:22` from a sandbox gave nothing for 10 s instead of the words.
describe("the sandbox wall lets the sandbox reach the gateway's refused-port listeners", () => {
  it("the host wall's list is the contract's, every one is accepted to the gateway beside 80 and 443, and the restore unit carries the list", () => {
    const script = text("packages/worker/ec2/sandbox-egress.sh");
    expect(script).toContain(`readonly SE_REFUSED_PORTS="${EGRESS_REFUSED_PORTS.join(" ")}"`);
    expect(script).toContain('for port in 80 443 $SE_REFUSED_PORTS; do se_rule iptables DOCKER-USER -i rvs+ -o rvs+ -d "$SE_INNER_IP/32" -p tcp --dport "$port" -j ACCEPT || return 1; done');
    expect(script).toMatch(/SE_REFUSED_PORTS="%s"\\n' [^\n]*"\$SE_REFUSED_PORTS"/u);
  });
});

describe("the gate resolves open-phase names through the install's own AWS resolver path, two fixed addresses, nothing third-party", () => {
  it("the addresses are fixed in the contract, in the program text, in the host wall and in the CDK; the program has no outside resolver and no HTTPS client", () => {
    expect(EGRESS_RESOLVER_ADDRESSES).toEqual(["10.43.0.10", "10.43.0.74"]);
    const program = text("packages/contracts/src/egress-gateway-source.ts");
    expect(program).toContain("const DEFAULT_RESOLVERS = ${JSON.stringify(EGRESS_RESOLVER_ADDRESSES.map((address) => ({ address: address, port: 53 })))};");
    // The test-only override exists in library mode and nowhere else.
    expect(program).toContain("QUIET ? (Array.isArray(config.resolvers) ? config.resolvers : []) : DEFAULT_RESOLVERS");
    expect(program).toContain("QUIET && Array.isArray(config.openBlocked) ? config.openBlocked : DEFAULT_OPEN_BLOCKED");
    expect(program).not.toMatch(/require\("https"\)|rejectUnauthorized|cloudflare|quad9|1\.1\.1\.1|9\.9\.9\.9/u);
    expect(text("packages/worker/ec2/sandbox-egress.sh")).toContain(`readonly SE_OPEN_RESOLVERS="${EGRESS_RESOLVER_ADDRESSES.join(" ")}"`);
  });

  it("the worker security group already allows TCP 443 to anywhere; the DNS egress to the two resolver addresses is added by the CDK only where the foundation property is set", () => {
    expect(text("infra/lib/ec2-workers.ts")).toMatch(/443/u);
    expect(text("infra/lib/ec2-workers.ts")).toContain("if (props.openPhaseResolver === true) {");
    expect(text("infra/lib/production-foundation.ts")).toContain("addOpenPhaseResolver(this, props.openPhaseResolver, {");
    expect(text("infra/lib/open-phase-resolver.ts")).toContain("if (openPhaseResolver === true) new OpenPhaseResolver(scope, \"OpenPhaseResolver\", props);");
  });
});

// INFRA-BETA-1130: the gateway's own lines go to the worker's CloudWatch group in a stream of their own, non-blocking; without the boot's files nothing is added.
describe("the gateway's log lines reach CloudWatch beside the worker's", () => {
  const script = text("packages/worker/ec2/sandbox-egress.sh");
  const fn = /\nse_log_args\(\) \{[\s\S]*?\n\}\n/u.exec(script)![0];
  const run = (files: boolean): string[] => {
    const dir = mkdtempSync(joinPath(tmpdir(), "se-logs-"));
    const env = joinPath(dir, "worker.env");
    writeFileSyncNode(env, "AWS_REGION=us-east-1\nAGENTX_WORKSPACE_ID=ws-1\nAGENTX_SESSION_GENERATION=3\n");
    if (files) { writeFileSyncNode(joinPath(dir, "log-group"), "/agentx/production/worker\n"); writeFileSyncNode(joinPath(dir, "instance-id"), "i-0abc\n"); }
    const body = fn.split("/etc/agentx/").join(`${dir}/`);
    const out = spawnSync("bash", ["-c", `WORKER_ENV_FILE=${env}\n${body}\nse_log_args`], { encoding: "utf8" });
    expect(out.status).toBe(0);
    return out.stdout.split("\n").filter((line) => line !== "");
  };
  it("names the worker's group, a stream of its own, and the non-blocking mode", () => {
    expect(run(true)).toEqual(["--log-driver", "awslogs", "--log-opt", "awslogs-region=us-east-1", "--log-opt", "awslogs-group=/agentx/production/worker", "--log-opt", "awslogs-stream=ws-1/3/i-0abc-egress", "--log-opt", "mode=non-blocking", "--log-opt", "max-buffer-size=4m"]);
  });
  it("adds nothing without the boot's files", () => {
    expect(run(false)).toEqual([]);
  });
  it("the gateway is created with them", () => {
    expect(script).toContain('"${dns[@]}" ${logs[@]+"${logs[@]}"} --user 1000:1000');
    expect(script).toContain('while IFS= read -r line; do logs+=("$line"); done < <(se_log_args)');
  });
});
