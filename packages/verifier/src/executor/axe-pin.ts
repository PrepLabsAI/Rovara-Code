// BV (executor image): the measure checks load the pinned axe-core into an isolated world of the page (`browser-evidence-chromium.ts`, `page-measure.ts`). An image built without it would read every accessibility measure
// "couldn't check" while still carrying the measure label, so the image's smoke check (`smoke.ts`, run by CI and by the release before anything is pushed) refuses an image whose axe-core is missing or is not the version the
// verifier package pins.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

/** Why the installed axe-core is not the one the verifier pins (missing, unreadable, another version, or no source file), or undefined when it is. Never throws. */
export async function axeCorePinProblem(): Promise<string | undefined> {
  try {
    const require = createRequire(import.meta.url);
    // The verifier's own package file: two folders up from this module, in `src/executor` and in `dist/executor` alike.
    const own = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { name?: unknown; dependencies?: Record<string, string> };
    if (own.name !== "@agentx/verifier") return "the verifier package file could not be found";
    const pinned = own.dependencies?.["axe-core"];
    if (pinned === undefined || !/^\d+\.\d+\.\d+$/u.test(pinned)) return "the verifier package pins no exact axe-core version";
    const installed = JSON.parse(await readFile(require.resolve("axe-core/package.json"), "utf8")) as { version?: unknown };
    if (installed.version !== pinned) return `axe-core ${String(installed.version)} is installed, the verifier pins ${pinned}`;
    const source = await readFile(require.resolve("axe-core/axe.min.js"), "utf8");
    return source.length > 0 ? undefined : "axe-core's source file is empty";
  } catch (error) {
    return `axe-core could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}
