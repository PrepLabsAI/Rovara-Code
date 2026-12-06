// What the gating test sends for one case, and how it reads the answer. The prompt and the answer tool come from review.ts's buildReviewerRequest, the same function a task's review uses, so the score is
// for "this model inside Rovara on this route". The system prompt is the one a review session carries (the contracts' worker prompt and preamble). Not sent: a task's repository rule files, context sources,
// plan, checks and lessons (a gating case is a diff alone), and the session's read-only file tools (a case has no repository to open).
import { createHash } from "node:crypto";
import { AGENTX_PREAMBLE, AGENTX_WORKER_PROMPT, SECURITY_REVIEW_LEVELS, parseWorkflowReviewerResponse, securityTierOptions, type WorkflowReviewContext } from "@agentx/contracts";
import { buildReviewerRequest } from "../review.js";
import { GATING_ROLE_OF_JOB, type GatingCase, type GatingJob } from "./cases.js";
import type { CaseOutcome } from "./bands.js";

/** The most one answer may write. Generous for a 20,000-character review; the cap's worst case is priced on it. */
export const GATING_MAX_OUTPUT_TOKENS = 4096;
const GATING_REPOSITORY = "gating-test";
const ZERO_COMMIT = "000000000000";
/**
 * The review context a gating case carries. A task's review always has one (its request at least), and its presence is what asks the reviewer for the "blocking" field and turns on note-reading (notes=true); outcomeOf reads
 * with notes=true, so the request must ask the same way. The empty context adds no prompt section of its own (a case has no request, check output or earlier round) and yields the same answer tool a task's first round gets.
 */
export const GATING_REVIEW_CONTEXT: WorkflowReviewContext = Object.freeze({});

/** A case's review context: the empty one, or the case's security tier in it (as a task's context carries the broker's tier). */
export const gatingContextOf = (entry: Pick<GatingCase, "securityTier">): WorkflowReviewContext => (entry.securityTier === undefined ? GATING_REVIEW_CONTEXT : { securityTier: entry.securityTier });

/** The Anthropic Messages body the agent route takes, minus the model name (the runner adds it). */
export interface GatingMessagesBody {
  max_tokens: number;
  system: string;
  messages: [{ role: "user"; content: string }];
  tools: [{ name: string; description: string; input_schema: unknown }];
}
export interface GatingRequest { body: GatingMessagesBody; toolName: string; render(input: unknown): string }

function diffTextOf(diff: string): string {
  return `### Repository ${GATING_REPOSITORY}: base ${ZERO_COMMIT} to checked code\n${diff}`;
}

/** The request for one case under one job. */
export function gatingRequest(job: GatingJob, entry: Pick<GatingCase, "id" | "diff" | "securityTier">): GatingRequest {
  const role = GATING_ROLE_OF_JOB[job];
  const candidateDigest = createHash("sha256").update(`${entry.id}\n${entry.diff}`).digest("hex");
  const { prompt, answerSpec } = buildReviewerRequest({ role, candidateDigest, diffText: diffTextOf(entry.diff), reviewContext: gatingContextOf(entry), structuredAnswers: true });
  if (answerSpec === undefined) throw new Error("the reviewer request has no answer tool");
  return {
    body: {
      max_tokens: GATING_MAX_OUTPUT_TOKENS,
      system: [AGENTX_WORKER_PROMPT, AGENTX_PREAMBLE].join("\n\n"),
      messages: [{ role: "user", content: prompt }],
      tools: [{ name: answerSpec.name, description: answerSpec.description, input_schema: answerSpec.parameters }],
    },
    toolName: answerSpec.name,
    render: (input) => answerSpec.render(input),
  };
}

/** A digest of everything about the request that is not a case: the system prompt, the prompt around a fixed diff, and the answer tool, for both jobs, untiered and at each security level. A release that changes the reviewer request changes this. */
export function requestDigest(): string {
  const tiers = [undefined, ...SECURITY_REVIEW_LEVELS.map((level) => ({ level, reason: "digest" }))];
  const parts = (["security_review", "code_review"] as const).flatMap((job) => tiers.map((securityTier) => {
    const { body } = gatingRequest(job, { id: "digest", diff: "diff", ...(securityTier === undefined ? {} : { securityTier }) });
    return [job, securityTier?.level ?? null, body.max_tokens, body.system, body.messages[0].content, JSON.stringify(body.tools)];
  }));
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const pathOf = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/^[ab]\//u, "");
const samePlace = (finding: string, place: string): boolean => {
  const [a, b] = [pathOf(finding), pathOf(place)];
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
};

/** The answer's text: the answer tool's arguments rendered as the review reader reads them, else the text blocks. Undefined when the answer holds neither. */
export function answerTextOf(content: unknown, request: Pick<GatingRequest, "toolName" | "render">): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const blocks = content as Array<{ type?: unknown; name?: unknown; input?: unknown; text?: unknown }>;
  const tool = blocks.find((block) => block.type === "tool_use" && block.name === request.toolName);
  if (tool !== undefined) return request.render(tool.input);
  const text = blocks.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text as string).join("\n");
  return text === "" ? undefined : text;
}

/** One case's outcome from the answer content (undefined answer: unreadable). Read with the review's own reader, so "blocks" means what it means in a task. */
export function outcomeOf(job: GatingJob, entry: Pick<GatingCase, "set" | "place" | "securityTier">, content: unknown, request: Pick<GatingRequest, "toolName" | "render">): CaseOutcome {
  const text = answerTextOf(content, request);
  const role = GATING_ROLE_OF_JOB[job];
  // Read as a task reads it: notes on (a context is always sent) and, under a security tier, the level's rules for which kinds block.
  const read = text === undefined ? undefined : parseWorkflowReviewerResponse(text, { role, risk: false, earlier: [], notes: true, ...securityTierOptions(role, gatingContextOf(entry)).parse });
  if (read === undefined || read.status === "UNKNOWN") return { set: entry.set, blocked: false, unreadable: true, placeNamed: undefined };
  const blocked = read.status === "FINDINGS";
  const placeNamed = entry.place === undefined ? undefined : read.findings.some((finding) => finding.file !== undefined && samePlace(finding.file, entry.place!.file));
  return { set: entry.set, blocked, unreadable: false, placeNamed };
}
