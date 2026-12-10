// TE-H1, the coding agent's own eyes: `look_at_page`. The agent that builds a change checks it with tests; with a recipe it can also LOOK at a page of the running app, on the code it has now, and see problems (a blank page, an error
// box, a broken layout, console errors) before it hands over. It is the same run the evidence takes (`lookAtPage`, browser-evidence-run.ts): the app starts from the owner's recipe in the task sandbox only, a Chromium in the executor image
// (sharing the sandbox's network and nothing else) takes ONE picture with the recipe's masks (and the default masks for passwords, card and code fields, emails and phones) painted over before the picture leaves the container, and the app
// is stopped again. No path leads outside the sandbox: the page is a path on the app's own origin (`isBrowserEvidenceRoute`), never a link. The model gets the picture and a count of console errors; nothing of the page's text.
// Bounded: at most `LOOK_AT_PAGE_CALLS_MAX` looks per run, one at a time (they share the recipe's one port in the one sandbox, and Pi runs the tool calls of one message in parallel), each within the capture's own run limit
// (`BROWSER_EVIDENCE_RUN_MS`) and the check budget as it stands when the look starts (looks do not draw that budget down, so the call cap is what bounds their total); a refused or failed look costs a call and says why in fixed words.
// The pictures the evidence keeps (before and after, at the end of the run) are taken separately and are not these.
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isBrowserEvidenceRoute, type BrowserEvidenceRecipe } from "@agentx/contracts";
import { lookAtPage, type AgentTreeKeeper, type LookAtPageInput, type LookAtPageResult } from "./browser-evidence-run.js";
import { RunnerKillUnconfirmedError } from "./collected-process.js";
import { isWorkspaceUnsafe } from "./verification/original-code.js";
import { currentWorkspaceSafety } from "./workspace-safety.js";

export const LOOK_AT_PAGE_TOOL = "look_at_page";
export const LOOK_AT_PAGE_CALLS_MAX = 6;

/** What the model is told when there is no picture. Fixed words: nothing the app printed is echoed back. */
export const LOOK_AT_PAGE_WORDS = {
  badRoute: "Not looked at. Give a path on the app's own origin such as /checkout: it starts with /, has no query, no fragment and no . or .. segment, and is at most 80 characters.",
  limit: `Not looked at. This run has used its ${String(LOOK_AT_PAGE_CALLS_MAX)} looks at the running app.`,
  stopped: "Not looked at. The run is being stopped.",
  unavailable: "Not looked at. The running app cannot be photographed here (no sandbox, no browser image, or the project's setup does not allow it). Go on with the tests.",
  port_in_use: (port: number) => `Not looked at. Something is already listening on port ${String(port)}; stop it and look again.`,
  app_did_not_start: "Not looked at. The app did not start with the project's start command, or did not stay up. Check that it starts, then look again.",
  time_limit: "Not looked at. The look ran out of time.",
  page_did_not_load: "Not looked at. The page did not load, so there is no picture.",
} as const;

export interface LookAtPageTool { readonly tool: ToolDefinition; /** How many looks were asked for in this run. */ looks(): number }

export function createLookAtPageTool(input: {
  recipe: BrowserEvidenceRecipe;
  /** The inputs the run holds: its repositories, workspace, runners, sandbox, docker and executor image; `route`, `budgetMs` and `signal` are added per look. */
  base: Omit<LookAtPageInput, "route" | "budgetMs" | "signal" | "recipe">;
  signal: AbortSignal;
  /** The check budget as it stands when a look starts (not drawn down by looks). */
  budgetMs: () => number;
  /** A line for the task's timeline (fixed words, no route echoed beyond the path the model gave). */
  note?: ((message: string) => void) | undefined;
  /** Puts the agent's files back after a look (the app may write to them while it runs): `keepingAgentTree`. Absent: no restore (tests with no repository on disk). */
  keepAgentTree?: AgentTreeKeeper | undefined;
  /** Test seam: default `lookAtPage`. */
  look?: ((input: LookAtPageInput) => Promise<LookAtPageResult>) | undefined;
}): LookAtPageTool {
  let looks = 0;
  // Looks run one after the other: the tail of the chain is the look before this one.
  let queue: Promise<unknown> = Promise.resolve();
  const reply = (text: string, image?: Uint8Array) => ({
    content: [{ type: "text" as const, text }, ...(image === undefined ? [] : [{ type: "image" as const, data: Buffer.from(image).toString("base64"), mimeType: "image/jpeg" }])],
    details: undefined,
  });
  const tool = defineTool({
    name: LOOK_AT_PAGE_TOOL,
    // A message that holds a look runs ALL its tool calls one after another (Pi's rule for a sequential tool): a look puts the agent's files back after the app ran, so an edit or a shell command running beside it could be undone. A message with no look runs as it always did.
    executionMode: "sequential",
    label: "Look at a page",
    description: `Look at one page of the project's running app, on the code as it is now: Rovara starts the app in the task's sandbox, takes a picture of the page and stops the app. You get the picture and the number of errors the page printed in the browser console. Use it after you change something a person sees, to check the page shows what you meant (not blank, no error box, nothing broken), and fix what you see. Sensitive fields are painted over. It starts the whole app, so use it sparingly: at most ${String(LOOK_AT_PAGE_CALLS_MAX)} looks per run. The page is a path on the app's own origin, such as /checkout.`,
    promptSnippet: "Look at a page of the running app (a picture and its console errors).",
    promptGuidelines: [`After a change a person sees on a page, use ${LOOK_AT_PAGE_TOOL} on that page once, as you use the tests, and fix what the picture shows before you finish.`],
    parameters: Type.Object({ route: Type.String({ minLength: 1, maxLength: 80, description: "A path on the app's own origin, starting with /, such as /checkout. No query or fragment." }) }),
    execute: async (_toolCallId, parameters) => {
      const route = (parameters as { route?: unknown }).route;
      if (!isBrowserEvidenceRoute(route)) return reply(LOOK_AT_PAGE_WORDS.badRoute);
      if (input.signal.aborted) return reply(LOOK_AT_PAGE_WORDS.stopped);
      if (looks >= LOOK_AT_PAGE_CALLS_MAX) return reply(LOOK_AT_PAGE_WORDS.limit);
      looks += 1;
      const number = looks;
      const turn = queue.then(() => undefined, () => undefined);
      let release: () => void = () => undefined;
      queue = new Promise<void>((resolve) => { release = resolve; });
      await turn;
      let result: LookAtPageResult;
      try {
        // A stop that arrived while this look waited for its turn is not looked at.
        if (input.signal.aborted) return reply(LOOK_AT_PAGE_WORDS.stopped);
        input.note?.(`Rovara is looking at ${route} in the running app for the coding agent (look ${String(number)} of ${String(LOOK_AT_PAGE_CALLS_MAX)}).`);
        const look = () => (input.look ?? lookAtPage)({ ...input.base, recipe: input.recipe, route, signal: input.signal, budgetMs: input.budgetMs() });
        result = input.keepAgentTree === undefined ? await look() : await input.keepAgentTree(input.base.repositories.map((repository) => repository.directory), look);
      } catch (error) {
        // The agent's files are not back (or a stopped command is not confirmed stopped): Pi would turn this throw into a tool result and the run would go on, so the task's latch records it for the run to end on.
        if (isWorkspaceUnsafe(error) && !(error instanceof RunnerKillUnconfirmedError)) currentWorkspaceSafety()?.markUnsafe({ kind: "local" }, error as Error);
        throw error;
      } finally { release(); }
      if (!result.ok) return reply(result.reason === "port_in_use" ? LOOK_AT_PAGE_WORDS.port_in_use(input.recipe.port) : LOOK_AT_PAGE_WORDS[result.reason]);
      return reply(`Picture of ${route} on your current code. The page printed ${String(result.consoleErrors)} console error${result.consoleErrors === 1 ? "" : "s"}.`, result.jpeg);
    },
  });
  return { tool, looks: () => looks };
}

/** What the run holds that a look needs; `dependencies` are the run's (tests replace the docker CLI, the executor image and the look itself). */
export type LookAtPageRun = Readonly<{
  repositories: LookAtPageInput["repositories"]; rootPath: string; runners: LookAtPageInput["runners"]; sandboxName: string | undefined;
  dependencies: Readonly<{ docker?: LookAtPageInput["docker"] | undefined; browserEvidenceExecutorImage?: string | undefined; lookAtPage?: ((input: LookAtPageInput) => Promise<LookAtPageResult>) | undefined }>;
  fallbackDocker: LookAtPageInput["docker"];
  keepAgentTree?: AgentTreeKeeper | undefined;
  signal: AbortSignal; budgetMs: () => number; note: (message: string) => void;
}>;

/** The tool for one run, or none: only a coding run (not an agent step) that was sent the recipe and `evidenceCapture` gets it. */
export function lookAtPageToolFor(payload: { workflowMode?: string | undefined; evidenceCapture?: true | undefined; browserEvidence?: BrowserEvidenceRecipe | undefined; agentStep?: unknown }, run: LookAtPageRun): LookAtPageTool | undefined {
  if (payload.workflowMode !== "IMPLEMENT" || payload.evidenceCapture !== true || payload.browserEvidence === undefined || payload.agentStep !== undefined) return undefined;
  return createLookAtPageTool({
    recipe: payload.browserEvidence, signal: run.signal, budgetMs: run.budgetMs, note: run.note, look: run.dependencies.lookAtPage, keepAgentTree: run.keepAgentTree,
    base: { repositories: run.repositories, rootPath: run.rootPath, runners: run.runners, sandboxName: run.sandboxName, docker: run.dependencies.docker ?? run.fallbackDocker, executorImage: run.dependencies.browserEvidenceExecutorImage ?? process.env["EXECUTOR_IMAGE"] },
  });
}
