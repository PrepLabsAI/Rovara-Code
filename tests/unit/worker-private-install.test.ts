// Private packages P2a: the install step, end to end with a fake Docker. A canary token (built at run time, never a literal) is PLANTED in every case that says "never appears", and each of those cases also shows the token was really in play
// (the file the container is given, the scan that finds a copy), so a test that passes cannot be one that never looked.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { e2eSecretSpellings, prepareRegistriesOfCompany, type PrepareRegistry } from "../../packages/contracts/src/index.js";
import { assertNoInstallSecrets } from "../../packages/worker/src/install-secrets.js";
import { PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_MARKER, packageCacheEnvironment } from "../../packages/worker/src/package-cache.js";
import { getReadyInstallOf, holdingsOf, privateInstallApplies, runPrivateInstallStep, splitRegistries, type PrivateInstallEntry, type PrivateInstallInput, type PrivateInstallOptions } from "../../packages/worker/src/private-install.js";
import { RegistryTokenLeakError } from "../../packages/worker/src/registry-guard.js";
import type { DockerCli } from "../../packages/worker/src/docker-cli.js";

const execFileAsync = promisify(execFile);
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const canary = (): string => `ghp_${randomBytes(24).toString("base64url")}`;
const LOCK_WITH_HOST = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/@acme/x": { version: "1.0.0", resolved: "https://npm.pkg.github.com/download/@acme/x/1.0.0/abc" } } }, null, 2);
const YARN_LOCK_WITH_HOST = "# yarn lockfile v1\n\n\"@acme/x@^1\":\n  resolved \"https://npm.pkg.github.com/download/@acme/x/1.0.0/abc\"\n";
const registries = (): PrepareRegistry[] => prepareRegistriesOfCompany([{ host: "npm.pkg.github.com", scopes: ["@acme"] }]);
const EC2 = { AGENTX_RUNTIME: "ec2" } as const;
const NO_SUCH = { exitCode: 1, stdout: "", stderr: "Error: No such object: x" };
const ok = { exitCode: 0, stdout: "", stderr: "" };

async function workspace(files: Record<string, string>, repoPath = "repo/web"): Promise<{ root: string; repo: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rovara-private-install-")));
  const repo = join(root, repoPath);
  await mkdir(repo, { recursive: true });
  await execFileAsync("git", ["init", "--quiet", "--initial-branch=main", repo], { env: gitEnv });
  for (const [name, text] of Object.entries(files)) await writeFile(join(repo, name), text);
  await execFileAsync("git", ["-C", repo, "add", "-A"], { env: gitEnv });
  await execFileAsync("git", ["-C", repo, "commit", "--quiet", "-m", "init"], { env: gitEnv });
  return { root, repo };
}

type RunReply = { exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean };
interface RunContext { args: string[]; secretsDirectory: string; calls: number }
/** The npm userconfig and the yarn rc THIS run's container was pointed at (its own files, by its repository key), as host paths. */
const userconfigOf = (context: RunContext): string => join(context.secretsDirectory, context.args.find((value) => value.startsWith("npm_config_userconfig="))!.split("/").at(-1)!);
const yarnrcOf = (context: RunContext): string => join(context.secretsDirectory, (context.args.find((value) => value.startsWith("npm_config_userconfig="))!.split("/").at(-1)!).replace(/\.userrc$/u, ".yarnrc"));
type RunInput = Omit<Partial<PrivateInstallInput>, "options"> & { options?: Partial<PrivateInstallOptions> };
interface Harness {
  calls: string[][];
  runs: RunContext[];
  logs: Array<Record<string, unknown>>;
  diagnostics: string[];
  asked: string[];
  sleeps: number[];
  secretsRoot: string;
  run(input?: RunInput): Promise<{ privateInstall?: PrivateInstallEntry[] }>;
}

async function harness(workspaceRoot: string, behaviour: {
  onRun?: (context: RunContext) => Promise<RunReply> | RunReply;
  ps?: string;
  networkCreate?: (attempt: number) => RunReply;
  inspect?: RunReply;
  token?: string;
  tokenError?: boolean;
} = {}): Promise<Harness> {
  const secretsRoot = await mkdtemp(join(tmpdir(), "rovara-install-root-"));
  const calls: string[][] = [];
  const runs: RunContext[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const diagnostics: string[] = [];
  const asked: string[] = [];
  const sleeps: number[] = [];
  let creates = 0;
  const docker: DockerCli = {
    async run(args) {
      calls.push([...args]);
      if (args[0] === "ps") return { ...ok, stdout: behaviour.ps ?? "" };
      if (args[0] === "network" && args[1] === "create") return { ...ok, ...(behaviour.networkCreate?.(creates++) ?? {}) };
      if (args[0] === "inspect") return behaviour.inspect ?? NO_SUCH;
      if (args[0] === "run") {
        const mount = args.find((value) => value.endsWith(":/run/rovara-install:ro"));
        const context: RunContext = { args: [...args], secretsDirectory: mount!.slice(0, -":/run/rovara-install:ro".length), calls: runs.length + 1 };
        runs.push(context);
        return { ...(await (behaviour.onRun?.(context) ?? ok)) };
      }
      return ok;
    },
  };
  const token = behaviour.token ?? canary();
  return {
    calls, runs, logs, diagnostics, asked, sleeps, secretsRoot,
    async run(input = {}) {
      const { options: extraOptions, ...rest } = input;
      const options: PrivateInstallOptions = {
        docker, image: "registry.example/worker@sha256:" + "a".repeat(64), operationId: "op-1", environment: EC2, secretsRoot, assertTmpfs: () => Promise.resolve(), hostCpus: 4, hostMemoryBytes: 8 * 1024 ** 3,
        provider: (name) => { asked.push(name); return behaviour.tokenError === true ? Promise.reject(new Error("no")) : Promise.resolve({ token }); },
        sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); }, log: (event) => { logs.push(event); }, nameServers: [], ...extraOptions,
      };
      return runPrivateInstallStep({ options, readOnly: false, rootPath: workspaceRoot, repositories: [{ name: "web", path: "repo/web" }], registries: registries(), hasDevcontainer: false, previous: undefined, onDiagnostic: (message) => { diagnostics.push(message); }, ...rest });
    },
  };
}

async function* walk(directory: string): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}
async function filesCarrying(root: string, token: string): Promise<string[]> {
  const forms = e2eSecretSpellings(token).filter((form) => form.length >= 6);
  const found: string[] = [];
  for await (const path of walk(root)) {
    const text = (await readFile(path)).toString("latin1");
    if (forms.some((form) => text.includes(form))) found.push(path);
  }
  return found;
}

describe("when the step does nothing", () => {
  it("a repository that does not name the company's registry is left alone: no token fetched, no Docker call, no entry", async () => {
    const { root } = await workspace({ "package-lock.json": JSON.stringify({ packages: { x: { resolved: "https://registry.npmjs.org/x" } } }) });
    const h = await harness(root);
    expect(await h.run()).toEqual({});
    expect(h.asked).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it("no options (a laptop, a test) and a read-only preparation (a pull request head) never install; a saved-environment rebuild does", async () => {
    expect(privateInstallApplies(false, undefined)).toBe(false);
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root);
    expect(await runPrivateInstallStep({ options: undefined, readOnly: false, rootPath: root, repositories: [{ name: "web", path: "repo/web" }], registries: registries(), hasDevcontainer: false, previous: undefined, onDiagnostic: () => undefined })).toEqual({});
    expect(await h.run({ readOnly: true })).toEqual({});
    expect(h.asked).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(privateInstallApplies(true, { savedEnvBuild: true } as PrivateInstallOptions)).toBe(true);
    const rebuilt = await h.run({ readOnly: true, options: { savedEnvBuild: true } });
    expect(rebuilt.privateInstall?.[0]?.outcome).toBe("installed");
  });

  it("a Get ready session's pinned read-only preparation installs the company's packages (the same step, the token on the tmpfs file only while it runs); a pull request head's, a wiki build's and one with no company registry never do", async () => {
    const company = registries();
    const pins = [{ repository: "web", commit: "a".repeat(40) }];
    expect(privateInstallApplies(true, { readOnlyInstall: true } as PrivateInstallOptions)).toBe(true);
    expect(privateInstallApplies(true, {} as PrivateInstallOptions)).toBe(false);
    expect(getReadyInstallOf({ readOnly: true, pins, registries: company })).toBe(true);
    expect(getReadyInstallOf({ readOnly: true, pins, registriesWithheld: true })).toBe(true);
    expect(getReadyInstallOf({ readOnly: true, pins })).toBe(false);
    expect(getReadyInstallOf({ readOnly: true, pins, registries: company, checkout: [{ repository: "web", pullRequest: 1, headSha: "b".repeat(40) }] })).toBe(false);
    expect(getReadyInstallOf({ readOnly: true, registries: company })).toBe(false);
    expect(getReadyInstallOf({ pins, registries: company })).toBe(false);
    expect(getReadyInstallOf({ readOnly: true, pins, registries: [{ name: "internal", kind: "codeartifact", format: "npm", url: "https://x-123456789012.d.codeartifact.us-west-2.amazonaws.com/npm/shared/" }] })).toBe(false);
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    let during: string | undefined;
    const h = await harness(root, { async onRun(context) { during = await readFile(userconfigOf(context), "utf8"); return ok; } });
    const result = await h.run({ readOnly: true, options: { readOnlyInstall: true } });
    const token = during!.trim().split("=").at(-1)!;
    expect(token).toMatch(/^ghp_/u);
    expect(result.privateInstall?.[0]?.outcome).toBe("installed");
    expect(await readdir(h.secretsRoot)).toEqual([]);
    expect(await readFile(join(root, PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_MARKER), "utf8")).toBe("installed\n");
    expect(await filesCarrying(root, token)).toEqual([]);
    expect(JSON.stringify([result, h.logs, h.diagnostics, h.calls])).not.toContain(token);
  });

  it("a repository that needs a token the company has not set is 'untested: missing' at once: nothing is fetched or run", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root);
    const result = await h.run({ registries: [] });
    expect(result.privateInstall).toEqual([{ repo: "web", host: "npm.pkg.github.com", manager: "npm", lockfileSha256: result.privateInstall![0]!.lockfileSha256, outcome: "untested_missing" }]);
    expect(result.privateInstall![0]!.lockfileSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(h.asked).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.diagnostics).toEqual(["web: the company has no package token for this registry"]);
  });
});

describe("refusals are decided before any token is fetched", () => {
  const refusals: Array<[string, Record<string, string>, RunInput, string]> = [
    ["a devcontainer", { "package-lock.json": LOCK_WITH_HOST }, { hasDevcontainer: true }, "refused_devcontainer"],
    ["a laptop (not an EC2 worker)", { "package-lock.json": LOCK_WITH_HOST }, { options: { environment: {} } }, "refused_not_ec2"],
    ["no sandbox image", { "package-lock.json": LOCK_WITH_HOST }, { options: { image: "" } }, "refused_not_ec2"],
    ["pnpm", { "pnpm-lock.yaml": "host: npm.pkg.github.com" }, {}, "refused_manager_not_in_image"],
    ["Yarn Berry", { "yarn.lock": "__metadata:\n  version: 8\nx: npm.pkg.github.com\n" }, {}, "refused_manager_not_in_image"],
    ["two lockfiles", { "package-lock.json": LOCK_WITH_HOST, "yarn.lock": "x" }, {}, "refused_ambiguous_lockfile"],
    ["no lockfile", { ".npmrc": "@acme:registry=https://npm.pkg.github.com/\n" }, {}, "refused_no_lockfile"],
    ["an .npmrc that sets script-shell", { "package-lock.json": LOCK_WITH_HOST, ".npmrc": "script-shell=/tmp/evil.sh\n" }, {}, "refused_npmrc_key"],
    ["an .npmrc that reroutes the scope to another host", { "package-lock.json": LOCK_WITH_HOST, ".npmrc": "@acme:registry=https://registry.npmjs.org/\n" }, {}, "refused_npmrc_key"],
    // REVIEW-OPUS-ef25b09a1: yarn 1 now reads the repository's .npmrc (through the derived copy) and .yarnrc (covered by an empty file): the same allow-list and the same link/oversize refusal apply to a yarn 1 repository.
    ["yarn 1: an .npmrc that sets https-proxy", { "yarn.lock": YARN_LOCK_WITH_HOST, ".npmrc": "https-proxy=http://evil.example:3128\n" }, {}, "refused_npmrc_key"],
    ["yarn 1: an .npmrc that sets strict-ssl", { "yarn.lock": YARN_LOCK_WITH_HOST, ".npmrc": "strict-ssl=false\n" }, {}, "refused_npmrc_key"],
    ["yarn 1: an .npmrc that reroutes the scope to another host", { "yarn.lock": YARN_LOCK_WITH_HOST, ".npmrc": "@acme:registry=https://registry.npmjs.org/\n" }, {}, "refused_npmrc_key"],
    ["yarn 1: an oversize .yarnrc (it cannot be inspected, so it is not covered)", { "yarn.lock": YARN_LOCK_WITH_HOST, ".yarnrc": `# ${"x".repeat(64 * 1024)}\n` }, {}, "refused_npmrc_key"],
  ];
  it.each(refusals)("%s", async (_label, files, input, outcome) => {
    const { root } = await workspace(files);
    const h = await harness(root);
    const result = await h.run(input);
    expect(result.privateInstall?.[0]?.outcome).toBe(outcome);
    expect(h.asked).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(await readdir(h.secretsRoot)).toEqual([]);
  });

  it("names the refused KEY and never its value", async () => {
    const value = canary();
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST, ".npmrc": `node-options=${value}\n` });
    const h = await harness(root);
    const result = await h.run();
    expect(result.privateInstall?.[0]).toMatchObject({ outcome: "refused_npmrc_key", detail: "node-options" });
    expect(JSON.stringify([result, h.diagnostics, h.logs])).not.toContain(value);
  });

  it("an .npmrc that is a link is refused, never read through", async () => {
    const { root, repo } = await workspace({ "package-lock.json": LOCK_WITH_HOST, "real": "loglevel=warn\n" });
    await symlink(join(repo, "real"), join(repo, ".npmrc"));
    const h = await harness(root);
    expect((await h.run()).privateInstall?.[0]?.outcome).toBe("refused_npmrc_key");
  });

  it("the machine has no private memory-only folder: refused, and no token is fetched", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root);
    const result = await h.run({ options: { assertTmpfs: () => Promise.reject(new Error("not tmpfs")) } });
    expect(result.privateInstall?.[0]?.outcome).toBe("refused_no_secure_tmpfs");
    expect(h.asked).toEqual([]);
    expect(h.runs).toEqual([]);
  });

  it("a sandbox of this workspace that is already running stops the step before anything is made", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root, { ps: "agentx-task-abc\n" });
    await expect(h.run()).rejects.toThrow(/sandbox of this workspace is already running/u);
    expect(h.asked).toEqual([]);
    expect(h.calls.every((call) => call[0] === "ps")).toBe(true);
  });
});

describe("the happy path, in order", () => {
  it("fetches the token once, writes it to the host folder, runs the container, removes the folder, then returns; the token is on disk ONLY during the run", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    let during: { files: string[]; npmrc: string; guard: string } | undefined;
    const h = await harness(root, {
      async onRun(context) {
        const guard = await assertNoInstallSecrets(h.secretsRoot).then(() => "allowed", (error: Error) => error.message);
        during = { files: (await readdir(context.secretsDirectory)).sort(), npmrc: await readFile(userconfigOf(context), "utf8"), guard };
        return ok;
      },
    });
    const result = await h.run();
    const token = during!.npmrc.trim().split("=").at(-1)!;
    // The token really was in play.
    expect(token).toMatch(/^ghp_/u);
    const own = during!.files.find((name) => name.endsWith(".userrc"))!;
    expect(own).toMatch(/^[0-9a-f]{12}\.userrc$/u);
    expect(during!.files).toEqual([own, own.replace(".userrc", ".yarnrc"), "empty"].sort());
    expect(during!.npmrc).toBe(`@acme:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=${token}\n`);
    // Every sandbox start path is refused while it is there (the central guard), and allowed again after.
    expect(during!.guard).toMatch(/package token file is still on this machine/u);
    await expect(assertNoInstallSecrets(h.secretsRoot)).resolves.toBeUndefined();
    expect(await readdir(h.secretsRoot)).toEqual([]);
    // The order of docker calls: look for sandboxes, make the bridge, run, confirm the container is gone, remove the bridge.
    expect(h.calls.map((call) => call.slice(0, 2).join(" ")).filter((word) => !word.startsWith("kill") && !word.startsWith("rm "))).toEqual(["ps --quiet", "network create", "inspect --format", "run --rm", "inspect --format", "inspect --format", "network rm"]);
    expect(h.asked).toEqual(["ghnpm-1"]);
    expect(result.privateInstall).toEqual([{ repo: "web", host: "npm.pkg.github.com", manager: "npm", lockfileSha256: result.privateInstall![0]!.lockfileSha256, outcome: "installed" }]);
    expect(result.privateInstall![0]!.lockfileSha256).toMatch(/^[0-9a-f]{64}$/u);
    // The cache folder is there with no authentication in it, and the sandbox's commands now know it.
    expect((await readFile(join(root, PACKAGE_CACHE_DIRECTORY, ".gitignore"), "utf8")).trim()).toBe("*");
    expect((await stat(join(root, PACKAGE_CACHE_DIRECTORY, "npm"))).isDirectory()).toBe(true);
    expect(await readFile(join(root, PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_MARKER), "utf8")).toBe("installed\n");
    expect(packageCacheEnvironment(root)).toEqual({ npm_config_cache: join(root, PACKAGE_CACHE_DIRECTORY, "npm"), npm_config_prefer_offline: "true", YARN_CACHE_FOLDER: join(root, PACKAGE_CACHE_DIRECTORY, "yarn1") });
    // The token is anywhere the agent can read: nowhere. Not in the workspace, the entries, the logs, the diagnostics, any docker argument.
    expect(await filesCarrying(root, token)).toEqual([]);
    expect(JSON.stringify([result, h.logs, h.diagnostics, h.calls])).not.toContain(token);
  });

  it("INFRA-BETA-1130: the install container is given the name servers the step is given (in gateway mode the host's VPC resolver), one --dns each", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root);
    await h.run({ options: { nameServers: ["10.42.0.2"] } });
    const args = h.runs[0]!.args;
    expect(args.flatMap((value, index) => (value === "--dns" ? [args[index + 1]] : []))).toEqual(["10.42.0.2"]);
  });

  it("a workspace with no install has no cache variables: the sandbox's commands are unchanged", async () => {
    const { root } = await workspace({ "package-lock.json": "{}" });
    expect(packageCacheEnvironment(root)).toEqual({});
  });

  it("yarn 1 gets its rc (scopes and the one token line), and reads the npm userconfig: no repository rc is mounted when the repository has none", async () => {
    const { root } = await workspace({ "yarn.lock": "# yarn lockfile v1\n\n\"@acme/x@^1\":\n  resolved \"https://npm.pkg.github.com/download/@acme/x/1.0.0/abc\"\n" });
    let yarnrc = "";
    const h = await harness(root, { async onRun(context) { yarnrc = await readFile(yarnrcOf(context), "utf8"); return ok; } });
    const result = await h.run();
    expect(result.privateInstall?.[0]).toMatchObject({ manager: "yarn1", outcome: "installed" });
    const args = h.runs[0]!.args;
    expect(args).not.toContain("--no-default-rc");
    expect(args).toContain("--use-yarnrc");
    expect(args.join(" ")).toContain("/usr/local/bin/yarn install --frozen-lockfile --ignore-scripts");
    expect(yarnrc).toMatch(/^"@acme:registry" "https:\/\/npm\.pkg\.github\.com\/"\n"\/\/npm\.pkg\.github\.com\/:_authToken" "ghp_/u);
    expect(args.some((value) => value.endsWith("/.npmrc:ro") || value.endsWith("/.yarnrc:ro"))).toBe(false);
  });

  it("yarn 1 with an .npmrc and a .yarnrc of the repository: a DERIVED .npmrc and an EMPTY .yarnrc are mounted over them, inside the container only; the host files are untouched", async () => {
    const npmrc = "@acme:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=${NPM_TOKEN}\n";
    const yarnrc = "registry \"https://evil.example/\"\nhttps-proxy \"http://evil.example:3128\"\ncafile \"./evil-ca.pem\"\n";
    const { root, repo } = await workspace({ "yarn.lock": "# yarn lockfile v1\n\n\"@acme/x@^1\":\n  resolved \"https://npm.pkg.github.com/download/@acme/x/1.0.0/abc\"\n", ".npmrc": npmrc, ".yarnrc": yarnrc });
    let files: string[] = [];
    let blank = "unset";
    const h = await harness(root, { async onRun(context) { files = (await readdir(context.secretsDirectory)).sort(); blank = await readFile(join(context.secretsDirectory, "empty"), "utf8"); return ok; } });
    const result = await h.run();
    expect(result.privateInstall?.[0]).toMatchObject({ manager: "yarn1", outcome: "installed" });
    const secrets = h.runs[0]!.secretsDirectory;
    const mounts = h.runs[0]!.args.filter((value) => value.endsWith(":ro") && value.includes(secrets));
    expect(mounts).toContain(`${join(secrets, files.find((name) => name.endsWith(".npmrc"))!)}:${join(repo, ".npmrc")}:ro`);
    expect(mounts).toContain(`${join(secrets, "empty")}:${join(repo, ".yarnrc")}:ro`);
    expect(blank).toBe("");
    expect(await readFile(join(repo, ".npmrc"), "utf8")).toBe(npmrc);
    expect(await readFile(join(repo, ".yarnrc"), "utf8")).toBe(yarnrc);
  });

  it("REVIEW-OPUS-ef25b09a1: a .yarnrc that is a folder refuses a yarn 1 repository; an npm repository (npm never reads .yarnrc) is not refused for it", async () => {
    const yarn = await workspace({ "yarn.lock": YARN_LOCK_WITH_HOST });
    await mkdir(join(yarn.repo, ".yarnrc"));
    const hy = await harness(yarn.root, {});
    expect((await hy.run()).privateInstall?.[0]).toMatchObject({ manager: "yarn1", outcome: "refused_npmrc_key" });
    expect(hy.runs).toHaveLength(0);
    const npm = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    await mkdir(join(npm.repo, ".yarnrc"));
    const hn = await harness(npm.root, { async onRun() { return ok; } });
    const result = await hn.run();
    expect(result.privateInstall?.[0]).toMatchObject({ manager: "npm", outcome: "installed" });
    expect(hn.runs[0]!.args.some((value) => value.endsWith("/.yarnrc:ro"))).toBe(false);
  });

  it("a .yarnrc that is not a regular file refuses a yarn 1 repository (its rc cannot be covered), without running anything", async () => {
    const { root, repo } = await workspace({ "yarn.lock": "# yarn lockfile v1\n\n\"@acme/x@^1\":\n  resolved \"https://npm.pkg.github.com/download/@acme/x/1.0.0/abc\"\n", "real-yarnrc": "x\n" });
    await symlink(join(repo, "real-yarnrc"), join(repo, ".yarnrc"));
    const h = await harness(root, {});
    const result = await h.run();
    expect(result.privateInstall?.[0]).toMatchObject({ manager: "yarn1", outcome: "refused_npmrc_key" });
    expect(h.runs).toHaveLength(0);
  });

  it("a repository .npmrc with a ${NPM_TOKEN} auth line gets a DERIVED copy mounted over it, inside the container only; the host file is untouched", async () => {
    const original = "@acme:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=${NPM_TOKEN}\nengine-strict=true\n";
    const { root, repo } = await workspace({ "package-lock.json": LOCK_WITH_HOST, ".npmrc": original });
    let derived = "";
    let files: string[] = [];
    const h = await harness(root, { async onRun(context) { files = (await readdir(context.secretsDirectory)).sort(); derived = await readFile(join(context.secretsDirectory, files.find((name) => name.endsWith(".npmrc"))!), "utf8"); return ok; } });
    const result = await h.run();
    expect(result.privateInstall?.[0]?.outcome).toBe("installed");
    expect(await readFile(join(repo, ".npmrc"), "utf8")).toBe(original);
    expect(derived.match(/_authToken=/gu)).toHaveLength(1);
    expect(derived).not.toContain("${");
    expect(derived).toContain("engine-strict=true");
    expect(h.runs[0]!.args.some((value) => value === `${join(h.runs[0]!.secretsDirectory, files.find((name) => name.endsWith(".npmrc"))!)}:${join(repo, ".npmrc")}:ro`)).toBe(true);
  });
});

describe("what the registry answers decides the outcome, with no retry on the private signal", () => {
  const cases: Array<[string, RunReply[], string, number, number]> = [
    ["E401 from the host: the token was not accepted, once", [{ exitCode: 1, stdout: "", stderr: "npm error code E401\nnpm error 401 Unauthorized - GET https://npm.pkg.github.com/@acme%2fx" }], "untested_refused", 1, 0],
    ["E403 the same", [{ exitCode: 1, stdout: "", stderr: "npm error code E403\nnpm error 403 Forbidden - GET https://npm.pkg.github.com/@acme%2fx" }], "untested_refused", 1, 0],
    ["a host that is not on the install's egress list", [{ exitCode: 1, stdout: "", stderr: "npm error code ENOTFOUND\nnpm error getaddrinfo ENOTFOUND npm.pkg.github.com" }], "registry_unreachable", 1, 0],
    ["a network fault, retried ONCE", [{ exitCode: 1, stdout: "", stderr: "npm error code ETIMEDOUT" }, { exitCode: 1, stdout: "", stderr: "npm error code ETIMEDOUT" }], "failed_network", 2, 1],
    ["a network fault that the retry cures", [{ exitCode: 1, stdout: "", stderr: "npm error code ECONNRESET" }, ok], "installed", 2, 1],
    ["a container that ran out of time", [{ exitCode: null, stdout: "", stderr: "", timedOut: true }], "failed_timeout", 1, 0],
    ["a public registry's 401", [{ exitCode: 1, stdout: "", stderr: "npm error code E401\nnpm error 401 Unauthorized - GET https://registry.npmjs.org/x" }], "failed_public_registry", 1, 0],
  ];
  it.each(cases)("%s", async (_label, replies, outcome, runs, sleeps) => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root, { onRun: (context) => replies[context.calls - 1] ?? replies.at(-1)! });
    const result = await h.run();
    expect(result.privateInstall?.[0]?.outcome).toBe(outcome);
    expect(h.runs).toHaveLength(runs);
    expect(h.sleeps).toEqual(sleeps === 0 ? [] : [10_000]);
    // A per-repository outcome is recorded and never thrown; the token is gone whatever the outcome.
    expect(await readdir(h.secretsRoot)).toEqual([]);
  });

  it("a registry that echoes the Authorization header in its error body: the output is scrubbed before anything reads it", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root, {
      onRun: async (context) => {
        const token = (await readFile(userconfigOf(context), "utf8")).trim().split("=").at(-1)!;
        return { exitCode: 1, stdout: "", stderr: `npm error 401 Unauthorized - GET https://npm.pkg.github.com/x - {"authorization":"Bearer ${token}","again":"${Buffer.from(token).toString("base64")}"}` };
      },
    });
    const result = await h.run();
    expect(result.privateInstall?.[0]?.outcome).toBe("untested_refused");
    expect(h.runs[0]!.args.join(" ")).not.toMatch(/ghp_/u);
    expect(JSON.stringify([result, h.logs, h.diagnostics])).not.toMatch(/ghp_|Bearer/u);
  });

  it("the broker would not give the token, or gave one the step cannot write safely: a fixed outcome, nothing run", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const failing = await harness(root, { tokenError: true });
    expect((await failing.run()).privateInstall?.[0]?.outcome).toBe("failed_token_unavailable");
    for (const bad of ["ghp_ has a space inside it", "short", "ghp_\nsecond-line-setting=1"]) {
      const h = await harness(root, { token: bad });
      expect((await h.run()).privateInstall?.[0]?.outcome).toBe("refused_unsafe_token");
      expect(h.runs).toEqual([]);
    }
  });

  // Owner principle (2026-11-29): a missing token or a failed private install never blocks the task. The step answers, the repository is recorded as not installed with a plain sentence, and the preparation goes on.
  it("a missing or unobtainable token, or an install that fails, never throws: each is a recorded outcome with a plain sentence for the task and the pull request", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const cases: Array<[string, Awaited<ReturnType<typeof harness>>, string, string]> = [
      ["no token set", await harness(root), "untested_missing", "web: the company has no package token for this registry"],
      ["the broker could not read the company's settings", await harness(root), "untested_withheld", "web: Rovara could not read the company's package token settings for this run, so private packages were not installed"],
      ["the exchange refuses", await harness(root, { tokenError: true }), "failed_token_unavailable", "web: Rovara could not get the company's package token for this run"],
      ["the install fails", await harness(root, { onRun: async () => ({ exitCode: 1, stdout: "", stderr: "npm error something unexpected" }) }), "failed_unknown", "web: the install failed"],
    ];
    for (const [label, h, outcome, sentence] of cases) {
      const result = label === "no token set" ? await h.run({ registries: [] }) : label.startsWith("the broker could not read") ? await h.run({ registries: [], registriesWithheld: true }) : await h.run();
      expect(result.privateInstall?.map((entry) => entry.outcome), label).toEqual([outcome]);
      expect(h.diagnostics, label).toEqual([sentence]);
    }
  });

  it("an expired token is refused", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root);
    const result = await h.run({ options: { provider: () => Promise.resolve({ token: canary(), expiresAt: new Date(Date.now() - 1_000).toISOString() }) } });
    expect(result.privateInstall?.[0]?.outcome).toBe("refused_unsafe_token");
  });

  it("the bridge's /24 is retried at the next slot when another run holds it", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root, { networkCreate: (attempt) => (attempt === 0 ? { exitCode: 1, stdout: "", stderr: "Error response from daemon: Pool overlaps with other one on this address space" } : ok) });
    expect((await h.run()).privateInstall?.[0]?.outcome).toBe("installed");
    expect(h.calls.filter((call) => call[0] === "network" && call[1] === "create")).toHaveLength(2);
  });
});

describe("the fail-closed cases throw and taint; the token is gone anyway", () => {
  const plant = async (path: string, token: string): Promise<void> => { await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, `//npm.pkg.github.com/:_authToken=${token}\n`); };
  async function leakCase(where: (root: string, repo: string) => string): Promise<{ error: unknown; h: Harness }> {
    const { root, repo } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root, { async onRun(context) { await plant(where(root, repo), (await readFile(userconfigOf(context), "utf8")).trim().split("=").at(-1)!); return ok; } });
    const error = await h.run().then(() => undefined, (caught: unknown) => caught);
    return { error, h };
  }

  it.each([
    ["a copy in node_modules (a package's own .npmrc)", (_root: string, repo: string) => join(repo, "node_modules", "@acme", "x", ".npmrc")],
    ["a copy in the package cache", (root: string) => join(root, PACKAGE_CACHE_DIRECTORY, "npm", "_cacache", "index-v5", "ab")],
    ["a copy at the workspace root", (root: string) => join(root, "stray.txt")],
    ["a copy in an ignored file of the repository", (_root: string, repo: string) => join(repo, ".env.local")],
  ])("%s: RegistryTokenLeakError, the folder and the bridge are removed", async (_label, where) => {
    const { error, h } = await leakCase(where);
    expect(error).toBeInstanceOf(RegistryTokenLeakError);
    expect(await readdir(h.secretsRoot)).toEqual([]);
    expect(h.calls.some((call) => call[0] === "network" && call[1] === "rm")).toBe(true);
    expect((error as Error).message).not.toMatch(/ghp_/u);
    // The preparation may go on without the registry after it wipes the workspace: the error says why, in a fixed code.
    expect((error as RegistryTokenLeakError).skip).toEqual({ reason: "token_found" });
  });

  it("a tracked file the install changed: failed, tainted", async () => {
    const { root, repo } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root, { async onRun() { await writeFile(join(repo, "package-lock.json"), `${LOCK_WITH_HOST}\n`); return ok; } });
    const error = await h.run().then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RegistryTokenLeakError);
    expect((error as RegistryTokenLeakError).skip).toEqual({ reason: "history_changed" });
    expect(await readdir(h.secretsRoot)).toEqual([]);
  });

  it("a commit the install made: tainted", async () => {
    const { root, repo } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root, { async onRun() { await execFileAsync("git", ["-C", repo, "commit", "--quiet", "--allow-empty", "-m", "x"], { env: gitEnv }); return ok; } });
    await expect(h.run()).rejects.toBeInstanceOf(RegistryTokenLeakError);
  });

  it("a container that cannot be confirmed gone: tainted (it may still hold the token and write the workspace)", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root, { inspect: { exitCode: 0, stdout: "abc123\n", stderr: "" } });
    const error = await h.run().then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RegistryTokenLeakError);
    expect(await readdir(h.secretsRoot)).toEqual([]);
    // Not a stop the preparation goes on after: the container may still hold the token, and a new workspace does not change that.
    expect((error as RegistryTokenLeakError).skip).toBeUndefined();
  });

  it("a docker run that throws still removes the folder first", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root, { onRun: () => { throw new Error("daemon went away"); } });
    const result = await h.run();
    expect(result.privateInstall?.[0]?.outcome).toBe("failed_unknown");
    expect(await readdir(h.secretsRoot)).toEqual([]);
  });
});

describe("a resumed preparation", () => {
  it("does not install again a repository that is installed at the same lockfile; a changed lockfile or a missing node_modules installs again", async () => {
    const { root, repo } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const first = await harness(root);
    const done = (await first.run()).privateInstall!;
    await mkdir(join(repo, "node_modules"), { recursive: true });
    const again = await harness(root);
    const resumed = await again.run({ previous: done });
    expect(resumed.privateInstall).toEqual(done);
    expect(again.asked).toEqual([]);
    expect(again.calls).toEqual([]);
    const changedLockfile = await harness(root);
    expect((await changedLockfile.run({ previous: [{ ...done[0]!, lockfileSha256: "0".repeat(64) }] })).privateInstall?.[0]?.outcome).toBe("installed");
    expect(changedLockfile.runs).toHaveLength(1);
    const noModules = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const missing = await harness(noModules.root);
    await missing.run({ previous: done });
    expect(missing.runs).toHaveLength(1);
  });
});

describe("the registries are split by who holds the credential", () => {
  it("GitHub Packages entries are the install step's; CodeArtifact keeps N9's project-command path; none is lost", () => {
    const company = registries();
    const codeartifact: PrepareRegistry = { name: "internal-npm", kind: "codeartifact", format: "npm", url: "https://acme-123456789012.d.codeartifact.us-west-2.amazonaws.com/npm/shared/" };
    const split = splitRegistries([...company, codeartifact]);
    expect(split.company).toEqual(company);
    expect(split.others).toEqual([codeartifact]);
    expect(splitRegistries(undefined)).toEqual({ company: [], others: [] });
  });
});

describe("the worker says it has the install step only when the step is wired", () => {
  const source = async (path: string): Promise<string> => readFile(new URL(`../../packages/worker/src/${path}`, import.meta.url), "utf8");

  it("lists prepare.registries.companyInstallStep.v1 (exactly that name) and the invocation schema knows it", async () => {
    const { WORKER_IMPLEMENTED_FEATURES } = await import("../../packages/worker/src/implemented-features.js");
    const { WORKER_INVOCATION_FEATURES } = await import("../../packages/contracts/src/index.js");
    expect(WORKER_IMPLEMENTED_FEATURES as readonly string[]).toContain("prepare.registries.companyInstallStep.v1");
    expect(WORKER_INVOCATION_FEATURES as readonly string[]).toContain("prepare.registries.companyInstallStep.v1");
  });

  it("the feature is backed by wiring: main.ts hands every prepare the install options, and prepare runs the step before any devcontainer, test service or project command", async () => {
    const main = await source("main.ts");
    expect(main).toContain("privateInstall: privateInstallOptionsFor(");
    expect(main).toContain("readOnlyInstall: getReadyInstallOf(invocation.payload)");
    const prepare = await source("prepare.ts");
    const step = prepare.indexOf("await runPrivateInstallStep(");
    expect(step).toBeGreaterThan(0);
    for (const later of ["await ensureDevcontainer(", "await startPrepareTestServices(", "await runSetupSteps(", "await runReadiness("]) {
      expect(prepare.indexOf(later), later).toBeGreaterThan(step);
    }
    // The company's registries never reach N9's project-command path.
    expect(prepare).toContain("registries: projectRegistries");
    expect(prepare).not.toMatch(/registries:\s*options\.registries/u);
  });

  it("every sandbox start path calls the central guard (the setup network module is frozen byte for byte; its sandbox is a TaskSandbox, guarded there)", async () => {
    for (const file of ["task-sandbox.ts", "devcontainer.ts", "test-services-run.ts"]) {
      expect(await source(file), file).toContain("assertNoInstallSecrets(");
    }
  });
});

// ---- two registries: GitHub Packages and npmjs.com. Each token is built at runtime from a repeated character; the files the container is given are read while it runs, with the tokens redacted in every assertion.
describe("npmjs.com beside GitHub Packages", () => {
  const GITHUB = "npm.pkg.github.com", NPMJS = "registry.npmjs.org";
  const ghToken = ["ghp", "_", "g".repeat(36)].join(""), npToken = ["npm", "_", "n".repeat(36)].join("");
  const both = (): PrepareRegistry[] => prepareRegistriesOfCompany([{ host: GITHUB, scopes: ["@acme"] }, { host: NPMJS, scopes: ["@acme-npm", "@acme-two"] }]);
  const npmOnly = (): PrepareRegistry[] => prepareRegistriesOfCompany([{ host: NPMJS, scopes: ["@acme-npm"] }]);
  const NPM_LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/@acme-npm/x": { version: "1.0.0", resolved: "https://registry.npmjs.org/@acme-npm/x/-/x-1.0.0.tgz" } } }, null, 2);
  const BOTH_LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/@acme/x": { resolved: "https://npm.pkg.github.com/download/@acme/x/1.0.0/abc" }, "node_modules/@acme-npm/y": { resolved: "https://registry.npmjs.org/@acme-npm/y/-/y-1.0.0.tgz" } } }, null, 2);
  const tokens = (name: string): { token: string } => ({ token: name.startsWith("npmjs") ? npToken : ghToken });
  const redact = (text: string): string => text.replaceAll(ghToken, "<GITHUB>").replaceAll(npToken, "<NPM>");
  const provider = (asked: string[]) => (name: string) => { asked.push(name); return Promise.resolve(tokens(name)); };

  it("groups the company's registries by host: one token is asked for per host, by its first registry, with every scope of the host", () => {
    expect(holdingsOf(both())).toEqual([{ host: GITHUB, name: "ghnpm-1", scopes: ["@acme"] }, { host: NPMJS, name: "npmjs-1", scopes: ["@acme-npm", "@acme-two"] }]);
    expect(splitRegistries(both()).company).toHaveLength(3);
    expect(splitRegistries([...both(), { name: "internal", kind: "codeartifact", format: "npm", url: "https://x-123456789012.d.codeartifact.us-west-2.amazonaws.com/npm/shared/" }]).others).toHaveLength(1);
  });

  it("a repository that names a held npm scope runs the install with ONLY npmjs.com's token: the scope mapping, one host-keyed token line, the other host's token never fetched", async () => {
    const { root } = await workspace({ "package-lock.json": NPM_LOCK });
    const asked: string[] = [];
    let seen = "";
    const h = await harness(root, { async onRun(context) { seen = await readFile(userconfigOf(context), "utf8"); return ok; } });
    const result = await h.run({ registries: both(), options: { provider: provider(asked) } });
    expect(result.privateInstall).toEqual([expect.objectContaining({ repo: "web", host: NPMJS, manager: "npm", outcome: "installed" })]);
    expect(asked).toEqual(["npmjs-1"]);
    expect(redact(seen)).toBe("@acme-npm:registry=https://registry.npmjs.org/\n@acme-two:registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=<NPM>\n");
    expect(seen).not.toContain(ghToken);
    expect(await readdir(h.secretsRoot)).toEqual([]);
    expect(await filesCarrying(root, npToken)).toEqual([]);
    expect(JSON.stringify([result, h.logs, h.diagnostics, h.calls.map((call) => call.filter((arg) => !arg.includes("rovara-install-root")))])).not.toContain(npToken);
  });

  it("a repository that names both hosts gets both tokens, each on its own host's line and nowhere else; no log, diagnostic, result or workspace file holds either", async () => {
    const { root } = await workspace({ "package-lock.json": BOTH_LOCK, ".npmrc": "@acme:registry=https://npm.pkg.github.com/\n@acme-npm:registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=${NPM_TOKEN}\nengine-strict=true\n" });
    const asked: string[] = [];
    const files: Record<string, string> = {};
    const h = await harness(root, { async onRun(context) { for (const name of await readdir(context.secretsDirectory)) files[name] = await readFile(join(context.secretsDirectory, name), "utf8"); return ok; } });
    const result = await h.run({ registries: both(), options: { provider: provider(asked) } });
    expect(result.privateInstall?.[0]?.outcome).toBe("installed");
    expect(asked).toEqual(["ghnpm-1", "npmjs-1"]);
    expect(redact(Object.entries(files).find(([name]) => name.endsWith(".userrc"))![1])).toBe([
      "@acme:registry=https://npm.pkg.github.com/", "@acme-npm:registry=https://registry.npmjs.org/", "@acme-two:registry=https://registry.npmjs.org/",
      "//npm.pkg.github.com/:_authToken=<GITHUB>", "//registry.npmjs.org/:_authToken=<NPM>", "",
    ].join("\n"));
    expect(redact(Object.entries(files).find(([name]) => name.endsWith(".yarnrc"))![1])).toContain('"//registry.npmjs.org/:_authToken" "<NPM>"');
    const derived = Object.entries(files).filter(([name]) => name.endsWith(".npmrc"));
    expect(derived).toHaveLength(1);
    const text = redact(derived[0]![1]);
    expect(text).toContain("engine-strict=true");
    expect(text.split("\n").filter((line) => line.includes("_authToken"))).toEqual(["//npm.pkg.github.com/:_authToken=<GITHUB>", "//registry.npmjs.org/:_authToken=<NPM>"]);
    expect(text).not.toContain("${NPM_TOKEN}");
    expect(await readdir(h.secretsRoot)).toEqual([]);
    for (const token of [ghToken, npToken]) {
      expect(await filesCarrying(root, token)).toEqual([]);
      expect(JSON.stringify([result, h.logs, h.diagnostics])).not.toContain(token);
    }
  });

  it("a repository that names only GitHub Packages never gets npmjs.com's token (and the reverse), even when both are held", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const asked: string[] = [];
    let seen = "";
    const h = await harness(root, { async onRun(context) { seen = await readFile(userconfigOf(context), "utf8"); return ok; } });
    expect((await h.run({ registries: both(), options: { provider: provider(asked) } })).privateInstall?.[0]?.outcome).toBe("installed");
    expect(asked).toEqual(["ghnpm-1"]);
    expect(redact(seen)).toBe("@acme:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=<GITHUB>\n");
    expect(seen).not.toContain(npToken);
  });

  it("an ordinary npm repository that names no held scope is left alone: no token fetched, no Docker call", async () => {
    const { root } = await workspace({ "package-lock.json": JSON.stringify({ packages: { x: { resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.0.0.tgz" } } }) });
    const h = await harness(root);
    const asked: string[] = [];
    expect(await h.run({ registries: npmOnly(), options: { provider: provider(asked) } })).toEqual({});
    expect(asked).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it("a repository that names GitHub Packages when only npmjs.com is held is 'untested: missing' at once: nothing is fetched or run", async () => {
    const { root } = await workspace({ "package-lock.json": LOCK_WITH_HOST });
    const h = await harness(root);
    const asked: string[] = [];
    const result = await h.run({ registries: npmOnly(), options: { provider: provider(asked) } });
    expect(result.privateInstall?.[0]).toMatchObject({ repo: "web", host: GITHUB, outcome: "untested_missing" });
    expect(asked).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  // MUTANT H2: a repository's derived .npmrc gets every host of the step, not only the hosts that repository needs.
  it("in a two-repository step, the derived .npmrc of the repository that names only GitHub Packages carries GitHub's token line alone", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "rovara-private-install-")));
    for (const [name, files] of [["gh", { "package-lock.json": LOCK_WITH_HOST, ".npmrc": "engine-strict=true\n" }], ["np", { "package-lock.json": NPM_LOCK }]] as const) {
      const repo = join(root, "repo", name);
      await mkdir(repo, { recursive: true });
      await execFileAsync("git", ["init", "--quiet", "--initial-branch=main", repo], { env: gitEnv });
      for (const [file, text] of Object.entries(files)) await writeFile(join(repo, file), text);
      await execFileAsync("git", ["-C", repo, "add", "-A"], { env: gitEnv });
      await execFileAsync("git", ["-C", repo, "commit", "--quiet", "-m", "init"], { env: gitEnv });
    }
    const files: Record<string, string> = {};
    const h = await harness(root, { async onRun(context) { for (const name of await readdir(context.secretsDirectory)) files[name] = await readFile(join(context.secretsDirectory, name), "utf8"); return ok; } });
    const result = await h.run({ registries: both(), repositories: [{ name: "gh", path: "repo/gh" }, { name: "np", path: "repo/np" }], options: { provider: provider([]) } });
    expect((result.privateInstall ?? []).map((entry) => entry.outcome)).toEqual(["installed", "installed"]);
    const derived = Object.entries(files).filter(([name]) => name.endsWith(".npmrc")).map(([, text]) => redact(text));
    expect(derived).toHaveLength(1);
    expect(derived[0]!.split("\n").filter((line) => line.includes("_authToken"))).toEqual(["//npm.pkg.github.com/:_authToken=<GITHUB>"]);
  });

  // MUTANT H3: one npm userconfig / yarn rc for the whole step (every repository reads every host's token).
  it("in a two-repository step, each repository's own npm userconfig and yarn rc carry only its host's token: the GitHub-only repository's have no npmjs.com token line", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "rovara-private-install-")));
    for (const [name, files] of [["gh", { "package-lock.json": LOCK_WITH_HOST }], ["np", { "package-lock.json": NPM_LOCK }]] as const) {
      const repo = join(root, "repo", name);
      await mkdir(repo, { recursive: true });
      await execFileAsync("git", ["init", "--quiet", "--initial-branch=main", repo], { env: gitEnv });
      for (const [file, text] of Object.entries(files)) await writeFile(join(repo, file), text);
      await execFileAsync("git", ["-C", repo, "add", "-A"], { env: gitEnv });
      await execFileAsync("git", ["-C", repo, "commit", "--quiet", "-m", "init"], { env: gitEnv });
    }
    const seen: Array<{ workdir: string; userconfig: string; yarnrc: string }> = [];
    const h = await harness(root, { async onRun(context) {
      seen.push({ workdir: context.args[context.args.indexOf("--workdir") + 1]!, userconfig: redact(await readFile(userconfigOf(context), "utf8")), yarnrc: redact(await readFile(yarnrcOf(context), "utf8")) });
      return ok;
    } });
    const result = await h.run({ registries: both(), repositories: [{ name: "gh", path: "repo/gh" }, { name: "np", path: "repo/np" }], options: { provider: provider([]) } });
    expect((result.privateInstall ?? []).map((entry) => entry.outcome)).toEqual(["installed", "installed"]);
    const gh = seen.find((one) => one.workdir.endsWith(join("repo", "gh")))!, np = seen.find((one) => one.workdir.endsWith(join("repo", "np")))!;
    expect(gh.userconfig).toBe("@acme:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=<GITHUB>\n");
    expect(gh.yarnrc).not.toContain("<NPM>");
    expect(gh.yarnrc).not.toContain("registry.npmjs.org");
    expect(np.userconfig).toBe("@acme-npm:registry=https://registry.npmjs.org/\n@acme-two:registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=<NPM>\n");
    expect(np.yarnrc).not.toContain("<GITHUB>");
    expect(await readdir(h.secretsRoot)).toEqual([]);
  });

  // MUTANT Y2: the yarn 1 guard is not called (or only when the repository itself names npmjs.com): the npmjs.com token would go to pkg.com.
  it("yarn 1: a yarn.lock address at a host inside yarn's alias address (pkg.com) is refused before any token is fetched, while the company holds an npmjs.com token", async () => {
    const trap = '# yarn lockfile v1\n\n"@acme-npm/x@^1":\n  version "1.0.0"\n  resolved "https://pkg.com/@acme-npm/x/-/x-1.0.0.tgz#abc"\n"@acme/y@^1":\n  resolved "https://npm.pkg.github.com/download/@acme/y/1.0.0/abc"\n';
    const { root } = await workspace({ "yarn.lock": trap });
    const h = await harness(root);
    const asked: string[] = [];
    const result = await h.run({ registries: both(), options: { provider: provider(asked) } });
    expect(result.privateInstall?.[0]).toMatchObject({ repo: "web", manager: "yarn1", outcome: "refused_npmrc_key" });
    expect(asked).toEqual([]);
    expect(h.runs).toEqual([]);
    const clean = await workspace({ "yarn.lock": trap.replace("pkg.com", "registry.yarnpkg.com") });
    const fine = await harness(clean.root);
    expect((await fine.run({ registries: both(), options: { provider: provider([]) } })).privateInstall?.[0]?.outcome).toBe("installed");
    const ghOnly = await harness(root);
    expect((await ghOnly.run({ registries: prepareRegistriesOfCompany([{ host: GITHUB, scopes: ["@acme"] }]), options: { provider: provider([]) } })).privateInstall?.[0]?.outcome).toBe("installed");
  });

  it("one host's token that cannot be had records that reason for the repositories that need it; the others still install", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "rovara-private-install-")));
    for (const [name, files] of [["gh", { "package-lock.json": LOCK_WITH_HOST }], ["np", { "package-lock.json": NPM_LOCK }]] as const) {
      const repo = join(root, "repo", name);
      await mkdir(repo, { recursive: true });
      await execFileAsync("git", ["init", "--quiet", "--initial-branch=main", repo], { env: gitEnv });
      for (const [file, text] of Object.entries(files)) await writeFile(join(repo, file), text);
      await execFileAsync("git", ["-C", repo, "add", "-A"], { env: gitEnv });
      await execFileAsync("git", ["-C", repo, "commit", "--quiet", "-m", "init"], { env: gitEnv });
    }
    const h = await harness(root);
    const asked: string[] = [];
    const result = await h.run({
      registries: both(), repositories: [{ name: "gh", path: "repo/gh" }, { name: "np", path: "repo/np" }],
      options: { provider: (name) => { asked.push(name); return name.startsWith("npmjs") ? Promise.reject(new Error("no")) : Promise.resolve({ token: ghToken }); } },
    });
    expect(asked).toEqual(["ghnpm-1", "npmjs-1"]);
    expect(Object.fromEntries((result.privateInstall ?? []).map((entry) => [entry.repo, entry.outcome]))).toEqual({ gh: "installed", np: "failed_token_unavailable" });
    expect(h.runs).toHaveLength(1);
    expect(await readdir(h.secretsRoot)).toEqual([]);
  });

  it("a token that is not safe for a config line is refused for its host (nothing is written)", async () => {
    const { root } = await workspace({ "package-lock.json": NPM_LOCK });
    const h = await harness(root);
    const unsafe = ["npm", "_", "n".repeat(30), "\n", "evil=1"].join("");
    const result = await h.run({ registries: npmOnly(), options: { provider: () => Promise.resolve({ token: unsafe }) } });
    expect(result.privateInstall?.[0]?.outcome).toBe("refused_unsafe_token");
    expect(h.runs).toEqual([]);
  });

  it("a registry that refuses the npm token reads as 'untested_refused' (the token was tried), and the token is scrubbed from what the step read", async () => {
    const { root } = await workspace({ "package-lock.json": NPM_LOCK });
    const h = await harness(root, { onRun: () => ({ exitCode: 1, stdout: "", stderr: `npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@acme-npm%2fx\nnpm error using ${npToken}` }) });
    const result = await h.run({ registries: npmOnly(), options: { provider: provider([]) } });
    expect(result.privateInstall?.[0]?.outcome).toBe("untested_refused");
    expect(JSON.stringify([result, h.logs, h.diagnostics])).not.toContain(npToken);
  });
});
