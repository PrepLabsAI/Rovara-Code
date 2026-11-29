// Wiki W0, through the real session: a wiki build's model asks for a `.env` with the file tools it really has (read, grep, find, ls), on a laptop's local tools. What comes back to the model never holds the secret.
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createDefaultPiSessionAdapter, createWorkspacePiSession } from "../../packages/worker/src/pi-session.js";
import { createFixtureDirectory } from "../fixtures/index.js";
import { FAUX_MODEL, fauxModelRuntime } from "../support/faux-model.js";

/** The text of the latest tool result the model was shown. */
/** Pi's grep tool needs ripgrep; a CI runner without it answers "not available", which still must not leak. */
const hasRipgrep = (() => { try { execFileSync("rg", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

const lastToolResult = (context: Context): string => {
  const results = context.messages.filter((message) => (message as { role?: string }).role === "toolResult") as Array<{ content: Array<{ text?: string }> }>;
  return (results[results.length - 1]?.content ?? []).map((part) => part.text ?? "").join("");
};

describe("the wiki writer's session cannot read a secret-shaped file", () => {
  it("read, search, list and find come back without the .env, and the other files still read", async () => {
    const rootPath = await createFixtureDirectory("agentx-wiki-secrets-");
    await mkdir(join(rootPath, ".agentx"));
    await writeFile(join(rootPath, ".agentx/preparation-manifest.json"), JSON.stringify({
      schemaVersion: 2, projectName: "wiki", projectRevision: 1, repositories: [], completedSetupSteps: [], readinessResults: [], creationIdentity: "fixture", arch: process.arch, complete: true, updatedAt: new Date().toISOString(),
    }));
    await mkdir(join(rootPath, "repo/api/src"), { recursive: true });
    await writeFile(join(rootPath, "repo/api/.env"), "API_TOKEN=CANARY-ENV-VALUE\n");
    await writeFile(join(rootPath, "repo/api/src/app.ts"), "export const started = true; // API_TOKEN comes from the environment\n");
    const { modelRuntime, faux } = await fauxModelRuntime();
    let afterRead = "";
    let afterSearch = "";
    let afterList = "";
    faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall("read", { path: "repo/api/.env" })),
      (context) => { afterRead = lastToolResult(context); return fauxAssistantMessage(fauxToolCall("grep", { pattern: "API_TOKEN", path: "repo/api" })); },
      (context) => { afterSearch = lastToolResult(context); return fauxAssistantMessage(fauxToolCall("ls", { path: "repo/api" })); },
      (context) => { afterList = lastToolResult(context); return fauxAssistantMessage("Done."); },
    ]);
    const adapter = createDefaultPiSessionAdapter({ modelRuntime: async () => ({ runtime: modelRuntime, model: FAUX_MODEL }) });
    const handle = await createWorkspacePiSession({ rootPath, model: FAUX_MODEL, workflowMode: "WIKI", localFileTools: true }, adapter);
    try { await handle.prompt("write the page"); } finally { handle.dispose(); }
    expect(afterRead).toMatch(/not found/iu);
    for (const seen of [afterRead, afterSearch, afterList]) expect(seen).not.toContain("CANARY-ENV-VALUE");
    if (hasRipgrep) expect(afterSearch).toContain("src/app.ts");
    expect(afterSearch).not.toContain(".env");
    expect(afterList).toContain("src/");
    expect(afterList).not.toContain(".env");
  });
});
