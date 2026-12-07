// C-PLANTOOL: what happens to a planner's answer, step by step. The planner delivers its plan by calling `submit_plan`; a refused plan is fixed by the model inside the same run (Pi's schema check, then the plan
// reader's words); after ANSWER_REFUSALS_MAX refusals it is told to write the fenced block, which the text reader and its one more try take as before. These tests run the worker's real Pi session on Pi's scripted
// faux model, so Pi's own argument validation, `terminate: true` and the refusal retry are the real ones. Offline.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { PLAN_DESIGN_SENTENCE, PLAN_DOCUMENT_INFO_STRING, PLAN_MISSING_DESIGN, PLAN_PARTS_SENTENCE, PLAN_PROMPT_E2E_MARKER, parsePlanDocument, planBlockFromWire, type WorkerInvocation } from "../../packages/contracts/src/index.js";
import type { WorkerEvent } from "../../packages/worker/src/events.js";
import { ANSWER_REFUSALS_MAX, ANSWER_TEXT_FALLBACK_NOTE, ANSWER_TOOL_ABSENT_NOTE, answerToolReopenedNote } from "../../packages/worker/src/structured-answer.js";
import { createDefaultPiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { runTaskInvocation } from "../../packages/worker/src/run-task.js";
import { FAUX_MODEL, fauxModelRuntime } from "../support/faux-model.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function preparedRoot(files: Record<string, string> = {}): Promise<string> {
  const rootPath = await mkdtemp(join(tmpdir(), "plan-ladder-"));
  roots.push(rootPath);
  await mkdir(join(rootPath, ".agentx"));
  await mkdir(join(rootPath, "repo/src"), { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(join(rootPath, name), content);
  const repository = { name: "repo", path: "repo", defaultBranch: "main", resolvedCommit: "a".repeat(40), resolvedAt: new Date().toISOString(), completedAt: new Date().toISOString() };
  await writeFile(join(rootPath, ".agentx/preparation-manifest.json"), JSON.stringify({ schemaVersion: 2, projectName: "x", projectRevision: 1, repositories: [repository], completedSetupSteps: [],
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

/** A plan whose check holds the shape that broke a text answer: quotes, a backslash, and a sketch with a line break. */
const SKETCH = "const label = \"it's\";\nconst path = 'C:\\\\temp';";
const PLAN = {
  title: "Retry timed-out payments",
  why: [{ text: "A payment that times out is lost.", author: "owner" }],
  claims: [
    { id: "1", text: "A payment that times out is retried once.", evidence: [{ kind: "sketch", language: "ts", code: SKETCH }] },
    { id: "1.1", text: "A test proves the retry." },
  ],
  notChanging: ["None"], risks: ["None"], decisions: [],
  checks: [{ label: "Retry is in place", cwd: "repo", kind: "file-contains", path: "src/charge.ts", text: "throw new Error(\"can't\") // C:\\temp", proves: ["1", "1.1"] }],
};
const BLOCK = planBlockFromWire(PLAN);

function invocation(prompt: string, payload: Record<string, unknown> = {}): Extract<WorkerInvocation, { kind: "task" }> {
  return {
    protocolVersion: 1, kind: "task", operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
    payload: { conversationId: randomUUID(), prompt, workflowMode: "PLAN", planFormat: "structured", ...payload },
  } as never;
}

async function run(responses: FauxResponseStep[], task: Extract<WorkerInvocation, { kind: "task" }>, structuredAnswers?: boolean, files: Record<string, string> = {}, existingRoot?: string) {
  const { modelRuntime, faux } = await fauxModelRuntime();
  faux.setResponses(responses);
  const adapter = createDefaultPiSessionAdapter({ modelRuntime: async () => ({ runtime: modelRuntime, model: FAUX_MODEL }) });
  const events: WorkerEvent[] = [];
  const artifacts: Array<{ name: string; mediaType: string; content: string }> = [];
  await runTaskInvocation(task, {
    rootPath: existingRoot ?? await preparedRoot(files), model: { provider: FAUX_MODEL.provider, modelId: FAUX_MODEL.modelId }, piAdapter: adapter, log: () => undefined,
    eventSink: async (batch) => { events.push(...batch); }, artifactSink: async (artifact) => { artifacts.push(artifact); },
    // The proposed checks are not tried here: this file is about how the plan is delivered.
    planDryRun: async () => undefined as never,
    ...(structuredAnswers === undefined ? {} : { structuredAnswers }),
  });
  return { events, faux, uploaded: artifacts.filter((artifact) => artifact.name === "plan.md").map((artifact) => artifact.content) };
}

const progress = (events: WorkerEvent[]): string[] => events.filter((event) => event.type === "progress").map((event) => (event.payload as { message?: unknown }).message).filter((message): message is string => typeof message === "string");
const userPrompt = (seen: Seen): string => seen.messages.filter((message) => message.role === "user").at(-1)?.text ?? "";
const readsAsPlan = (text: string) => parsePlanDocument(text, { kind: "plan", repositoryPaths: ["repo"] });
const PROMPT = "Planning phase only.\n\nRequest:\nretry timed-out payments";

describe("step 1: the plan is an answer tool call", () => {
  it("takes a valid plan in one model call, as the block the broker reads, quotes and line breaks whole", async () => {
    const seen: Seen[] = [];
    const { uploaded, faux, events } = await run([step(seen, () => toolUse("submit_plan", PLAN))], invocation(PROMPT));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.toolNames).toContain("submit_plan");
    expect(userPrompt(seen[0]!)).toContain("calling the submit_plan tool");
    // terminate: no extra model turn after the accepted call.
    expect(faux.getPendingResponseCount()).toBe(0);
    expect(uploaded).toEqual([BLOCK.trim()]);
    const read = readsAsPlan(uploaded[0]!);
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.plan.claims[0]!.evidence).toEqual([{ kind: "sketch", language: "ts", code: SKETCH }]);
    expect(progress(events).filter((line) => line.startsWith("The plan could not be used"))).toEqual([]);
    expect(events.some((event) => event.type === "result" && (event.payload as { status?: string }).status === "SUCCEEDED")).toBe(true);
  });

  it("does not tell a planning step that has the tool to write plain text, and offers no E2E-less step the Understand tool", async () => {
    const seen: Seen[] = [];
    await run([step(seen, () => toolUse("submit_plan", PLAN))], invocation(PROMPT));
    expect(userPrompt(seen[0]!)).not.toContain(ANSWER_TOOL_ABSENT_NOTE);
    expect(seen[0]!.toolNames).not.toContain("submit_understanding");
  });

  it("uses submit_design for a design and submit_requirements for requirements", async () => {
    for (const [phase, name] of [["DESIGN", "submit_design"], ["REQUIREMENTS", "submit_requirements"]] as const) {
      const seen: Seen[] = [];
      // Only the coding plan has `checks`: a design or requirements answer that names the member is refused by the schema.
      const withoutChecks = Object.fromEntries(Object.entries(PLAN).filter(([key]) => key !== "checks"));
      const { uploaded } = await run([step(seen, () => toolUse(name, withoutChecks))], invocation(PROMPT, { workflowPhase: phase }));
      expect(seen[0]!.toolNames).toContain(name);
      expect(seen[0]!.toolNames).not.toContain("submit_plan");
      expect(parsePlanDocument(uploaded[0]!, { kind: phase === "DESIGN" ? "design" : "requirements" }).ok).toBe(true);
    }
  });

  it("has a plan Pi's schema check refuses fixed by the model in the same run: no second planning prompt, no text retry", async () => {
    const seen: Seen[] = [];
    const { uploaded, events } = await run([
      step(seen, () => toolUse("submit_plan", { ...PLAN, claims: [{ id: "1", text: "x", children: [] }] })),
      step(seen, () => toolUse("submit_plan", PLAN)),
    ], invocation(PROMPT));
    expect(seen).toHaveLength(2);
    expect(seen[1]!.messages.at(-1)?.role).toBe("toolResult");
    expect(seen[1]!.messages.at(-1)?.text).toContain("Validation failed for tool \"submit_plan\"");
    expect(seen[1]!.messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(uploaded).toEqual([BLOCK.trim()]);
    expect(progress(events).some((line) => line.startsWith("The plan could not be used"))).toBe(false);
  });

  it("has a plan the reader refuses fixed in the same run, with the reader's words and the claim named", async () => {
    const seen: Seen[] = [];
    const { uploaded } = await run([
      step(seen, () => toolUse("submit_plan", { ...PLAN, claims: [{ id: "2.1", text: "A child with no parent" }], checks: undefined })),
      step(seen, () => toolUse("submit_plan", PLAN)),
    ], invocation(PROMPT));
    expect(seen).toHaveLength(2);
    expect(seen[1]!.messages.at(-1)?.text).toContain("claim 2.1: it is at the top level but its number says it belongs under claim 2");
    expect(seen[1]!.messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(uploaded).toEqual([BLOCK.trim()]);
  });
});

describe("step 2: the fenced block is the fallback", () => {
  it("is told to write the block after ANSWER_REFUSALS_MAX refused plans in a row, and that block is read", async () => {
    const seen: Seen[] = [];
    // Different arguments each time: three identical failing calls would also trip the task's own loop guard.
    const { uploaded, events } = await run([
      ...Array.from({ length: ANSWER_REFUSALS_MAX }, (_, index) => step(seen, () => toolUse("submit_plan", { ...PLAN, title: "", claims: [{ id: `${index + 2}.1`, text: "a child with no parent" }] }))),
      step(seen, () => fauxAssistantMessage(`Here is the plan.\n\n${BLOCK}`)),
    ], invocation(PROMPT));
    expect(seen).toHaveLength(ANSWER_REFUSALS_MAX + 1);
    expect(seen.at(-1)!.messages.some((message) => message.role === "user" && message.text.includes(ANSWER_TEXT_FALLBACK_NOTE))).toBe(true);
    expect(uploaded).toHaveLength(1);
    expect(readsAsPlan(uploaded[0]!).ok).toBe(true);
    expect(progress(events).some((line) => line.startsWith("The plan could not be used"))).toBe(false);
  });

  it("reads a block written instead of calling the tool", async () => {
    const seen: Seen[] = [];
    const { uploaded } = await run([step(seen, () => fauxAssistantMessage(`Here is the plan.\n\n${BLOCK}`))], invocation(PROMPT));
    expect(seen).toHaveLength(1);
    expect(uploaded).toHaveLength(1);
    expect(readsAsPlan(uploaded[0]!).ok).toBe(true);
  });

  it("keeps the one text retry, and then ends with the reason in the activity line, never silently", async () => {
    const seen: Seen[] = [];
    const broken = `\`\`\`${PLAN_DOCUMENT_INFO_STRING}\n{"title": "Retry", "claims": [ {"id": "1", "text": "it's \\"quoted\\" \\"}\n\`\`\`\n`;
    const { uploaded, events } = await run([step(seen, () => fauxAssistantMessage(broken)), step(seen, () => fauxAssistantMessage(broken))], invocation(PROMPT));
    expect(seen).toHaveLength(2);
    expect(userPrompt(seen[1]!)).toContain("Your answer could not be read as a Rovara plan.");
    const lines = progress(events).filter((line) => line.startsWith("The plan could not be used"));
    expect(lines.length).toBeGreaterThanOrEqual(1);
    // What was read last is uploaded for the broker to decide; it does not read, and the broker says so.
    expect(uploaded).toEqual([broken.trim()]);
    expect(readsAsPlan(uploaded[0]!).ok).toBe(false);
  });

  it("a block written as text that cites missing code is still asked once more, as before (the backstop)", async () => {
    const seen: Seen[] = [];
    const cited = { ...PLAN, claims: [{ id: "1", text: "x", evidence: [{ kind: "code", path: "repo/src/missing.ts", startLine: 1, endLine: 2 }] }], checks: undefined };
    const { events } = await run([step(seen, () => fauxAssistantMessage(planBlockFromWire(cited))), step(seen, () => fauxAssistantMessage(BLOCK))], invocation(PROMPT, {}), false);
    expect(seen).toHaveLength(2);
    expect(userPrompt(seen[1]!)).toContain("cites code that does not match the files in the workspace");
    expect(progress(events).some((line) => line.length > 0)).toBe(true);
  });
});

describe("step 3: what the plan check of the cited code does to a plan the tool delivered (m2 review)", () => {
  const LINES = Array.from({ length: 30 }, (_, index) => `const line${index + 1} = ${index + 1};`);
  const FILE = { "repo/src/charge.ts": `${LINES.join("\n")}\n` };
  const citing = (startLine: number, endLine: number) => ({
    ...PLAN, checks: undefined,
    claims: [{ id: "1", text: "The retry is in src/charge.ts.", evidence: [{ kind: "code", path: "repo/src/charge.ts", startLine, endLine, anchor: LINES[9] }] }],
  });
  const cited = (content: string) => {
    const read = readsAsPlan(content);
    if (!read.ok) throw new Error(read.errors.join("; "));
    const item = read.plan.claims[0]!.evidence![0]! as { startLine: number; endLine: number };
    return [item.startLine, item.endLine];
  };

  it("corrects a range whose anchor is elsewhere in the file, inside the one model call, with no second prompt", async () => {
    const seen: Seen[] = [];
    const { uploaded, events } = await run([step(seen, () => toolUse("submit_plan", citing(3, 5)))], invocation(PROMPT), undefined, FILE);
    expect(seen).toHaveLength(1);
    expect(uploaded).toHaveLength(1);
    expect(cited(uploaded[0]!)).toEqual([10, 12]);
    expect(progress(events).filter((line) => line.startsWith("The plan could not be used"))).toEqual([]);
  });

  const wrongAnchor = (anchor = "const nothing = 0;") => {
    const wrong = citing(3, 5);
    (wrong.claims[0]!.evidence[0] as { anchor: string }).anchor = anchor;
    return wrong;
  };

  it("refuses an anchor the file does not hold inside the same run, with the file's own line, and takes the repaired plan from the next tool call: no second planning prompt", async () => {
    const seen: Seen[] = [];
    const { uploaded, events } = await run([
      step(seen, () => toolUse("submit_plan", wrongAnchor("const line10 = 10"))),
      step(seen, () => toolUse("submit_plan", citing(10, 12))),
    ], invocation(PROMPT), undefined, FILE);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.messages.at(-1)?.role).toBe("toolResult");
    const refusal = seen[1]!.messages.at(-1)!.text;
    expect(refusal).toContain("cites code that does not match the files in the workspace");
    expect(refusal).toContain("evidence 1#1 repo/src/charge.ts: the anchor line is not in the file");
    expect(refusal).toContain("Line 10 of the file is \"const line10 = 10;\"");
    expect(seen[1]!.messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(uploaded).toHaveLength(1);
    expect(cited(uploaded[0]!)).toEqual([10, 12]);
    expect(progress(events).filter((line) => line.startsWith("The plan could not be used"))).toEqual([]);
  });

  it("refuses a file that is not in the workspace inside the same run too", async () => {
    const seen: Seen[] = [];
    const missing = citing(10, 12);
    (missing.claims[0]!.evidence[0] as { path: string }).path = "repo/src/gone.ts";
    const { uploaded } = await run([step(seen, () => toolUse("submit_plan", missing)), step(seen, () => toolUse("submit_plan", citing(10, 12)))], invocation(PROMPT), undefined, FILE);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.messages.at(-1)?.text).toContain("repo/src/gone.ts: the file does not exist in the workspace");
    expect(cited(uploaded[0]!)).toEqual([10, 12]);
  });

  it("holds a coding plan to its three parts inside the same run when the prompt asks for them", async () => {
    const seen: Seen[] = [];
    const untested = { ...PLAN, checks: undefined, claims: [{ id: "1", text: "Payments that time out are retried in src/charge.ts." }] };
    const tested = { ...untested, claims: [...untested.claims, { id: "2", text: "A test proves a timed-out payment is retried once." }] };
    const { uploaded } = await run([step(seen, () => toolUse("submit_plan", untested)), step(seen, () => toolUse("submit_plan", tested))], invocation(`${PROMPT}\n\n${PLAN_PARTS_SENTENCE}`), undefined, FILE);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.messages.at(-1)?.text).toContain("The plan must say how the change will be tested.");
    expect(seen[1]!.messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(readsAsPlan(uploaded[0]!).ok).toBe(true);
  });

  it("holds a design to its design member inside the same run when the prompt asks for it", async () => {
    const seen: Seen[] = [];
    const withoutChecks = Object.fromEntries(Object.entries(PLAN).filter(([key]) => key !== "checks"));
    const designed = { ...withoutChecks, design: { approach: "Retry in the charge call.", changes: [{ area: "src/charge.ts", change: "Retry once", why: "A timeout is brief" }], covers: [{ requirementId: "1", how: "Retries once" }] } };
    const { uploaded } = await run([step(seen, () => toolUse("submit_design", withoutChecks)), step(seen, () => toolUse("submit_design", designed))], invocation(`${PROMPT}\n\n${PLAN_DESIGN_SENTENCE}`, { workflowPhase: "DESIGN" }), undefined, FILE);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.messages.at(-1)?.text).toContain(PLAN_MISSING_DESIGN);
    expect(seen[1]!.messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(parsePlanDocument(uploaded[0]!, { kind: "design" }).ok).toBe(true);
  });

  it("keeps finishPlan's check as the backstop: after the tool gives up, a block that cites wrong code is asked for once more in text, and then uploaded as it is", async () => {
    const seen: Seen[] = [];
    const block = planBlockFromWire(wrongAnchor());
    const { uploaded, faux } = await run([
      ...Array.from({ length: ANSWER_REFUSALS_MAX }, (_, index) => step(seen, () => toolUse("submit_plan", wrongAnchor(`const nothing = ${String(index)};`)))),
      step(seen, () => fauxAssistantMessage(block)),
      step(seen, () => fauxAssistantMessage(block)),
    ], invocation(PROMPT), undefined, FILE);
    expect(seen).toHaveLength(ANSWER_REFUSALS_MAX + 2);
    expect(seen.at(-2)!.messages.some((message) => message.role === "user" && message.text.includes(ANSWER_TEXT_FALLBACK_NOTE))).toBe(true);
    expect(userPrompt(seen.at(-1)!)).toContain("cites code that does not match the files in the workspace");
    expect(faux.getPendingResponseCount()).toBe(0);
    expect(uploaded).toHaveLength(1);
  });
});

describe("a planning step that reopens the Understand conversation, and has its own answer tool", () => {
  const READY = { kind: "ready", path: "FULL", restatement: "Retry timed-out payments.", assumptions: [] };

  it("is told that only submit_plan is available now, and can still deliver the plan after repeating the earlier tool", async () => {
    const rootPath = await preparedRoot();
    const conversationId = randomUUID();
    const understood: Seen[] = [];
    await run([step(understood, () => toolUse("submit_understanding", { assessment: READY }))], invocation("Understand the request.", { conversationId, workflowMode: "UNDERSTAND", planFormat: undefined }), undefined, {}, rootPath);
    expect(understood[0]!.toolNames).toContain("submit_understanding");

    const planning: Seen[] = [];
    const { uploaded } = await run([
      // The model repeats what its history shows.
      step(planning, () => toolUse("submit_understanding", { assessment: READY })),
      step(planning, () => toolUse("submit_plan", PLAN)),
    ], invocation(PROMPT, { conversationId }), undefined, {}, rootPath);
    expect(planning[0]!.toolNames).toContain("submit_plan");
    expect(planning[0]!.toolNames).not.toContain("submit_understanding");
    expect(userPrompt(planning[0]!)).toContain(answerToolReopenedNote("submit_plan"));
    expect(userPrompt(planning[0]!)).not.toContain(ANSWER_TOOL_ABSENT_NOTE);
    expect(uploaded).toEqual([BLOCK.trim()]);
  });

  it("does not carry the note into a planning step that starts a conversation", async () => {
    const fresh: Seen[] = [];
    await run([step(fresh, () => toolUse("submit_plan", PLAN))], invocation(PROMPT));
    expect(userPrompt(fresh[0]!)).not.toContain(answerToolReopenedNote("submit_plan"));
  });
});

describe("where the planner has no answer tool", () => {
  it("offers none with the setting off, and reads the block as before", async () => {
    const seen: Seen[] = [];
    const { uploaded } = await run([step(seen, () => fauxAssistantMessage(BLOCK))], invocation(PROMPT), false);
    expect(seen[0]!.toolNames).not.toContain("submit_plan");
    expect(userPrompt(seen[0]!)).not.toContain("submit_plan");
    expect(uploaded).toEqual([BLOCK.trim()]);
  });

  it("offers none for a run that is not structured", async () => {
    const seen: Seen[] = [];
    await run([step(seen, () => fauxAssistantMessage(BLOCK))], invocation(PROMPT, { planFormat: undefined }));
    expect(seen[0]!.toolNames).not.toContain("submit_plan");
  });

  it("offers none when the prompt asks for an E2E intent, which the wire form cannot carry", async () => {
    const seen: Seen[] = [];
    await run([step(seen, () => fauxAssistantMessage(BLOCK))], invocation(`${PROMPT}\n\n${PLAN_PROMPT_E2E_MARKER}: { schemaVersion: 1 }`));
    expect(seen[0]!.toolNames).not.toContain("submit_plan");
  });
});
