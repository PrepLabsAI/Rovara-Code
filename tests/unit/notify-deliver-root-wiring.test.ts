// The deployed broker root's `notify-deliver` pass carries the "waiting on you" index's reconcile and backfill (and the task-end and milestone work before it), in that order. A root that dropped the reconcile from the pass would
// leave the backfill never running (every listing reading the slow old way, the miss alarm blind), and nothing else would say so: this drives the REAL root's service for a company and reads what ran.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { type OrgId } from "@agentx/contracts";
import { createBrokerCoreRoot } from "../../packages/broker/src/aws/core-engine-root.js";
import { taskKeySigner } from "../../packages/broker/src/core-host/gateway-model-access.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { createFakeWorld } from "../support/core-host-fakes.js";
import { makeKey, signerOf } from "./policy-hook-fixture.js";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const adapters = vi.hoisted(() => ({ modules: [] as unknown[] }));
vi.mock("../../packages/broker/src/core-host/code-modules.js", async (original) => ({ ...await original<object>(), codeAdapterModules: () => adapters.modules }));

async function hostedRoot(signInTableName: string | undefined) {
  const w = createFakeWorld();
  w.clock.now = Date.now();
  adapters.modules = w.modules.filter((module) => ["storage", "queue", "worker-machines", "object-storage", "code-host", "check-runner", "secrets"].includes(module.point));
  const logs: Array<Record<string, unknown>> = [];
  const root = createBrokerCoreRoot({
    env: { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example", ROVARA_CORE_AGENT_MODEL: "claude-sonnet-4-6" },
    taskTokens: () => ({ signer: taskKeySigner(signerOf(makeKey("t".repeat(16)))), issuer: "https://api.staging.example/v1/auth" }),
    // The member list of the sign-in table: empty (a company with nobody to reconcile still has its cycle complete, which is what proves the reconcile ran).
    documentClient: { async send() { return { Items: [], ScannedCount: 0 }; } }, stateTableName: "state", signInTableName, callbackSigningKey: "k".repeat(32), repositoryGrantKey: Buffer.alloc(32, 1),
    repositoryCredential: async () => ({ token: "fake" }), codeModules: () => ({}) as never,
    origin: () => "https://api.example", now: () => new Date(w.clock.now), log: (entry) => { logs.push(entry); },
    ciReporting: { honest: true, ciMode: async () => "sandbox_only" as const },
    services: (companyId, flow, registry, wiring) => createBrokerCoreServices({ companyId, flow, registry, ciMode: wiring.ciMode!, now: () => new Date(w.clock.now), taskPeople: { documentClient: { send: async () => ({}) }, tableName: "state" } }),
  });
  return { root, logs };
}

describe("the deployed root's notify-deliver pass", () => {
  it("runs the decisions reconcile in the pass, after the notices, on the deployed 20 s budget", async () => {
    const { root, logs } = await hostedRoot("signin");
    const pass = (await root.app.runtimeFor(ORG)).services["notify-deliver"]!;
    const report = await pass.pass({ budgetMs: 20_000 });
    // The reconcile ran in this very pass (its report is in the pass's), and wrote its place for the company.
    expect(report).toHaveProperty("decisionsReconcile");
    expect(logs.some((entry) => entry["event"] === "decisions.reconcile_pass" && entry["companyId"] === ORG)).toBe(true);
  });

  it("without the sign-in table (no member list) there is no reconcile and the notices still run", async () => {
    const { root, logs } = await hostedRoot(undefined);
    const report = await (await root.app.runtimeFor(ORG)).services["notify-deliver"]!.pass({ budgetMs: 20_000 });
    expect(report).not.toHaveProperty("decisionsReconcile");
    expect(logs.some((entry) => entry["event"] === "decisions.reconcile_pass")).toBe(false);
  });

  it("the root builds the pass through the one composition (aws/notify-deliver-pass.ts), and nothing else wraps notify-deliver", () => {
    const root = readFileSync("packages/broker/src/aws/core-engine-root.ts", "utf8");
    expect(root).toMatch(/withNotifyDeliverWork\(provided,/u);
    for (const wrapper of ["withTaskEndReconcile(", "withMilestoneSweep(", "withDecisionsReconcile(", "withWikiAlways("]) expect(root, wrapper).not.toContain(wrapper);
    const composition = readFileSync("packages/broker/src/aws/notify-deliver-pass.ts", "utf8");
    // The order: the reconcile is the outermost wrap (it runs after the notices, with what is left), the task-end reconcile over the milestone sweep over the notices.
    expect(composition).toMatch(/return withWikiAlways\(withDecisionsReconcile\(withSweep,/u);
    expect(composition).toMatch(/const withSweep = withTaskEndReconcile\(\s*withMilestoneSweep\(provided,/u);
  });
});
