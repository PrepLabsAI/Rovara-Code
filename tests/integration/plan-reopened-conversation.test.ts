// A task's Understand and Plan steps share one conversation (the task's conversationId), so the planning step reopens a session whose history holds Understand's `submit_understanding` call. The planning step has no
// answer tool, so a model that repeats that call gets "Tool submit_understanding not found" and loses a turn. These tests run the worker's real Pi session on the scripted faux model, offline, and hold two things:
// the planning prompt of a reopened conversation says those tools are gone, and a `find` call without its `pattern` is refused by Pi's own schema (the prompts never describe `find`'s arguments; the refusal is the model's to fix).
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { INTENT_BLOCK_INFO_STRING, PLAN_DOCUMENT_INFO_STRING, type IntentAssessment, type WorkerInvocation } from "../../packages/contracts/src/index.js";
import type { WorkerEvent } from "../../packages/worker/src/events.js";
import { ANSWER_TOOL_ABSENT_NOTE } from "../../packages/worker/src/structured-answer.js";
import { createDefaultPiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { runTaskInvocation } from "../../packages/worker/src/run-task.js";
import { FAUX_MODEL, fauxModelRuntime } from "../support/faux-model.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function preparedRoot(): Promise<string> {
  const rootPath = await mkdtemp(join(tmpdir(), "plan-reopened-"));
  roots.push(rootPath);
  await mkdir(join(rootPath, ".agentx"));
  await writeFile(join(rootPath, ".agentx/preparation-manifest.json"), JSON.stringify({ schemaVersion: 2, projectName: "x", projectRevision: 1, repositories: [], completedSetupSteps: [],
    readinessResults: [], creationIdentity: "fixture", arch: process.arch, complete: true, updatedAt: new Date().toISOString() }));
  return rootPath;
}

const textOf = (message: unknown): string => {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => (part as { text?: unknown }).text).filter((text): text is string => typeof text === "string").join("") : "";
};
type Seen = { toolNames: string[]; messages: Array<{ role: string; text: string }> };
const seenBy = (context: TranscriptContext): Seen => ({
  toolNames: getCurrentTools(context.messages).map((tool) => tool.name),
  messages: context.messages.filter((message) => (message as { role: string }).role !== "system").map((message) => ({ role: (message as { role: string }).role, text: textOf(message) })),
});
const step = (seen: Seen[], message: () => ReturnType<typeof fauxAssistantMessage>): FauxResponseStep => (context: TranscriptContext) => { seen.push(seenBy(context)); return message(); };
const toolUse = (name: string, args: unknown) => fauxAssistantMessage([fauxToolCall(name, args as never, { id: `call-${randomUUID()}` })], { stopReason: "toolUse" });

const READY: IntentAssessment = { kind: "ready", path: "FULL", restatement: "Append one line to README.md.", assumptions: [] };
const PLAN_TEXT = `Here is the plan.\n\n\`\`\`${PLAN_DOCUMENT_INFO_STRING}\n{}\n\`\`\`\n`;

function invocation(conversationId: string, workflowMode: "UNDERSTAND" | "PLAN", prompt: string): Extract<WorkerInvocation, { kind: "task" }> {
  return {
    protocolVersion: 1, kind: "task", operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
    payload: { conversationId, prompt, workflowMode },
  };
}

async function run(rootPath: string, responses: FauxResponseStep[], task: Extract<WorkerInvocation, { kind: "task" }>): Promise<WorkerEvent[]> {
  const { modelRuntime, faux } = await fauxModelRuntime();
  faux.setResponses(responses);
  const adapter = createDefaultPiSessionAdapter({ modelRuntime: async () => ({ runtime: modelRuntime, model: FAUX_MODEL }) });
  const events: WorkerEvent[] = [];
  await runTaskInvocation(task, {
    rootPath, model: { provider: FAUX_MODEL.provider, modelId: FAUX_MODEL.modelId }, piAdapter: adapter, log: () => undefined,
    eventSink: async (batch) => { events.push(...batch); }, artifactSink: async () => undefined,
  });
  return events;
}

const userPrompt = (seen: Seen): string => seen.messages.filter((message) => message.role === "user").at(-1)?.text ?? "";

describe("a planning step that reopens the Understand conversation", () => {
  it("is told the earlier answer tools are gone, and does not see submit_understanding among its tools", async () => {
    const rootPath = await preparedRoot();
    const conversationId = randomUUID();
    const understood: Seen[] = [];
    await run(rootPath, [step(understood, () => toolUse("submit_understanding", { assessment: READY }))], invocation(conversationId, "UNDERSTAND", "Understand the request."));
    expect(understood[0]!.toolNames).toContain("submit_understanding");

    const planning: Seen[] = [];
    await run(rootPath, [
      // The model repeats what its history shows, as it did on prod.
      step(planning, () => toolUse("submit_understanding", { assessment: READY })),
      step(planning, () => fauxAssistantMessage(PLAN_TEXT)),
    ], invocation(conversationId, "PLAN", "Write the plan."));
    expect(planning[0]!.toolNames).not.toContain("submit_understanding");
    expect(userPrompt(planning[0]!)).toContain(ANSWER_TOOL_ABSENT_NOTE);
    // What went wrong without the note: Pi's refusal of the call.
    expect(planning[1]!.messages.at(-1)?.text).toContain("Tool submit_understanding not found");
    expect(INTENT_BLOCK_INFO_STRING).toBe("rovara-intent");
  });

  it("does not carry the note into a planning step that starts a conversation, or into Understand", async () => {
    const rootPath = await preparedRoot();
    const fresh: Seen[] = [];
    await run(rootPath, [step(fresh, () => fauxAssistantMessage(PLAN_TEXT))], invocation(randomUUID(), "PLAN", "Write the plan."));
    expect(userPrompt(fresh[0]!)).not.toContain(ANSWER_TOOL_ABSENT_NOTE);
    const understanding: Seen[] = [];
    await run(rootPath, [step(understanding, () => toolUse("submit_understanding", { assessment: READY }))], invocation(randomUUID(), "UNDERSTAND", "Understand the request."));
    expect(userPrompt(understanding[0]!)).not.toContain(ANSWER_TOOL_ABSENT_NOTE);
  });
});

describe("the read tools of a planning step", () => {
  it("refuse a find call that has no pattern, with Pi's own validation words", async () => {
    const rootPath = await preparedRoot();
    const seen: Seen[] = [];
    await run(rootPath, [
      step(seen, () => toolUse("find", { name: "README.md" })),
      step(seen, () => fauxAssistantMessage(PLAN_TEXT)),
    ], invocation(randomUUID(), "PLAN", "Write the plan."));
    expect(seen[0]!.toolNames).toContain("find");
    expect(seen[1]!.messages.at(-1)?.text).toContain("Validation failed for tool \"find\"");
  });
});
