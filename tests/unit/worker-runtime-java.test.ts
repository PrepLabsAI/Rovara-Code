// PR-5, step 3: the JDK a command runs with. The sources are the scan's own reader (`readVersions`); the choice is pure.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommandLine } from "@agentx/contracts";
import { boundedReader, javaMajorOf, readVersions } from "@agentx/environment";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { containerBashOperations, runContainerCommand, type ContainerExec } from "../../packages/worker/src/devcontainer.js";
import { chooseJava } from "../../packages/worker/src/runtime-java.js";
import { programsOf, runtimeFor, type Catalogue } from "../../packages/worker/src/runtime-select.js";

const versionsOf = async (files: Record<string, string>) => readVersions(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader, ".");
const javaOf = async (files: Record<string, string>) => (await versionsOf(files)).filter((entry) => entry.tool === "java" || entry.tool === "gradle").map((entry) => `${entry.tool} ${entry.spec}`).sort();

describe("every place a repository names its Java is read once, by the scan's reader", () => {
  it("pins: .java-version, .sdkmanrc, .tool-versions, mise.toml, JavaLanguageVersion, jvmToolchain", async () => {
    expect(await javaOf({ ".java-version": "17\n" })).toEqual(["java 17"]);
    expect(await javaOf({ ".sdkmanrc": "# x\njava=17.0.9-tem\n" })).toEqual(["java 17.0.9-tem"]);
    expect(await javaOf({ ".tool-versions": "java temurin-11.0.21+9\nnodejs 20\n" })).toEqual(["java temurin-11.0.21+9"]);
    expect(await javaOf({ "mise.toml": '[tools]\njava = "temurin-17"\n' })).toEqual(["java temurin-17"]);
    expect(await javaOf({ "build.gradle": "java { toolchain { languageVersion = JavaLanguageVersion.of(17) } }" })).toEqual(["java 17"]);
    expect(await javaOf({ "build.gradle.kts": "kotlin { jvmToolchain(11) }" })).toEqual(["java 11"]);
  });

  it("levels: the highest maven.compiler.* or java.version, and sourceCompatibility in its forms", async () => {
    expect(await javaOf({ "pom.xml": "<properties><maven.compiler.source>1.8</maven.compiler.source><maven.compiler.target>11</maven.compiler.target></properties>" })).toEqual(["java >=11"]);
    expect(await javaOf({ "pom.xml": "<properties><java.version>17</java.version></properties>" })).toEqual(["java >=17"]);
    expect(await javaOf({ "pom.xml": "<configuration><release>21</release></configuration>" })).toEqual(["java >=21"]);
    expect(await javaOf({ "build.gradle": "sourceCompatibility = '1.8'\ntargetCompatibility = '1.8'" })).toEqual(["java >=8"]);
    expect(await javaOf({ "build.gradle": "sourceCompatibility = JavaVersion.VERSION_11" })).toEqual(["java >=11"]);
    expect(await javaOf({ "build.gradle.kts": 'kotlinOptions { jvmTarget = "17" }' })).toEqual(["java >=17"]);
  });

  it("the Gradle wrapper's version is a gradle entry", async () => {
    expect(await javaOf({ "gradle/wrapper/gradle-wrapper.properties": "distributionUrl=https\\://services.gradle.org/distributions/gradle-6.9.4-bin.zip" })).toEqual(["gradle 6.9.4"]);
    expect(await javaOf({ "pom.xml": "<modelVersion>4.0.0</modelVersion>" })).toEqual([]);
  });

  it("javaMajorOf reads every spelling", () => {
    expect(["1.8", "1_8", "1.8.0_292", "8", "11", "17.0.9-tem", "temurin-17.0.1", "openjdk64-21", ">=11", "VERSION_1_8", "oracle-graalvm-21"].map(javaMajorOf)).toEqual([8, 8, 8, 8, 11, 17, 17, 21, 11, 8, 21]);
    expect(javaMajorOf("lts")).toBeUndefined();
  });
});

const pin = (spec: string) => ({ tool: "java", spec });
const level = (major: number) => ({ tool: "java", spec: `>=${String(major)}` });
const gradle = (spec: string) => ({ tool: "gradle", spec });
const ONLY_21 = [21];
const ALL = [8, 11, 17, 21];

describe("chooseJava", () => {
  it("a folder that names no Java gives no answer", () => {
    expect(chooseJava([], ALL)).toBeUndefined();
    expect(chooseJava([{ tool: "node", spec: "20" }], ALL)).toBeUndefined();
  });

  it("a pin the machine carries is that Java; one it does not carry runs on the next one up and says so", () => {
    expect(chooseJava([pin("17")], ALL)).toEqual({ major: 17, used: "17" });
    expect(chooseJava([pin("1.8")], ALL)).toEqual({ major: 8, used: "8" });
    expect(chooseJava([pin("21")], ONLY_21)).toEqual({ major: 21, used: "21" });
    expect(chooseJava([pin("17")], ONLY_21)).toEqual({ major: 21, used: "21 instead of 17" });
    expect(chooseJava([pin("11"), pin("17")], [11, 21])).toEqual({ major: 21, used: "21 instead of 17" });
  });

  it("Java no machine here can run is a refusal in plain words, never another version", () => {
    expect(chooseJava([pin("6")], ALL)).toEqual({ refusal: "needs Java 6; Rovara offers Java 8, 11, 17 and 21", used: "needs 6" });
    expect(chooseJava([pin("1.7")], ONLY_21)).toEqual({ refusal: "needs Java 7; Rovara offers Java 21", used: "needs 7" });
    expect(chooseJava([pin("25")], ALL)).toMatchObject({ refusal: "needs Java 25; Rovara offers Java 8, 11, 17 and 21" });
    expect(chooseJava([level(25)], ONLY_21)).toMatchObject({ refusal: "needs Java 25; Rovara offers Java 21" });
  });

  it("a level the default meets keeps the default; no pin, no level, nothing to record", () => {
    expect(chooseJava([level(8)], ALL)).toEqual({ major: 21, used: "21" });
    expect(chooseJava([level(17)], ONLY_21)).toEqual({ major: 21, used: "21" });
    expect(chooseJava([gradle("8.14")], ONLY_21)).toEqual({ major: 21 });
  });

  it("the Gradle wrapper's ceiling: an old Gradle cannot start on a newer JDK", () => {
    expect(chooseJava([gradle("6.9.4"), level(8)], ALL)).toEqual({ major: 11, used: "11" });
    expect(chooseJava([gradle("7.6"), level(8)], ALL)).toEqual({ major: 17, used: "17" });
    expect(chooseJava([gradle("8.4"), level(8)], ALL)).toEqual({ major: 17, used: "17" });
    expect(chooseJava([gradle("8.5"), level(8)], ALL)).toEqual({ major: 21, used: "21" });
    expect(chooseJava([gradle("6.9"), level(8)], ONLY_21)).toEqual({ refusal: "needs Java 8 to 15 (Gradle 6.9); Rovara offers Java 21", used: "needs 8 to 15" });
    expect(chooseJava([gradle("7.0"), pin("17")], ALL)).toEqual({ refusal: "needs Java 17; Rovara offers Java 8, 11, 17 and 21", used: "needs 17" });
  });
});

describe("programsOf finds the program each simple command starts with", () => {
  it("through env words, paths and joined commands, never a word inside an argument", () => {
    expect(programsOf("cd app && ./mvnw -B test")).toEqual(["cd", "mvnw"]);
    expect(programsOf("JAVA_OPTS=-Xmx1g FOO=1 gradle --console=plain test | tee out")).toEqual(["gradle", "tee"]);
    expect(programsOf("git commit -m 'fix the java build'")).toEqual(["git"]);
    expect(programsOf("time /opt/x/bin/java -version; echo done")).toEqual(["java", "echo"]);
    expect(programsOf("bash -c 'cd x && mvn test'")).toEqual(["bash", "cd", "mvn"]);
  });
});

describe("the runtime, end to end", () => {
  let root: string;
  beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "agentx-java-"))); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const put = async (path: string, text: string): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
  const catalogue = (jdks: Record<number, string>): Catalogue => ({ nodeBin: () => undefined, jdks: () => jdks, rustupBin: () => undefined });
  const command = (cwd: string, line: string) => parseCommandLine(line, cwd, 30);
  const local: ContainerExec = (argv, options) => new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("close", (code) => resolve({ exitCode: code, stdout, stderr }));
  });

  it("a carried JDK other than the default sets JAVA_HOME and goes first on PATH; the record says which", async () => {
    await put("svc/.java-version", "17\n");
    const runtime = await runtimeFor(root, join(root, "svc"), catalogue({ 17: "/img/jdk/17", 21: "/opt/rovara/java" }));
    expect(runtime).toMatchObject({ pathPrefix: ["/img/jdk/17/bin"], env: { JAVA_HOME: "/img/jdk/17" }, used: { java: "17" } });
    const other = await runtimeFor(root, join(root, "svc"), catalogue({ 21: "/opt/rovara/java" }));
    expect(other).toMatchObject({ pathPrefix: [], env: {}, used: { java: "21 instead of 17" } });
  });

  it("the nearest folder with Java files decides, and the Node and Java of one folder are both chosen", async () => {
    await put(".java-version", "11\n");
    await put("web/.nvmrc", "24\n");
    await put("web/pom.xml", "<properties><java.version>17</java.version></properties>");
    const runtime = await runtimeFor(root, join(root, "web"), { nodeBin: (major) => (major === 24 ? "/img/node/24/bin" : undefined), jdks: () => ({ 11: "/img/jdk/11", 21: "/opt/rovara/java" }), rustupBin: () => undefined });
    expect(runtime.used).toEqual({ node: "24", java: "21" });
    expect(runtime.pathPrefix).toEqual(["/img/node/24/bin"]);
  });

  it("Java no machine carries stops exactly the Java commands, with the words, and the rest of the line's repository runs", async () => {
    await put("old/.java-version", "1.6\n");
    const options = { runtimeFor: (cwd: string) => runtimeFor(root, cwd, catalogue({ 21: "/opt/rovara/java" })) };
    const stopped = await runContainerCommand(local, root, command("old", "mvn -B test"), undefined, options);
    expect(stopped).toMatchObject({ exitCode: 1, stdout: "", stderr: "couldn't run: needs Java 6; Rovara offers Java 21\n" });
    expect((await runContainerCommand(local, root, command("old", "cd . && ./gradlew test"), undefined, options)).stderr).toContain("couldn't run: needs Java 6");
    const fine = await runContainerCommand(local, root, command("old", "echo java build"), undefined, options);
    expect(fine).toMatchObject({ exitCode: 0, stdout: "java build\n" });
  });

  it("the agent's shell is stopped the same way", async () => {
    await put("old/.java-version", "1.6\n");
    let said = "";
    const result = await containerBashOperations(local, { runtimeFor: (cwd) => runtimeFor(root, cwd, catalogue({ 21: "/opt/rovara/java" })) }).exec("cd . && mvn test", join(root, "old"), { onData: (data) => { said += data.toString(); }, env: {} });
    expect(result.exitCode).toBe(1);
    expect(said).toBe("couldn't run: needs Java 6; Rovara offers Java 21\n");
  });

  it("a Java file reached through a linked folder is not read", async () => {
    const other = await realpath(await mkdtemp(join(tmpdir(), "agentx-java-other-")));
    try {
      await mkdir(join(other, "wrapper"), { recursive: true });
      await writeFile(join(other, "wrapper", "gradle-wrapper.properties"), "distributionUrl=gradle-6.0-bin.zip");
      await symlink(other, join(root, "gradle"));
      expect((await runtimeFor(root, root, catalogue({ 21: "/opt/rovara/java" }))).used).toEqual({});
    } finally { await rm(other, { recursive: true, force: true }); }
  });
});
