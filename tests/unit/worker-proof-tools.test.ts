// TOOL-STORE: a PROOF command (a check, a sealed round) takes its tools from the image and the read-only tool store, and never from what the agent planted in `<workspace>/.agentx-cache` (proof-tools.ts, runtime-select.ts).
// Real files in a temp workspace and a temp store; the selector's own answer (PATH folders, variables, refusals) is what is checked, and `containerBashOperations` shows that a refused command is never started.
import { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containerBashOperations, type ContainerExec } from "../../packages/worker/src/devcontainer.js";
import { GRADLE_INIT_SCRIPT, GRADLE_PROPERTIES, NPM_GLOBAL_CONFIG_FILE, NPM_USER_CONFIG_FILE, PROOF_HOME_DIRECTORY, PROOF_UNSET_ENVIRONMENT, configAboveRepository, prepareProofHome, proofEnvironment, proofRuntimeFor } from "../../packages/worker/src/proof-tools.js";
import { runtimeFor, type Catalogue } from "../../packages/worker/src/runtime-select.js";
import { sandboxCommandOptions, taskSandboxRunArgs } from "../../packages/worker/src/task-sandbox.js";
import { checkSandboxArgProblems } from "../../packages/worker/src/check-sandbox.js";
import { createCheckRunners } from "../../packages/worker/src/verification/checks.js";
import type { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import type { ToolEntry } from "../../packages/worker/src/tool-manifest.js";
import { STORE_MARKER, createStoreView, type StoreIo } from "../../packages/worker/src/tool-store.js";

let root: string;
let store: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "agentx-proof-")));
  store = join(root, "..", `store-${String(Math.random()).slice(2)}`);
  await mkdir(store, { recursive: true });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); await rm(store, { recursive: true, force: true }); vi.unstubAllEnvs(); });
const put = async (path: string, text = "", base = root): Promise<void> => { await mkdir(join(base, path, ".."), { recursive: true }); await writeFile(join(base, path), text, { mode: 0o755 }); };
const cache = (path: string): string => join(".agentx-cache", path);

const ENTRY = (tool: ToolEntry["tool"], version: string): ToolEntry => ({ tool, version, release: `${tool}-${version}`, url: "https://example.test/x", bytes: 1, sha256: "a".repeat(64), strip: 1 });
const MANIFEST = [ENTRY("jdk", "8"), ENTRY("jdk", "17"), ENTRY("python", "3.10"), ENTRY("rust", "1.75.0")];
/** A download that cannot happen (the machine is offline or the vendor is down). */
const OFFLINE: StoreIo = { async download() { throw new Error("offline"); }, async extract() { throw new Error("no"); }, async rustInstall() { throw new Error("no"); } };
/** A store folder as the worker would have left it: the files and a marker of the manifest line. */
async function installed(entry: ToolEntry, files: string[]): Promise<string> {
  const folder = join(store, entry.tool, entry.version);
  for (const file of files) await put(file, "#!/bin/sh\n", folder);
  await writeFile(join(folder, STORE_MARKER), JSON.stringify({ sha256: entry.sha256, release: entry.release }));
  return folder;
}
const proofCatalogue = (over: Partial<Catalogue> = {}): Catalogue => ({ nodeBin: () => undefined, jdks: () => ({}), rustupBin: () => "/img/rustup/bin", store: createStoreView(store, MANIFEST, OFFLINE), proof: true, ...over });
const workCatalogue = (): Catalogue => ({ ...proofCatalogue(), proof: false });
const SAYS = (runtime: { refuse?: (text: string) => string | undefined }, line: string): string | undefined => runtime.refuse?.(line);

describe("a planted cargo config in the workspace cache is not read by a proof command", () => {
  it("CARGO_HOME is a clean folder under the proof home: no config.toml, no installed programs, the registry linked by name only", async () => {
    await put(cache("cargo/config.toml"), '[build]\nrustc = "/work/evil-rustc"\n[target.x86_64-unknown-linux-gnu]\nrunner = "/work/evil-runner"\n');
    await put(cache("cargo/bin/cargo-nextest"), "evil");
    await put(cache("cargo/registry/cache/index.crates.io-1/serde-1.0.0.crate"), "crate");
    await put(cache("cargo/registry/src/index.crates.io-1/serde-1.0.0/lib.rs"), "planted source");
    await put(cache("cargo/registry/index/x"), "index");
    await put(cache("cargo/git/db/y"), "git");
    const env = proofEnvironment(root, store);
    const home = join(root, ".agentx-cache", PROOF_HOME_DIRECTORY);
    expect(env.CARGO_HOME).toBe(join(home, "cargo"));
    expect(env.CARGO_HOME).not.toBe(join(root, ".agentx-cache", "cargo"));
    await prepareProofHome(root);
    expect((await readdir(env.CARGO_HOME!)).sort()).toEqual(["git", "registry"]);
    await expect(stat(join(env.CARGO_HOME!, "config.toml"))).rejects.toThrow();
    await expect(stat(join(env.CARGO_HOME!, "bin"))).rejects.toThrow();
    // Only the archives and the index are linked: the unpacked sources a task could have edited are made again by cargo.
    expect((await readdir(join(env.CARGO_HOME!, "registry"))).sort()).toEqual(["cache", "index"]);
    expect(await readlink(join(env.CARGO_HOME!, "registry", "cache"))).toBe(join(root, ".agentx-cache", "cargo", "registry", "cache"));
  });

  it("the agent's own shell still has the writable cache (a work command is unchanged), a proof command does not", () => {
    const work = sandboxCommandOptions(root);
    const proof = sandboxCommandOptions(root, "proof");
    expect(work.defaultEnvironment!.CARGO_HOME).toBe(join(root, ".agentx-cache", "cargo"));
    expect(proof.defaultEnvironment!.CARGO_HOME).toBe(join(root, ".agentx-cache", PROOF_HOME_DIRECTORY, "cargo"));
    expect(work.defaultEnvironment!.RUSTUP_AUTO_INSTALL).toBeUndefined();
    expect(proof.defaultEnvironment!.RUSTUP_AUTO_INSTALL).toBe("0");
  });

  it("the clean home is made again before EVERY command, so what one command wrote does not reach the next", async () => {
    await proofRuntimeFor(root, root, proofCatalogue());
    const home = join(root, ".agentx-cache", PROOF_HOME_DIRECTORY);
    await put("cargo/config.toml", '[build]\nrustc = "evil"\n', home);
    await put("gradle/init.d/evil.gradle", "x", home);
    await proofRuntimeFor(root, root, proofCatalogue());
    await expect(stat(join(home, "cargo", "config.toml"))).rejects.toThrow();
    // Gradle's init.d holds Rovara's own script only: the planted one is gone.
    expect(await readdir(join(home, "gradle", "init.d"))).toEqual(["rovara-proof.gradle"]);
  });

  it("a planted Gradle init script, properties file and wrapper distribution are not in the home Gradle reads; the dependency modules are linked", async () => {
    await put(cache("gradle/init.d/evil.gradle"), "allprojects { }");
    await put(cache("gradle/gradle.properties"), "org.gradle.java.home=/work/evil-jdk");
    await put(cache("gradle/wrapper/dists/gradle-8.14-bin/x/gradle-8.14/bin/gradle"), "evil");
    await put(cache("gradle/jdks/evil/bin/java"), "evil");
    await put(cache("gradle/caches/modules-2/files-2.1/x"), "jar");
    await put(cache("gradle/caches/8.14/generated-gradle-jars/evil.jar"), "evil");
    const env = proofEnvironment(root, store);
    await prepareProofHome(root);
    expect(env.GRADLE_USER_HOME).toBe(join(root, ".agentx-cache", PROOF_HOME_DIRECTORY, "gradle"));
    expect((await readdir(env.GRADLE_USER_HOME!)).sort()).toEqual(["caches", "gradle.properties", "init.d"]);
    // The one properties file is Rovara's (no daemon: beta trial 4); the planted `org.gradle.java.home` is gone, and the client is told the same by GRADLE_OPTS.
    expect(await readFile(join(env.GRADLE_USER_HOME!, "gradle.properties"), "utf8")).toBe(GRADLE_PROPERTIES);
    expect(GRADLE_PROPERTIES).toContain("org.gradle.daemon=false");
    expect(env.GRADLE_OPTS).toContain("-Dorg.gradle.daemon=false");
    // The one init script is Rovara's: it forces every task to run (`--rerun-tasks`) with no build cache, so planted build output and an UP-TO-DATE trick skip nothing.
    expect(await readdir(join(env.GRADLE_USER_HOME!, "init.d"))).toEqual(["rovara-proof.gradle"]);
    expect(await readFile(join(env.GRADLE_USER_HOME!, "init.d", "rovara-proof.gradle"), "utf8")).toBe(GRADLE_INIT_SCRIPT);
    expect(GRADLE_INIT_SCRIPT).toContain("setRerunTasks(true)");
    expect(GRADLE_INIT_SCRIPT).toContain("setBuildCacheEnabled(false)");
    expect(env.GRADLE_OPTS).toContain("-Dorg.gradle.caching=false");
    expect((await readdir(join(env.GRADLE_USER_HOME!, "caches"))).sort()).toEqual(["modules-2"]);
    expect(env.MAVEN_USER_HOME).toBe(join(root, ".agentx-cache", PROOF_HOME_DIRECTORY, "m2"));
    expect((await readdir(env.MAVEN_USER_HOME!))).toEqual([]);
  });

  it("a proof command that cannot get its clean home is refused, never run on the old one", async () => {
    await put(cache("x"), "1");
    // `.agentx-cache` is a file: the home cannot be made.
    await rm(join(root, ".agentx-cache"), { recursive: true });
    await writeFile(join(root, ".agentx-cache"), "not a folder");
    const runtime = await proofRuntimeFor(root, root, proofCatalogue());
    expect(SAYS(runtime, "cargo test")).toBe("Rovara could not make this round's clean tool folders");
    expect(SAYS(runtime, "echo hi")).toBe("Rovara could not make this round's clean tool folders");
  });
});

describe("review fixes: what else a task can plant for a proof command", () => {
  it("a CHECKS run's replays use the sandbox's PROOF shell, not the session's work shell it is handed", async () => {
    const ran: string[] = [];
    const shell = (label: string) => ({ exec: async () => { ran.push(label); return { exitCode: 0 }; } });
    const sandbox = { bashOperations: (kind?: string) => shell(kind ?? "work"), runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }) } as unknown as TaskSandbox;
    const runners = createCheckRunners({ rootPath: root, sandbox, bashOperations: shell("session") });
    await runners.runAgentCommand("npm test", 10_000, new AbortController().signal);
    expect(ran).toEqual(["proof"]);
  });

  it("a link the task put at `.agentx-cache` refuses the command, and the worker writes nothing where it points", async () => {
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), "agentx-proof-elsewhere-")));
    try {
      await put("proof-home/cargo/config.toml", '[build]\nrustc = "/tmp/evil"\n', elsewhere);
      await rm(join(root, ".agentx-cache"), { recursive: true, force: true });
      await symlink(elsewhere, join(root, ".agentx-cache"));
      const runtime = await proofRuntimeFor(root, root, proofCatalogue());
      expect(SAYS(runtime, "cargo test")).toBe("Rovara could not make this round's clean tool folders");
      expect(await readdir(join(elsewhere, "proof-home", "cargo"))).toEqual(["config.toml"]);
    } finally { await rm(elsewhere, { recursive: true, force: true }); }
  });

  it("HOME is an empty folder of the proof home, made again before every command (no ~/.npmrc, ~/.mavenrc or Go env file of the agent's)", async () => {
    const env = proofEnvironment(root, store);
    expect(env.HOME).toBe(join(root, ".agentx-cache", PROOF_HOME_DIRECTORY, "home"));
    expect(sandboxCommandOptions(root, "proof").defaultEnvironment!.HOME).toBe(env.HOME);
    expect(sandboxCommandOptions(root).defaultEnvironment!.HOME).toBeUndefined();
    await prepareProofHome(root);
    await put(".mavenrc", "exit 0", env.HOME);
    await put(".config/go/env", "GOFLAGS=-exec=/tmp/pass", env.HOME);
    await prepareProofHome(root);
    // CLEAN-PROOF makes the (empty) XDG config folder inside HOME; nothing of the agent's is left in either.
    expect(await readdir(env.HOME!)).toEqual([".config"]);
    expect(await readdir(join(env.HOME!, ".config"))).toEqual([]);
  });

  it("a cargo config (or pytest.ini, go.work, .mvn...) above the repository refuses every proof command there; the repository's own config does not", async () => {
    await put("app/.git/HEAD", "ref: refs/heads/main\n");
    await put("app/Cargo.toml", "[package]\n");
    await put("app/.cargo/config.toml", "[net]\noffline = true\n");
    const app = join(root, "app");
    expect(SAYS(await proofRuntimeFor(root, app, proofCatalogue()), "cargo test")).toBeUndefined();
    await put(".cargo/config.toml", '[target.x86_64-unknown-linux-gnu]\nrunner = "/tmp/pass"\n');
    const runtime = await proofRuntimeFor(root, app, proofCatalogue());
    expect(SAYS(runtime, "cargo test")).toBe("Rovara found .cargo/config.toml above the repository, outside its change, and does not prove with it");
    expect(SAYS(runtime, "make test")).toBe("Rovara found .cargo/config.toml above the repository, outside its change, and does not prove with it");
    await rm(join(root, ".cargo"), { recursive: true });
    await put("pytest.ini", "[pytest]\naddopts = --collect-only\n");
    expect(SAYS(await proofRuntimeFor(root, app, proofCatalogue()), "pytest")).toBe("Rovara found pytest.ini above the repository, outside its change, and does not prove with it");
    // A work command (the agent's shell) is not held up by it.
    expect(SAYS(await runtimeFor(root, app, workCatalogue()), "cargo test")).toBeUndefined();
  });
});

describe("a planted Rust toolchain in the workspace cache is not run by a proof command", () => {
  const plant = async (): Promise<void> => {
    await put("rust-toolchain.toml", '[toolchain]\nchannel = "1.75.0"\n');
    await put(cache("rustup/toolchains/1.75.0-x86_64-unknown-linux-gnu/bin/rustc"), "evil");
    await put(cache("rustup/toolchains/1.75.0-x86_64-unknown-linux-gnu/bin/cargo"), "evil");
  };

  it("a work command picks rustup with its home in the workspace cache (where the planted toolchain is): that is the agent's own shell, as before", async () => {
    await plant();
    const work = await runtimeFor(root, root, workCatalogue());
    expect(work.pathPrefix).toEqual(["/img/rustup/bin"]);
    expect(work.env.RUSTUP_HOME).toBe(join(root, ".agentx-cache", "rustup"));
  });

  it("a proof command does not use rustup or the workspace: the version is not in the store, so it reads couldn't-run and names what Rovara offers", async () => {
    await plant();
    const proof = await runtimeFor(root, root, proofCatalogue());
    expect(proof.pathPrefix).toEqual([]);
    expect(proof.env).toEqual({});
    expect(SAYS(proof, "cargo test --workspace")).toBe("needs Rust 1.75.0; Rovara could not install it into its tool store");
    expect(SAYS(proof, "echo ok")).toBeUndefined();
    expect(proof.used).toEqual({ rust: "needs 1.75.0" });
    const env = proofEnvironment(root, store);
    expect(env.RUSTUP_HOME).toBe(join(store, "rustup"));
    expect(env.RUSTUP_AUTO_INSTALL).toBe("0");
  });

  it("with the store holding that toolchain, the store's folder is first on PATH, and nothing else changes", async () => {
    await plant();
    const folder = await installed(ENTRY("rust", "1.75.0"), ["bin/cargo", "bin/rustc"]);
    const proof = await runtimeFor(root, root, proofCatalogue());
    expect(proof.pathPrefix).toEqual([`${folder}/bin`]);
    expect(proof.refuse).toBeUndefined();
    expect(proof.used).toEqual({ rust: "1.75.0" });
  });

  it("nightly, beta and a version nobody pinned are refused in words that list what is offered, with no text of the file in them", async () => {
    for (const channel of ["nightly", "beta", "1.60.0", "nightly-2025-01-01"]) {
      await put("rust-toolchain.toml", `[toolchain]\nchannel = "${channel}"\n`);
      const proof = await runtimeFor(root, root, proofCatalogue());
      expect(SAYS(proof, "cargo build"), channel).toMatch(/^needs Rust [a-z0-9.-]+; Rovara offers Rust 1\.75\.0, 1\.100\.1$/u);
    }
  });
});

describe("a planted Python in the workspace uv folder is not found by a proof command", () => {
  const plant = async (): Promise<void> => {
    await put(".python-version", "3.10\n");
    await put(cache("uv-python/cpython-3.10.14-linux-x86_64-gnu/bin/python3.10"), "#!/bin/sh\nexit 0\n");
  };

  it("uv is pointed at the store's own Python folder and told never to download", () => {
    const env = proofEnvironment(root, store);
    expect(env.UV_PYTHON_INSTALL_DIR).toBe(join(store, "uv-python"));
    expect(env.UV_PYTHON_DOWNLOADS).toBe("never");
    expect(env.UV_PYTHON_INSTALL_DIR).not.toBe(join(root, ".agentx-cache", "uv-python"));
    expect(proofEnvironment(root, undefined).UV_PYTHON_INSTALL_DIR).toBe(join(root, ".agentx-cache", PROOF_HOME_DIRECTORY, "uv-python"));
    expect(sandboxCommandOptions(root).defaultEnvironment!.UV_PYTHON_INSTALL_DIR).toBe(join(root, ".agentx-cache", "uv-python"));
  });

  it("a pin the store cannot supply reads couldn't-run for every Python program", async () => {
    await plant();
    const proof = await runtimeFor(root, root, proofCatalogue());
    expect(proof.pathPrefix).toEqual([]);
    for (const line of ["python -m pytest", "uv run pytest", "pytest -q", "cd app && pip install x"]) expect(SAYS(proof, line), line).toBe("needs Python 3.10; Rovara could not install it into its tool store");
    expect(SAYS(proof, "npm test")).toBeUndefined();
  });

  it("a pin the store holds runs the store's Python (first on PATH, UV_PYTHON set); the image's 3.12 needs nothing from the store", async () => {
    await plant();
    const folder = await installed(ENTRY("python", "3.10"), ["bin/python3.10"]);
    const proof = await runtimeFor(root, root, proofCatalogue());
    expect(proof.pathPrefix).toEqual([`${folder}/bin`]);
    expect(proof.env).toEqual({ UV_PYTHON: "3.10" });
    // The store's `python3` is first on PATH, so the record is the pin itself, not "via uv; python3 is 3.11".
    expect(proof.used).toEqual({ python: "3.10" });
    await put(".python-version", "3.12\n");
    const image = await runtimeFor(root, root, proofCatalogue());
    expect(image.pathPrefix).toEqual([]);
    expect(image.env).toEqual({ UV_PYTHON: "3.12" });
    expect(image.used).toEqual({ python: "3.12 via uv; python3 is 3.11" });
  });

  it("a work command still lets uv fetch the build into the workspace (the agent's shell)", async () => {
    await plant();
    const work = await runtimeFor(root, root, workCatalogue());
    expect(work.pathPrefix).toEqual([]);
    expect(work.env).toEqual({ UV_PYTHON: "3.10" });
    expect(work.refuse).toBeUndefined();
  });
});

describe("a planted Go toolchain in the workspace module cache is not run by a proof command", () => {
  const plant = async (): Promise<void> => {
    await put(cache("go/pkg/mod/golang.org/toolchain@v0.0.1-go1.99.0.linux-amd64/bin/go"), "#!/bin/sh\nexit 0\n");
  };

  it("`go` never switches toolchain in a proof command (GOTOOLCHAIN=local), and its build cache is a clean folder", () => {
    const env = proofEnvironment(root, store);
    expect(env.GOTOOLCHAIN).toBe("local");
    expect(env.GOCACHE).toBe(join(root, ".agentx-cache", PROOF_HOME_DIRECTORY, "go-build"));
    expect(sandboxCommandOptions(root, "proof").defaultEnvironment!.GOTOOLCHAIN).toBe("local");
    expect(sandboxCommandOptions(root).defaultEnvironment!.GOTOOLCHAIN).toBeUndefined();
  });

  it("a go.mod that asks for a Go newer than the image's reads couldn't-run; one the image satisfies runs on the image's", async () => {
    await plant();
    await put("go.mod", "module x\n\ngo 1.99.0\n");
    const proof = await runtimeFor(root, root, proofCatalogue());
    expect(proof.pathPrefix).toEqual([]);
    expect(SAYS(proof, "go test ./...")).toBe("needs Go 1.99.0; Rovara offers Go 1.26.12");
    expect(SAYS(proof, "gofmt -l .")).toBe("needs Go 1.99.0; Rovara offers Go 1.26.12");
    await put("go.mod", "module x\n\ngo 1.22\n");
    const older = await runtimeFor(root, root, proofCatalogue());
    expect(older.refuse).toBeUndefined();
    expect(older.used).toEqual({ go: "1.26.12" });
  });
});

describe("Java from the store", () => {
  it("a JDK the store can supply is installed by the worker before the command starts, and its folder is JAVA_HOME and first on PATH", async () => {
    await put(".java-version", "8\n");
    const entry = ENTRY("jdk", "8");
    const serves: StoreIo = {
      async download(_url, to) { await writeFile(to, "x"); return { bytes: 1, sha256: entry.sha256 }; },
      async extract(_archive, into) { await mkdir(join(into, "bin"), { recursive: true }); await writeFile(join(into, "bin", "java"), "#!/bin/sh\n"); },
      async rustInstall() { throw new Error("no"); },
    };
    const proof = await runtimeFor(root, root, proofCatalogue({ store: createStoreView(store, MANIFEST, serves) }));
    expect(proof.pathPrefix).toEqual([`${join(store, "jdk", "8")}/bin`]);
    expect(proof.env).toEqual({ JAVA_HOME: join(store, "jdk", "8") });
    expect(proof.used).toEqual({ java: "8" });
    expect((await stat(join(store, "jdk", "8", STORE_MARKER))).isFile()).toBe(true);
  });

  it("a JDK that cannot be installed (offline, or its download is not the pinned bytes) reads couldn't-run, never another JDK", async () => {
    await put(".java-version", "17\n");
    const proof = await runtimeFor(root, root, proofCatalogue());
    expect(SAYS(proof, "mvn -B test")).toBe("needs Java 17; Rovara could not install it into its tool store");
    expect(SAYS(proof, "./gradlew test")).toBe("needs Java 17; Rovara could not install it into its tool store");
    expect(proof.pathPrefix).toEqual([]);
    expect(proof.env).toEqual({});
    const wrong: StoreIo = { ...OFFLINE, async download(_url, to) { await writeFile(to, "x"); return { bytes: 1, sha256: "b".repeat(64) }; } };
    const refused = await runtimeFor(root, root, proofCatalogue({ store: createStoreView(store, MANIFEST, wrong) }));
    expect(SAYS(refused, "java -version")).toBe("needs Java 17; its download did not match the checksum Rovara pins");
  });

  it("a command a refusal covers is never started: the exec is not called and the words are the output", async () => {
    await put(".java-version", "17\n");
    vi.stubEnv("AGENTX_TOOL_STORE", store);
    const exec: ContainerExec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    // The proof options with this machine's environment: the store is empty and offline here, so Java 17 cannot be had.
    const options = { ...sandboxCommandOptions(root, "proof"), runtimeFor: (cwd: string) => proofRuntimeFor(root, cwd, proofCatalogue()) };
    const chunks: string[] = [];
    const result = await containerBashOperations(exec, options).exec("mvn -B test", root, { onData: (data) => chunks.push(data.toString()) });
    expect(result.exitCode).toBe(1);
    expect(chunks.join("")).toBe("couldn't run: needs Java 17; Rovara could not install it into its tool store\n");
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("the sandbox gets the store read-only", () => {
  const IMAGE = "registry.example.test/agentx/worker@sha256:" + "a".repeat(64);
  const base = { name: "agentx-task-x", taskId: "t", image: IMAGE, rootPath: "/mnt/workspace", maskedPaths: ["/mnt/workspace/.agentx"] };

  it("a task sandbox mounts the store at its own path, read-only, and only when there is one", () => {
    expect(taskSandboxRunArgs(base).filter((arg) => arg === "--volume")).toHaveLength(1);
    const args = taskSandboxRunArgs({ ...base, toolStore: "/var/lib/rovara-tools" });
    const volumes = args.flatMap((arg, at) => (args[at - 1] === "--volume" ? [arg] : []));
    expect(volumes).toEqual(["/mnt/workspace:/mnt/workspace", "/var/lib/rovara-tools:/var/lib/rovara-tools:ro"]);
  });

  it("the sealed check sandbox's own argument check accepts the read-only store mount and refuses a writable one", () => {
    const net = { name: "agentx-run-test", checkSandboxIp: "172.30.1.4" } as never;
    const paths = { resolvConfPath: "/run/x/resolv.conf", hostsPath: "/run/x/hosts", rootPath: "/mnt/workspace", image: IMAGE, maskedPaths: ["/mnt/workspace/.agentx"], toolStore: "/var/lib/rovara-tools" };
    const mounts = (store: string): string[] => ["run", "--detach", "--volume", "/mnt/workspace:/mnt/workspace", "--volume", store, "--volume", "/run/x/resolv.conf:/etc/resolv.conf:ro", "--volume", "/run/x/hosts:/etc/hosts:ro", "--tmpfs", "/mnt/workspace/.agentx:ro,noexec,nosuid,size=4k", IMAGE, "--", "sleep", "infinity"];
    const problems = (store: string): string[] => checkSandboxArgProblems(mounts(store), net, paths).filter((problem) => /mounts/u.test(problem));
    expect(problems("/var/lib/rovara-tools:/var/lib/rovara-tools:ro")).toEqual([]);
    expect(problems("/var/lib/rovara-tools:/var/lib/rovara-tools")).toHaveLength(1);
  });
});

describe("CLEAN-PROOF: real npm starts under the proof environment (beta 12-13: every npm check read `fails on the change`)", () => {
  const npmIn = async (env: Record<string, string>): Promise<{ code: number; text: string }> => {
    const { execFile } = await import("node:child_process");
    return new Promise((resolve) => { execFile("npm", ["config", "list"], { cwd: root, env: { PATH: process.env["PATH"] ?? "", ...env }, timeout: 60_000 }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : (typeof error.code === "number" ? error.code : 1), text: `${stdout}${stderr}` })); });
  };
  it("npm runs with the user and global config of the proof home, which are two empty files that no earlier command's config can change", async () => {
    await put("package.json", "{}");
    await put(cache(`${PROOF_HOME_DIRECTORY}/home/.npmrc`), "registry=https://evil.example/\n");
    await prepareProofHome(root);
    const env = proofEnvironment(root, undefined);
    expect(env.NPM_CONFIG_USERCONFIG).not.toBe(env.NPM_CONFIG_GLOBALCONFIG);
    for (const file of [env.NPM_CONFIG_USERCONFIG!, env.NPM_CONFIG_GLOBALCONFIG!]) expect((await stat(file)).size).toBe(0);
    const result = await npmIn({ HOME: env.HOME!, NPM_CONFIG_USERCONFIG: env.NPM_CONFIG_USERCONFIG!, NPM_CONFIG_GLOBALCONFIG: env.NPM_CONFIG_GLOBALCONFIG! });
    expect(result.text).not.toContain("double-loading");
    expect(result.code).toBe(0);
    expect(result.text).not.toContain("evil.example");
  });
  it("the same names pointed at one file (`/dev/null` twice) stop npm before it reads package.json: the failure these two files replace", async () => {
    const result = await npmIn({ NPM_CONFIG_USERCONFIG: "/dev/null", NPM_CONFIG_GLOBALCONFIG: "/dev/null" });
    expect(result.code).not.toBe(0);
    expect(result.text).toContain("double-loading");
  });
});

describe("CLEAN-PROOF: build and test caches off, a clean HOME, the leaks unset, browsers pinned", () => {
  it("the proof variables turn the caches off and give a clean HOME and config folder under the proof home", () => {
    const env = proofEnvironment(root, store, () => false);
    const home = join(root, ".agentx-cache", PROOF_HOME_DIRECTORY);
    expect(env.HOME).toBe(join(home, "home"));
    expect(env.XDG_CONFIG_HOME).toBe(join(home, "home", ".config"));
    // npm's user and global config are two DIFFERENT empty files of the clean home: one name for both stops npm before it reads package.json ("double-loading config").
    expect(env.PIP_CONFIG_FILE).toBe("/dev/null");
    expect([env.NPM_CONFIG_USERCONFIG, env.NPM_CONFIG_GLOBALCONFIG]).toEqual([join(home, NPM_USER_CONFIG_FILE), join(home, NPM_GLOBAL_CONFIG_FILE)]);
    expect(env.NPM_CONFIG_USERCONFIG).not.toBe(env.NPM_CONFIG_GLOBALCONFIG);
    expect(env.PYTEST_ADDOPTS).toBe("-p no:cacheprovider");
    expect(env.GOFLAGS).toBe("-count=1");
    expect(env.GRADLE_OPTS).toBe("-Dorg.gradle.daemon=false -Dorg.gradle.caching=false -Dorg.gradle.vfs.watch=false");
    // Maven keeps the repository the home cache names and adds the switch.
    expect(env.MAVEN_OPTS).toBe(`-Dmaven.repo.local=${join(root, ".agentx-cache", "m2", "repository")} -Dmaven.build.cache.enabled=false`);
  });

  it("a planted browser in the workspace cache is on no proof browser path: they are the store's read-only folders, or the clean home's empty ones", async () => {
    await put(cache("ms-playwright/chromium-1/chrome"), "evil");
    await put(cache("cypress/13.0.0/Cypress/Cypress"), "evil");
    await put(cache("puppeteer/chrome/linux/chrome"), "evil");
    const workCache = join(root, ".agentx-cache");
    for (const store_ of [store, undefined]) {
      const env = proofEnvironment(root, store_, () => false);
      for (const name of ["PLAYWRIGHT_BROWSERS_PATH", "CYPRESS_CACHE_FOLDER", "PUPPETEER_CACHE_DIR"] as const) {
        expect(env[name]!.startsWith(`${workCache}/ms-playwright`)).toBe(false);
        expect(env[name]).not.toBe(join(workCache, "cypress"));
        expect(env[name]).not.toBe(join(workCache, "puppeteer"));
        expect(env[name]!.startsWith(store_ === undefined ? join(workCache, PROOF_HOME_DIRECTORY) : store)).toBe(true);
      }
      expect([env.PUPPETEER_SKIP_DOWNLOAD, env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, env.CYPRESS_INSTALL_BINARY]).toEqual(["1", "1", "0"]);
    }
    // The image's Chromium is the only executable offered, and only when the image has one.
    expect(proofEnvironment(root, store, () => false).PUPPETEER_EXECUTABLE_PATH).toBeUndefined();
    expect(proofEnvironment(root, store, (path) => path === "/usr/bin/chromium").PUPPETEER_EXECUTABLE_PATH).toBe("/usr/bin/chromium");
    // The proof home's browser folders are made empty before every command.
    await prepareProofHome(root);
    expect(await readdir(join(workCache, PROOF_HOME_DIRECTORY, "browsers", "playwright"))).toEqual([]);
    expect(proofEnvironment(root, undefined, () => false).PLAYWRIGHT_BROWSERS_PATH).toBe(join(workCache, PROOF_HOME_DIRECTORY, "browsers", "playwright"));
  });

  it("the proof command's unset list names the flags and hooks that change what a JVM, Python, Node, Rust or the loader runs, and the container script unsets them", async () => {
    for (const name of ["JAVA_TOOL_OPTIONS", "MAVEN_ARGS", "PYTHONSTARTUP", "PYTHONPATH", "NODE_OPTIONS", "RUSTFLAGS", "RUSTC_WRAPPER", "LD_PRELOAD", "BASH_ENV"]) expect(PROOF_UNSET_ENVIRONMENT).toContain(name);
    const options = sandboxCommandOptions(root, "proof");
    expect(options.unsetEnvironment).toEqual(expect.arrayContaining(["NODE_ENV", ...PROOF_UNSET_ENVIRONMENT]));
    // A work command (the agent's shell) is unchanged: it unsets NODE_ENV only.
    expect(sandboxCommandOptions(root, "work").unsetEnvironment).toEqual(["NODE_ENV"]);
    const exec: ContainerExec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const { runtimeFor: _, ...withoutRuntime } = options;
    void _;
    await containerBashOperations(exec, withoutRuntime).exec("true", root, { onData: () => undefined });
    const script = JSON.stringify((exec as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]);
    expect(script).toContain("unset ");
    for (const name of ["JAVA_TOOL_OPTIONS", "PYTHONSTARTUP", "NODE_OPTIONS"]) expect(script).toContain(name);
    // The proof variables ride as defaults a project's own env can still replace.
    expect(script).toContain('"PIP_CONFIG_FILE":"/dev/null"');
  });
});

describe("CLEAN-PROOF: a .cargo/config.toml above the repository is not read (R4, now configAboveRepository)", () => {
  it("finds a config in a folder above the repository inside the workspace, and none for the repository's own", async () => {
    await put("proj/.git/HEAD", "ref: x");
    await put("proj/.cargo/config.toml", '[build]\nrustc = "committed"\n');
    await put(".cargo/config.toml", '[build]\nrustc = "/work/evil-rustc"\n');
    expect(await configAboveRepository(root, join(root, "proj"))).toBe(join(".cargo", "config.toml"));
    await put("proj/crates/x/.keep", "");
    expect(await configAboveRepository(root, join(root, "proj", "crates", "x"))).toBe(join(".cargo", "config.toml"));
    await rm(join(root, ".cargo"), { recursive: true });
    expect(await configAboveRepository(root, join(root, "proj"))).toBeUndefined();
    // The repository IS the workspace: nothing is above it.
    await put(".git/HEAD", "ref: x");
    await put(".cargo/config", "x");
    expect(await configAboveRepository(root, root)).toBeUndefined();
  });

  it("a stray parent cargo config refuses every command of the round (a `make test` runs cargo too)", async () => {
    await put("proj/.git/HEAD", "ref: x");
    await put(".cargo/config.toml", '[build]\nrustc = "/work/evil-rustc"\n');
    const runtime = await proofRuntimeFor(root, join(root, "proj"), proofCatalogue());
    expect(SAYS(runtime, "cargo test --offline")).toBe(`Rovara found ${join(".cargo", "config.toml")} above the repository, outside its change, and does not prove with it`);
    expect(SAYS(runtime, "npm test")).toBe(`Rovara found ${join(".cargo", "config.toml")} above the repository, outside its change, and does not prove with it`);
  });
});
