// PRODUCT-AI S3 round 2 (for the RESTRICTED_BLOCKS_AI_PROVIDERS flip): the coding agent never runs inside the product sandbox. The flip refuses AI provider hosts (and the company's own model gateway hosts) to every sandbox on a normal
// task step, which is only safe if nothing that needs those hosts runs INSIDE one: the coding agent, learning and answers run on the worker or the broker side, through the gateway. Judged on the parsed import graph and on what the
// sandbox is handed, not on a text search of one file.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { freshEvalEnvironment, freshEvalSandboxRunArgs } from "../../packages/worker/src/verification/eval-bridged-exec.js";
import { planModelHostBlock } from "../../packages/worker/src/model-helper-block.js";
import { RUN_NETWORK_LABEL } from "../../packages/worker/src/run-network.js";
import { PRODUCT_ROWS } from "@agentx/contracts";

const root = resolve(import.meta.dirname, "../..");
const rel = (file: string): string => file.slice(root.length + 1);
const worker = "packages/worker/src";

/** What runs the coding agent, learning, answers, the setup agent, the wiki agent and the reviewers' sessions on the worker. */
const AGENT_SIDE = [
  `${worker}/agent-step.ts`, `${worker}/agent-run/run-agent-step.ts`, `${worker}/agent-run/connector-bridge.ts`, `${worker}/agent-run/grounding.ts`, `${worker}/pi-session.ts`, `${worker}/model-access.ts`,
  `${worker}/design-review-sessions.ts`, `${worker}/setup-agent.ts`, `${worker}/setup-agent-run.ts`, `${worker}/wiki-agent.ts`, `${worker}/e2e-model-proxy.ts`, `${worker}/main.ts`,
];
/** What builds and runs the product sandbox (the eval's fresh check sandbox) and its model access. */
const SANDBOX_SIDE = [`${worker}/verification/eval-bridged-exec.ts`, `${worker}/verification/eval-gateway-access.ts`, `${worker}/product-gateway-egress.ts`, `${worker}/model-sandbox-env.ts`, `${worker}/model-bridge.ts`, `${worker}/model-helper-bridge-backend.ts`];

/** The relative modules a file imports directly (static `from`, `export ... from` and dynamic `import()`), comments left out, as repo paths. */
function directImports(file: string): string[] {
  const text = readFileSync(resolve(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
  const found = [...text.matchAll(/(?:from|import\()\s*["'](\.{1,2}\/[^"']+)["']/gu)].map((match) => match[1] as string);
  return found.map((specifier) => rel(resolve(root, file, "..", specifier.replace(/\.js$/u, ".ts"))));
}
const code = (file: string): string => readFileSync(resolve(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
/** What starts a sandbox (docker run arguments, a run network, a dev container, a check sandbox). */
const SANDBOX_STARTERS = [`${worker}/docker-cli.ts`, `${worker}/run-network.ts`, `${worker}/check-sandbox.ts`, `${worker}/devcontainer.ts`, `${worker}/verification/eval-bridged-exec.ts`];

describe("the product sandbox's code never reaches the coding agent", () => {
  it("every module the guard names exists (a rename cannot turn it into a vacuous pass)", () => {
    for (const file of [...AGENT_SIDE, ...SANDBOX_SIDE, ...SANDBOX_STARTERS]) expect(existsSync(resolve(root, file)), file).toBe(true);
  });
  it.each(SANDBOX_SIDE)("%s: it imports no agent, session, setup-agent or model-proxy module and no agent package (comments aside)", (entry) => {
    const imports = directImports(entry);
    for (const agent of AGENT_SIDE) expect(imports, `${entry} imports ${agent}`).not.toContain(agent);
    expect(code(entry), entry).not.toMatch(/@earendil-works\/pi-coding-agent|@anthropic-ai\/claude-(?:code|agent)|lazyModelProxy|modelAccessSource/u);
  });
  it("nothing that starts a sandbox imports an agent module, and no agent module imports the product sandbox, its egress or its eval access (the agent PROCESS runs on the worker host through its own model proxy; only its shell and file tools reach a container, through docker exec)", () => {
    for (const starter of SANDBOX_STARTERS) for (const agent of AGENT_SIDE) expect(directImports(starter), `${starter} imports ${agent}`).not.toContain(agent);
    for (const agent of AGENT_SIDE.filter((file) => file !== `${worker}/main.ts`)) {
      const imports = directImports(agent);
      for (const sandbox of [`${worker}/verification/eval-bridged-exec.ts`, ...SANDBOX_SIDE]) expect(imports, `${agent} imports ${sandbox}`).not.toContain(sandbox);
    }
  });
  it("the one place the worker wires the agent's model access and the sandbox's egress together is main.ts, which gives the sandbox's egress only a task token SOURCE (a function) and never the agent's proxy", () => {
    const text = code(`${worker}/main.ts`);
    expect(text).not.toMatch(/createProductGatewayEgress|createEvalGatewayAccess\([^)]*lazyModelProxy/u);
    for (const sandbox of SANDBOX_SIDE.filter((file) => /product-gateway-egress|eval-gateway-access/u.test(file))) expect(code(sandbox), sandbox).not.toMatch(/\blazyModelProxy\b|\bproxyUrl\b/u);
  });
});

describe("what the product sandbox is handed", () => {
  const PLAN_COMMAND = { executable: "node", args: ["evals/run.js"], cwd: "evals" };
  it("its command is the plan's own and nothing of the agent: no agent executable, no model proxy variable, no gateway token or address, for every row", () => {
    for (const row of PRODUCT_ROWS) {
      const env = freshEvalEnvironment({ rowId: row, token: "runtoken0123456789", side: "new", runs: 1, ids: ["q"], helperIp: "172.30.7.9" });
      // Variable NAMES at the start of a line (GOOGLE_API_KEY has a PI_ in it): none of the agent's, the worker's or the gateway's.
      expect(env, row).not.toMatch(/^(?:PI_|CLAUDE|AGENTX_|ROVARA_(?:TASK|GATEWAY|MODEL|TOKEN))[A-Z_]*=/mu);
      expect(env, row).not.toMatch(/task-token|\/v1\/product|gateway/iu);
    }
    const net = { name: "rovara-svc-0123456789ab", checkSandboxIp: "172.30.7.4", labelArgs: () => ["--label", `${RUN_NETWORK_LABEL}=rovara-svc-0123456789ab`, "--label", "rovara.run-network.created=1", "--label", "rovara.run-network.expires=2", "--label", "rovara.run-network.workspace=0123456789abcdef"] };
    const block = planModelHostBlock({ hasModelRow: true, helperIp: "172.30.7.9" });
    const args = freshEvalSandboxRunArgs({ net, image: `rovara/worker@sha256:${"c".repeat(64)}`, name: "rovara-svc-0123456789ab-eval", checkout: "/s/r1/checkout", envFile: "/s/r1/env", block, command: PLAN_COMMAND }, { bridgeDir: "/s/e1/models" });
    // After the image come only the plan's command and its arguments (the earlier arguments name the walls, the network and the model hosts the helper answers for).
    const command = args.slice(args.findIndex((arg) => arg.startsWith("rovara/worker@sha256:")) + 1);
    expect(command.join(" ")).not.toMatch(/pi-coding-agent|claude|run-agent-step|agent-step|lazyModelProxy|ANTHROPIC|OPENAI|GEMINI/iu);
    expect(command.join(" ")).toContain("node");
    expect(args).toContain("node");
    expect(args).toContain("evals/run.js");
  });
});
