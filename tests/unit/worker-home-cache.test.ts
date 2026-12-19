// The home caches of a workspace (HOME-CACHES): every tool that keeps its downloads in $HOME is pointed at a folder of the workspace root, so they outlive the
// throw-away container of one operation and a sealed check round (no internet) can build offline. Pure paths and names; the folder itself is made by the sandbox.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SANDBOX_CACHE_DIRECTORY, homeCacheEnvironment } from "../../packages/worker/src/home-cache.js";
import { sandboxCommandOptions } from "../../packages/worker/src/task-sandbox.js";
import { PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_MARKER } from "../../packages/worker/src/package-cache.js";
import { runContainerCommand, type ContainerExec } from "../../packages/worker/src/devcontainer.js";

const ROOT = "/mnt/workspace";
const CACHE = `${ROOT}/.agentx-cache`;

describe("homeCacheEnvironment", () => {
  it("names the folder .agentx-cache (which ROVARA_NEVER_COMMIT already covers as .agentx-*)", () => {
    expect(SANDBOX_CACHE_DIRECTORY).toBe(".agentx-cache");
  });

  it("points every tool's cache at the workspace's cache folder", () => {
    expect(homeCacheEnvironment(ROOT)).toEqual({
      XDG_CACHE_HOME: `${CACHE}/xdg-cache`,
      XDG_DATA_HOME: `${CACHE}/xdg-data`,
      UV_CACHE_DIR: `${CACHE}/uv-cache`,
      UV_PYTHON_INSTALL_DIR: `${CACHE}/uv-python`,
      UV_PYTHON_BIN_DIR: `${CACHE}/uv-bin`,
      GOPATH: `${CACHE}/go`,
      GOCACHE: `${CACHE}/go-build`,
      CARGO_HOME: `${CACHE}/cargo`,
      MAVEN_OPTS: `-Dmaven.repo.local=${CACHE}/m2/repository`,
      MAVEN_USER_HOME: `${CACHE}/m2`,
      GRADLE_USER_HOME: `${CACHE}/gradle`,
      GRADLE_OPTS: "-Dorg.gradle.daemon=false",
      NUGET_PACKAGES: `${CACHE}/nuget`,
      YARN_GLOBAL_FOLDER: `${CACHE}/yarn-berry`,
      npm_config_cache: `${CACHE}/npm`,
      YARN_CACHE_FOLDER: `${CACHE}/yarn1`,
      COMPOSER_CACHE_DIR: `${CACHE}/composer`,
      WORKON_HOME: `${CACHE}/virtualenvs`,
      PLAYWRIGHT_BROWSERS_PATH: `${CACHE}/ms-playwright`,
      PUPPETEER_CACHE_DIR: `${CACHE}/puppeteer`,
      CYPRESS_CACHE_FOLDER: `${CACHE}/cypress`,
    });
  });

  it("never sets HOME or XDG_CONFIG_HOME (config files stay per container), and uses MAVEN_OPTS, not the registry session's MAVEN_ARGS", () => {
    const names = Object.keys(homeCacheEnvironment(ROOT));
    for (const forbidden of ["HOME", "XDG_CONFIG_HOME", "MAVEN_ARGS", "PIP_CONFIG_FILE", "NPM_CONFIG_USERCONFIG"]) expect(names).not.toContain(forbidden);
  });

  it("is pure: a relative or untidy root is resolved, and every value stays under it", () => {
    const env = homeCacheEnvironment("/mnt/workspace/../workspace/");
    for (const [name, value] of Object.entries(env)) if (name !== "GRADLE_OPTS") expect(value.replace("-Dmaven.repo.local=", "").startsWith(`${CACHE}/`)).toBe(true);
  });
});

describe("what a sandbox command starts with", () => {
  const roots: string[] = [];
  afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
  const workspace = async () => { const root = await mkdtemp(join(tmpdir(), "home-cache-")); roots.push(root); return root; };

  it("sandboxCommandOptions (the working sandbox and the sealed round) carries the cache variables beside the Python user base", async () => {
    const root = await workspace();
    const env = sandboxCommandOptions(root).defaultEnvironment!;
    expect(env).toMatchObject({ ...homeCacheEnvironment(root), PYTHONUSERBASE: join(root, ".agentx-python") });
    expect(env["HOME"]).toBeUndefined();
    expect(env["XDG_CONFIG_HOME"]).toBeUndefined();
  });

  it("the private package cache keeps npm_config_cache while its marker exists, and the other caches stay", async () => {
    const root = await workspace();
    expect(sandboxCommandOptions(root).defaultEnvironment!["npm_config_cache"]).toBe(join(root, ".agentx-cache", "npm"));
    await mkdir(join(root, PACKAGE_CACHE_DIRECTORY), { recursive: true });
    await writeFile(join(root, PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_MARKER), "installed\n");
    const env = sandboxCommandOptions(root).defaultEnvironment!;
    expect(env["npm_config_cache"]).toBe(join(root, PACKAGE_CACHE_DIRECTORY, "npm"));
    expect(env["GOPATH"]).toBe(join(root, ".agentx-cache", "go"));
  });

  it("a project command's own variable wins over a cache variable, and HOME is still the container's own", async () => {
    const root = await workspace();
    const local: ContainerExec = (command, options) => new Promise((resolve) => {
      const child = spawn(command[0]!, command.slice(1), { env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.on("close", (code) => resolve({ exitCode: code, stdout, stderr: "" }));
    });
    const print = { cwd: ".", executable: "sh", args: ["-c", 'echo "$GOPATH|$GOCACHE|$HOME"'], timeoutSeconds: 30 };
    const plain = await runContainerCommand(local, root, print, undefined, sandboxCommandOptions(root));
    expect(plain.stdout.trim()).toBe(`${join(root, ".agentx-cache", "go")}|${join(root, ".agentx-cache", "go-build")}|${process.env["HOME"] ?? ""}`);
    const own = await runContainerCommand(local, root, { ...print, env: { GOPATH: "/mine" } }, undefined, sandboxCommandOptions(root));
    expect(own.stdout.trim().split("|")[0]).toBe("/mine");
  });
});
