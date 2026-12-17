// Combine review (pre-existing false Proven): a new test's stored expected output (a Jest/Vitest `__snapshots__` file, an insta `.snap`, a `.golden` or `.approved.*` file) is the test's own expectation. It used to be counted as the
// change's code and left off B, so a new snapshot test under `--ci` failed on B only because its snapshot was missing there and could read failed_on_old. Now it is test support: laid over B with the tests, never a changed code file.
import { rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { isTestSupportPath } from "../../../packages/worker/src/verification/fails-without-change.js";
import { changesOldTests } from "../../../packages/worker/src/verification/old-code-control.js";
import { changedTestFiles } from "../../../packages/worker/src/verification/test-proof.js";
import { repositoryWithCandidate } from "../../support/test-proof-fixture.js";

const EXPECTED = ["src/__snapshots__/a.test.ts.snap", "__snapshots__/b.spec.js.snap", "crates/x/src/snapshots/x__render.snap", "pkg/render/out.golden", "tests/report.approved.txt", "a/b/__snapshots__/deep/c.snap"];
const NOT_EXPECTED = ["src/snap.ts", "src/snapshot.ts", "src/golden.go", "src/approved.ts", "docs/snapshots.md", "src/a.snapshot.ts"];

describe("expected outputs are test support", () => {
  it("every stored expected-output path is test support; look-alike code files are not", () => {
    for (const path of EXPECTED) expect(isTestSupportPath(path), path).toBe(true);
    for (const path of NOT_EXPECTED) expect(isTestSupportPath(path), path).toBe(false);
  });

  it("the keep guard is unchanged: an added snapshot keeps old tests, an edited or deleted one keeps none", () => {
    for (const path of EXPECTED) {
      expect(changesOldTests(path, true, { test: false, support: isTestSupportPath(path) }), path).toBe(false);
      expect(changesOldTests(path, false, { test: false, support: isTestSupportPath(path) }), path).toBe(true);
    }
  });

  it("a change adding a snapshot test lays the snapshot over B and counts only its real code as changed code", async () => {
    const repository = await repositoryWithCandidate(
      { "src/render.ts": "export const render = () => 'a';\n" },
      { "src/render.ts": "export const render = () => 'b';\n", "src/render.test.ts": "expect(render()).toMatchSnapshot();\n", "src/__snapshots__/render.test.ts.snap": "exports[`r 1`] = `\"b\"`;\n" },
    );
    try {
      const changed = await changedTestFiles(repository);
      expect(changed.paths).toEqual(["src/render.test.ts"]);
      expect(changed.support).toEqual(["src/__snapshots__/render.test.ts.snap"]);
      expect(changed.sources).toEqual(["src/render.ts"]);
      expect(changed.source).toBe(1);
      // An ADDED snapshot does not touch an old test's harness.
      expect(changed.harness).toEqual([]);
    } finally {
      await rm(repository.directory, { recursive: true, force: true });
    }
  });
});
