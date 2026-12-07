// Captured provider deliveries and responses (H-HARNESS, FABLE-FIX-DESIGN-1207 section 6 item 1). A test that needs a Slack, Linear or GitHub delivery, or a provider's answer, loads a REAL one
// from here instead of writing the body by hand: a hand-made body is the author's picture of the other side (a Linear body that left fields out where the real one sends null passed every test and
// dropped every real event). `tests/fixtures/captured/manifest.json` lists every fixture with where it came from and how it was redacted; scripts/capture-fixture.ts makes a new one.
// A fixture of kind `documented` (a vendor's example) is allowed in the list but never satisfies the lint: only `captured` counts.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BoundaryEntry, CapturedFixture, CapturedManifest } from "../../scripts/settings-lints-harness.js";

export type { BoundaryEntry, CapturedFixture, CapturedManifest };
export const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function capturedManifest(root: string = REPOSITORY_ROOT): CapturedManifest {
  return JSON.parse(readFileSync(join(root, "tests/fixtures/captured/manifest.json"), "utf8")) as CapturedManifest;
}

/** The manifest entry of one fixture; throws with the known ids when there is none, so a typo names its fix. */
export function capturedEntry(id: string, root: string = REPOSITORY_ROOT): CapturedFixture {
  const manifest = capturedManifest(root);
  const found = manifest.fixtures.find((fixture) => fixture.id === id);
  if (found === undefined) throw new Error(`no captured fixture "${id}" in tests/fixtures/captured/manifest.json (known: ${manifest.fixtures.map((fixture) => fixture.id).join(", ")})`);
  return found;
}

/** The files of a fixture: its path, or every file under it when the path is a folder. */
export function capturedFiles(entry: CapturedFixture, root: string = REPOSITORY_ROOT): string[] {
  const path = join(root, entry.path);
  if (!existsSync(path)) throw new Error(`captured fixture ${entry.id}: ${entry.path} does not exist`);
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { recursive: true, withFileTypes: true }).filter((item) => item.isFile()).map((item) => join(item.parentPath, item.name)).sort();
}

/** The raw text of a captured fixture (one file). */
export function capturedText(id: string, root: string = REPOSITORY_ROOT): string {
  const files = capturedFiles(capturedEntry(id, root), root);
  if (files.length !== 1) throw new Error(`captured fixture ${id} is ${files.length} files; read one with capturedFiles()`);
  return readFileSync(files[0]!, "utf8");
}

/** A captured JSON body, parsed. Never edit it in a test: a test that needs a different body adds a hand-made case NEXT TO the captured one. */
export function capturedJson(id: string, root: string = REPOSITORY_ROOT): unknown {
  return JSON.parse(capturedText(id, root));
}

/** The fixtures of one provider that are real captures. */
export function capturedOf(provider: string, root: string = REPOSITORY_ROOT): CapturedFixture[] {
  return capturedManifest(root).fixtures.filter((fixture) => fixture.provider === provider && fixture.kind === "captured");
}
