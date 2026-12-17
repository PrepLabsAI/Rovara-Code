// The clean round's install recipes on the REAL worker image (issue 1 of PLAN-OPEN-ISSUES-1214: the clean proof re-run failed for pnpm and Poetry on beta). Until now only unit tests covered these recipes, so they passed while broken.
// Runs only when ROVARA_WORKER_IMAGE names a built worker image (CI: `agentx-worker:ci` from the worker-image job; a Mac: build environments/base/Dockerfile and run with colima's Docker). No beta, no spend.
//
// For each project shape the test does what a clean round does, with the production code and the production commands:
//   1. `planDependencies` over the checkout (the real plan);
//   2. `ensureDependencies`: the plan's PREFETCH commands in a fresh container WITH a network, over a copy of the checkout, then the entry's checks and storage (symbolic links, size, marker);
//   3. `placeDependencies` into a second fresh checkout, `prepareProofHome` and the proof environment (clean HOME), then the plan's INSTALL commands in a container with NO network (`--network none`);
//   4. a command that uses what was installed, still with no network.
// A failure names the step and carries the tool's own words, so the failing step of a recipe is read straight from the test's output (that is how the Poetry cause is named).
// Not covered here (the unit tests do): the runtime selector's PATH changes for a repository that pins another Node or Python.
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureDependencies, placeDependencies, planDependencies, type DependencyPlan, type PrefetchRun } from "../../packages/worker/src/dependency-store.js";
import { homeCacheEnvironment } from "../../packages/worker/src/home-cache.js";
import { PROOF_UNSET_ENVIRONMENT, prepareProofHome, proofEnvironment } from "../../packages/worker/src/proof-tools.js";
import { SANDBOX_UNSET_ENVIRONMENT } from "../../packages/worker/src/task-sandbox.js";

const execFileAsync = promisify(execFile);
const IMAGE = process.env.ROVARA_WORKER_IMAGE ?? "";
const COMMIT = "c".repeat(40);
const TEN_MINUTES = 10 * 60_000;

interface Ran { exitCode: number; output: string }
const tail = (text: string): string => text.trim().split("\n").slice(-25).join("\n");

/** Removes a tree a container made (it may belong to another user): `sudo` where the runner has it. */
async function removeTree(path: string): Promise<void> {
  await execFileAsync("chmod", ["-R", "u+w", path]).catch(() => undefined);
  await rm(path, { recursive: true, force: true }).catch(() => execFileAsync("sudo", ["-n", "rm", "-rf", path]).catch(() => undefined));
}

/**
 * One command in a new container of the worker image: the workspace mounted at its own path, every capability dropped, run as this host user (so the test can read and remove what the container wrote; the worker's own sandbox runs as uid 1000,
 * the image's `node`), the image's own PATH, and the variables a sandbox command gets. `network: "none"` is the round's offline install: the container has no interface but loopback.
 * `home`: a HOME folder that sits OUTSIDE `root` (the lockfile step's and the prefetch's), mounted at its own path too. Only what is mounted exists in the container: Docker makes the mount point's missing parents itself, owned by root and not
 * writable, so an unmounted sibling HOME can never be created there (corepack's mkdir got EACCES, uv could not open its cache, Poetry could not make its virtualenv). The round's container gets no extra mount: it sees its own folder only.
 */
async function inContainer(root: string, cwd: string, env: Record<string, string>, command: { executable: string; args: readonly string[] }, network: "bridge" | "none", unset: readonly string[] = [], home?: string): Promise<Ran> {
  const user = userInfo();
  const args = [
    "run", "--rm", "--network", network, "--user", `${String(user.uid)}:${String(user.gid)}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--volume", `${root}:${root}`, ...(home === undefined ? [] : ["--volume", `${home}:${home}`]), "--workdir", join(root, cwd), "--entrypoint", "/usr/bin/env", IMAGE,
    ...unset.flatMap((name) => ["-u", name]), ...Object.entries(env).map(([name, value]) => `${name}=${value}`), command.executable, ...command.args,
  ];
  try {
    const { stdout, stderr } = await execFileAsync("docker", args, { maxBuffer: 64 * 1024 * 1024, timeout: TEN_MINUTES });
    return { exitCode: 0, output: `${stdout}${stderr}` };
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean };
    return { exitCode: typeof failed.code === "number" ? failed.code : 1, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}${failed.killed === true ? "\n(timed out)" : ""}` };
  }
}
const sh = (line: string): { executable: string; args: readonly string[] } => ({ executable: "bash", args: ["-e", "-o", "pipefail", "-c", line] });

describe.runIf(IMAGE !== "")("the clean round's install recipes on the worker image", () => {
  const folders: string[] = [];
  let work: string;

  beforeAll(async () => {
    await execFileAsync("docker", ["image", "inspect", IMAGE]);
    work = await realpath(await mkdtemp(join(tmpdir(), "rovara-clean-recipes-")));
    folders.push(work);
    await execFileAsync("chmod", ["a+rwx", work]);
  }, 120_000);
  afterAll(async () => { for (const folder of folders.splice(0)) await removeTree(folder); }, 300_000);

  /** A new folder under the test's own, open to the container's user. */
  async function folder(name: string): Promise<string> {
    const made = join(work, name);
    await mkdir(made, { recursive: true });
    await execFileAsync("chmod", ["-R", "a+rwX", made]);
    return made;
  }
  async function copyOf(from: string, name: string): Promise<string> {
    const to = join(work, name);
    await cp(from, to, { recursive: true });
    await execFileAsync("chmod", ["-R", "a+rwX", to]);
    return to;
  }

  /** The files of a project, then its lockfile made by the image's own tool (needs the network: the lockfile is part of the project, not of the recipe under test). */
  async function project(name: string, files: Record<string, string>, lockCommand: string | undefined): Promise<string> {
    const root = await folder(name);
    for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); }
    await execFileAsync("chmod", ["-R", "a+rwX", root]);
    if (lockCommand !== undefined) {
      const home = await folder(`${name}-lock-home`);
      const made = await inContainer(root, ".", { HOME: home, COREPACK_HOME: join(home, "corepack"), COREPACK_ENABLE_AUTO_PIN: "0", XDG_CACHE_HOME: join(home, "cache") }, sh(lockCommand), "bridge", SANDBOX_UNSET_ENVIRONMENT, home);
      expect(made.exitCode, `making the lockfile of ${name}: ${tail(made.output)}`).toBe(0);
    }
    return root;
  }

  /** The production PrefetchRun's job, in this test's container: the plan's prefetch commands over a copy of the checkout, with the network and the sandbox's variables. */
  function prefetchRun(checkout: string): PrefetchRun {
    return {
      async run(plan: DependencyPlan) {
        const scratch = await folder(`prefetch-${plan.key.slice(0, 8)}-${String(Date.now())}`);
        const root = join(scratch, "ws");
        await cp(checkout, root, { recursive: true });
        await execFileAsync("chmod", ["-R", "a+rwX", scratch]);
        const home = await folder(`${scratch.split("/").at(-1)!}-home`);
        for (const command of plan.prefetch) {
          const ran = await inContainer(root, command.cwd, { HOME: home, ...homeCacheEnvironment(root), ...command.env }, command, "bridge", SANDBOX_UNSET_ENVIRONMENT, home);
          if (ran.exitCode !== 0) return { ok: false as const, reason: `the PREFETCH step \`${[command.executable, ...command.args].join(" ").slice(0, 120)}\` failed (exit ${String(ran.exitCode)}):\n${tail(ran.output)}` };
        }
        return { ok: true as const, root, cleanup: async () => { await removeTree(scratch); } };
      },
    };
  }

  /** The whole round trip for one project; returns what the check command printed. */
  async function roundTrip(name: string, checkout: string, verify: { executable: string; args: readonly string[] }): Promise<{ plan: DependencyPlan; installed: Ran[]; verified: Ran; round: string }> {
    const planned = await planDependencies({ checkoutRoot: checkout, repoPath: ".", image: IMAGE, commit: COMMIT });
    expect(planned.refused, `${name}: the plan was refused`).toBeUndefined();
    expect(planned.plans, `${name}: one plan`).toHaveLength(1);
    const plan = planned.plans[0]!;
    const store = await folder(`${name}-store`);
    const ensured = await ensureDependencies(store, plan, prefetchRun(checkout), { signal: AbortSignal.timeout(TEN_MINUTES), image: IMAGE });
    expect(ensured, `${name}: the entry (prefetch, then keeping its data) -> ${JSON.stringify(ensured)}`).toMatchObject({ ok: true });
    const round = await copyOf(checkout, `${name}-round`);
    await placeDependencies(store, plan, round);
    await execFileAsync("chmod", ["-R", "a+rwX", round]);
    // The round's own container: a clean HOME and the proof environment, as `sandboxCommandOptions(root, "proof")` gives every command, and NO network.
    await prepareProofHome(round);
    await execFileAsync("chmod", ["-R", "a+rwX", join(round, ".agentx-cache")]);
    const env = { ...homeCacheEnvironment(round), ...proofEnvironment(round, undefined) };
    const unset = [...SANDBOX_UNSET_ENVIRONMENT, ...PROOF_UNSET_ENVIRONMENT];
    const installed: Ran[] = [];
    for (const command of plan.install) {
      const ran = await inContainer(round, command.cwd, { ...env, ...command.env }, command, "none", unset);
      installed.push(ran);
      expect(ran.exitCode, `${name}: the OFFLINE INSTALL step \`${[command.executable, ...command.args].join(" ").slice(0, 120)}\` (no network) failed:\n${tail(ran.output)}`).toBe(0);
    }
    const verified = await inContainer(round, ".", env, verify, "none", unset);
    expect(verified.exitCode, `${name}: using the installed dependencies, offline:\n${tail(verified.output)}`).toBe(0);
    return { plan, installed, verified, round };
  }

  /** The round's container really has no way out: a request to the package registries fails there, and the same request from a container with a network gets through (so the probe is a probe). */
  async function assertOffline(round: string): Promise<void> {
    const probe = sh("curl -sS -m 8 -o /dev/null https://registry.npmjs.org/ && echo REACHED || echo OFFLINE");
    const without = await inContainer(round, ".", {}, probe, "none");
    expect(without.output, "a container with no network reached the registry").toContain("OFFLINE");
    const control = await inContainer(round, ".", {}, probe, "bridge");
    expect(control.output, "the control container (with a network) could not reach the registry, so the probe proves nothing").toContain("REACHED");
  }

  const NODE_CHECK = { executable: "node", args: ["-e", "const ms = require('ms'); if (ms('2 days') !== 172800000) process.exit(3); console.log('ms ok')"] };
  const PACKAGE_JSON = { name: "fx-clean", version: "1.0.0", private: true, dependencies: { ms: "2.1.3" } };

  it("pnpm with a packageManager pin (X4 shape): corepack runs the pinned pnpm, offline, and package.json is left as committed", async () => {
    const manifest = `${JSON.stringify({ ...PACKAGE_JSON, packageManager: "pnpm@12.29.0" }, null, 2)}\n`;
    const checkout = await project("pnpm-pinned", { "package.json": manifest }, "corepack pnpm install --lockfile-only");
    const { round, verified } = await roundTrip("pnpm-pinned", checkout, NODE_CHECK);
    expect(verified.output).toContain("ms ok");
    expect(await readFile(join(round, "package.json"), "utf8"), "corepack changed package.json").toBe(manifest);
    await assertOffline(round);
  }, 3 * TEN_MINUTES);

  it("pnpm with no packageManager field: corepack's last known good pnpm travels with the entry", async () => {
    const manifest = `${JSON.stringify(PACKAGE_JSON, null, 2)}\n`;
    const checkout = await project("pnpm-unpinned", { "package.json": manifest }, "corepack pnpm install --lockfile-only");
    const { round, verified } = await roundTrip("pnpm-unpinned", checkout, NODE_CHECK);
    expect(verified.output).toContain("ms ok");
    expect(await readFile(join(round, "package.json"), "utf8"), "corepack changed package.json").toBe(manifest);
  }, 3 * TEN_MINUTES);

  it("Poetry (X5 shape: [project] and [tool.poetry], a dev group, .python-version 3.12): a .venv from the entry, built offline with the interpreter Poetry used", async () => {
    const pyproject = [
      "[project]", 'name = "fx-py-poetry"', 'version = "0.1.0"', 'readme = "README.md"', 'requires-python = ">=3.12"', "dependencies = []", "",
      "[tool.poetry]", 'packages = [{ include = "fxpoetry", from = "src" }]', "",
      "[tool.poetry.group.dev.dependencies]", 'pytest = "^9.0"', "",
      "[tool.pytest.ini_options]", 'testpaths = ["tests"]', 'pythonpath = ["src"]', "",
      "[build-system]", 'requires = ["poetry-core>=2.0.0,<3.0.0"]', 'build-backend = "poetry.core.masonry.api"', "",
    ].join("\n");
    const checkout = await project("poetry", {
      "pyproject.toml": pyproject, "README.md": "# fx\n", ".python-version": "3.12\n",
      "src/fxpoetry/__init__.py": "def one():\n    return 1\n", "tests/test_one.py": "from fxpoetry import one\n\n\ndef test_one():\n    assert one() == 1\n",
    }, "poetry lock");
    const { round, verified } = await roundTrip("poetry", checkout, { executable: ".venv/bin/python", args: ["-m", "pytest", "-q"] });
    expect(verified.output).toMatch(/1 passed/u);
    // The .venv was made from the interpreter the prefetch used, not another one.
    const python = await inContainer(round, ".", {}, { executable: ".venv/bin/python", args: ["-c", "import sys; print(sys.version_info[:2])"] }, "none");
    expect(python.output).toContain("(3, 12)");
    await assertOffline(round);
  }, 3 * TEN_MINUTES);

  it("uv (uv.lock): the same cache links, `uv sync --frozen --offline`", async () => {
    const checkout = await project("uv", {
      "pyproject.toml": ['[project]', 'name = "fx-uv"', 'version = "0.1.0"', 'requires-python = ">=3.12"', 'dependencies = ["iniconfig"]', ""].join("\n"),
      ".python-version": "3.12\n",
    }, "uv lock");
    const { verified } = await roundTrip("uv", checkout, { executable: ".venv/bin/python", args: ["-c", "import iniconfig; print('iniconfig ok')"] });
    expect(verified.output).toContain("iniconfig ok");
  }, 3 * TEN_MINUTES);

  it("npm with no lockfile: `npm install --offline` from the prefetched cache", async () => {
    const checkout = await project("npm-unpinned", { "package.json": `${JSON.stringify(PACKAGE_JSON, null, 2)}\n` }, undefined);
    const { round, verified } = await roundTrip("npm-unpinned", checkout, NODE_CHECK);
    expect(verified.output).toContain("ms ok");
    await assertOffline(round);
  }, 3 * TEN_MINUTES);
});
