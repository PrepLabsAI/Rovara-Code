// DEEP CHECK 1227: the note "the build files alone make it pass" is said only when the SAME check read "passed on the old code" and its own run with the change's build files (BH, the guard run) passed.
import { describe, expect, it } from "vitest";
import { BUILD_FILES_ALONE_NOTE, withBuildFilesNote } from "../../packages/worker/src/verification/clean-build-proof.js";

type Items = Parameters<typeof withBuildFilesNote>[0]["items"];
type Runs = NonNullable<Parameters<typeof withBuildFilesNote>[0]["originalRuns"]>;
const item = (checkId: string, verdict: string, reason: string): Items[number] => ({ checkId, label: checkId, granularity: "check", verdict, reason }) as Items[number];
const run = (checkId: string, side: string, after: string): Runs[number] => ({ checkId, side, command: "pytest", cwd: ".", after, exitCode: after === "passed" ? 0 : 1, output: "" }) as Runs[number];
const noted = (items: Items, originalRuns: Runs | undefined, notes: string[] = ["a note"]): string[] => withBuildFilesNote({ items, ...(originalRuns === undefined ? {} : { originalRuns }) }, notes);

describe("the build-files note is tied to the check that passed", () => {
  const PASSED_ON_OLD = item("readiness:0", "does_not_prove", "passed_on_old");

  it("is said when the check read passed_on_old and its own guard run passed", () => {
    expect(noted([PASSED_ON_OLD], [run("readiness:0", "base_with_head_build", "passed")])).toEqual(["a note", BUILD_FILES_ALONE_NOTE]);
  });

  it("is not said with no guard run at all (the old code with only the tests passing is another statement)", () => {
    expect(noted([PASSED_ON_OLD], [run("readiness:0", "base_with_new_tests", "passed")])).toEqual(["a note"]);
    expect(noted([PASSED_ON_OLD], [])).toEqual(["a note"]);
    expect(noted([PASSED_ON_OLD], undefined)).toEqual(["a note"]);
  });

  it("is not said when the guard run passed for ANOTHER check, or the check's own guard run failed", () => {
    expect(noted([PASSED_ON_OLD, item("readiness:1", "proves_change", "failed_on_old")], [run("readiness:1", "base_with_head_build", "passed"), run("readiness:0", "base_with_head_build", "failed")])).toEqual(["a note"]);
  });

  it("is not said when the check that passed with the build files was not read passed_on_old, and never twice", () => {
    expect(noted([item("readiness:0", "does_not_prove", "unrecognized_failure_on_old")], [run("readiness:0", "base_with_head_build", "passed")])).toEqual(["a note"]);
    expect(noted([PASSED_ON_OLD], [run("readiness:0", "base_with_head_build", "passed")], ["a note", BUILD_FILES_ALONE_NOTE])).toEqual(["a note", BUILD_FILES_ALONE_NOTE]);
  });
});
