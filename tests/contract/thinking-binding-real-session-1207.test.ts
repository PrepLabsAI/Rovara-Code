// BEDROCK-BUILD-400-1207: the transcript the runtime really receives. The unit test (tests/unit/model-runtime-thinking-binding-1207.test.ts) builds transcripts by hand; this one runs the REAL
// worker sessions the beta ran: a PLAN session answers with signed thinking, its conversation is reopened as an IMPLEMENT session (Build: other prompt, other tools), and the context Pi hands the
// model on Build's first call is read at the model. The rule must find the planner's thinking in it and leave it out, and keep Build's own thinking on a later call of the same session.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withoutStaleThinking } from "../../packages/model-runtime/src/thinking-binding.js";
import { createDefaultPiSessionAdapter, createWorkspacePiSession, openRegisteredWorkspacePiSession } from "../../packages/worker/src/pi-session.js";
import { FAUX_MODEL, fauxModelRuntime } from "../support/faux-model.js";

const cleanup: string[] = [];
beforeAll(async () => { const state = await mkdtemp(join(tmpdir(), "binding-state-")); cleanup.push(state); vi.stubEnv("AGENTX_WORKER_STATE_DIR", state); });
afterAll(async () => { vi.unstubAllEnvs(); await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const signed = (name: string) => ({ type: "thinking" as const, thinking: `reasoning ${name}`, thinkingSignature: `sig-${name}` });
const assistantBlocks = (context: TranscriptContext): string[][] => (context.messages as unknown as Array<{ role: string; content?: Array<{ type: string }> }>).filter((m) => m.role === "assistant").map((m) => m.content!.map((b) => b.type));

describe("Plan, then Build on the same conversation, as the workers run them", () => {
  it("Build's first call holds the planner's thinking in its context, and the rule leaves it out; Build's own thinking stays on its next call", async () => {
    const rootPath = await mkdtemp(join(tmpdir(), "binding-root-"));
    cleanup.push(rootPath);
    const { modelRuntime, faux } = await fauxModelRuntime();
    const adapter = createDefaultPiSessionAdapter({ modelRuntime: async () => ({ runtime: modelRuntime, model: FAUX_MODEL }) });
    const seen: TranscriptContext[] = [];
    const answer = (name: string) => (context: TranscriptContext) => { seen.push(context); return fauxAssistantMessage([signed(name), fauxText(`${name} done`)]); };

    faux.setResponses([answer("plan")]);
    const plan = await createWorkspacePiSession({ rootPath, model: FAUX_MODEL, workflowMode: "PLAN", localFileTools: true }, adapter);
    try { await plan.prompt("Plan it."); } finally { plan.dispose(); }

    faux.setResponses([answer("build-1"), answer("build-2")]);
    const build = await openRegisteredWorkspacePiSession({ rootPath, model: FAUX_MODEL, workflowMode: "IMPLEMENT", localFileTools: true, conversationId: plan.conversationId, sessionFile: plan.sessionFile }, adapter);
    try { await build.prompt("Build it."); await build.prompt("Build more."); } finally { build.dispose(); }

    // Build's first call: the planner's thinking is in the context Pi hands the model, bound to the planner's prompt and tools, and the rule sees that.
    expect(assistantBlocks(seen[1]!)).toEqual([["thinking", "text"]]);
    expect(assistantBlocks(withoutStaleThinking(seen[1]!))).toEqual([["text"]]);
    // Build's second call: its own first reply (same prompt, same tools) keeps its thinking; the planner's does not.
    expect(assistantBlocks(seen[2]!)).toEqual([["thinking", "text"], ["thinking", "text"]]);
    expect(assistantBlocks(withoutStaleThinking(seen[2]!))).toEqual([["text"], ["thinking", "text"]]);
  }, 60_000);
});
