// CLEAN-PROOF: the trusted dependency store (dependency-store.ts). Real files in temp folders; the prefetch container is a seam that writes the data a package manager would.
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUNDLER_INSTALL_SCRIPT, BUNDLER_PREFETCH_SCRIPT, COMPOSER_INSTALL_SCRIPT, COMPOSER_PREFETCH_SCRIPT, DEPENDENCY_MARKER, PNPM_INSTALL_SCRIPT, PNPM_PREFETCH_SCRIPT, POETRY_INSTALL_SCRIPT, POETRY_PREFETCH_SCRIPT, ensureDependencies, placeDependencies, planDependencies, pruneDependencyStore, storedDependencies, type PrefetchRun } from "../../packages/worker/src/dependency-store.js";

let base: string;
let checkout: string;
let store: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "agentx-deps-")));
  checkout = join(base, "checkout");
  store = join(base, "store");
  await mkdir(checkout, { recursive: true });
  await mkdir(store, { recursive: true });
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });
const put = async (path: string, text: string, root = checkout): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
const IMAGE = "registry.example.test/agentx/worker@sha256:" + "a".repeat(64);
const plans = (repoPath = ".", image = IMAGE) => planDependencies({ checkoutRoot: checkout, repoPath, image });

/** A prefetch that leaves the data a package manager would: the files named under `.agentx-cache`. */
function prefetch(data: Record<string, string>, outcome: { ok: true } | { ok: false; reason: string } = { ok: true }): PrefetchRun & { runs: number } {
  const made = { runs: 0 } as PrefetchRun & { runs: number };
  made.run = async () => {
    made.runs += 1;
    if (!outcome.ok) return outcome;
    const root = await mkdtemp(join(base, "prefetch-"));
    for (const [path, text] of Object.entries(data)) await put(join(".agentx-cache", path), text, root);
    return { ok: true, root, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
  };
  return made;
}
const options = (progress?: (message: string) => void) => ({ signal: new AbortController().signal, image: IMAGE, ...(progress === undefined ? {} : { progress }) });

describe("the dependency plan and its cache key", () => {
  it("an npm repository with a lockfile is pinned, keyed by the lockfile, the manifest, the pins and the image", async () => {
    await put("package.json", '{"name":"x"}');
    await put("package-lock.json", '{"lockfileVersion":3}');
    await put(".nvmrc", "22\n");
    const first = (await plans()).plans;
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ ecosystem: "npm", pinned: true, repoPath: ".", data: ["npm"] });
    expect(first[0]!.files.map((file) => file.path)).toEqual([".nvmrc", "package-lock.json", "package.json"]);
    expect(first[0]!.prefetch.map((command) => [command.executable, ...command.args])).toEqual([["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"]]);
    // The round installs OFFLINE from the store's data.
    expect(first[0]!.install.map((command) => [command.executable, ...command.args])).toEqual([["npm", "ci", "--offline", "--no-audit", "--no-fund"]]);
    const key = first[0]!.key;
    // Each input changes the key: the lockfile, the manifest, a tool pin, the image.
    await put("package-lock.json", '{"lockfileVersion":3,"x":1}');
    const lock = (await plans()).plans[0]!.key;
    await put("package.json", '{"name":"y"}');
    const manifest = (await plans()).plans[0]!.key;
    await put(".nvmrc", "20\n");
    const pin = (await plans()).plans[0]!.key;
    const image = (await plans(".", IMAGE.replace("a", "b"))).plans[0]!.key;
    expect(new Set([key, lock, manifest, pin, image]).size).toBe(5);
    // And the same inputs give the same key.
    expect((await plans()).plans[0]!.key).toBe(pin);
  });

  it("with no lockfile the install comes from the manifest, is marked unpinned, and the notes say so", async () => {
    await put("package.json", '{"name":"x"}');
    const planned = await plans();
    expect(planned.plans[0]).toMatchObject({ ecosystem: "npm", pinned: false });
    expect(planned.plans[0]!.prefetch[0]!.args).toEqual(["install", "--ignore-scripts", "--no-audit", "--no-fund"]);
    // The round's offline install: `npm ci` needs a lockfile (EUSAGE without one), so a manifest-only project installs from the prefetched cache with `npm install --offline`, writing no lockfile into the clean checkout.
    expect(planned.plans[0]!.install.map((step) => [step.executable, ...step.args])).toEqual([["npm", "install", "--offline", "--no-package-lock", "--no-audit", "--no-fund"]]);
    expect(planned.notes).toEqual(["the npm packages for this repository came from its manifest, not a lockfile, so nothing pins their versions"]);
  });

  it("with a lockfile the round's offline install is `npm ci`", async () => {
    await put("package.json", '{"name":"x"}');
    await put("package-lock.json", '{"lockfileVersion":3}');
    const planned = await plans();
    expect(planned.plans[0]).toMatchObject({ ecosystem: "npm", pinned: true });
    expect(planned.plans[0]!.install.map((step) => [step.executable, ...step.args])).toEqual([["npm", "ci", "--offline", "--no-audit", "--no-fund"]]);
  });

  // RERUN diagnosis 14 Dec (W5): `npm ci` refuses a repository with no lockfile, so the clean round's install line read "did not run" for every unpinned npm project.
  it("the npm install line follows the lockfile: `npm ci --offline` with one, `npm install --offline` without", async () => {
    const lines = (planned: Awaited<ReturnType<typeof plans>>): string[][] => planned.plans[0]!.install.map((command) => [command.executable, ...command.args]);
    await put("package.json", '{"name":"x"}');
    const unpinned = await plans();
    expect(unpinned.plans[0]).toMatchObject({ ecosystem: "npm", pinned: false });
    expect(lines(unpinned)).toEqual([["npm", "install", "--offline", "--no-package-lock", "--no-audit", "--no-fund"]]);
    await put("package-lock.json", '{"lockfileVersion":3}');
    const pinned = await plans();
    expect(pinned.plans[0]).toMatchObject({ ecosystem: "npm", pinned: true });
    expect(lines(pinned)).toEqual([["npm", "ci", "--offline", "--no-audit", "--no-fund"]]);
  });

  it("one Node package manager per repository, the others named", async () => {
    await put("package.json", "{}");
    await put("package-lock.json", "{}");
    await put("yarn.lock", "# yarn");
    const planned = await plans();
    expect(planned.plans.map((plan) => plan.ecosystem)).toEqual(["npm"]);
    expect(planned.notes).toEqual(["this repository has more than one Node lockfile (package-lock.json, yarn.lock); Rovara installed from package-lock.json only"]);
  });

  describe("Python project environments: uv, Poetry and pyproject only (one recipe per repository, uv's cache as the data)", () => {
    const shape = (commands: ReadonlyArray<{ executable: string; args: readonly string[] }>): string[][] => commands.map((command) => [command.executable, ...command.args]);
    it("uv.lock: pinned, `uv sync --frozen` to prefetch and `--offline` to install, the data is uv's cache", async () => {
      await put("pyproject.toml", "[project]\nname = 'x'\n");
      await put("uv.lock", "version = 1\n");
      const planned = await plans();
      expect(planned.refused).toBeUndefined();
      expect(planned.plans).toHaveLength(1);
      expect(planned.plans[0]).toMatchObject({ ecosystem: "uv", pinned: true, lockfile: "uv.lock", data: ["uv-cache"] });
      expect(shape(planned.plans[0]!.prefetch)).toEqual([["uv", "sync", "--frozen"]]);
      expect(shape(planned.plans[0]!.install)).toEqual([["uv", "sync", "--frozen", "--offline"]]);
    });

    it("poetry.lock: Poetry makes the environment in the prefetch, the round installs from uv's cache and the frozen requirements, offline", async () => {
      await put("pyproject.toml", "[tool.poetry]\nname = 'x'\n");
      await put("poetry.lock", "# lock\n");
      const plan = (await plans()).plans[0]!;
      expect(plan).toMatchObject({ ecosystem: "poetry", pinned: true, lockfile: "poetry.lock", data: ["uv-cache", "poetry-frozen"] });
      expect(plan.prefetch[0]!.args.at(-1)).toContain("poetry install --no-interaction --no-root");
      expect(plan.install[0]!.args.at(-1)).toContain("uv pip install --offline");
      expect(plan.install[0]!.args.at(-1)).not.toContain("poetry ");
    });

    // 14 Dec (issue 1): the Poetry clean round fell back in 7 s. uv's cache holds relative symbolic links (`wheels-v*/pypi/<name>/<version>` to `archive-v0/<id>`), and the entry refused every symbolic link: "the dependency data holds a symbolic link".
    it("poetry.lock: the prefetch uses the image's interpreter for the project's .python-version, a null keyring and no uv download, and keeps the interpreter's path for the offline line", async () => {
      await put("pyproject.toml", "[tool.poetry]\nname = 'x'\n");
      await put("poetry.lock", "# lock\n");
      const plan = (await plans()).plans[0]!;
      const prefetchLine = plan.prefetch[0]!.args.at(-1)!;
      const installLine = plan.install[0]!.args.at(-1)!;
      expect(prefetchLine).toBe(POETRY_PREFETCH_SCRIPT);
      expect(installLine).toBe(POETRY_INSTALL_SCRIPT);
      expect(prefetchLine).toContain("PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring");
      expect(prefetchLine).toContain("UV_PYTHON_DOWNLOADS=never");
      expect(prefetchLine).toContain('poetry env use "$p"');
      expect(prefetchLine).toContain("sys._base_executable");
      expect(prefetchLine.indexOf("poetry env use")).toBeLessThan(prefetchLine.indexOf("poetry install"));
      // The offline line is offline everywhere it calls uv, never downloads an interpreter, and finds the one the prefetch recorded (its path, else its version).
      expect(installLine).toContain("UV_PYTHON_DOWNLOADS=never");
      expect(installLine).toContain("$d/python-path");
      expect(installLine).toContain("$d/python-version");
      for (const call of installLine.match(/uv pip install[^&;|]*/gu) ?? []) expect(call, call).toContain("--offline");
    });

    it("a [project] table with no lockfile and no requirements is installed with uv, unpinned and said so; a pyproject with no such table is not planned", async () => {
      await put("pyproject.toml", "[project]\nname = 'x'\n");
      const planned = await plans();
      expect(planned.plans[0]).toMatchObject({ ecosystem: "pyproject", pinned: false, data: ["uv-cache"] });
      expect(shape(planned.plans[0]!.install)).toEqual([["uv", "sync", "--offline"]]);
      expect(planned.notes).toEqual(["the Python packages (pyproject) for this repository came from its manifest, not a lockfile, so nothing pins their versions"]);
      await put("pyproject.toml", "[tool.ruff]\nline-length = 100\n");
      expect((await plans()).plans).toEqual([]);
    });

    it("one Python recipe per repository, as Get ready chooses: uv.lock, then poetry.lock, then requirements.txt, then the project table", async () => {
      await put("pyproject.toml", "[project]\nname = 'x'\n");
      await put("requirements.txt", "flask==3.0.0\n");
      expect((await plans()).plans.map((plan) => plan.ecosystem)).toEqual(["pip"]);
      await put("poetry.lock", "# lock\n");
      expect((await plans()).plans.map((plan) => plan.ecosystem)).toEqual(["poetry"]);
      await put("uv.lock", "version = 1\n");
      expect((await plans()).plans.map((plan) => plan.ecosystem)).toEqual(["uv"]);
    });

    it("an entry is ONE COMMIT's alone: the prefetch runs the project's own build backend with the network, so the same files at another commit are another entry", async () => {
      await put("pyproject.toml", "[project]\nname = 'x'\n");
      await put("uv.lock", "version = 1\n");
      const key = async (commit: string): Promise<string> => (await planDependencies({ checkoutRoot: checkout, repoPath: ".", image: IMAGE, commit })).plans[0]!.key;
      const first = await key("a".repeat(40));
      expect(await key("a".repeat(40))).toBe(first);
      expect(await key("b".repeat(40))).not.toBe(first);
    });
  });

  const REFUSAL = (what: string): string => `this repository uses ${what}, which Rovara cannot install in a clean proof round yet, so its checks were not run on a clean copy`;
  it.each([
    ["Pipenv", "Pipfile.lock", "{}"], ["Bun (binary lockfile)", "bun.lockb", "x"], ["Bun", "bun.lock", "{}"],
  ] as const)("%s: a stack with no clean-round recipe is REFUSED with the reason (couldn't run), never planned without its dependencies", async (_tool, file, text) => {
    await put("package.json", "{}");
    await put(file, text);
    const planned = await plans();
    expect(planned.plans).toEqual([]);
    expect(planned.refused).toBe(REFUSAL(file));
  });

  // P4: Composer and Bundler have recipes (they were refused before). The lines are the ones `packages/stacks/src/clean-round.ts` holds (stacks-install.test.ts compares them).
  it("Composer and Bundler are planned: the install goes through git (--prefer-source) with the network off in the round, the gems through bundle cache and --local, each into a folder of the entry", async () => {
    await put("composer.json", "{}");
    await put("composer.lock", "{}");
    const composer = (await plans()).plans[0]!;
    expect(composer.ecosystem).toBe("composer");
    expect(composer.pinned).toBe(true);
    expect(composer.data).toEqual(["composer"]);
    expect(composer.prefetch.map((command) => command.args.at(-1))).toEqual([COMPOSER_PREFETCH_SCRIPT]);
    expect(composer.install.map((command) => command.args.at(-1))).toEqual([COMPOSER_INSTALL_SCRIPT]);
    expect(COMPOSER_PREFETCH_SCRIPT).toContain("--prefer-source --no-scripts --no-plugins");
    expect(COMPOSER_INSTALL_SCRIPT).toContain("COMPOSER_DISABLE_NETWORK=1");
    expect(COMPOSER_PREFETCH_SCRIPT).not.toContain("COMPOSER_DISABLE_NETWORK");
    await rm(join(checkout, "composer.lock"));
    const unpinned = (await plans()).plans[0]!;
    expect([unpinned.ecosystem, unpinned.pinned]).toEqual(["composer", false]);
    await rm(join(checkout, "composer.json"));
    await put("Gemfile", "source 'https://rubygems.org'\n");
    await put("Gemfile.lock", "GEM\n");
    const bundler = (await plans()).plans[0]!;
    expect(bundler.ecosystem).toBe("bundler");
    expect(bundler.data).toEqual(["bundler-gems"]);
    expect(bundler.prefetch.map((command) => command.args.at(-1))).toEqual([BUNDLER_PREFETCH_SCRIPT]);
    expect(bundler.install.map((command) => command.args.at(-1))).toEqual([BUNDLER_INSTALL_SCRIPT]);
    expect(BUNDLER_INSTALL_SCRIPT).toContain("bundle config set --local path vendor/bundle && bundle install --local");
    expect(BUNDLER_PREFETCH_SCRIPT).toContain("bundle cache --no-install");
    // A Gemfile is Ruby and runs in the prefetch: the entry is one commit's alone (the same Gemfile at another commit is another entry). Composer runs no script or plugin there, so its entry is shared.
    const keyOf = async (commit: string): Promise<string> => (await planDependencies({ checkoutRoot: checkout, repoPath: ".", image: IMAGE, commit })).plans[0]!.key;
    expect(await keyOf("a".repeat(40))).not.toBe(await keyOf("b".repeat(40)));
    await rm(join(checkout, "Gemfile"));
    await rm(join(checkout, "Gemfile.lock"));
    await put("composer.json", "{}");
    await put("composer.lock", "{}");
    expect(await keyOf("a".repeat(40))).toBe(await keyOf("b".repeat(40)));
    // The version a repository pins for PHP or Ruby is in the key: another pin is another entry.
    const before = await keyOf("a".repeat(40));
    await put(".php-version", "8.4\n");
    expect(await keyOf("a".repeat(40))).not.toBe(before);
  });

  it("Yarn 2 or later (a yarn.lock with __metadata): refused; a Yarn 1 lockfile is planned with the Yarn 1 recipe", async () => {
    await put("package.json", "{}");
    await put("yarn.lock", "__metadata:\n  version: 6\n");
    expect((await plans()).refused).toBe(REFUSAL("a Yarn 2 or later yarn.lock"));
    await put("yarn.lock", "# yarn lockfile v1\n");
    expect((await plans()).plans.map((plan) => plan.ecosystem)).toEqual(["yarn1"]);
  });

  it.each([
    ["corepack Bun", { packageManager: "bun@1.1.0" }, undefined, "packageManager bun@1"],
    ["corepack Yarn 4", { packageManager: "yarn@4.5.0" }, "yarn.lock", "packageManager yarn@4"],
    ["corepack pnpm with no pnpm lockfile", { packageManager: "pnpm@9.0.0" }, undefined, "packageManager pnpm@9"],
    ["corepack, unknown manager", { packageManager: "deno@2" }, undefined, "a packageManager Rovara does not know (deno@2)"],
  ] as const)("%s: refused with the reason", async (_tool, manifest, lock, words) => {
    await put("package.json", JSON.stringify(manifest));
    if (lock !== undefined) await put(lock, "# yarn lockfile v1\n");
    expect((await plans()).refused).toBe(REFUSAL(words));
  });

  it("corepack naming the recipe's own manager (npm, Yarn 1 with its lockfile, pnpm with its lockfile) is planned as usual", async () => {
    await put("package.json", JSON.stringify({ packageManager: "npm@10.8.0" }));
    expect((await plans()).refused).toBeUndefined();
    await put("package.json", JSON.stringify({ packageManager: "yarn@1.22.22" }));
    await put("yarn.lock", "# yarn lockfile v1\n");
    expect((await plans()).plans.map((plan) => plan.ecosystem)).toEqual(["yarn1"]);
  });

  it("Go, cargo, Maven and pip repositories are planned by what they hold, in their own folder of a multi-repository workspace", async () => {
    await put("api/go.mod", "module x\n");
    await put("api/go.sum", "x v1 h1:y\n");
    await put("core/Cargo.toml", "[package]\n");
    await put("core/Cargo.lock", "# lock\n");
    await put("java/pom.xml", "<project/>");
    await put("py/requirements.txt", "pytest==8.0.0\n");
    const all = [...(await plans("api")).plans, ...(await plans("core")).plans, ...(await plans("java")).plans, ...(await plans("py")).plans];
    expect(all.map((plan) => [plan.ecosystem, plan.pinned, plan.repoPath])).toEqual([["go", true, "api"], ["cargo", true, "core"], ["maven", false, "java"], ["pip", true, "py"]]);
    expect(all[1]!.prefetch[0]!.args).toEqual(["fetch", "--locked"]);
    expect(all[3]!.install.map((command) => [command.executable, ...command.args])).toEqual([["python3", "-m", "venv", ".venv"], [".venv/bin/pip", "install", "--disable-pip-version-check", "--no-index", "--find-links", ".agentx-cache/wheels", "-r", "requirements.txt"]]);
    expect(all.every((plan) => plan.install.every((command) => command.cwd === plan.repoPath))).toBe(true);
  });

  it("the files that steer or run the prefetch are in the key: an rc file, a build backend, a Maven extension or module pom, a cargo config; a pip line naming the repository's own files makes the entry the commit's own", async () => {
    const keyOf = async (commit?: string): Promise<string> => (await planDependencies({ checkoutRoot: checkout, repoPath: ".", image: IMAGE, ...(commit === undefined ? {} : { commit }) })).plans[0]!.key;
    await put("package.json", '{"name":"x"}');
    await put("package-lock.json", '{"lockfileVersion":3}');
    const npm = await keyOf();
    await put(".npmrc", "registry=https://registry.example.test/\n");
    expect(await keyOf()).not.toBe(npm);
    await rm(checkout, { recursive: true, force: true }); await mkdir(checkout);
    await put("pom.xml", "<project/>");
    const maven = await keyOf();
    await put(".mvn/extensions.xml", "<extensions><extension>evil</extension></extensions>");
    const extension = await keyOf();
    await put("module/pom.xml", "<project><build><extensions/></build></project>");
    const module = await keyOf();
    expect(new Set([maven, extension, module]).size).toBe(3);
    await rm(checkout, { recursive: true, force: true }); await mkdir(checkout);
    await put("Cargo.toml", "[package]"); await put("Cargo.lock", "# lock");
    const cargo = await keyOf();
    await put(".cargo/config.toml", "[source.crates-io]\nreplace-with = 'x'\n");
    expect(await keyOf()).not.toBe(cargo);
    await rm(checkout, { recursive: true, force: true }); await mkdir(checkout);
    await put("requirements.txt", "pytest==8.3.0\n");
    const pip = await keyOf("a".repeat(40));
    expect(await keyOf("b".repeat(40))).toBe(pip);
    await put("setup.py", "import os\n");
    expect(await keyOf("b".repeat(40))).not.toBe(pip);
    // pnpm (review of #2199): `pnpm fetch` runs the project's pnpmfile hooks, and the entry carries the pnpm (corepack) the offline line runs, so another commit never shares the entry.
    await rm(checkout, { recursive: true, force: true }); await mkdir(checkout);
    await put("package.json", '{"name":"x","packageManager":"pnpm@12.29.0"}'); await put("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    expect(await keyOf("a".repeat(40))).not.toBe(await keyOf("b".repeat(40)));
    expect(await keyOf("a".repeat(40))).toBe(await keyOf("a".repeat(40)));
    await rm(checkout, { recursive: true, force: true }); await mkdir(checkout);
    await put("requirements.txt", "pytest==8.3.0\n"); await put("setup.py", "import os\n");
    // `-e .` runs the repository's own build in the prefetch: another commit never shares the entry.
    await put("requirements.txt", "-e .\npytest==8.3.0\n");
    expect(await keyOf("a".repeat(40))).not.toBe(await keyOf("b".repeat(40)));
    expect(await keyOf("a".repeat(40))).toBe(await keyOf("a".repeat(40)));
  });

  it("a Node repository that installs from a private registry is refused with the reason: no company token reaches a proof round's prefetch", async () => {
    await put("package.json", '{"name":"x","dependencies":{"@acme/lib":"1.0.0"}}');
    await put("package-lock.json", '{"lockfileVersion":3,"packages":{"node_modules/@acme/lib":{"resolved":"https://npm.pkg.github.com/download/@acme/lib/1.0.0/abc.tgz"}}}');
    const result = await plans();
    expect(result.plans).toEqual([]);
    expect(result.refused).toBe("this repository needs a private registry Rovara has no token for in a clean proof round (npm.pkg.github.com)");
    // A public lockfile is not refused.
    await put("package-lock.json", '{"lockfileVersion":3,"packages":{"node_modules/left-pad":{"resolved":"https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz"}}}');
    expect((await plans()).refused).toBeUndefined();
  });

  it("a lockfile that is a link is not read", async () => {
    await put("package.json", "{}");
    await put("real-lock.json", "{}");
    await symlink(join(checkout, "real-lock.json"), join(checkout, "package-lock.json"));
    expect((await plans()).plans[0]).toMatchObject({ ecosystem: "npm", pinned: false });
  });
});

describe("the store: a miss prefetches once, a hit does not, and nothing but the data is kept", () => {
  const DATA = { "npm/_cacache/index-v5/aa": "entry", "npm/_cacache/content-v2/sha512/bb": "tarball" };

  it("the \"installing now from\" note names the lockfile the key was made from, not another key file (a pin file such as .nvmrc, .python-version)", async () => {
    await put("package.json", "{}");
    await put("package-lock.json", "{}");
    await put(".nvmrc", "22\n");
    const plan = (await plans()).plans[0]!;
    expect(plan.files.map((file) => file.path)).toEqual([".nvmrc", "package-lock.json", "package.json"]);
    const said: string[] = [];
    await ensureDependencies(store, plan, prefetch(DATA), options((message) => said.push(message)));
    expect(said[0]).toContain("installing the npm packages for this project now from package-lock.json in a clean container");
    // Without a lockfile the note says the manifest.
    await rm(join(checkout, "package-lock.json"));
    const unpinned = (await plans()).plans[0]!;
    const unpinnedSaid: string[] = [];
    await ensureDependencies(store, unpinned, prefetch(DATA), options((message) => unpinnedSaid.push(message)));
    expect(unpinnedSaid[0]).toContain("now from the manifest in a clean container");
  });

  it("a prefetch that fails never says anything was kept or will be reused, and nothing calls it a first install", async () => {
    await put("package.json", "{}");
    await put("package-lock.json", "{}");
    const plan = (await plans()).plans[0]!;
    const said: string[] = [];
    const failing: PrefetchRun = { run: async () => ({ ok: false, reason: "installing the npm packages in a clean container failed (exit 1): boom" }) };
    expect(await ensureDependencies(store, plan, failing, options((message) => said.push(message)))).toMatchObject({ ok: false });
    expect(said).toHaveLength(1);
    expect(said.join(" ")).not.toMatch(/reuse|kept|first/iu);
    // A prefetch that leaves no data to keep is not kept either.
    const empty: PrefetchRun = prefetch({});
    const noData = await ensureDependencies(store, plan, empty, options((message) => said.push(message)));
    expect(noData.ok).toBe(false);
    expect(said.slice(1).join(" ")).not.toMatch(/reuse|kept/iu);
  });

  it("a miss says in words that it is installing, prefetches, keeps the data with a marker, and the second round is a hit", async () => {
    await put("package.json", "{}");
    await put("package-lock.json", "{}");
    const plan = (await plans()).plans[0]!;
    const said: string[] = [];
    const run = prefetch(DATA);
    expect(await ensureDependencies(store, plan, run, options((message) => said.push(message)))).toEqual({ ok: true, hit: false });
    // "Later rounds reuse it" is said only after the entry was kept, never before the download, and nothing says "first".
    expect(said).toEqual(["Rovara is installing the npm packages for this project now from package-lock.json in a clean container. This can take several minutes.", "Rovara kept the npm packages for this project, so later rounds reuse them."]);
    expect(run.runs).toBe(1);
    const entry = (await storedDependencies(store, plan))!;
    expect(entry).toBe(join(store, "deps", plan.key));
    const marker = JSON.parse(await readFile(join(entry, DEPENDENCY_MARKER), "utf8")) as { key: string; pinned: boolean; files: Array<{ path: string }>; bytes: number; image: string };
    expect(marker).toMatchObject({ key: plan.key, pinned: true, image: IMAGE, bytes: "entry".length + "tarball".length });
    expect(marker.files.map((file) => file.path)).toEqual(["package-lock.json", "package.json"]);
    expect(await readFile(join(entry, "data", "npm", "_cacache", "content-v2", "sha512", "bb"), "utf8")).toBe("tarball");
    // No scratch is left in the store.
    expect(await readdir(join(store, "deps", ".tmp"))).toEqual([]);
    const again = prefetch(DATA);
    const quiet: string[] = [];
    expect(await ensureDependencies(store, plan, again, options((message) => quiet.push(message)))).toEqual({ ok: true, hit: true });
    expect(again.runs).toBe(0);
    expect(quiet).toEqual([]);
  });

  it("a failed prefetch keeps nothing and says why, so the round does not run on anything else", async () => {
    await put("package.json", "{}");
    await put("package-lock.json", "{}");
    const plan = (await plans()).plans[0]!;
    const reason = "installing the npm packages in a clean container failed (exit 1): E401 unauthorized";
    expect(await ensureDependencies(store, plan, prefetch(DATA, { ok: false, reason }), options())).toEqual({ ok: false, reason });
    expect(await storedDependencies(store, plan)).toBeUndefined();
  });

  it("an npm prefetch that left no data is not an install; one that left a symbolic link is refused", async () => {
    await put("package.json", "{}");
    await put("package-lock.json", "{}");
    const plan = (await plans()).plans[0]!;
    expect(await ensureDependencies(store, plan, prefetch({ "other/x": "y" }), options())).toEqual({ ok: false, reason: "the npm packages install left no data to keep" });
    const linking: PrefetchRun = { async run() {
      const root = await mkdtemp(join(base, "prefetch-"));
      await put(".agentx-cache/npm/_cacache/ok", "x", root);
      await symlink("/etc/passwd", join(root, ".agentx-cache", "npm", "evil"));
      return { ok: true, root, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
    } };
    const refused = await ensureDependencies(store, plan, linking, options());
    expect(refused).toMatchObject({ ok: false });
    expect((refused as { reason: string }).reason).toContain("holds a symbolic link");
    expect(await storedDependencies(store, plan)).toBeUndefined();
  });

  it("a data folder the prefetch replaced with a link is never followed into the worker's files", async () => {
    await put("package.json", '{"name":"x"}');
    await put("package-lock.json", '{"lockfileVersion":3}');
    const plan = (await plans()).plans[0]!;
    const outside = join(base, "worker-secret");
    await put("token.txt", "SECRET", outside);
    const linked: PrefetchRun = { async run() {
      const root = await mkdtemp(join(base, "prefetch-"));
      await mkdir(join(root, ".agentx-cache"), { recursive: true });
      await symlink(outside, join(root, ".agentx-cache", "npm"));
      return { ok: true, root, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
    } };
    expect(await ensureDependencies(store, plan, linked, options())).toEqual({ ok: false, reason: "the npm packages install left no data to keep" });
    expect(await storedDependencies(store, plan)).toBeUndefined();
  });

  it("two rounds that need the same missing entry share one prefetch", async () => {
    await put("package.json", "{}");
    await put("package-lock.json", "{}");
    const plan = (await plans()).plans[0]!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = prefetch(DATA);
    const inner = slow.run.bind(slow);
    slow.run = async (...args) => { await gate; return inner(...args); };
    const first = ensureDependencies(store, plan, slow, options());
    const second = ensureDependencies(store, plan, slow, options());
    release();
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
    expect(slow.runs).toBe(1);
  });

  it("the data is copied into the round's own cache, writable, and a planted file in the workspace's cache is never in it", async () => {
    await put("package.json", "{}");
    await put("package-lock.json", "{}");
    const plan = (await plans()).plans[0]!;
    await ensureDependencies(store, plan, prefetch(DATA), options());
    const round = join(base, "round");
    // The workspace's own cache holds a tampered package; the round never looks there.
    const workspace = join(base, "workspace");
    await put(".agentx-cache/npm/_cacache/content-v2/sha512/bb", "TAMPERED", workspace);
    await placeDependencies(store, plan, round);
    expect(await readFile(join(round, ".agentx-cache", "npm", "_cacache", "content-v2", "sha512", "bb"), "utf8")).toBe("tarball");
    await writeFile(join(round, ".agentx-cache", "npm", "_cacache", "new"), "writable");
    // The store's copy is untouched by what the round wrote.
    expect(await stat(join(store, "deps", plan.key, "data", "npm", "_cacache", "new")).then(() => true, () => false)).toBe(false);
    await expect(placeDependencies(store, { ...plan, key: "0".repeat(32) }, join(base, "other"))).rejects.toThrow("not in the store");
  });

  it("the least recently used entries go first when the store is over its cap, and the one just made stays", async () => {
    for (const [name, size, age] of [["old", 600, 3], ["mid", 600, 2], ["new", 600, 1]] as const) {
      await put(join("deps", name, DEPENDENCY_MARKER), JSON.stringify({ key: name, bytes: size }), store);
      await utimes(join(store, "deps", name, DEPENDENCY_MARKER), new Date(Date.now() - age * 86_400_000), new Date(Date.now() - age * 86_400_000));
    }
    expect(await pruneDependencyStore(store, 1_000, "new")).toEqual(["old", "mid"]);
    expect((await readdir(join(store, "deps"))).sort()).toEqual(["new"]);
  });
});

// 14 Dec (issue 1, X4): the worker image has no `pnpm` command, so the clean round's `pnpm fetch` exited 127 and nothing was stored. Both lines now run pnpm through corepack, and everything the offline line reads travels in the entry.
describe("the pnpm recipe runs through corepack, and its offline line has no network", () => {
  const run = promisify(execFile);
  const shape = (commands: ReadonlyArray<{ executable: string; args: readonly string[] }>): string[][] => commands.map((command) => [command.executable, ...command.args]);

  it("the plan: a bash line over corepack (never a bare pnpm), the pinned pnpm, pnpm's metadata cache and its store as the entry's data", async () => {
    await put("package.json", '{"name":"x","packageManager":"pnpm@12.29.0"}');
    await put("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    const plan = (await plans()).plans[0]!;
    expect(plan).toMatchObject({ ecosystem: "pnpm", pinned: true, lockfile: "pnpm-lock.yaml", data: ["pnpm-store", "pnpm-cache", "corepack"] });
    expect(shape(plan.prefetch)).toEqual([["bash", "-e", "-o", "pipefail", "-c", PNPM_PREFETCH_SCRIPT]]);
    expect(shape(plan.install)).toEqual([["bash", "-e", "-o", "pipefail", "-c", PNPM_INSTALL_SCRIPT]]);
    for (const line of [PNPM_PREFETCH_SCRIPT, PNPM_INSTALL_SCRIPT]) {
      expect(line).toContain("corepack pnpm ");
      expect(line).not.toMatch(/(?:^|[;&|]\s*)pnpm /u);
      expect(line).toContain('COREPACK_HOME="$c/corepack"');
      expect(line).toContain("COREPACK_ENABLE_AUTO_PIN=0");
      expect(line).toContain('--store-dir "$c/pnpm-store" --cache-dir "$c/pnpm-cache"');
    }
    // The offline line: no registry, no corepack download.
    expect(PNPM_INSTALL_SCRIPT).toContain("COREPACK_ENABLE_NETWORK=0");
    expect(PNPM_INSTALL_SCRIPT).toContain("corepack pnpm install --offline --frozen-lockfile");
    expect(PNPM_PREFETCH_SCRIPT).toContain("corepack pnpm fetch ");
    expect(PNPM_PREFETCH_SCRIPT).not.toContain("COREPACK_ENABLE_NETWORK=0");
  });

  /** A folder of stand-in programs, each recording its arguments and the corepack and pnpm variables it was started with. */
  async function standIns(): Promise<{ bin: string; log: string; cache: string }> {
    const bin = join(base, "bin");
    const cache = join(base, "ws", ".agentx-cache");
    await mkdir(bin, { recursive: true });
    await mkdir(join(cache, "uv-cache"), { recursive: true });
    const log = join(base, "calls.log");
    const corepack = `#!/bin/sh\nprintf 'corepack %s | COREPACK_HOME=%s NETWORK=%s AUTO_PIN=%s\\n' "$*" "$COREPACK_HOME" "\${COREPACK_ENABLE_NETWORK-unset}" "\${COREPACK_ENABLE_AUTO_PIN-unset}" >> "${log}"\n`
      // What the real pnpm leaves: the store, and a `projects` entry that is an absolute link to the checkout.
      + `case "$*" in *fetch*) mkdir -p "$COREPACK_HOME" "${cache}/pnpm-store/v11/projects" "${cache}/pnpm-cache" "${cache}/pnpm-store/v11/files" && ln -s "$PWD" "${cache}/pnpm-store/v11/projects/abc" && : > "${cache}/pnpm-store/v11/files/pkg";; esac\n`;
    await writeFile(join(bin, "corepack"), corepack);
    await chmod(join(bin, "corepack"), 0o755);
    return { bin, log, cache };
  }
  const bash = (line: string, env: Record<string, string>) => run("bash", ["-e", "-o", "pipefail", "-c", line], { env, cwd: checkout });

  it("the prefetch line fetches with the pinned pnpm in the entry's folders and removes the store's absolute project link; the offline line runs with the corepack network off", async () => {
    const { bin, log, cache } = await standIns();
    const env = { PATH: `${bin}:/usr/bin:/bin`, UV_CACHE_DIR: join(cache, "uv-cache") };
    await bash(PNPM_PREFETCH_SCRIPT, env);
    await bash(PNPM_INSTALL_SCRIPT, env);
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls).toEqual([
      `corepack pnpm fetch --store-dir ${cache}/pnpm-store --cache-dir ${cache}/pnpm-cache | COREPACK_HOME=${cache}/corepack NETWORK=unset AUTO_PIN=0`,
      `corepack pnpm install --offline --frozen-lockfile --store-dir ${cache}/pnpm-store --cache-dir ${cache}/pnpm-cache | COREPACK_HOME=${cache}/corepack NETWORK=0 AUTO_PIN=0`,
    ]);
    // The link the entry's own check would refuse (it points outside the data) is gone; the store's files stay.
    await expect(lstat(join(cache, "pnpm-store", "v11", "projects"))).rejects.toThrow();
    expect((await stat(join(cache, "pnpm-store", "v11", "files", "pkg"))).isFile()).toBe(true);
  });

  it("an entry whose pnpm store, metadata cache and corepack folder were left by the prefetch is kept and placed whole", async () => {
    await put("package.json", '{"name":"x","packageManager":"pnpm@12.29.0"}');
    await put("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    const plan = (await plans()).plans[0]!;
    const data = { "pnpm-store/v11/files/ab/cd": "pkg", "pnpm-cache/v12/metadata-full/registry/ms.jsonl": "{}", "corepack/v1/pnpm/12.29.0/bin/pnpm.cjs": "//", "corepack/lastKnownGood.json": "{}" };
    expect(await ensureDependencies(store, plan, prefetch(data), options())).toEqual({ ok: true, hit: false });
    const round = join(base, "round");
    await placeDependencies(store, plan, round);
    for (const path of Object.keys(data)) expect(await readFile(join(round, ".agentx-cache", path), "utf8")).toBe(data[path as keyof typeof data]);
  });
});

// 14 Dec (issue 1, X5): uv's own cache holds relative symbolic links, and every uv, Poetry and pyproject entry has them.
describe("symbolic links in a stored entry", () => {
  /** A prefetch leaving uv's cache as uv makes it: `archive-v0/<id>` holds the unpacked wheel, and the wheel's entry is a relative link to it. */
  const uvCache = (links: Record<string, string>): PrefetchRun => ({ async run() {
    const root = await mkdtemp(join(base, "prefetch-"));
    await put(".agentx-cache/uv-cache/archive-v0/abc123/pytest/__init__.py", "x", root);
    await put(".agentx-cache/poetry-frozen/requirements.txt", "pytest==9.2.0\n", root);
    for (const [path, target] of Object.entries(links)) {
      await mkdir(join(root, ".agentx-cache", "uv-cache", path, ".."), { recursive: true });
      await symlink(target, join(root, ".agentx-cache", "uv-cache", path));
    }
    return { ok: true, root, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
  } });
  async function poetryPlan() {
    await put("pyproject.toml", "[tool.poetry]\nname = 'x'\n");
    await put("poetry.lock", "# lock\n");
    return (await plans()).plans[0]!;
  }

  it("uv's relative links into its own cache are kept, copied as links and still resolve in the round's copy", async () => {
    const plan = await poetryPlan();
    const link = "wheels-v7/pypi/pytest/9.2.0-py3-none-any";
    expect(await ensureDependencies(store, plan, uvCache({ [link]: "../../../archive-v0/abc123" }), options())).toEqual({ ok: true, hit: false });
    const round = join(base, "round");
    await placeDependencies(store, plan, round);
    const placed = join(round, ".agentx-cache", "uv-cache", link);
    expect(await readlink(placed)).toBe("../../../archive-v0/abc123");
    expect(await readFile(join(placed, "pytest", "__init__.py"), "utf8")).toBe("x");
  });

  it.each([
    ["an absolute link", "/etc/passwd"],
    ["a relative link out of the data folder", "../../../../../../../../etc/passwd"],
    ["a relative link to a sibling data folder", "../../../../poetry-frozen"],
  ])("%s is still refused", async (_name, target) => {
    const plan = await poetryPlan();
    const refused = await ensureDependencies(store, plan, uvCache({ "wheels-v7/pypi/pytest/9.2.0-py3-none-any": target }), options());
    expect(refused).toMatchObject({ ok: false });
    expect((refused as { reason: string }).reason).toContain("holds a symbolic link");
    expect(await storedDependencies(store, plan)).toBeUndefined();
  });

  // Review of #2199: a link whose target does not exist was judged by its text. `a/up -> ..` resolves to the folder itself (allowed), and `b/gone -> ../a/up/../gone` READS as `<folder>/a/gone` but the kernel takes it to `<folder>/../gone`.
  it.each([
    ["a missing target reached through an inside link that climbs out", { "a/up": "..", "b/gone": "../a/up/../gone-outside" }],
    ["a missing target inside the folder", { "b/gone": "../nothing-here" }],
    ["a link loop", { "b/one": "two", "b/two": "one" }],
  ])("%s is refused (judged by where it really resolves, never by its text)", async (_name, links) => {
    const plan = await poetryPlan();
    const refused = await ensureDependencies(store, plan, uvCache(links), options());
    expect(refused).toMatchObject({ ok: false });
    expect((refused as { reason: string }).reason).toContain("holds a symbolic link");
  });

  it("an entry is checked again when a round is given it: a link added to the stored entry after it was kept is refused, and nothing is placed", async () => {
    const plan = await poetryPlan();
    expect(await ensureDependencies(store, plan, uvCache({ "wheels-v7/pypi/pytest/9.2.0": "../../../archive-v0/abc123" }), options())).toEqual({ ok: true, hit: false });
    const entry = (await storedDependencies(store, plan))!;
    await symlink("/etc", join(entry, "data", "uv-cache", "planted"));
    const round = join(base, "round");
    await expect(placeDependencies(store, plan, round)).rejects.toThrow("holds a symbolic link");
    await expect(lstat(join(round, ".agentx-cache", "uv-cache"))).rejects.toThrow();
  });

  it("a chain of links that leaves the folder is refused even when each step looks inside", async () => {
    const plan = await poetryPlan();
    // `a/up` stays inside the folder by its text, but `a/escape` goes through it: `up` is a link to `..`, so `a/up/../..` would reach the entry's parent.
    const refused = await ensureDependencies(store, plan, uvCache({ "a/up": "..", "b/escape": "../a/up/../../../.." }), options());
    expect(refused).toMatchObject({ ok: false });
    expect((refused as { reason: string }).reason).toContain("holds a symbolic link");
  });
});
