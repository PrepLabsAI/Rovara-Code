// E2E-C r2 alarm 3 (HO-01, 2026-12-17): a remembered repository scan is read only at its scanner's version (`SCANNER_VERSION`, `memoOf` and `lastGoodScanOf` in broker/core/environment/scan.ts). P4 changed the Composer line to
// install from source and left the version at "1", so a scan remembered the day before kept plain `composer install`, and a PHP task stopped at setup on api.github.com.
//
// This golden ties the scanner's OUTPUT for a fixed set of repositories (every ecosystem the scanner reads, a monorepo folder, CI, versions, registries, browsers) to the version it was taken at. CI fails when:
//   - the output changed and SCANNER_VERSION did not (bump it: every scan remembered before the change is then read again);
//   - SCANNER_VERSION changed and the golden was not taken again at the new version.
// To take it again after a bump: UPDATE_SCANNER_GOLDEN=1 npx vitest run tests/unit/environment-scanner-golden-1217.test.ts. It refuses to write new output under the version already in the file.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SCANNER_VERSION, boundedReader, scanRepository } from "@agentx/environment";

type Files = Record<string, string>;
const GOLDEN = new URL("../fixtures/scanner-golden.json", import.meta.url);

const workflow = "name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci\n      - run: npm test\n      - run: npx playwright install --with-deps chromium\n";

/** One repository per ecosystem and per line the scanner writes differently. Add a fixture freely, then take the golden again (no version bump: a new fixture is no change to what the scanner writes). */
const FIXTURES: Record<string, Files> = {
  "node npm with CI and playwright": { "package.json": JSON.stringify({ scripts: { test: "jest", lint: "eslint .", typecheck: "tsc --noEmit" }, devDependencies: { "@playwright/test": "1.48.0" } }), "package-lock.json": "{}", ".nvmrc": "20\n", ".github/workflows/ci.yml": workflow, ".npmrc": "@acme:registry=https://npm.pkg.github.com\n" },
  "node pnpm monorepo": { "package.json": JSON.stringify({ scripts: { test: "vitest run", build: "tsc" } }), "pnpm-lock.yaml": "lock", "apps/web/package.json": JSON.stringify({ scripts: { test: "jest" } }), "apps/web/package-lock.json": "{}" },
  "node yarn": { "package.json": JSON.stringify({ scripts: { test: "jest" } }), "yarn.lock": "x" },
  "python uv": { "pyproject.toml": "[project]\nname='x'\nrequires-python='>=3.11'\n[tool.pytest.ini_options]\naddopts='-q'\n[tool.ruff]\n", "uv.lock": "lock", "tests/test_a.py": "def test_a(): pass\n" },
  "python requirements": { "requirements.txt": "pytest\nflask\n", "tests/test_a.py": "def test_a(): pass\n" },
  "python poetry": { "pyproject.toml": "[tool.poetry]\nname='x'\n[tool.poetry.dependencies]\npython='^3.12'\n", "poetry.lock": "lock", "tests/test_a.py": "def test_a(): pass\n" },
  "python setup.py": { "setup.py": "from setuptools import setup\nsetup(name='x', extras_require={'test': ['pytest']})\n", "tests/test_a.py": "def test_a(): pass\n" },
  "java maven": { "pom.xml": "<project><properties><java.version>21</java.version></properties></project>", "src/test/java/ATest.java": "class ATest {}" },
  "java gradle wrapper": { "build.gradle.kts": "plugins { java }\n", "settings.gradle.kts": "rootProject.name = \"x\"\n", "gradlew": "#!/bin/sh\n", "gradle/wrapper/gradle-wrapper.properties": "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.14-bin.zip\n", "src/test/java/ATest.java": "class ATest {}" },
  "go": { "go.mod": "module x\n\ngo 1.22\n", "main_test.go": "package main\n" },
  "rust": { "Cargo.toml": "[package]\nname='x'\n", "rust-toolchain.toml": "[toolchain]\nchannel = \"1.80\"\n" },
  "ruby rspec": { "Gemfile": "source 'https://rubygems.org'\ngem 'rspec'\n", ".ruby-version": "3.3.0\n" },
  "ruby minitest": { "Gemfile": "source 'https://rubygems.org'\ngem 'minitest'\n", "Rakefile": "require 'rake/testtask'\nRake::TestTask.new(:test)\n", "test/a_test.rb": "require 'minitest/autorun'\n" },
  "php composer": { "composer.json": JSON.stringify({ require: { php: ">=8.2" }, scripts: { test: "phpunit" } }), "composer.lock": "{}" },
  "dotnet": { "App.sln": "", "App.Tests/App.Tests.csproj": "<Project />", "global.json": JSON.stringify({ sdk: { version: "8.0.100" } }) },
  "make": { "Makefile": "test:\n\t./run-tests.sh\n" },
};

/** What a remembered scan carries that a task runs or shows, without the version and the digest (the digest hashes the version in). */
async function outputOf(files: Files): Promise<unknown> {
  const { reader } = boundedReader(Object.keys(files), (path) => Promise.resolve(files[path]));
  const scanned: Record<string, unknown> = { ...await scanRepository(reader, { repo: "svc", commit: "c".repeat(40) }) };
  delete scanned["scannerVersion"];
  delete scanned["digest"];
  return JSON.parse(JSON.stringify(scanned)) as unknown;
}

async function outputs(): Promise<Record<string, unknown>> {
  const all: Record<string, unknown> = {};
  for (const name of Object.keys(FIXTURES).sort()) all[name] = await outputOf(FIXTURES[name]!);
  return all;
}

interface Golden { scannerVersion: string; outputs: Record<string, unknown> }
const readGolden = (): Golden | undefined => (existsSync(GOLDEN) ? JSON.parse(readFileSync(GOLDEN, "utf8")) as Golden : undefined);

describe("the scanner's output is tied to SCANNER_VERSION", () => {
  it("is the golden output of the current version; a change of output without a version bump fails", async () => {
    const now = await outputs();
    const golden = readGolden();
    if (process.env["UPDATE_SCANNER_GOLDEN"] === "1") {
      // Never new output for a kept fixture under the version already in the file: that is exactly the change this guards. A fixture new to the file (or one taken out) is no change to what the scanner writes.
      const changed = golden === undefined || golden.scannerVersion !== SCANNER_VERSION ? [] : Object.keys(now).filter((name) => name in golden.outputs && JSON.stringify(golden.outputs[name]) !== JSON.stringify(now[name]));
      if (changed.length > 0) {
        throw new Error(`The scanner's output changed but SCANNER_VERSION is still "${SCANNER_VERSION}". Bump SCANNER_VERSION in packages/environment/src/scan/index.ts, then take the golden again.`);
      }
      writeFileSync(GOLDEN, `${JSON.stringify({ scannerVersion: SCANNER_VERSION, outputs: now }, null, 2)}\n`);
      return;
    }
    expect(golden, "tests/fixtures/scanner-golden.json is missing: take it with UPDATE_SCANNER_GOLDEN=1").toBeDefined();
    expect(golden!.scannerVersion, `SCANNER_VERSION is "${SCANNER_VERSION}" but the golden was taken at "${golden!.scannerVersion}": take it again with UPDATE_SCANNER_GOLDEN=1`).toBe(SCANNER_VERSION);
    for (const name of Object.keys(now).filter((name) => name in golden!.outputs)) {
      expect(now[name], `The scanner's output for "${name}" changed but SCANNER_VERSION is still "${SCANNER_VERSION}": remembered scans would keep the old lines. Bump SCANNER_VERSION, then take the golden again.`).toEqual(golden!.outputs[name]);
    }
    expect(Object.keys(golden!.outputs).sort(), "the golden's fixtures are not the test's (one was added or taken out): take it again with UPDATE_SCANNER_GOLDEN=1, no version bump needed").toEqual(Object.keys(now));
  });

  it("covers every ecosystem the scanner reads, and the Composer line installs from source (P4)", async () => {
    const all = await outputs() as Record<string, { ecosystems: Array<{ id: string }>; install: Array<{ text: string }> }>;
    const seen = new Set(Object.values(all).flatMap((output) => output.ecosystems.map((ecosystem) => ecosystem.id)));
    for (const id of ["node", "python", "java", "go", "rust", "ruby", "php", "dotnet"]) expect(seen, id).toContain(id);
    expect(all["php composer"]!.install.map((line) => line.text)).toEqual(["composer install --prefer-source --no-interaction"]);
  });
});
