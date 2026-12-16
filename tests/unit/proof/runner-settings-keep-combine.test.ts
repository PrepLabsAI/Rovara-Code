// Combine review (Batch P, P1 keep reading): a compiler, bundler or test-runner settings file the change added, edited or deleted can change which OLD tests run and what they run against, so a test that passed in C and in H
// proves nothing kept. Property: for every runner settings name the build-file guard knows, in any folder and with any change status, no test is kept; files that are not runner settings keep the earlier answer.
import { describe, expect, it } from "vitest";
import { isBuildFile, isRunnerSettingsFile } from "../../../packages/worker/src/verification/fails-without-change.js";
import { changesOldTests } from "../../../packages/worker/src/verification/old-code-control.js";

const SETTINGS = ["tsconfig.json", "tsconfig.build.json", "jsconfig.json", "vitest.config.ts", "jest.config.js", "jest.config.mjs", "vite.config.mts", "playwright.config.ts", "babel.config.json", ".babelrc", ".mocharc.yml", ".swcrc", "pytest.ini", "tox.ini", "noxfile.py", "Makefile", "CMakeLists.txt", "build.sbt", "Directory.Build.props", "global.json", "nuget.config", "karma.conf.js"];
const FOLDERS = ["", "packages/app/", "a/b/c/"];
const NOT_SETTINGS = ["src/code.ts", "README.md", "tests/a.test.ts", "src/tsconfig-helper.ts", "docs/jest.config.md", "src/vitest.ts"];

describe("runner settings files withhold the keep reading", () => {
  it("every runner settings file, in any folder, added, edited or deleted, keeps no test", () => {
    for (const name of SETTINGS) for (const folder of FOLDERS) for (const added of [true, false]) {
      const path = `${folder}${name}`;
      expect(isRunnerSettingsFile(path), path).toBe(true);
      // The keep guard is never looser than the build-file guard for these names.
      expect(isBuildFile(path), path).toBe(true);
      expect(changesOldTests(path, added, { test: false, support: false }), `${path} added=${added}`).toBe(true);
    }
  });

  it("a file that only looks like one is not a runner settings file and keeps the earlier answer", () => {
    for (const path of NOT_SETTINGS) {
      expect(isRunnerSettingsFile(path), path).toBe(false);
      expect(changesOldTests(path, true, { test: false, support: false }), path).toBe(false);
    }
  });
});
