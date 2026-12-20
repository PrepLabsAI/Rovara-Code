// BV (executor image): the measure checks load the pinned axe-core into an isolated world of the page (`browser-evidence-chromium.ts`, `page-measure.ts`). An image built without it would read every accessibility measure
// "couldn't check" while still carrying the measure label, so the image's smoke check (`smoke.ts`, run by CI and by the release before anything is pushed) refuses an image whose axe-core is missing or is not the version the
// verifier package pins.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

/** The three files the check reads, by role. Injected in a test; the image's own files otherwise. */
export interface AxePinFiles { verifierPackage(): Promise<string>; axePackage(): Promise<string>; axeSource(): Promise<string> }

const require = createRequire(import.meta.url);
const imageFiles: AxePinFiles = {
  // The verifier's own package file: two folders up from this module, in `src/executor` and in `dist/executor` alike.
  verifierPackage: () => readFile(new URL("../../package.json", import.meta.url), "utf8"),
  axePackage: () => readFile(require.resolve("axe-core/package.json"), "utf8"),
  axeSource: () => readFile(require.resolve("axe-core/axe.min.js"), "utf8"),
};

/** Why the installed axe-core is not the one the verifier pins (missing, unreadable, another version, or no source), or undefined when it is. Never throws. */
export async function axeCorePinProblem(files: AxePinFiles = imageFiles): Promise<string | undefined> {
  try {
    const own = JSON.parse(await files.verifierPackage()) as { name?: unknown; dependencies?: Record<string, string> };
    if (own.name !== "@agentx/verifier") return "the verifier package file could not be found";
    const pinned = own.dependencies?.["axe-core"];
    if (pinned === undefined || !/^\d+\.\d+\.\d+$/u.test(pinned)) return "the verifier package pins no exact axe-core version";
    const installed = JSON.parse(await files.axePackage()) as { version?: unknown };
    if (installed.version !== pinned) return `axe-core ${String(installed.version)} is installed, the verifier pins ${pinned}`;
    return (await files.axeSource()).length > 0 ? undefined : "axe-core's source file is empty";
  } catch (error) {
    return `axe-core could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}
