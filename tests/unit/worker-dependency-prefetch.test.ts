// PH: the reason a prefetch failed keeps the tool's own error, not the usage text a failing Composer prints after it.
import { describe, expect, it } from "vitest";
import { prefetchTail } from "../../packages/worker/src/dependency-prefetch.js";

const ROOT = "/mnt/workspace/.agentx-runtime/prefetch-abc/ws";
const COMPOSER_FAILURE = [
  "    0 [--->--------------------------]",
  "  - Installing phpunit/phpunit (11.5.58): Cloning 1234abcd from cache",
  "error: unable to write file ./objects/pack/tmp_pack_x: No space left on device",
  "fatal: cannot repack to clean up",
  "",
  "install [--prefer-source] [--prefer-dist] [--prefer-install PREFER-INSTALL] [--dry-run] [--download-only] [--dev] [--no-suggest] [--no-dev]",
  "        [--no-autoloader] [--no-progress] [--no-install] [--audit] [--audit-format AUDIT-FORMAT] [-v|vv|vvv|--verbose] [--ignore-platform-req IGNORE-PLATFORM-REQ]",
  "        [--ignore-platform-reqs] [--] [<packages>...]",
].join("\n");

describe("prefetchTail", () => {
  it("keeps git's fatal and error lines and the line before each, not Composer's usage block", () => {
    const words = prefetchTail(COMPOSER_FAILURE, ROOT);
    expect(words).toContain("error: unable to write file ./objects/pack/tmp_pack_x: No space left on device");
    expect(words).toContain("fatal: cannot repack to clean up");
    expect(words).toContain("Cloning 1234abcd from cache");
    expect(words).not.toContain("[--ignore-platform-reqs]");
    expect(words.length).toBeLessThanOrEqual(240);
  });

  it("keeps the last error when a long output has many", () => {
    const text = `${Array.from({ length: 30 }, (_value, index) => `error: older failure number ${String(index)} with some words to fill the line`).join("\n")}\nlast step\nfatal: the real last one`;
    const words = prefetchTail(text, ROOT);
    expect(words.endsWith("last step fatal: the real last one")).toBe(true);
    expect(words.length).toBeLessThanOrEqual(240);
  });

  it("falls back to the last three lines when no line is an error, as before", () => {
    expect(prefetchTail("one\ntwo\nthree\nfour\nfive", ROOT)).toBe("three four five");
  });

  it("masks the workspace path and redacts a credential before the cut", () => {
    const words = prefetchTail(`cloning https://deploy:s3cretPassw0rd@repo.example.test/a.git into ${ROOT}/vendor\nfatal: could not read from remote ${ROOT}/x`, ROOT);
    expect(words).not.toContain("s3cretPassw0rd");
    expect(words).not.toContain(ROOT);
    expect(words).toContain("<workspace>/x");
  });
});
