// Guard: the tools Rovara itself sends to Claude on Bedrock stay inside the API's limits for strict tools (20 tools, 24 optional parameters, 16 union-typed
// parameters, over all strict tools of a request). Beta 2026-12-08 failed with 44 unions: Pi makes a strict answer tool's every optional field required and nullable,
// so submit_plan alone is 42 unions on the wire. This builds the REAL tool sets (Pi's host tools, memory tools, tool_search, every structured-answer tool, the setup and
// knowledge tools, the orchestrator's tools, the native connectors' tools), takes what Pi's Anthropic client really puts on the wire for each (its own onPayload), and holds
// that, after the gateway's rewrite (bedrock-tool-schema.ts), to the limits. A connector's own schema (a vendor's MCP server) is not ours to edit: the rewrite makes those plain.
// If this fails: a tool of yours carries more strict optional fields or unions than a request can. Write fixed string choices with `oneOfStrings`
// (packages/worker/src/string-enum-schema.ts), keep answer schemas small, or accept that the gateway takes `strict` off the biggest tool (and say so in the test).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ConnectorCatalog } from "../../packages/contracts/src/index.js";
import { STRICT_TOOL_LIMITS, bedrockSafeTools, countToolUnions, strictComplexity } from "../../packages/model-gateway/src/bedrock-tool-schema.js";
import { gatewayAnthropicCompat } from "../../packages/model-runtime/src/transport.js";
import { DATADOG_TOOLS } from "../../packages/broker/src/connectors/native/datadog.js";
import { GRAFANA_TOOLS } from "../../packages/broker/src/connectors/native/grafana.js";
import { PAGERDUTY_TOOLS } from "../../packages/broker/src/connectors/native/pagerduty.js";
import { SENTRY_TOOLS } from "../../packages/broker/src/connectors/native/sentry.js";
import { VERCEL_TOOLS } from "../../packages/broker/src/connectors/native/vercel.js";
import { createOrchestrationTools } from "../../packages/orchestrator/src/orchestration-tools.js";
import { createConnectorBridgeTools } from "../../packages/worker/src/agent-run/connector-bridge.js";
import { chooseBranchTool } from "../../packages/worker/src/agent-run/run-agent-step.js";
import { designMergeAnswerSpec, designReviewAnswerSpec } from "../../packages/worker/src/design-review-answers.js";
import { createEnvironmentTools } from "../../packages/worker/src/environment-tools.js";
import { createKnowledgePropose } from "../../packages/worker/src/knowledge-propose-tool.js";
import { planAnswerSpec } from "../../packages/worker/src/plan-answer-spec.js";
import { createDefaultPiSessionAdapter, createWorkspacePiSession, type PiWorkflowMode } from "../../packages/worker/src/pi-session.js";
import { createAnswerChannel } from "../../packages/worker/src/structured-answer.js";
import { planCritiqueAnswerSpec, reviewAnswerSpec, specWalkAnswerSpec, understandAnswerSpec } from "../../packages/worker/src/structured-answer-specs.js";
import { FAUX_MODEL, fauxModelRuntime } from "../support/faux-model.js";

/** The tools that lose `strict` on the way to Bedrock because they alone have more optional fields than the API allows (24). submit_plan (the form that asks for parts and design) has more. */
const DROPS_STRICT: string[] = ["submit_plan (PLAN): submit_plan"];

/** The only own tools that carry a union, and how many: a real discriminated union of the answer's own shapes, which no rewrite may flatten. Anything else must have none. */
const OWN_UNIONS: Readonly<Record<string, number>> = { submit_understanding: 1, submit_design_review: 1 };

interface Declared { name: string; description?: string; parameters: unknown; constrainedSampling?: unknown }

/** The `tools` of the request Pi's Anthropic client builds for these tools on a gateway route (the model runtime's own compat): strict conversion included. */
async function wireTools(tools: readonly Declared[]): Promise<Array<Record<string, unknown>>> {
  const runtime = await ModelRuntime.create({ refreshOnCreate: false });
  const entry = runtime.getModels("anthropic").find((model) => /sonnet/u.test(model.id))!;
  const model = { ...entry, baseUrl: "http://127.0.0.1:9", compat: gatewayAnthropicCompat(entry.compat) } as never;
  let payload: { tools?: Array<Record<string, unknown>> } | undefined;
  const context = { messages: [{ role: "system", content: "x", timestamp: 1, toolsAdded: tools }, { role: "user", content: "hi", timestamp: 2 }] } as never;
  await streamSimple(model, context, { apiKey: "k", onPayload: (sent: unknown) => { payload = sent as typeof payload; throw new Error("stop"); } }).result();
  return payload?.tools ?? [];
}

const cleanup: string[] = [];
beforeAll(async () => { const state = await mkdtemp(join(tmpdir(), "union-guard-state-")); cleanup.push(state); vi.stubEnv("AGENTX_WORKER_STATE_DIR", state); });
afterAll(async () => { vi.unstubAllEnvs(); await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

/** What a real Pi session declares to the model on its first call: Pi's host tools, memory, tool_search and every custom tool, exactly as the provider is sent them. */
async function declared(options: { mode?: PiWorkflowMode; extra?: Partial<Parameters<typeof createWorkspacePiSession>[0]> } = {}): Promise<Declared[]> {
  const rootPath = await mkdtemp(join(tmpdir(), "union-guard-root-"));
  cleanup.push(rootPath);
  const { modelRuntime, faux } = await fauxModelRuntime();
  let tools: Declared[] = [];
  faux.setResponses([(context: TranscriptContext) => { tools = getCurrentTools(context.messages); return fauxAssistantMessage("ok"); }]);
  const adapter = createDefaultPiSessionAdapter({ modelRuntime: async () => ({ runtime: modelRuntime, model: FAUX_MODEL }) });
  const handle = await createWorkspacePiSession({ rootPath, model: FAUX_MODEL, workflowMode: options.mode ?? "IMPLEMENT", localFileTools: true, memory: { project: "p" }, ...options.extra }, adapter);
  try { await handle.prompt("hi"); } finally { handle.dispose(); }
  return tools;
}

const connectorCatalog = (count: number): ConnectorCatalog => ({
  connector: "tracker", skipped: [],
  tools: Array.from({ length: count }, (_, index) => ({
    name: `tracker__tool_${index}`, upstreamName: `tool_${index}`, description: `Read item ${index}.`, access: "read" as const,
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: [] }, scopes: [{ alias: "main", schemaHash: "a".repeat(64) }],
  })),
});

interface RealSet { label: string; tools: Declared[] }
async function everyRealToolSet(): Promise<RealSet[]> {
  const sets: RealSet[] = [];
  for (const mode of ["IMPLEMENT", "PLAN", "REVIEW", "UNDERSTAND", "SETUP", "WIKI"] as const) sets.push({ label: `${mode} session`, tools: await declared({ mode }) });
  const answers: Array<[PiWorkflowMode, ReturnType<typeof planAnswerSpec>]> = [
    ["PLAN", planAnswerSpec("plan", { asksForParts: true, asksForDesign: true })], ["PLAN", planAnswerSpec("design")], ["PLAN", planAnswerSpec("requirements")],
    ["REVIEW", reviewAnswerSpec("CRITIC", { risk: true, notes: true })], ["REVIEW", reviewAnswerSpec("SECURITY", { risk: true, notes: true, securityTier: true })],
    ["REVIEW", specWalkAnswerSpec()], ["UNDERSTAND", understandAnswerSpec()], ["PLAN", planCritiqueAnswerSpec()],
    ["REVIEW", designReviewAnswerSpec("critic")], ["REVIEW", designMergeAnswerSpec()],
  ];
  for (const [mode, spec] of answers) sets.push({ label: `${spec.name} (${mode})`, tools: await declared({ mode, extra: { answerTools: [createAnswerChannel(spec).tool] } }) });
  const propose = createKnowledgePropose({ mode: "IMPLEMENT", emit: () => undefined });
  expect(propose).toBeDefined();
  sets.push({ label: "IMPLEMENT with knowledge_propose", tools: await declared({ extra: { proposeTool: propose!.tool } }) });
  sets.push({ label: "SETUP with report_repo and ask", tools: await declared({ mode: "SETUP", extra: { extraTools: createEnvironmentTools().tools } }) });
  // An agent step with more connector tools than DEFERRED_TOOLS_ABOVE declares tool_search; one with few declares its tools.
  const bridge = (count: number) => createConnectorBridgeTools([connectorCatalog(count)], async () => ({}), { workspaceId: "ws", conversationId: "conv", operationId: "op" });
  const branch = chooseBranchTool({ branches: [{ id: "a", description: "A" }, { id: "b", description: "B" }] }).tool;
  for (const count of [3, 30]) sets.push({ label: `agent step, ${count} connector tools`, tools: await declared({ mode: "PLAN", extra: { agentRun: { systemPrompt: "x", tools: [...bridge(count), branch] } } }) });
  const orchestration = createOrchestrationTools({} as never, { workspaceId: "ws", conversationId: "conv" }, { recovery: true });
  sets.push({ label: "orchestrator tools", tools: orchestration.map((tool: ToolDefinition) => ({ name: tool.name, parameters: tool.parameters })) });
  for (const [label, tools] of [["datadog", DATADOG_TOOLS], ["grafana", GRAFANA_TOOLS], ["pagerduty", PAGERDUTY_TOOLS], ["sentry", SENTRY_TOOLS], ["vercel", VERCEL_TOOLS]] as const) {
    sets.push({ label: `${label} native connector tools`, tools: tools.map((tool) => ({ name: tool.name, parameters: tool.inputSchema })) });
  }
  return sets;
}

describe("the tools Rovara sends to Claude on Bedrock stay inside the strict-tool limits", () => {
  let sets: RealSet[] = [];
  let wire: Array<{ label: string; tools: Array<Record<string, unknown>> }> = [];
  beforeAll(async () => {
    sets = await everyRealToolSet();
    wire = await Promise.all(sets.map(async ({ label, tools }) => ({ label, tools: await wireTools(tools) })));
  }, 120_000);

  it("builds the real tool sets (a guard over an empty set would pass anything)", () => {
    const names = new Set(sets.flatMap(({ tools }) => tools.map(({ name }) => name)));
    for (const name of ["read", "bash", "edit", "write", "grep", "memory_search", "tool_search", "submit_plan", "submit_review", "submit_understanding", "knowledge_propose", "report_repo", "ask", "choose_branch", "agentx_submit_task"]) {
      expect(names.has(name), name).toBe(true);
    }
    expect(sets.length).toBeGreaterThan(20);
    // The wire form is Pi's own: the plan answer is a strict tool there (this is where the beta's 42 unions came from; if Pi stops doing it this is a good day to rethink the rewrite).
    const plan = wire.find(({ label }) => label.startsWith("submit_plan"))!.tools.find((tool) => tool.name === "submit_plan")!;
    expect(plan.strict).toBe(true);
    expect(countToolUnions([plan])).toBeGreaterThan(STRICT_TOOL_LIMITS.unions);
  });

  it("every own tool, as written, carries only the unions recorded for it (none, but two real discriminated unions)", () => {
    const found = new Map<string, number>();
    for (const { tools } of sets) for (const { name, parameters } of tools) found.set(name, Math.max(found.get(name) ?? 0, countToolUnions([{ input_schema: parameters }])));
    const unexpected = [...found].filter(([name, count]) => count !== (OWN_UNIONS[name] ?? 0));
    expect(unexpected, "tools with a union Bedrock counts: use Type.Optional / oneOfStrings, or record a real one in OWN_UNIONS").toEqual([]);
  });

  it("every request's tools, as the gateway sends them to Bedrock, fit the strict limits and hold no more than 16 unions in all", () => {
    for (const { label, tools } of wire) {
      const done = bedrockSafeTools(tools);
      const strict = strictComplexity(done.tools);
      expect(strict.strictTools, `${label} strict tools`).toBeLessThanOrEqual(STRICT_TOOL_LIMITS.tools);
      expect(strict.optional, `${label} optional parameters`).toBeLessThanOrEqual(STRICT_TOOL_LIMITS.optional);
      expect(strict.unions, `${label} strict unions`).toBeLessThanOrEqual(STRICT_TOOL_LIMITS.unions);
      expect(countToolUnions(done.tools), `${label} unions in all tools`).toBeLessThanOrEqual(STRICT_TOOL_LIMITS.unions);
    }
  });

  it("the answer tools keep strict sampling except where the optional limit forces it off (recorded: a tool listed here lost it)", () => {
    const dropped = wire.flatMap(({ label, tools }) => bedrockSafeTools(tools).report.unstrict.map((name) => `${label}: ${name}`));
    expect(dropped).toEqual(DROPS_STRICT);
  });

  it("all the tools of every set together, as written, are still under the union limit", () => {
    const every = new Map<string, Declared>();
    for (const { tools } of sets) for (const tool of tools) every.set(tool.name, tool);
    expect(countToolUnions([...every.values()].map(({ name, parameters }) => ({ name, input_schema: parameters })))).toBeLessThanOrEqual(STRICT_TOOL_LIMITS.unions);
  });
});
