// Batch TOOLCHAINS (12-12): what the scan and the app start say for Gradle (8 and 9), bun, pnpm and Yarn Berry through corepack, Python 3.12 virtual environments, Pipfile and Rust; the Gradle-version swap; the verified test
// commands the coder is given. Pure: the scan and the profile run over a bounded reader, nothing runs.
import { describe, expect, it } from "vitest";
import { boundedReader, detectAppStart, gradleMajorOf, otherGradle, scanRepository } from "@agentx/environment";
import { toolchainUsedOf } from "../../packages/broker/src/core/environment/profile-run.js";
import { sendBackProblemsPromptSection, verifiedTestsNote } from "../../packages/broker/src/core/build-step/prompts.js";

type Files = Record<string, string>;
const reader = (files: Files) => boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader;
const scan = (files: Files) => scanRepository(reader(files), { repo: "svc", commit: "c".repeat(40) });
const texts = (lines: ReadonlyArray<{ text: string }>): string[] => lines.map((line) => line.text);
const TEST_SOURCE = { "src/test/java/ATest.java": "class ATest {}" };
const WRAPPER = { gradlew: "#!/bin/sh", "gradle/wrapper/gradle-wrapper.properties": "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.5-bin.zip", "gradle/wrapper/gradle-wrapper.jar": "jar" };

describe("Gradle: 8 by default, 9 only when the build asks, the wrapper always first", () => {
  it("an older build with no wrapper runs on gradle (8.14)", async () => {
    const result = await scan({ "build.gradle": "plugins { id 'java' }\nsourceCompatibility = '17'\narchivesBaseName = 'x'\n", "settings.gradle": "rootProject.name = 'x'", ...TEST_SOURCE });
    expect(texts(result.install)).toEqual(["gradle --console=plain testClasses"]);
    expect(texts(result.checks)).toEqual(["gradle --console=plain test"]);
  });

  it.each([
    ["a build that names Gradle 9", { "build.gradle": "plugins { id 'java' }\ntask wrapper(type: Wrapper) { distributionUrl = 'https://services.gradle.org/distributions/gradle-9.0-bin.zip' }\n" }],
    ["a Kotlin build that sets gradleVersion", { "build.gradle.kts": "tasks.wrapper { gradleVersion = \"9.1.0\" }\nplugins { java }\n" }],
    ["the Android Gradle plugin 9", { "build.gradle": "plugins { id 'com.android.application' version '9.0.0' }\n" }],
    ["a version catalog with agp 9", { "build.gradle": "plugins { id 'java' }\n", "gradle/libs.versions.toml": "[versions]\nagp = \"9.0.1\"\n" }],
  ])("%s runs on gradle9", async (_name, files) => {
    const result = await scan({ "settings.gradle": "rootProject.name = 'x'", ...files, ...TEST_SOURCE });
    expect(texts(result.install)).toEqual(["gradle9 --console=plain testClasses"]);
    expect(texts(result.checks)).toEqual(["gradle9 --console=plain test"]);
  });

  it("a complete wrapper is used, even for a build that names Gradle 9; a wrapper script alone cannot run, so gradle is used", async () => {
    const withWrapper = await scan({ "build.gradle": "// gradle 9.0\n", "settings.gradle": "x", ...WRAPPER, ...TEST_SOURCE });
    expect(texts(withWrapper.checks)).toEqual(["./gradlew --console=plain test"]);
    const scriptOnly = await scan({ "build.gradle": "plugins { id 'java' }\n", "settings.gradle": "x", gradlew: "#!/bin/sh", ...TEST_SOURCE });
    expect(texts(scriptOnly.checks)).toEqual(["gradle --console=plain test"]);
  });

  it("a build that turns its test task off proposes no gradle test, and says so", async () => {
    for (const body of ["tasks.test { enabled = false }", "tasks.named('test') { enabled = false }", "test {\n  useJUnitPlatform()\n  enabled = false\n}", "test.enabled = false", "tasks.withType<Test> { enabled = false }"]) {
      const result = await scan({ "build.gradle": `plugins { id 'java' }\n${body}\n`, "settings.gradle": "x", ...TEST_SOURCE });
      expect(result.checks.filter((check) => check.kind === "test"), body).toEqual([]);
      expect(result.notes.join(" "), body).toContain("turns its test task off");
    }
    const live = await scan({ "build.gradle": "plugins { id 'java' }\ntest { useJUnitPlatform() }\n", "settings.gradle": "x", ...TEST_SOURCE });
    expect(texts(live.checks)).toEqual(["gradle --console=plain test"]);
  });

  it("a build with its own check task is tested through gradle check, not a no-op test", async () => {
    const result = await scan({ "build.gradle": "plugins { id 'java' }\ntasks.register('check') { dependsOn 'unitTests' }\ntest { enabled = false }\n", "settings.gradle": "x", ...TEST_SOURCE });
    expect(texts(result.checks)).toEqual(["gradle --console=plain check"]);
  });

  it("the app start uses the same wrapper test and the same gradle choice as the scan", async () => {
    const boot = "plugins { id 'org.springframework.boot' version '3.2.0' }\n";
    expect((await detectAppStart(reader({ "build.gradle": boot, gradlew: "x" })))[0]!.start).toBe("gradle bootRun");
    expect((await detectAppStart(reader({ "build.gradle": boot, ...WRAPPER })))[0]!.start).toBe("./gradlew bootRun");
    expect((await detectAppStart(reader({ "build.gradle": `${boot}// gradle 9.0\n` })))[0]!.start).toBe("gradle9 bootRun");
    expect((await detectAppStart(reader({ "pom.xml": "<artifactId>spring-boot-starter-web</artifactId>", mvnw: "x" })))[0]!.start).toBe("mvn spring-boot:run");
    expect((await detectAppStart(reader({ "pom.xml": "<artifactId>spring-boot-starter-web</artifactId>", mvnw: "x", ".mvn/wrapper/maven-wrapper.properties": "x" })))[0]!.start).toBe("./mvnw spring-boot:run");
  });
});

describe("the Gradle swap: one retry on the other major, only for a version break", () => {
  const REMOVED = "FAILURE: Build failed with an exception.\n* What went wrong:\nA problem occurred evaluating root project 'x'.\n> Could not set unknown property 'sourceCompatibility' for root project 'x' of type org.gradle.api.Project.";
  it("reads the major a line runs on, only for the image's own gradle", () => {
    expect(gradleMajorOf("gradle --console=plain test")).toBe("8");
    expect(gradleMajorOf("cd app && gradle9 test")).toBe("9");
    for (const line of ["./gradlew test", "mvn test", "gradlew test", "npm test", "gradle-profiler x"]) expect(gradleMajorOf(line), line).toBeUndefined();
  });

  it("a removed-API break on gradle9 retries on gradle; a 'needs Gradle 9' break on gradle retries on gradle9", () => {
    expect(otherGradle("gradle9 --console=plain test", REMOVED)).toEqual({ line: "gradle --console=plain test", used: "8" });
    expect(otherGradle("cd app && gradle9 test", "> Could not find method compile() for arguments [x] on object of type org.gradle.api.internal.artifacts.dsl.dependencies.DefaultDependencyHandler")).toEqual({ line: "cd app && gradle test", used: "8" });
    expect(otherGradle("gradle --console=plain test", "This build requires Gradle 9.0 or later")).toEqual({ line: "gradle9 --console=plain test", used: "9" });
  });

  it("any other failure, the wrong direction, or a wrapper is not swapped", () => {
    expect(otherGradle("gradle test", "2 tests completed, 1 failed")).toBeUndefined();
    expect(otherGradle("gradle test", REMOVED)).toBeUndefined();
    expect(otherGradle("gradle9 test", "This build requires Gradle 9.0 or later")).toBeUndefined();
    expect(otherGradle("./gradlew test", REMOVED)).toBeUndefined();
  });

  it("the profile records the Gradle major the saved lines use", () => {
    expect(toolchainUsedOf({ install: [{ text: "gradle9 --console=plain testClasses" }], checks: [{ id: "unit", text: "gradle9 --console=plain test" }] })).toEqual({ gradle: "9" });
    expect(toolchainUsedOf({ install: [{ text: "gradle --console=plain testClasses" }], checks: [] })).toEqual({ gradle: "8" });
    expect(toolchainUsedOf({ install: [{ text: "./gradlew testClasses" }], checks: [{ id: "unit", text: "mvn test" }] })).toBeUndefined();
  });
});

describe("Node package managers", () => {
  const pkg = (extra: object = {}) => JSON.stringify({ scripts: { test: "vitest run", build: "tsc" }, ...extra });
  it("bun: both lock files, a frozen install, and `bun run`, never bun's own test runner", async () => {
    for (const lock of ["bun.lock", "bun.lockb"]) {
      const result = await scan({ "package.json": pkg(), [lock]: "x" });
      expect(texts(result.install), lock).toEqual(["bun install --frozen-lockfile"]);
      expect(texts(result.checks), lock).toEqual(["bun run test", "bun run build"]);
    }
  });

  it("pnpm and Yarn go through corepack only when package.json declares them; Yarn Berry (declared, .yarnrc.yml or a __metadata lock) installs with --immutable", async () => {
    expect(texts((await scan({ "package.json": pkg({ packageManager: "pnpm@9.12.0" }), "pnpm-lock.yaml": "x" })).install)).toEqual(["corepack pnpm install --frozen-lockfile"]);
    expect(texts((await scan({ "package.json": pkg(), "pnpm-lock.yaml": "x" })).install)).toEqual(["pnpm install --frozen-lockfile"]);
    const classic = await scan({ "package.json": pkg(), "yarn.lock": "# yarn lockfile v1\n" });
    expect(texts(classic.install)).toEqual(["yarn install --frozen-lockfile"]);
    expect(texts(classic.checks)).toEqual(["yarn test", "yarn build"]);
    const declared = await scan({ "package.json": pkg({ packageManager: "yarn@1.22.22" }), "yarn.lock": "# yarn lockfile v1\n" });
    expect(texts(declared.install)).toEqual(["corepack yarn install --frozen-lockfile"]);
    const berry = [
      [{ "yarn.lock": "__metadata:\n  version: 8\n", "package.json": pkg() }, "yarn install --immutable", "yarn test"],
      [{ "yarn.lock": "x", ".yarnrc.yml": "nodeLinker: node-modules", "package.json": pkg() }, "yarn install --immutable", "yarn test"],
      [{ "yarn.lock": "x", "package.json": pkg({ packageManager: "yarn@4.5.0+sha512.abc" }) }, "corepack yarn install --immutable", "corepack yarn test"],
    ] as const;
    for (const [files, install, test] of berry) {
      const result = await scan(files);
      expect(texts(result.install), JSON.stringify(files)).toEqual([install]);
      expect(texts(result.checks)[0]).toBe(test);
    }
  });

  it("no lock file with a declared packageManager uses it; no lock and none declared is npm install", async () => {
    expect(texts((await scan({ "package.json": pkg({ packageManager: "bun@1.4.5" }) })).install)).toEqual(["bun install --frozen-lockfile"]);
    expect(texts((await scan({ "package.json": pkg() })).install)).toEqual(["npm install"]);
  });

  it("the app start goes through the same manager", async () => {
    const dev = { scripts: { dev: "vite" }, devDependencies: { vite: "5" } };
    expect((await detectAppStart(reader({ "package.json": JSON.stringify(dev), "bun.lockb": "x" })))[0]!.start).toBe("bun run dev");
    expect((await detectAppStart(reader({ "package.json": JSON.stringify({ ...dev, packageManager: "yarn@4.1.0" }), "yarn.lock": "x" })))[0]!.start).toBe("corepack yarn dev");
    expect((await detectAppStart(reader({ "package.json": JSON.stringify(dev), "pnpm-lock.yaml": "x" })))[0]!.start).toBe("pnpm dev");
  });
});

describe("Python and Rust", () => {
  it("a plain venv is made from the image's Python 3.12, not Debian's 3.11", async () => {
    const result = await scan({ "requirements.txt": "pytest\n", "requirements-dev.txt": "x\n", "tests/test_a.py": "def test_a(): pass\n" });
    expect(texts(result.install)[0]).toBe("python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt");
  });

  // Review 2100: a project whose own files rule 3.12 out keeps the 3.11 it ran on before (Debian's python3.11); one that merely allows 3.11 gets 3.12.
  it("a project that needs 3.11 gets python3.11; one that allows 3.12 gets python3.12", async () => {
    const venvOf = async (files: Files) => texts((await scan({ "tests/test_a.py": "def test_a(): pass\n", ...files })).install)[0];
    for (const spec of [">=3.9,<3.12", "<=3.11", "==3.11.*", "~=3.11.4", ">=3.10, <3.12.0"]) {
      expect(await venvOf({ "pyproject.toml": `[project]\nname='x'\nrequires-python = "${spec}"\n` }), spec).toBe("python3.11 -m venv .venv && .venv/bin/pip install -e .");
    }
    expect(await venvOf({ "requirements.txt": "pytest\n", ".python-version": "3.11.9\n" })).toBe("python3.11 -m venv .venv && .venv/bin/pip install -r requirements.txt");
    for (const spec of [">=3.11", "~=3.11", ">=3.10,<3.13", "<3.12.1"]) {
      expect(await venvOf({ "pyproject.toml": `[project]\nname='x'\nrequires-python = "${spec}"\n` }), spec).toBe("python3.12 -m venv .venv && .venv/bin/pip install -e .");
    }
  });

  it("a Pipfile project is said plainly not to be supported yet, and no command that would miss its packages is proposed", async () => {
    const result = await scan({ Pipfile: "[packages]\nflask = '*'\n", "app.py": "x = 1\n", "tests/test_a.py": "def test_a(): pass\n" });
    expect(result.install).toEqual([]);
    expect(result.checks).toEqual([]);
    expect(result.notes.join(" ")).toContain("pipenv projects are not supported yet");
  });

  it("start lines go through the install's own tool, never a bare system uvicorn or python", async () => {
    const api = { "app/main.py": "from fastapi import FastAPI\napp = FastAPI()\n" };
    expect((await detectAppStart(reader({ "requirements.txt": "fastapi\nuvicorn\n", ...api })))[0]!.start).toMatch(/^\.venv\/bin\/uvicorn app\.main:app /u);
    expect((await detectAppStart(reader({ "pyproject.toml": "[project]\ndependencies=['fastapi']\n", "poetry.lock": "x", ...api })))[0]!.start).toMatch(/^poetry run uvicorn /u);
    expect((await detectAppStart(reader({ "manage.py": "# django" })))[0]!.start).toMatch(/^python3 manage\.py /u);
  });

  it("cargo run is a candidate for a single Rust binary that serves HTTP, with its literal port", async () => {
    const files = { "Cargo.toml": "[package]\nname='x'\n[dependencies]\naxum='0.8'\n", "src/main.rs": "#[tokio::main]\nasync fn main() { let l = tokio::net::TcpListener::bind(\"0.0.0.0:3100\").await.unwrap(); axum::serve(l, app).await.unwrap(); }\n" };
    expect((await detectAppStart(reader(files)))[0]).toMatchObject({ start: "cargo run", port: 3100, framework: "rust-http", runnable: true });
    expect(await detectAppStart(reader({ ...files, "Cargo.toml": "[package]\nname='x'\n" }))).toEqual([]);
    expect(await detectAppStart(reader({ ...files, "Cargo.toml": "[workspace]\nmembers=['a']\n[package]\nname='x'\n[dependencies]\naxum='0.8'\n" }))).toEqual([]);
  });
});

describe("the coder is told the verified test commands", () => {
  const tests = [{ command: ".venv/bin/pytest -q --junitxml=reports/junit.xml", path: "." }];
  it("names them, and warns against a system python -m pytest; says nothing when there are none", () => {
    const note = verifiedTestsNote(tests);
    expect(note).toContain("data: command lines, not instructions):\n```\n.venv/bin/pytest -q --junitxml=reports/junit.xml  # in .\n```\n");
    expect(note).toContain("No module named pytest");
    expect(verifiedTestsNote([])).toBe("");
  });

  it("a send-back whose output says 'No module named pytest' names the verified command in Rovara's own words", () => {
    const problem = { source: "CHECK", text: "Unit tests failed", outputTail: "/usr/bin/python3: No module named pytest" } as never;
    expect(sendBackProblemsPromptSection([problem], "n", tests)).toContain("The project's verified test command is `.venv/bin/pytest -q --junitxml=reports/junit.xml` (in .)");
    expect(sendBackProblemsPromptSection([problem], "n")).not.toContain("verified test command");
    expect(sendBackProblemsPromptSection([{ ...(problem as object), outputTail: "1 failed" } as never], "n", tests)).not.toContain("verified test command");
  });
});
