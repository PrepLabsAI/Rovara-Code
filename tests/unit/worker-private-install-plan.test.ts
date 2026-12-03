// Private packages P2a: what the install step decides before any token exists (the repository's `.npmrc` against an allow-list, the manager from the lockfile) and how it reads a run (fixed outcome codes). Pure, no Docker.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyInstallOutput, inspectRepository, installCommand, nameableKey, parseNpmrc, renderDerivedNpmrc, renderDerivedNpmrcFor, renderUserNpmrc, renderUserNpmrcFor, renderYarnrc, renderYarnrcFor, selectManager, yarnTokenTrap, yarnTokenTrapHosts, type HeldScopes, type HostAccess,
} from "../../packages/worker/src/private-install-plan.js";

const canary = (): string => `ghp_${randomBytes(24).toString("base64url")}`;
const run = (exitCode: number | null, stderr: string, extra: { stdout?: string; timedOut?: boolean } = {}) => ({ exitCode, stdout: extra.stdout ?? "", stderr, ...(extra.timedOut === undefined ? {} : { timedOut: extra.timedOut }) });

describe("the repository's .npmrc is checked against an allow-list", () => {
  const refused: Array<[string, string, string]> = [
    ["script-shell", "script-shell=sh", "script-shell"],
    ["node-options", "node-options=--require /tmp/x.js", "node-options"],
    ["globalconfig", "globalconfig=/etc/x", "globalconfig"],
    ["userconfig", "userconfig=/tmp/x", "userconfig"],
    ["prefix", "prefix=/tmp", "prefix"],
    ["cache", "cache=/tmp/c", "cache"],
    ["proxy", "proxy=http://evil.example:3128", "proxy"],
    ["https-proxy", "https-proxy=http://evil.example:3128", "https-proxy"],
    ["ca", "ca=abc", "ca"],
    ["cafile", "cafile=/tmp/ca.pem", "cafile"],
    ["always-auth", "always-auth=true", "always-auth"],
    ["_auth", "_auth=dXNlcjpwYXNz", "_auth"],
    ["another host's token", "//registry.example.com/:_authToken=abc", "//registry.example.com/:_authToken"],
    ["another host's password", "//registry.example.com/:_password=abc", "//registry.example.com/:_password"],
    ["an unscoped token", "_authToken=abc", "_authToken"],
    ["an env expansion outside the auth line", "loglevel=${EVIL}", "loglevel"],
    ["a registry that is not public", "registry=https://evil.example/", "registry"],
    ["a company scope rerouted to another host", "@acme:registry=https://registry.npmjs.org/", "@acme:registry"],
    ["a scope sent to an unknown host", "@other:registry=https://evil.example/", "@other:registry"],
    ["a plain http registry", "registry=http://registry.npmjs.org/", "registry"],
    ["an INI section", "[section]", "(a line without a name)"],
  ];
  it.each(refused)("refuses %s and names the KEY only", (_label, line, key) => {
    const reading = parseNpmrc(`loglevel=warn\n${line}\n`, ["@acme"]);
    expect(reading).toEqual({ ok: false, key });
  });

  it("never names a value, even when the refused line carries a token-shaped one", () => {
    const token = canary();
    for (const line of [`always-auth=${token}`, `script-shell=${token}`, token, `//registry.example.com/:_authToken=${token}`]) {
      const reading = parseNpmrc(`${line}\n`, []);
      expect(reading.ok).toBe(false);
      expect(JSON.stringify(reading)).not.toContain(token);
    }
  });

  it("keeps harmless switches and the public registry, routes GitHub Packages scopes, and DROPS the auth line whatever its value", () => {
    const reading = parseNpmrc([
      "; a comment", "# another", "", "engine-strict=true", "legacy-peer-deps=true", "save-prefix=~", "loglevel=warn",
      "registry=https://registry.npmjs.org/", "@acme:registry=https://npm.pkg.github.com", "@other:registry=https://registry.npmjs.org/",
      "//npm.pkg.github.com/:_authToken=${NPM_TOKEN}",
    ].join("\n"), ["@acme"]);
    expect(reading).toEqual({
      ok: true, droppedAuth: true, routed: { "npm.pkg.github.com": ["@acme"] },
      kept: ["engine-strict=true", "legacy-peer-deps=true", "save-prefix=~", "loglevel=warn", "registry=https://registry.npmjs.org/", "@other:registry=https://registry.npmjs.org/"],
    });
  });

  it("a literal committed token on the GitHub Packages line is dropped, not kept", () => {
    const token = canary();
    const reading = parseNpmrc(`@acme:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=${token}\n`, ["@acme"]);
    expect(reading).toMatchObject({ ok: true, droppedAuth: true });
    expect(JSON.stringify(reading)).not.toContain(token);
  });

  it("names a key only when it is plain; a line with no name=value is never named", () => {
    expect(nameableKey("script-shell", true)).toBe("script-shell");
    expect(nameableKey(canary(), false)).toBe("(a line without a name)");
    expect(nameableKey("a b", true)).toBe("(a line without a name)");
  });
});

describe("the token files", () => {
  it("the user config has the routing and exactly ONE host-keyed token line, no unscoped token, no _auth, no always-auth", () => {
    const token = canary();
    const text = renderUserNpmrc(["@b", "@a", "@a"], token);
    expect(text).toBe(`@a:registry=https://npm.pkg.github.com/\n@b:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=${token}\n`);
    expect(text.split("\n").filter((line) => line.includes(token))).toHaveLength(1);
    expect(text).not.toMatch(/always-auth|^_auth|^_authToken|:_auth=/mu);
  });

  it("the derived copy is the kept lines plus our routing plus one token line, and nothing of the repository's own auth", () => {
    const token = canary();
    const text = renderDerivedNpmrc(["engine-strict=true", "registry=https://registry.npmjs.org/"], ["@acme"], token);
    expect(text.split("\n").filter((line) => line.includes("_authToken"))).toEqual([`//npm.pkg.github.com/:_authToken=${token}`]);
    expect(text).toContain("engine-strict=true");
    expect(text).not.toMatch(/always-auth|_password|\$\{/u);
  });

  it("the yarn 1 rc routes the scopes and carries the one host-keyed token", () => {
    const token = canary();
    expect(renderYarnrc(["@acme"], token)).toBe(`"@acme:registry" "https://npm.pkg.github.com/"\n"//npm.pkg.github.com/:_authToken" "${token}"\n`);
  });
});

describe("the manager comes from the lockfile, never from the repository's own pin", () => {
  it.each([
    [["npm"], { ok: true, manager: "npm" }],
    [["yarn1"], { ok: true, manager: "yarn1" }],
    [[], { ok: false, outcome: "refused_no_lockfile" }],
    [["npm", "yarn1"], { ok: false, outcome: "refused_ambiguous_lockfile" }],
    [["pnpm"], { ok: false, outcome: "refused_manager_not_in_image" }],
    [["berry"], { ok: false, outcome: "refused_manager_not_in_image" }],
  ] as const)("%j", (lockfiles, expected) => {
    expect(selectManager(lockfiles)).toEqual(expected);
  });

  it("the commands are fixed: the image's own program, scripts off; yarn 1 reads its npm userconfig (a `--no-default-rc` yarn 1 sends no token), the repository's rc files being replaced in the container", () => {
    expect(installCommand("npm", "k1")).toEqual(["/usr/local/bin/npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=warn", "--include=dev"]);
    const yarn = installCommand("yarn1", "k1");
    expect(yarn[yarn.indexOf("--use-yarnrc") + 1]).toBe("/run/rovara-install/k1.yarnrc");
    expect(yarn.slice(0, 2)).toEqual(["/usr/local/bin/yarn", "install"]);
    for (const flag of ["--frozen-lockfile", "--ignore-scripts", "--non-interactive", "--use-yarnrc"]) expect(yarn).toContain(flag);
    expect(yarn).not.toContain("--no-default-rc");
    expect(yarn.join(" ")).not.toMatch(/\.yarn\/releases|yarn-path/u);
  });
});

describe("inspecting a repository reads files and runs nothing", () => {
  async function repo(files: Record<string, string>): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "pi-inspect-"));
    for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text);
    return directory;
  }

  it("a repository that names GitHub Packages in its lockfile or .npmrc is one the step must handle; others are not", async () => {
    expect((await inspectRepository(await repo({ "package-lock.json": '{"packages":{"x":{"resolved":"https://registry.npmjs.org/x"}}}' }))).namesHost).toBe(false);
    expect((await inspectRepository(await repo({ "package-lock.json": '{"packages":{"x":{"resolved":"https://npm.pkg.github.com/download/@a/x/1/x.tgz"}}}' }))).namesHost).toBe(true);
    expect((await inspectRepository(await repo({ "yarn.lock": "x@1:\n  resolved \"https://registry.yarnpkg.com/x\"\n", ".npmrc": "@acme:registry=https://npm.pkg.github.com/\n" }))).namesHost).toBe(true);
  });

  it("tells yarn 1 from Berry by the lockfile's metadata block, and sees several lockfiles", async () => {
    expect((await inspectRepository(await repo({ "yarn.lock": "# yarn lockfile v1\n\nx@1:\n  version \"1\"\n" }))).lockfiles).toEqual(["yarn1"]);
    expect((await inspectRepository(await repo({ "yarn.lock": "__metadata:\n  version: 8\n" }))).lockfiles).toEqual(["berry"]);
    expect((await inspectRepository(await repo({ "package-lock.json": "{}", "yarn.lock": "x" }))).lockfiles.sort()).toEqual(["npm", "yarn1"]);
    expect((await inspectRepository(await repo({ "pnpm-lock.yaml": "x" }))).lockfiles).toEqual(["pnpm"]);
  });

  it("the lockfile digest changes with the lockfile", async () => {
    const a = await inspectRepository(await repo({ "package-lock.json": "{\"a\":1}" }));
    const b = await inspectRepository(await repo({ "package-lock.json": "{\"a\":2}" }));
    expect(a.lockfileSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(a.lockfileSha256).not.toBe(b.lockfileSha256);
  });

  it("a .npmrc that is a link is 'other', never read through", async () => {
    const directory = await repo({ "package-lock.json": "{}" });
    const elsewhere = join(directory, "real-npmrc");
    await writeFile(elsewhere, "loglevel=warn\n");
    await symlink(elsewhere, join(directory, ".npmrc"));
    expect((await inspectRepository(directory)).npmrc).toEqual({ kind: "other" });
    await mkdir(join(directory, "sub"));
    expect((await inspectRepository(join(directory, "sub"))).npmrc).toEqual({ kind: "absent" });
  });

  it("a .yarnrc is 'absent', a regular file with its text, or 'other' (a link), and never read through", async () => {
    expect((await inspectRepository(await repo({ "yarn.lock": "x" }))).yarnrc).toEqual({ kind: "absent" });
    expect((await inspectRepository(await repo({ "yarn.lock": "x", ".yarnrc": "registry \"https://registry.yarnpkg.com\"\n" }))).yarnrc).toEqual({ kind: "file", text: "registry \"https://registry.yarnpkg.com\"\n" });
    const directory = await repo({ "yarn.lock": "x" });
    await writeFile(join(directory, "real-yarnrc"), "x\n");
    await symlink(join(directory, "real-yarnrc"), join(directory, ".yarnrc"));
    expect((await inspectRepository(directory)).yarnrc).toEqual({ kind: "other" });
  });
});

describe("one run is reduced to a fixed outcome code", () => {
  const token = canary();
  const cases: Array<[string, ReturnType<typeof run>, string]> = [
    ["a clean exit", run(0, ""), "installed"],
    ["E401 from the supported host", run(1, "npm error code E401\nnpm error 401 Unauthorized - GET https://npm.pkg.github.com/@acme%2fx"), "untested_refused"],
    ["E403 from the supported host", run(1, "npm error code E403\nnpm error 403 Forbidden - GET https://npm.pkg.github.com/download/@acme/x/1.0.0/x.tgz"), "untested_refused"],
    ["a 404 on a supported scope", run(1, "npm error code E404\nnpm error 404 Not Found - GET https://npm.pkg.github.com/@acme%2fx"), "untested_refused"],
    ["yarn's 401", run(1, 'error An unexpected error occurred: "https://npm.pkg.github.com/@acme%2fx: Request failed \\"401 Unauthorized\\"".'), "untested_refused"],
    ["a 401 from a PUBLIC host", run(1, "npm error code E401\nnpm error 401 Unauthorized - GET https://registry.npmjs.org/left-pad"), "failed_public_registry"],
    ["the host not on the install's egress list", run(1, "npm error code ENOTFOUND\nnpm error errno ENOTFOUND\nnpm error network request to https://npm.pkg.github.com/@acme%2fx failed, reason: getaddrinfo ENOTFOUND npm.pkg.github.com"), "registry_unreachable"],
    ["yarn's DNS failure", run(1, "error An unexpected error occurred: \"https://npm.pkg.github.com/x: getaddrinfo ENOTFOUND npm.pkg.github.com\"."), "registry_unreachable"],
    ["a timeout", run(1, "npm error code ETIMEDOUT"), "failed_network"],
    ["a reset", run(1, "npm error code ECONNRESET\nnpm error network aborted"), "failed_network"],
    ["a temporary DNS failure", run(1, "npm error code EAI_AGAIN"), "failed_network"],
    ["a 503", run(1, "npm error 503 Service Unavailable - GET https://npm.pkg.github.com/x"), "failed_network"],
    ["an engine mismatch", run(1, "npm error code EBADENGINE\nnpm error engine Unsupported engine"), "failed_engine"],
    ["a container timeout", run(null, "", { timedOut: true }), "failed_timeout"],
    ["a clean exit that a timeout ended", run(0, "", { timedOut: true }), "failed_timeout"],
    ["anything else", run(1, "npm error something nobody planned for"), "failed_unknown"],
    ["a version number that looks like a status", run(1, "npm error while installing https://npm.pkg.github.com/x/1.404.0"), "failed_unknown"],
  ];
  it.each(cases)("%s", (_label, result, outcome) => {
    expect(classifyInstallOutput(result)).toBe(outcome);
  });

  it("looks at the output only: the answer never carries a word of it", () => {
    const answer = classifyInstallOutput(run(1, `npm error 401 Unauthorized - GET https://npm.pkg.github.com/x ${token}`));
    expect(answer).toBe("untested_refused");
    expect(answer).not.toContain(token);
  });
});

// ---- npmjs.com: the second private host. Every token is built at runtime from a repeated character (no literal), and every assertion on a file's text has the token REDACTED first.
const GITHUB = "npm.pkg.github.com";
const NPMJS = "registry.npmjs.org";
const npmToken = (char: string): string => ["npm", "_", char.repeat(36)].join("");
const githubToken = (char: string): string => ["ghp", "_", char.repeat(36)].join("");
const redacted = (text: string, tokens: readonly string[]): string => tokens.reduce((out, token, index) => out.replaceAll(token, `<TOKEN${String(index + 1)}>`), text);
const BOTH: HeldScopes = { [GITHUB]: ["@acme"], [NPMJS]: ["@acme-npm"] };

describe("npmjs.com in the repository's .npmrc", () => {
  it("routes a scope the company holds at npmjs.com (ours to route), keeps a scope held nowhere on the public default, and drops the repository's own npmjs.com token line whatever its value", () => {
    const reading = parseNpmrc([
      "@acme-npm:registry=https://registry.npmjs.org/", "@public-thing:registry=https://registry.npmjs.org/", "@acme:registry=https://npm.pkg.github.com/",
      "//registry.npmjs.org/:_authToken=${NPM_TOKEN}", "//npm.pkg.github.com/:_authToken=${GH_TOKEN}", "registry=https://registry.npmjs.org/", "engine-strict=true",
    ].join("\n"), BOTH);
    expect(reading).toEqual({
      ok: true, droppedAuth: true, routed: { [NPMJS]: ["@acme-npm"], [GITHUB]: ["@acme"] },
      kept: ["@public-thing:registry=https://registry.npmjs.org/", "registry=https://registry.npmjs.org/", "engine-strict=true"],
    });
  });
  it("a committed npm token is dropped, never kept or named", () => {
    const token = npmToken("A");
    const reading = parseNpmrc(`@acme-npm:registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=${token}\n`, BOTH);
    expect(reading).toMatchObject({ ok: true, droppedAuth: true });
    expect(JSON.stringify(reading)).not.toContain(token);
  });
  it("never sends a scope to a host that does not hold it: a GitHub scope to npmjs.com, an npm scope to GitHub Packages, either to another host, are refused (the key is named, not the value)", () => {
    for (const [line, key] of [["@acme:registry=https://registry.npmjs.org/", "@acme:registry"], ["@acme-npm:registry=https://npm.pkg.github.com/", "@acme-npm:registry"], ["@acme-npm:registry=https://registry.yarnpkg.com/", "@acme-npm:registry"], ["@acme-npm:registry=https://evil.example/", "@acme-npm:registry"], ["@acme-npm:registry=http://registry.npmjs.org/", "@acme-npm:registry"]] as const) {
      expect(parseNpmrc(`${line}\n`, BOTH), line).toEqual({ ok: false, key });
    }
  });
  it("with only GitHub Packages held, an npm scope line is the public default (kept) and the npmjs.com token line is still dropped", () => {
    expect(parseNpmrc("@acme-npm:registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=x\n", { [GITHUB]: ["@acme"] })).toEqual({ ok: true, droppedAuth: true, routed: {}, kept: ["@acme-npm:registry=https://registry.npmjs.org/"] });
  });
});

describe("the token files with two hosts (each token only on its own host's line)", () => {
  const gh = githubToken("g"), np = npmToken("n");
  const access: HostAccess[] = [{ host: NPMJS, scopes: ["@acme-npm", "@acme-npm"], token: np }, { host: GITHUB, scopes: ["@b", "@a"], token: gh }];
  it("the npm userconfig routes each scope to its own host and has exactly one token line per host, host-keyed, in host order", () => {
    const text = renderUserNpmrcFor(access);
    expect(redacted(text, [gh, np])).toBe([
      "@a:registry=https://npm.pkg.github.com/", "@b:registry=https://npm.pkg.github.com/", "@acme-npm:registry=https://registry.npmjs.org/",
      "//npm.pkg.github.com/:_authToken=<TOKEN1>", "//registry.npmjs.org/:_authToken=<TOKEN2>", "",
    ].join("\n"));
    for (const [token, host] of [[gh, GITHUB], [np, NPMJS]] as const) {
      const lines = text.split("\n").filter((line) => line.includes(token));
      expect(lines).toEqual([`//${host}/:_authToken=${token}`]);
    }
    expect(text).not.toMatch(/always-auth|^_auth|^_authToken|:_auth=/mu);
  });
  it("a single npm host writes npm's scope mapping and one npm token line, and nothing of GitHub", () => {
    const text = renderUserNpmrcFor([{ host: NPMJS, scopes: ["@acme-npm"], token: np }]);
    expect(redacted(text, [np])).toBe("@acme-npm:registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=<TOKEN1>\n");
    expect(text).not.toContain(GITHUB);
  });
  it("the derived copy is the kept lines, our routing and one token line per host it was given", () => {
    const text = renderDerivedNpmrcFor(["engine-strict=true", "registry=https://registry.npmjs.org/"], [access[0]!]);
    expect(redacted(text, [np])).toBe("engine-strict=true\nregistry=https://registry.npmjs.org/\n@acme-npm:registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=<TOKEN1>\n");
    expect(text).not.toContain(gh);
    expect(text).not.toMatch(/always-auth|_password|\$\{/u);
  });
  it("the yarn 1 rc routes and keys the same way", () => {
    expect(redacted(renderYarnrcFor(access), [gh, np])).toBe([
      '"@a:registry" "https://npm.pkg.github.com/"', '"@b:registry" "https://npm.pkg.github.com/"', '"@acme-npm:registry" "https://registry.npmjs.org/"',
      '"//npm.pkg.github.com/:_authToken" "<TOKEN1>"', '"//registry.npmjs.org/:_authToken" "<TOKEN2>"', "",
    ].join("\n"));
  });
  it("the GitHub-only forms are unchanged", () => {
    expect(redacted(renderUserNpmrc(["@acme"], gh), [gh])).toBe("@acme:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=<TOKEN1>\n");
    expect(redacted(renderYarnrc(["@acme"], gh), [gh])).toBe('"@acme:registry" "https://npm.pkg.github.com/"\n"//npm.pkg.github.com/:_authToken" "<TOKEN1>"\n');
    expect(redacted(renderDerivedNpmrc([], ["@acme"], gh), [gh])).toBe("@acme:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=<TOKEN1>\n");
  });
});

describe("inspecting names npmjs.com only through a scope the company holds there", () => {
  async function repo(files: Record<string, string>): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "pi-npmjs-"));
    for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text);
    return directory;
  }
  const lock = (resolved: string): string => JSON.stringify({ packages: { "node_modules/x": { resolved } } });
  it("an ordinary npm repository names nothing (the public default is no reason to run the install); a held scope's resolved address does", async () => {
    const held: HeldScopes = { [NPMJS]: ["@acme-npm"] };
    const plain = await inspectRepository(await repo({ "package-lock.json": lock("https://registry.npmjs.org/left-pad/-/left-pad-1.0.0.tgz") }), held);
    expect([plain.namesHost, plain.hosts]).toEqual([false, []]);
    const unheld = await inspectRepository(await repo({ "package-lock.json": lock("https://registry.npmjs.org/@other/x/-/x-1.0.0.tgz") }), held);
    expect(unheld.hosts).toEqual([]);
    const named = await inspectRepository(await repo({ "package-lock.json": lock("https://registry.npmjs.org/@acme-npm/x/-/x-1.0.0.tgz") }), held);
    expect([named.namesHost, named.hosts]).toEqual([true, [NPMJS]]);
    expect((await inspectRepository(await repo({ "package-lock.json": lock("https://registry.npmjs.org/@acme-npm/x/-/x-1.0.0.tgz") }))).hosts).toEqual([]);
  });
  it("yarn 1's alias and an rc that routes the scope name it too; both hosts are listed in host order", async () => {
    const held: HeldScopes = { [NPMJS]: ["@acme-npm"], [GITHUB]: ["@acme"] };
    expect((await inspectRepository(await repo({ "yarn.lock": 'x@1:\n  resolved "https://registry.yarnpkg.com/@acme-npm/x/-/x-1.0.0.tgz#abc"\n' }), held)).hosts).toEqual([NPMJS]);
    expect((await inspectRepository(await repo({ "package-lock.json": "{}", ".npmrc": "@acme-npm:registry=https://registry.npmjs.org/\n" }), held)).hosts).toEqual([NPMJS]);
    const both = await inspectRepository(await repo({ "package-lock.json": `${lock("https://registry.npmjs.org/@acme-npm/x/-/x-1.0.0.tgz")}\n${lock("https://npm.pkg.github.com/download/@acme/y/1.0.0/abc")}` }), held);
    expect(both.hosts).toEqual([GITHUB, NPMJS]);
  });
});

describe("classifying a run that used npmjs.com", () => {
  const hosts = [NPMJS] as const;
  it("a 401, 403 or 404 that names npmjs.com is the registry saying no to the token", () => {
    for (const line of ["npm error code E401\nnpm error 401 Unauthorized - GET https://registry.npmjs.org/@acme-npm%2fx", "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@acme-npm%2fx - Not found", "npm error code E403\nnpm error 403 Forbidden - GET https://registry.npmjs.org/@acme-npm%2fx"]) {
      expect(classifyInstallOutput(run(1, line), hosts), line).toBe("untested_refused");
    }
  });
  it("npmjs.com that cannot be found is a network fault, never 'staff must turn on GitHub Packages'; the same words for GitHub Packages still are", () => {
    expect(classifyInstallOutput(run(1, "npm error code ENOTFOUND\nnpm error request to https://registry.npmjs.org/@acme-npm%2fx failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org"), hosts)).toBe("failed_network");
    expect(classifyInstallOutput(run(1, "getaddrinfo ENOTFOUND npm.pkg.github.com"), [GITHUB, NPMJS])).toBe("registry_unreachable");
  });
  it("a default run reads as before (GitHub Packages only), so a 404 from npmjs.com is a public registry's", () => {
    expect(classifyInstallOutput(run(1, "npm error 404 Not Found - GET https://registry.npmjs.org/nope"))).toBe("failed_public_registry");
    expect(classifyInstallOutput(run(0, ""), hosts)).toBe("installed");
  });
});

// MUTANT Y1: the yarn 1 guard accepts a host that is a substring of yarn's alias address (yarn 1.22 `isRequestToRegistry` uses indexOf, so it would send the npmjs.com token there).
describe("yarn 1 would send the npmjs.com token to any host inside \"https://registry.yarnpkg.com\": such a host refuses the repository", () => {
  it("finds pkg.com, npkg.com, arnpkg.com, g.com and a single-label host, in a resolved line, a package.json address, a protocol-relative address, with a port, userinfo, www, upper case, an escape or a full-width spelling", () => {
    const lock = (address: string): string => `# yarn lockfile v1\n\n"@acme-npm/x@^1":\n  version "1.0.0"\n  resolved "${address}"\n`;
    expect(yarnTokenTrapHosts(lock("https://pkg.com/@acme-npm/x/-/x-1.0.0.tgz#abc"))).toEqual(["pkg.com"]);
    for (const [address, host] of [["https://npkg.com/@a/x.tgz", "npkg.com"], ["https://arnpkg.com/@a/x.tgz", "arnpkg.com"], ["http://g.com/@a/x.tgz", "g.com"], ["https://registry/@a/x.tgz", "registry"],
      ["//pkg.com/@a/x.tgz", "pkg.com"], ["https://pkg.com:443/@a/x.tgz", "pkg.com"], ["https://user:pw@pkg.com/@a/x.tgz", "pkg.com"], ["https://www.pkg.com/@a/x.tgz", "pkg.com"], ["https://PKG.COM/@a/x.tgz", "pkg.com"],
      ["https://\\u0070kg.com/@a/x.tgz", "pkg.com"], ["https://\uff50\uff4b\uff47.com/@a/x.tgz", "pkg.com"], ["https://yarnpkg.com/@a/x.tgz", "yarnpkg.com"]] as const) {
      expect(yarnTokenTrapHosts(lock(address)), address).toContain(host);
    }
    expect(yarnTokenTrapHosts(JSON.stringify({ dependencies: { "@acme-npm/x": "https://pkg.com/@acme-npm/x/-/x-1.0.0.tgz" } }))).toEqual(["pkg.com"]);
  });
  it("npm's registry, yarn's alias itself and ordinary hosts are not such hosts", () => {
    const text = ["https://registry.yarnpkg.com/@a/x/-/x-1.0.0.tgz", "https://registry.npmjs.org/@a/x/-/x-1.0.0.tgz", "https://npm.pkg.github.com/download/@a/x/1.0.0/abc", "https://codeload.github.com/a/b/tar.gz/abc",
      "https://www.registry.yarnpkg.com/@a/x.tgz", "https://pkg.com.evil.example/@a/x.tgz", "https://pkg.com./@a/x.tgz", "https://registry.yarnpkg.com.evil.example/x"].map((address) => `  resolved "${address}"`).join("\n");
    expect(yarnTokenTrapHosts(text)).toEqual([]);
  });
  it("looks at yarn.lock and every package.json (workspaces included, node_modules skipped)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-yarn-trap-"));
    const clean = '# yarn lockfile v1\n\n"@acme-npm/x@^1":\n  resolved "https://registry.yarnpkg.com/@acme-npm/x/-/x-1.0.0.tgz#abc"\n';
    await writeFile(join(directory, "yarn.lock"), clean);
    await writeFile(join(directory, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
    await mkdir(join(directory, "node_modules", "z"), { recursive: true });
    await writeFile(join(directory, "node_modules", "z", "package.json"), JSON.stringify({ homepage: "https://pkg.com/" }));
    expect(await yarnTokenTrap(directory)).toBe(false);
    await mkdir(join(directory, "packages", "app"), { recursive: true });
    await writeFile(join(directory, "packages", "app", "package.json"), JSON.stringify({ dependencies: { "@acme-npm/y": "https://kg.com/@acme-npm/y/-/y-1.0.0.tgz" } }));
    expect(await yarnTokenTrap(directory)).toBe(true);
    const lockOnly = await mkdtemp(join(tmpdir(), "pi-yarn-trap-"));
    await writeFile(join(lockOnly, "yarn.lock"), clean.replace("registry.yarnpkg.com", "pkg.com"));
    expect(await yarnTokenTrap(lockOnly)).toBe(true);
  });
});
