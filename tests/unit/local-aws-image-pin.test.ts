import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, pinDigestSource, pinnedDigestOf, STARTER_IMAGES_FILE } from "../../scripts/local-aws-image.js";

// scripts/local-aws-image.ts: the one step after the build, the switch ON (the digest goes into the guard file the hosted starter list is made from).
const DIGEST = "c".repeat(64);
const LINE = "export const HOSTED_AWS_EMULATOR_DIGEST: string | undefined = undefined;";

describe("pinning the emulator image's digest", () => {
  it("the shipped file has the one line the script reads, with no digest yet", async () => {
    const source = await readFile(STARTER_IMAGES_FILE, "utf8");
    expect(source).toContain(LINE);
    expect(pinnedDigestOf(source)).toBeUndefined();
  });

  it("sets it, changes nothing else, and reads it back; a second pin replaces the first", () => {
    const source = `// a\n${LINE}\n// b\n`;
    const pinned = pinDigestSource(source, DIGEST);
    expect(pinned).toBe(`// a\nexport const HOSTED_AWS_EMULATOR_DIGEST: string | undefined = "${DIGEST}";\n// b\n`);
    expect(pinnedDigestOf(pinned)).toBe(DIGEST);
    expect(pinnedDigestOf(pinDigestSource(pinned, "d".repeat(64)))).toBe("d".repeat(64));
  });

  it("refuses a digest that is not 64 lower-case hex characters (no sha256: prefix, no tag, no upper case) and a file in another form", () => {
    for (const bad of [`sha256:${DIGEST}`, DIGEST.slice(1), DIGEST.toUpperCase(), "latest", ""]) expect(() => pinDigestSource(LINE, bad), bad).toThrow(/64 lower-case hex/u);
    expect(() => pinDigestSource("export const X = 1;", DIGEST)).toThrow(/no HOSTED_AWS_EMULATOR_DIGEST line/u);
  });

  it("the command writes the file, --check says whether one is pinned, and a bad call exits 2", async () => {
    const directory = await mkdtemp(join(tmpdir(), "local-aws-pin-"));
    const quiet = (argv: string[], file: string): number => { const log = console.log; const error = console.error; console.log = () => undefined; console.error = () => undefined; try { return main(argv, file); } finally { console.log = log; console.error = error; } };
    try {
      const file = join(directory, "owner-starter-images.ts");
      await writeFile(file, `${LINE}\n`);
      expect(quiet(["pin", "--check"], file)).toBe(1);
      expect(quiet(["pin", DIGEST], file)).toBe(0);
      expect(pinnedDigestOf(await readFile(file, "utf8"))).toBe(DIGEST);
      expect(quiet(["pin", "--check"], file)).toBe(0);
      expect(quiet(["pin", "nope"], file)).toBe(2);
      expect(quiet([], file)).toBe(2);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
