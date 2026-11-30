// The two typed tools of the Get ready session (SESSION-1), registered like `choose_branch`: they replace the final JSON answer and the "NEEDS CODE CHANGE" text marker. They run in the worker process (no network,
// no model call): they only NOTE what the agent says, refuse values that look like secrets, and the runner reads the notes back.
//   report_repo  the repository's final install lines and checks, and how it went;
//   ask          something only a person can give (a token, a secret, an address, a version, a choice): the NAME or host only, never a value.
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { redactText } from "@agentx/contracts";

export const REPORT_OUTCOMES = ["ok", "limits", "needs_you", "failed"] as const;
export const ASK_KINDS = ["token", "secret", "address", "version", "choice"] as const;
/** How many asks one repository may note (the run's own limit on address asks is the governor's). */
export const ASKS_PER_REPO_MAX = 5;

export interface ReportedRepo {
  install: string[];
  checks: Array<{ id: string; label: string; text: string; kind?: string | undefined }>;
  outcome: (typeof REPORT_OUTCOMES)[number];
  limit?: string | undefined;
}
export interface NotedAsk { kind: (typeof ASK_KINDS)[number]; name?: string | undefined; host?: string | undefined; why?: string | undefined; /** A package-token ask made by the run's own check, never by the agent. */ scopes?: string[] | undefined; detail?: "missing" | "refused" | "unused" | undefined }

export interface EnvironmentTools {
  tools: ToolDefinition[];
  /** The last valid report of this repository, if the agent made one. */
  report(): ReportedRepo | undefined;
  asks(): readonly NotedAsk[];
  /** Forget the notes (the next repository starts clean). */
  reset(): void;
}

const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
const PLAIN = /^[^\p{Cc}\p{Cf}]*$/u;
const plain = (text: string, max: number): boolean => text.length > 0 && text.length <= max && PLAIN.test(text) && redactText(text) === text;
export const REPORT_REFUSED_TEXT = "Not noted. Each line must be one plain command (at most 1,024 characters, no secret), at most 64 install lines and 32 checks.";
export const ASK_REFUSED_TEXT = "Not noted. Name the thing you need (an environment variable or a registry host name), never its value.";

export function createEnvironmentTools(): EnvironmentTools {
  let reported: ReportedRepo | undefined;
  let asked: NotedAsk[] = [];
  const reportTool = defineTool({
    name: "report_repo",
    label: "Report the repository's setup",
    description: "Say how this repository is installed and checked, once you know: the install lines that worked, in order, and the checks (one line each) that a task should run. Call it once when you are done, or when you cannot go on. outcome: ok (the lines work), limits (they work but something is left out), needs_you (a person must give you something: call ask first), failed (you could not make it work).",
    parameters: Type.Object({
      install: Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 64, description: "Install lines in the order they run, as you ran them." }),
      checks: Type.Array(Type.Object({
        id: Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}$" }), label: Type.String({ minLength: 1, maxLength: 80 }), text: Type.String({ minLength: 1, maxLength: 1024 }),
        kind: Type.Optional(Type.Union(["test", "lint", "typecheck", "security", "migration", "build", "smoke", "other"].map((value) => Type.Literal(value)))),
      }), { maxItems: 32 }),
      outcome: Type.Union(REPORT_OUTCOMES.map((value) => Type.Literal(value))),
      limit: Type.Optional(Type.String({ maxLength: 200, description: "What is left out, in a few words." })),
    }),
    execute: async (_toolCallId, parameters) => {
      const lines = [...parameters.install, ...parameters.checks.map((check) => check.text)];
      const ids = new Set(parameters.checks.map((check) => check.id));
      if (!lines.every((line) => plain(line, 1024)) || !parameters.checks.every((check) => plain(check.label, 80)) || ids.size !== parameters.checks.length) return reply(REPORT_REFUSED_TEXT);
      reported = { install: parameters.install, checks: parameters.checks.map((check) => ({ ...check })), outcome: parameters.outcome, ...(parameters.limit === undefined ? {} : { limit: parameters.limit }) };
      return reply("Noted.");
    },
  });
  const askTool = defineTool({
    name: "ask",
    label: "Ask a person",
    description: "Say what only a person can give you: a token or secret (by its NAME, for example NPM_TOKEN), an address the install must reach (a host name), a tool version, or a choice. You never receive the value. Then report the repository with outcome needs_you.",
    parameters: Type.Object({
      kind: Type.Union(ASK_KINDS.map((value) => Type.Literal(value))),
      name: Type.Optional(Type.String({ maxLength: 100 })), host: Type.Optional(Type.String({ maxLength: 253 })), why: Type.Optional(Type.String({ maxLength: 300 })),
    }),
    execute: async (_toolCallId, parameters) => {
      const nameOk = parameters.name === undefined || (/^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/u.test(parameters.name) && redactText(parameters.name) === parameters.name);
      const hostOk = parameters.host === undefined || /^[a-z0-9.-]{1,253}$/iu.test(parameters.host);
      if (!nameOk || !hostOk || (parameters.why !== undefined && !plain(parameters.why, 300)) || asked.length >= ASKS_PER_REPO_MAX) return reply(ASK_REFUSED_TEXT);
      asked.push({ kind: parameters.kind, ...(parameters.name === undefined ? {} : { name: parameters.name }), ...(parameters.host === undefined ? {} : { host: parameters.host.toLowerCase() }), ...(parameters.why === undefined ? {} : { why: parameters.why }) });
      return reply("Noted. A person will be asked; you will not receive the value.");
    },
  });
  return { tools: [reportTool, askTool], report: () => reported, asks: () => asked, reset: () => { reported = undefined; asked = []; } };
}
