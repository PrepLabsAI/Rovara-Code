// Pre-review additions (TE-H1 stage 2): the look tool must not start two apps on the recipe's one port at once (a model may emit several tool calls in one message and Pi runs them in parallel unless told otherwise).
import { describe, expect, it } from "vitest";
import type { BrowserEvidenceRecipe } from "@agentx/contracts";
import { createLookAtPageTool } from "../../packages/worker/src/browser-look-tool.js";
import type { LookAtPageResult } from "../../packages/worker/src/browser-evidence-run.js";

const RECIPE: BrowserEvidenceRecipe = { startCommand: "npm run start", port: 4321, routes: [{ path: "/checkout", files: ["src/checkout/**"] }] };
const jpeg = new Uint8Array(300); jpeg.set([0xff, 0xd8, 0xff]);

describe("the look_at_page tool, concurrent calls", () => {
  it("never runs two looks at the same time (they share the recipe's one port in the one sandbox)", async () => {
    let running = 0; let peak = 0;
    const look = async (): Promise<LookAtPageResult> => { running += 1; peak = Math.max(peak, running); await new Promise((resolve) => setTimeout(resolve, 20)); running -= 1; return { ok: true, jpeg, consoleErrors: 0 }; };
    const made = createLookAtPageTool({ recipe: RECIPE, base: { repositories: [], rootPath: "/work", runners: { kind: "sandbox", runProjectCommand: async () => { throw new Error("unused"); } }, sandboxName: "agentx-task-x", docker: undefined, executorImage: "img" }, signal: new AbortController().signal, budgetMs: () => 90_000, look });
    const execute = (id: string, parameters: unknown) => (made.tool.execute as unknown as (id: string, parameters: unknown) => Promise<unknown>).call(made.tool, id, parameters);
    await Promise.all([execute("a", { route: "/checkout" }), execute("b", { route: "/checkout" }), execute("c", { route: "/checkout" })]);
    expect(peak).toBe(1);
  });
});
