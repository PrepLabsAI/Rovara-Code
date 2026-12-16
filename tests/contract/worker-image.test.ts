// Facts about the EC2 worker image, read from its Dockerfile (the image itself is built only by the
// release workflow): what a repository's setup and test commands can count on.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OFFERED_NODE } from "../../packages/worker/src/env-detect/node-version.js";
import { DEFAULT_RUST, RUSTUP_BIN } from "../../packages/worker/src/runtime-rust.js";
import { NODE_20_BIN, NODE_24_BIN } from "../../packages/worker/src/runtime-select.js";
import { DEFAULT_DOTNET_MAJOR } from "../../packages/worker/src/runtime-dotnet.js";
import { DEFAULT_PHP } from "../../packages/worker/src/runtime-php.js";
import { DEFAULT_RUBY } from "../../packages/worker/src/runtime-ruby.js";
import { MINITEST_PLUGIN_DIRECTORY } from "../../packages/stacks/src/index.js";
import { webApiProbeRunnerConfig } from "../../packages/verifier/src/install-qualification-cli.js";
import { miseVersions } from "../../scripts/worker-toolchain-smoke.js";

const dockerfile = readFileSync("environments/base/Dockerfile", "utf8");
const mise = miseVersions(readFileSync("environments/base/mise.toml", "utf8"));
/** The final stage: everything after the last FROM line. */
const finalStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
const toolsStage = dockerfile.slice(dockerfile.indexOf(" AS tools"), dockerfile.lastIndexOf("\nFROM "));

describe("the worker image", () => {
  it("installs Python 3, pip and venv from Debian in the final stage", () => {
    const install = /apt-get install --yes --no-install-recommends ([^\n\\]+)/.exec(finalStage)?.[1] ?? "";
    for (const pkg of ["python3", "python3-pip", "python3-venv", "git", "openssh-client", "ca-certificates"]) {
      expect(install.split(/\s+/), pkg).toContain(pkg);
    }
    expect(finalStage).toContain("rm -rf /var/lib/apt/lists/*");
  });

  // TS-SEAL-5 (b): the sealed round's resolver guard runs `iptables-nft` from this image (packages/worker/src/check-sandbox.ts RESOLVER_GUARD_BINARY and RESOLVER_GUARD_STEPS).
  it("carries the iptables package, which provides the iptables-nft the sealed round's resolver guard runs by absolute path", () => {
    const install = /apt-get install --yes --no-install-recommends ([^\n\\]+)/.exec(finalStage)?.[1] ?? "";
    expect(install.split(/\s+/)).toContain("iptables");
    const guard = readFileSync("packages/worker/src/check-sandbox.ts", "utf8");
    expect(guard).toContain('export const RESOLVER_GUARD_BINARY = "/usr/sbin/iptables-nft";');
    expect(guard).toContain('insert: ["-w", "5", "-I", "OUTPUT", "1", "-d", `${EMBEDDED_RESOLVER_ADDRESS}/32`, "-j", "DROP"]');
  });

  // a project without a devcontainer runs its commands in a container of this image.
  it("carries what the task sandbox needs: curl, git, python3, bash, a POSIX shell, and the node user (uid 1000) it runs as", () => {
    const install = /apt-get install --yes --no-install-recommends ([^\n\\]+)/.exec(finalStage)?.[1] ?? "";
    for (const pkg of ["curl", "git", "python3", "tini=0.19.0-1+b3"]) expect(install.split(/\s+/), pkg).toContain(pkg);
    // bash and /bin/sh (dash) come with Debian bookworm-slim, which the final stage is based on.
    expect(finalStage.slice(0, finalStage.indexOf("\n", 1))).toMatch(/node:22\.24\.0-bookworm-slim@sha256:/);
    expect(finalStage).toMatch(/\nUSER node\n/);
    const policyUser = readFileSync("packages/worker/src/task-sandbox.ts", "utf8").match(/TASK_SANDBOX_USER = "(\d+:\d+)"/)?.[1];
    expect(policyUser).toBe("1000:1000");
  });

  // The file-tool helper is copied alone into a devcontainer, and tsc does not bundle, so it
  // may import only Node's own modules.
  it("ships a file-tool helper that imports nothing but node: modules, so it runs as one copied file", () => {
    const imports = (text: string) => [...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gu)].map((match) => match[1]!);
    const source = readFileSync("packages/worker/src/sandbox-file-ops.ts", "utf8");
    expect(imports(source).length).toBeGreaterThan(0);
    for (const specifier of imports(source)) expect(specifier, specifier).toMatch(/^node:/u);
    // Where a build exists (the image build, CI after tsc -b), the compiled file is checked too.
    const compiled = "packages/worker/dist/sandbox-file-ops.js";
    if (existsSync(compiled)) for (const specifier of imports(readFileSync(compiled, "utf8"))) expect(specifier, specifier).toMatch(/^node:/u);
    expect(dockerfile).toContain("COPY --from=build /opt/agentx/packages/worker ./packages/worker");
    const helper = readFileSync("packages/worker/src/task-sandbox.ts", "utf8").match(/SANDBOX_FILE_OPS_HELPER = "([^"]+)"/)?.[1];
    expect(helper).toBe("/opt/agentx/packages/worker/dist/sandbox-file-ops.js");
  });

  it("is one native linux/amd64 image: no per-architecture branch anywhere in it", () => {
    expect(dockerfile).not.toMatch(/TARGETARCH|arm64|aarch64/i);
  });

  // Supply chain: every archive the image downloads is checked against a SHA-256 or SHA-512 in this repository before it is unpacked or run, Node 20 and 24, Python and Go
  // included (they are not installed through mise: its core backends would take each checksum from the archive's own origin). Rust's components are checked by rustup
  // against the pinned release.
  it("checks every downloaded file against a pinned checksum before it is unpacked or installed", () => {
    const downloads = [...toolsStage.matchAll(/curl -fsSL(?: --[\w-]+(?: \d+)?)* -o (\/tmp\/[\w.-]+) /g)].map((match) => match[1]!);
    expect(downloads.length).toBeGreaterThanOrEqual(10);
    for (const file of downloads) {
      const check = new RegExp(`echo "[0-9a-f]{64,128}  ${file.replace(/\./g, "\\.")}" \\| sha(256|512)sum -c -`);
      const checked = check.exec(toolsStage);
      expect(checked, `${file} has no checksum check`).not.toBeNull();
      expect(checked!.index, file).toBeGreaterThan(toolsStage.indexOf(`-o ${file} `));
      // Whatever uses the file comes after the check.
      const use = toolsStage.search(new RegExp(`(tar -x[zJ]?f|unzip -q|install -[A-Za-z0-9 ]+|chmod \\+x|\\./)\\s*${file.replace(/\./g, "\\.")}`));
      if (use !== -1) expect(use, file).toBeGreaterThan(checked!.index);
    }
  });

  // archive.apache.org throttles cloud builders (a CodeBuild connect timeout failed a release): Maven comes from Maven Central, the same archive under the same SHA-512, and every
  // download retries transient failures. Image builds run in CodeBuild or CI, not behind the task DNS firewall, so these hosts need no allow-list entry.
  it("downloads Maven from Maven Central and retries every download", () => {
    expect(toolsStage).not.toContain("archive.apache.org");
    expect(toolsStage).toContain('"https://repo1.maven.org/maven2/org/apache/maven/apache-maven/$MAVEN_VERSION/apache-maven-$MAVEN_VERSION-bin.tar.gz"');
    expect(toolsStage).toContain("831a8591fe20c8243b1dbe7d71e3244f31d1665b0804b2e825e38cbbe5ce0cafb8338851f90780735568773e0a6cd07bbec107cda0b896b008b861075358b6f6  /tmp/maven.tgz");
    const curls = toolsStage.split("\n").filter((line) => /\bcurl -/.test(line) && !line.trimStart().startsWith("#") && !line.includes("apt-get"));
    expect(curls.length).toBeGreaterThanOrEqual(10);
    for (const line of curls) expect(line, line).toContain("--retry 5 --retry-all-errors --connect-timeout 20");
  });

  // Batch TOOLCHAINS (12-12): two Gradle majors, bun, and poetry. `gradle` is 8.14 (an older build's removed-API words still work), `gradle9` is 9; each by SHA-256. Poetry comes from a requirements file that pins
  // every package by hash, installed under the image's own Python 3.12 with no build script run; bun is one pinned binary.
  it("carries Gradle 8.14 as `gradle` and Gradle 9 as `gradle9`, bun and poetry, each pinned", () => {
    expect(toolsStage).toMatch(/ARG GRADLE_VERSION=8\.14\.\d+\n/);
    expect(toolsStage).toMatch(/ARG GRADLE9_VERSION=9\.\d+\.\d+\n/);
    expect(toolsStage).toContain("/tmp/gradle9.zip");
    expect(toolsStage).toContain("cp -a \"/tmp/gradle9-unzipped/gradle-$GRADLE9_VERSION/.\" /opt/rovara/gradle9/");
    expect(finalStage).toContain("/opt/rovara/gradle/bin/gradle");
    expect(finalStage).toContain("ln -s /opt/rovara/gradle9/bin/gradle /usr/local/bin/gradle9");
    expect(toolsStage).toMatch(/ARG BUN_VERSION=\d+\.\d+\.\d+\n/);
    expect(toolsStage).toContain("bun-v$BUN_VERSION/bun-linux-x64.zip");
    expect(finalStage).toContain("/opt/rovara/bun/bin/bun /opt/rovara/poetry/bin/poetry");
    const requirements = readFileSync("environments/base/poetry-requirements.txt", "utf8");
    expect(requirements).toMatch(/^poetry==\d+\.\d+\.\d+ \\\n/m);
    // every requirement carries at least one hash, and the install refuses anything else
    const entries = requirements.split("\n").filter((line) => /^[A-Za-z0-9._-]+==/.test(line));
    expect(entries.length).toBeGreaterThan(10);
    expect(requirements.match(/--hash=sha256:[0-9a-f]{64}/g)!.length).toBeGreaterThanOrEqual(entries.length);
    expect(toolsStage).toContain("COPY environments/base/poetry-requirements.txt /tmp/poetry-requirements.txt");
    expect(toolsStage).toMatch(/uv pip install [^\n]*--require-hashes --only-binary :all: -r \/tmp\/poetry-requirements\.txt/);
    expect(toolsStage).toMatch(/uv venv --python "\/opt\/mise\/installs\/python\/\$PYTHON_VERSION\/bin\/python3\.12" \/opt\/rovara\/poetry/);
    expect(toolsStage).toMatch(/UV_PYTHON_DOWNLOADS=never uv pip install/);
    // The budget CI enforces on the built image: 6 GB unpacked (owner 2026-12-12), in decimal bytes.
    expect(readFileSync(".github/workflows/ci.yml", "utf8")).toContain('[ "$size" -le 6000000000 ]');
    // Review 2100: a declared Yarn Berry or pnpm comes through corepack from the npm registry on the allow-list, never repo.yarnpkg.com (not on it).
    expect(finalStage).toContain("COREPACK_NPM_REGISTRY=https://registry.npmjs.org \\\n");
  });

  it("pins uv, Docker, Compose and buildx by version and SHA-256", () => {
    expect(toolsStage).toContain("ARG UV_VERSION=0.12.20");
    expect(toolsStage).toContain("6590717592ace991ff83a63fef799e3ad9d33ecc8f96c5d6bdd732496e79337f  /tmp/uv.tgz");
    expect(toolsStage).toContain('https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-x86_64-unknown-linux-gnu.tar.gz');
    expect(toolsStage).toContain("ARG BUILDX_VERSION=v0.39.1");
    expect(toolsStage).toContain("903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4  /tmp/docker-buildx");
    expect(finalStage).toContain("COPY --from=tools /usr/local/lib/docker/cli-plugins/docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx");
    expect(finalStage).toContain("COPY --from=tools /usr/local/bin/uv /usr/local/bin/uv");
    expect(finalStage).toContain("COPY --from=tools /usr/local/bin/uvx /usr/local/bin/uvx");
  });

  // X86: one file names the default versions, the Dockerfile unpacks exactly those from SHA-pinned archives, and mise itself is pinned (for PR-5) but never run at build.
  it("unpacks the default Node 20 and 24, Python and Go from SHA-pinned archives at the versions environments/base/mise.toml names, with a pinned mise kept off every PATH", () => {
    expect(toolsStage).toContain("ARG MISE_VERSION=v2026.12.7");
    expect(toolsStage).not.toMatch(/bin\/mise install|MISE_DATA_DIR|COPY environments\/base\/mise.toml/);
    expect(toolsStage).toContain(`ARG NODE20_VERSION=${mise.node![0]}`);
    expect(toolsStage).toContain(`ARG NODE24_VERSION=${mise.node![1]}`);
    expect(toolsStage).toContain(`ARG PYTHON_VERSION=${mise.python![0]}`);
    expect(toolsStage).toContain(`ARG GO_VERSION=${mise.go![0]}`);
    // Each of the four archives is checked by hash before it is unpacked (the generic check above covers the order); none comes from a mutable "latest" URL.
    for (const file of ["/tmp/node20.txz", "/tmp/node24.txz", "/tmp/python.tgz", "/tmp/go.tgz"]) expect(toolsStage, file).toMatch(new RegExp(`echo "[0-9a-f]{64}  ${file.replace(/\./g, "\\.")}" \\| sha256sum -c -`));
    expect(toolsStage).not.toMatch(/\/latest\/|latest-release/);
    expect(Object.keys(mise).sort()).toEqual(["go", "node", "php", "python", "ruby"]);
    for (const version of Object.values(mise).flat()) expect(version, "exact versions only").toMatch(/^\d+\.\d+\.\d+$/);
    // The mise binary is not linked into /usr/local/bin and no ENV puts it, its shims or any language on PATH.
    expect(finalStage).not.toMatch(/\/usr\/local\/bin\/mise|mise\/shims/);
    expect(finalStage).not.toMatch(/\nENV[^\n]*PATH=/);
  });

  // P4 (toolchain, owner decision 2026-12-16): PHP and Ruby are mise's folders, pinned like Node, Python and Go, and Debian's own Ruby 3.1 and PHP 8.2 (which turned away a composer.json that asks for 8.3) are gone.
  it("unpacks the default Ruby and builds the default PHP at the versions mise.toml names, from SHA-pinned sources, with Composer pinned behind a launcher; Debian's Ruby, PHP and Composer are not installed", () => {
    expect(toolsStage).toContain(`ARG RUBY_VERSION=${mise.ruby![0]}`);
    expect(toolsStage).toContain(`ARG PHP_VERSION=${mise.php![0]}`);
    expect(mise.ruby![0]).toBe(DEFAULT_RUBY);
    expect(mise.php![0]).toBe(DEFAULT_PHP);
    expect(toolsStage).toMatch(/ARG RUBY_BUILD_REVISION=3\.\d+\.\d+-\d+\n/);
    expect(toolsStage).toContain("https://github.com/jdx/ruby/releases/download/$RUBY_BUILD_REVISION/ruby-$RUBY_VERSION.x86_64_linux.tar.gz");
    expect(toolsStage).toContain("https://www.php.net/distributions/php-$PHP_VERSION.tar.xz");
    expect(toolsStage).toMatch(/ARG COMPOSER_VERSION=\d+\.\d+\.\d+\n/);
    expect(toolsStage).toContain("https://getcomposer.org/download/$COMPOSER_VERSION/composer.phar");
    for (const file of ["/tmp/ruby.tgz", "/tmp/php.txz", "/tmp/composer.phar"]) expect(toolsStage, file).toMatch(new RegExp(`echo "[0-9a-f]{64}  ${file.replace(/\./g, "\\.")}" \\| sha256sum -c -`));
    // PHP goes to the folder mise would use, and the extensions the common test suites need are checked at build time.
    expect(toolsStage).toContain('--prefix="/opt/mise/installs/php/$PHP_VERSION"');
    expect(toolsStage).toContain('"/opt/mise/installs/ruby/$RUBY_VERSION"');
    expect(toolsStage).toMatch(/foreach \(\["mbstring","curl","dom","xml","zip","openssl","sqlite3","pdo_sqlite","intl"/);
    // The whole install statement of the final stage (it runs over several lines).
    const install = finalStage.slice(finalStage.indexOf("apt-get install --yes --no-install-recommends"), finalStage.indexOf("&& rm -rf /var/lib/apt/lists")).replace(/\\\n/g, " ");
    for (const pkg of ["ruby", "ruby-dev", "php-cli", "php-curl", "php-mbstring", "php-xml", "php-zip", "composer"]) expect(install.split(/\s+/), pkg).not.toContain(pkg);
    for (const pkg of ["libcurl4", "libzip4", "libonig5", "libsodium23"]) expect(install.split(/\s+/), pkg).toContain(pkg);
    for (const link of ["ruby", "gem", "bundle", "bundler", "rake"]) expect(finalStage, link).toContain(`/opt/mise/installs/ruby/*.*.*/bin/${link}`);
    expect(finalStage).toContain("/opt/mise/installs/php/*.*.*/bin/php /opt/rovara/composer/bin/composer");
    expect(toolsStage).toContain("exec php /opt/rovara/composer/composer.phar");
  });

  it("carries Rovara's Minitest reporter where the proof round's RUBYLIB points, and keeps the .NET roll-forward the image needs for older target frameworks", () => {
    expect(MINITEST_PLUGIN_DIRECTORY).toBe("/opt/rovara/ruby/lib");
    expect(toolsStage).toContain("COPY environments/base/rovara-ruby /opt/rovara/ruby/lib");
    expect(existsSync("environments/base/rovara-ruby/minitest/rovara_junit_plugin.rb")).toBe(true);
    // Read-only like everything under /opt/rovara: the chmod comes after the copy.
    expect(toolsStage.indexOf("RUN chmod -R go-w /opt/rovara /opt/mise")).toBeGreaterThan(toolsStage.indexOf("COPY environments/base/rovara-ruby"));
    expect(finalStage).toMatch(/DOTNET_ROLL_FORWARD=Major/);
    expect(toolsStage).toContain(`ARG DOTNET_SDK_VERSION=${String(DEFAULT_DOTNET_MAJOR)}.`);
  });

  // Lane E (Node 24 per repo): the second Node, for a repository whose own files ask for it. The default stays 22. Until the mise resolver replaces node-runtime.ts the path it puts
  // on PATH is a link into mise's install.
  it("carries Node 20 and 24 at /opt/rovara/node/20 and /opt/rovara/node/24 (links into mise's install), and keeps Node 22 as the default and the worker's own", () => {
    expect(finalStage).toMatch(/ln -s "\$\(ls -d \/opt\/mise\/installs\/node\/20\.\*\.\*\)" \/opt\/rovara\/node\/20/);
    expect(finalStage).toMatch(/ln -s "\$\(ls -d \/opt\/mise\/installs\/node\/24\.\*\.\*\)" \/opt\/rovara\/node\/24/);
    expect(finalStage).toContain("COPY --from=tools /opt/mise /opt/mise");
    expect(finalStage).not.toMatch(/\nENV[^\n]*PATH=/);
    expect(dockerfile).not.toMatch(/node:24/);
    expect(finalStage).toContain('CMD ["node", "packages/worker/dist/main.js"]');
  });

  it("agrees with the worker's own list of offered Nodes and the folder the worker puts on PATH", () => {
    const [first, second, third] = OFFERED_NODE;
    expect(first).toEqual({ major: 20, version: mise.node![0] });
    expect(second).toEqual({ major: 22, version: dockerfile.match(/node:(22\.\d+\.\d+)-bookworm-slim@sha256:/)![1] });
    expect(third).toEqual({ major: 24, version: mise.node![1] });
    expect(NODE_24_BIN).toBe("/opt/rovara/node/24/bin");
    expect(NODE_20_BIN).toBe("/opt/rovara/node/20/bin");
  });

  // PR-5: a repository's own Rust. The image's Rust is the worker's default (runtime-rust.ts), and rustup is kept off every PATH: only the selector puts its folder first, for a repository that pins another Rust.
  it("carries rustup at /opt/rovara/rustup/bin (proxies are links to it) beside the default Rust the worker names, and puts neither on PATH", () => {
    expect(toolsStage).toContain(`ARG RUST_VERSION=${DEFAULT_RUST}`);
    expect(RUSTUP_BIN).toBe("/opt/rovara/rustup/bin");
    expect(toolsStage).toContain("install -D -m 0755 /tmp/cargo-home/bin/rustup /opt/rovara/rustup/bin/rustup");
    expect(toolsStage).toContain('ln -s rustup "/opt/rovara/rustup/bin/$proxy"');
    expect(finalStage).not.toMatch(/\nENV[^\n]*rustup/);
    expect(finalStage).not.toMatch(/\nENV[^\n]*PATH=/);
  });

  it("carries an empty, root-owned, read-only git directory for each object format, made before the image drops to its user", () => {
    const user = finalStage.indexOf("\nUSER node");
    const block = finalStage.slice(finalStage.indexOf("for format in sha1 sha256"), finalStage.indexOf("\n\n", finalStage.indexOf("for format in sha1 sha256")));
    expect(finalStage.indexOf("/usr/share/agentx/empty-$format.git")).toBeGreaterThan(0);
    expect(finalStage.indexOf("/usr/share/agentx/empty-$format.git")).toBeLessThan(user);
    expect(block).toContain('git init --bare --quiet --template= "--object-format=$format"');
    expect(block).toContain("chown -R root:root /usr/share/agentx");
    expect(block).toContain("find /usr/share/agentx -type d -exec chmod 0555 {} +");
    expect(block).toContain("find /usr/share/agentx -type f -exec chmod 0444 {} +");
  });

  it("runs the worker under tini, a pinned Debian package, so orphaned command processes are reaped (#170)", () => {
    // Commands run in their own process group (#170); a grandchild they leave behind is reparented
    // to PID 1, which must reap it.
    const install = /apt-get install --yes --no-install-recommends ([^\n\\]+)/.exec(finalStage)?.[1] ?? "";
    expect(install.split(/\s+/)).toContain("tini=0.19.0-1+b3");
    expect(finalStage).toMatch(/\nENTRYPOINT \["\/usr\/bin\/tini", "--"\]\n/);
    expect(finalStage).toMatch(/\nCMD \["node", "packages\/worker\/dist\/main\.js"\]\n?$/);
    expect(finalStage.indexOf("ENTRYPOINT")).toBeLessThan(finalStage.indexOf("\nCMD "));
  });

  it("is started by the EC2 boot script without overriding its entrypoint (#170, characterization)", () => {
    const boot = readFileSync("packages/worker/ec2/boot.sh", "utf8");
    const unit = boot.slice(boot.indexOf('cat >"/etc/systemd/system/$WORKER_UNIT" <<EOF'), boot.indexOf("EOF\n}", boot.indexOf('cat >"/etc/systemd/system/$WORKER_UNIT" <<EOF')));
    const launcher = /cat >\/usr\/local\/libexec\/agentx-worker-start <<'LAUNCHER'\n([\s\S]*?)\nLAUNCHER/.exec(boot)?.[1] ?? "";
    expect(unit).toContain("ExecStart=/usr/local/libexec/agentx-worker-start");
    expect(launcher).not.toBe("");
    expect(launcher).toContain('[[ "$worker_image" =~ ^[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$ ]]');
    expect(launcher).toContain('args=(run --rm --name "$WORKER_CONTAINER" --network host --env-file "$WORKER_ENV_FILE" --volume "$MOUNT_PATH:$MOUNT_PATH")');
    expect(launcher).not.toContain("--entrypoint");
    expect(launcher).not.toContain("--init");
    // The generated launcher uses the pinned image as the final docker run argument and leaves
    // its image ENTRYPOINT (tini) and CMD (the worker) in effect.
    expect(launcher).toMatch(/args\+=\([^\n]*"\$worker_image"\)\nexec "\$docker" "\$\{args\[@\]\}"/);
    expect(launcher.trimEnd().endsWith('exec "$docker" "${args[@]}"')).toBe(true);
  });

  it("runs as the node user", () => {
    expect(finalStage).toMatch(/\nUSER node\n/);
  });

  // A workspace package the worker imports is a link in node_modules to packages/<name>: the image must build its source and ship its folder, or the worker fails to start (P2 added @agentx/stacks).
  it("builds and ships every workspace package the worker depends on, directly or through another", () => {
    const workspaceDependencies = (name: string): string[] => {
      const manifest = JSON.parse(readFileSync(`packages/${name}/package.json`, "utf8")) as { dependencies?: Record<string, string> };
      return Object.keys(manifest.dependencies ?? {}).filter((dependency) => dependency.startsWith("@agentx/")).map((dependency) => dependency.slice("@agentx/".length));
    };
    const needed = new Set<string>();
    const queue = ["worker"];
    while (queue.length > 0) {
      const name = queue.shift()!;
      if (needed.has(name)) continue;
      needed.add(name);
      queue.push(...workspaceDependencies(name));
    }
    expect(needed).toContain("stacks");
    const buildStage = dockerfile.slice(0, dockerfile.indexOf(" AS tools"));
    for (const name of needed) {
      expect(buildStage, name).toContain(`COPY packages/${name}/package.json packages/${name}/package.json`);
      expect(buildStage, name).toContain(`COPY packages/${name} packages/${name}\n`);
      expect(finalStage, name).toContain(`COPY --from=build /opt/agentx/packages/${name} ./packages/${name}\n`);
    }
  });

  it("ships the exact Node, Docker CLI, runner package, and verifier needed by contained setup smoke", () => {
    expect(dockerfile).toContain("node:22.24.0-bookworm-slim@sha256:");
    expect(finalStage).toContain("COPY --from=tools /usr/local/bin/docker /usr/local/bin/docker");
    expect(finalStage).toContain("COPY --from=build /opt/agentx/node_modules ./node_modules");
    expect(finalStage).toContain("COPY --from=build /opt/agentx/package-lock.json ./package-lock.json");
    expect(finalStage).toContain("COPY --from=build /opt/agentx/packages/verifier ./packages/verifier");
    expect(dockerfile).toContain("COPY upstream/e2e-0.20.0.tgz upstream/e2e-0.20.0.tgz");
    expect(dockerfile).toContain("WORKDIR /opt/agentx");
  });

  it("hands the browser executor image to the processes that qualify the web/API runtime, and fails closed without it", () => {
    const boot = readFileSync("packages/worker/ec2/boot.sh", "utf8");
    // worker.env feeds the container, so docker exec --user node agentx-worker (the qualifier) sees EXECUTOR_IMAGE.
    expect(boot).toContain(`[[ -z "\${EXECUTOR_IMAGE:-}" ]] || printf 'EXECUTOR_IMAGE=%s\\n' "$EXECUTOR_IMAGE" >>"$WORKER_ENV_FILE"`);
    expect(boot).toContain('--env-file "$WORKER_ENV_FILE"');
    // The qualifier ships in the worker image, where the boot hook runs it.
    expect(finalStage).toContain("COPY --from=build /opt/agentx/packages/verifier ./packages/verifier");
    expect(boot).toContain("/opt/agentx/packages/verifier/dist/install-qualification-cli.js");
    // No executor image, no qualification: the runner configuration refuses rather than choosing an image itself.
    expect(() => webApiProbeRunnerConfig({}, "linux", "arm64")).toThrow(/EXECUTOR_IMAGE/);
    expect(() => webApiProbeRunnerConfig({ EXECUTOR_IMAGE: "" }, "linux", "arm64")).toThrow(/EXECUTOR_IMAGE/);
  });
  // The size budget (X86 design 3.2, 6 GB unpacked since the owner raised it from 4.0 GB on 2026-12-12): the CDK libraries are the infra workspace's, so the image drops them; that is only safe while no runtime package imports them.
  it("drops the CDK libraries from the shipped node_modules, which no package under packages/ imports", () => {
    expect(dockerfile).toContain("rm -rf node_modules/aws-cdk-lib node_modules/@aws-cdk node_modules/constructs");
    const importers = spawnSync("git", ["grep", "-lE", "(aws-cdk-lib|@aws-cdk/|\"constructs\")", "--", "packages/*/src"], { encoding: "utf8" });
    expect(importers.stdout.trim()).toBe("");
  });
});
