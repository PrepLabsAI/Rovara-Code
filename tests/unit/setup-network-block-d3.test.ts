// HO-03 (E2E-C alarm 4): a restore that could not REACH its package registry is the environment's failure and is worded as such, for every package manager, never as a failed test.
import { describe, expect, it } from "vitest";
import { DEFAULT_AGENT_ALLOW_DOMAINS, KEPT_CLOSED_HOSTS, networkBlockOfText, setupNetworkBlockOf, stopOf, typedStopOf, type SetupOutcome } from "@agentx/contracts";

const failed = (failure: { stage?: "setup" | "readiness"; command?: string; summary?: string; outputTail?: string }): SetupOutcome => ({
  setup: "failed", readinessSkipped: true, failed: [{ stage: failure.stage ?? "setup", index: 0, reason: "exited", exitCode: 1, ...failure }],
});

// What each ecosystem's tool prints when its registry host cannot be resolved or connected to. One case per manager: the reader is general, never one registry's sentence.
const UNREACHABLE: ReadonlyArray<readonly [string, string | undefined, string, string]> = [
  ["NuGet", "api.nuget.org", "dotnet restore", "Demo.Tests.csproj : error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json.\n  Name or service not known (api.nuget.org:443)"],
  ["npm", "registry.npmjs.org", "npm ci", "npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/left-pad failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org"],
  ["npm", "registry.yarnpkg.com", "yarn install", "error An unexpected error occurred: \"https://registry.yarnpkg.com/x/-/x-1.0.0.tgz: getaddrinfo EAI_AGAIN registry.yarnpkg.com\"."],
  ["npm", "registry.npmjs.org", "pnpm install", " ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmjs.org/x: request to https://registry.npmjs.org/x failed, reason: connect ETIMEDOUT 104.16.0.1:443"],
  // pip's retry line names no host at all: the command says which ecosystem it was.
  ["PyPI", undefined, "pip install -r requirements.txt", "WARNING: Retrying (Retry(total=0)) after connection broken by 'NewConnectionError(\"<pip._vendor.urllib3.connection.HTTPSConnection object at 0x7f>: Failed to establish a new connection: [Errno -2] Name or service not known\")': /simple/requests/\nERROR: Could not find a version that satisfies the requirement requests (from versions: none)"],
  ["PyPI", "files.pythonhosted.org", "uv sync", "error: Failed to download `requests==2.31.0`\n  Caused by: Failed to fetch: `https://files.pythonhosted.org/packages/x.whl`\n  dns error: failed to lookup address information: Temporary failure in name resolution"],
  ["Maven", "repo.maven.apache.org", "mvn -B verify", "[ERROR] Failed to execute goal: Could not transfer artifact org.x:y:pom:1 from/to central (https://repo.maven.apache.org/maven2): repo.maven.apache.org: Name or service not known"],
  ["Maven", "plugins.gradle.org", "./gradlew build", "> Could not resolve all files for configuration ':classpath'.\n   > Could not GET 'https://plugins.gradle.org/m2/x.pom'. java.net.UnknownHostException: plugins.gradle.org"],
  ["Go", "proxy.golang.org", "go mod download", "go: github.com/x/y@v1.0.0: Get \"https://proxy.golang.org/github.com/x/y/@v/v1.0.0.mod\": dial tcp: lookup proxy.golang.org on 10.42.0.2:53: no such host"],
  ["crates.io", "index.crates.io", "cargo fetch", "error: failed to get `serde` as a dependency\n  warning: spurious network error (3 tries remaining): [6] Could not resolve host: index.crates.io"],
  ["Packagist", "repo.packagist.org", "composer install", "curl error 6 while downloading https://repo.packagist.org/packages.json: Could not resolve host: repo.packagist.org"],
  ["RubyGems", "rubygems.org", "bundle install", "Could not fetch specs from https://rubygems.org/\nSocketError: getaddrinfo: Temporary failure in name resolution (rubygems.org:443)"],
];

describe("a restore that could not reach its package registry", () => {
  it.each(UNREACHABLE)("is the %s registry (%s) for `%s`", (registry, host, command, tail) => {
    expect(setupNetworkBlockOf(failed({ command, outputTail: tail }))).toEqual({ registry, ...(host === undefined ? {} : { host }) });
  });

  it("names the host a company's own mirror was reached at when the manager's own output says which ecosystem it was", () => {
    expect(networkBlockOfText("npm error network request to https://npm.corp-mirror.example/x failed, reason: getaddrinfo ENOTFOUND npm.corp-mirror.example")).toEqual({ registry: "npm", host: "npm.corp-mirror.example" });
    expect(networkBlockOfText("error NU1301: Unable to load the service index for source https://nuget.corp-mirror.example/v3/index.json. Connection refused")).toEqual({ registry: "NuGet", host: "nuget.corp-mirror.example" });
  });

  it("reads only a setup step that did not finish", () => {
    const tail = UNREACHABLE[0]![3];
    expect(setupNetworkBlockOf(failed({ stage: "readiness", command: "dotnet test", outputTail: tail }))).toBeUndefined();
    expect(setupNetworkBlockOf({ setup: "ok" })).toBeUndefined();
    expect(setupNetworkBlockOf({ setup: "partial", failed: [{ stage: "readiness", index: 0, reason: "exited", outputTail: tail }] })).toBeUndefined();
    expect(setupNetworkBlockOf(undefined)).toBeUndefined();
  });

  it("is not matched for any other failure", () => {
    const others = [
      // The registry answered: reached, but refused or missing a package. Not an egress block.
      failed({ command: "dotnet restore", outputTail: "error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json.\n  Response status code does not indicate success: 401 (Unauthorized)." }),
      failed({ command: "npm ci", outputTail: "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/not-a-package" }),
      failed({ command: "pip install x", outputTail: "ERROR: No matching distribution found for x\nERROR: Could not find a version that satisfies the requirement x (from versions: none)" }),
      // The project's own code or tests failed.
      failed({ command: "dotnet restore", outputTail: "error CS1002: ; expected\nBuild FAILED." }),
      failed({ command: "make setup", outputTail: "make: *** [setup] Error 2" }),
      failed({ command: "npm run build", summary: "setup step 3 exited 1" }),
      // A connection that failed to an address that is not a package registry.
      failed({ command: "npm run db:migrate", outputTail: "Error: connect ECONNREFUSED 127.0.0.1:5432" }),
      failed({ command: "npm run db:migrate", outputTail: "Error: getaddrinfo ENOTFOUND db" }),
      failed({ command: "./scripts/seed.sh", outputTail: "curl: (6) Could not resolve host: seed.example.test" }),
      failed({ command: "npm test", outputTail: "request to http://localhost:3000/health failed, reason: connect ECONNREFUSED 127.0.0.1:3000" }),
      // A registry named in the output, a failure to reach something else.
      failed({ command: "npm ci", outputTail: "added 120 packages from registry.npmjs.org\nError: connect ECONNREFUSED 127.0.0.1:6379\nSetup step failed" }),
    ];
    for (const outcome of others) expect(setupNetworkBlockOf(outcome), JSON.stringify(outcome)).toBeUndefined();
  });

  it("gives the registry only letters, digits, dots and hyphens for a host", () => {
    for (const [, , command, tail] of UNREACHABLE) {
      const found = networkBlockOfText(tail, command);
      if (found?.host !== undefined) expect(found.host).toMatch(/^[a-z0-9.-]+$/u);
      expect(found).toBeDefined();
    }
  });
});

// D3 review (combine): only a restore or install names the registry when the line names no registry host. A build or test step of the same manager whose own code could not reach an address is not a registry failure.
describe("only a restore or install verb names the registry", () => {
  const LINES = ["getaddrinfo EAI_AGAIN db.example.com", "Could not resolve host: cache.example.net", "Failed to establish a new connection: [Errno -2] Name or service not known (https://api.example.org/v1)"];
  const BUILD_OR_TEST = ["dotnet test", "dotnet build", "go test ./...", "go build ./...", "cargo test", "cargo build", "mvn -B verify", "./gradlew test", "composer run test", "nuget", "npm test", "pytest -q"];
  const RESTORE: ReadonlyArray<readonly [string, string]> = [
    ["dotnet restore", "NuGet"], ["dotnet tool restore", "NuGet"], ["go mod download", "Go"], ["go get ./...", "Go"], ["cargo fetch", "crates.io"], ["composer install", "Packagist"],
    ["mvn -B dependency:go-offline", "Maven"], ["./gradlew --refresh-dependencies dependencies", "Maven"], ["npm ci", "npm"], ["pip install -r requirements.txt", "PyPI"], ["bundle install", "RubyGems"],
  ];
  it("property: every build or test command with every unreachable line that names no registry host is no registry failure", () => {
    for (const command of BUILD_OR_TEST) for (const line of LINES) expect(networkBlockOfText(line, command), `${command} | ${line}`).toBeUndefined();
  });
  it("every restore or install command with a name failure reads as its registry", () => {
    for (const [command, registry] of RESTORE) expect(networkBlockOfText(LINES[0]!, command)?.registry, command).toBe(registry);
  });
  it("a known registry host on the line still decides whatever the command", () => {
    expect(networkBlockOfText("dial tcp: lookup proxy.golang.org: no such host", "go test ./...")).toEqual({ registry: "Go", host: "proxy.golang.org" });
  });
});

describe("the stop for a registry that could not be reached", () => {
  const stop = stopOf("INSTALL_FAILED", { registry: "NuGet", host: "api.nuget.org" });

  it("says it could not reach the registry, never that tests failed, and who can fix it", () => {
    expect(stop.cause).toContain("Rovara could not reach the NuGet package registry (api.nuget.org)");
    expect(stop.cause).toContain("nothing was built");
    expect(stop.cause.toLowerCase()).not.toContain("test");
    expect(stop.cause.length).toBeLessThanOrEqual(300);
    expect(stop.fixer).toBe("admin");
    expect(stop.action).toMatchObject({ id: "step.retry", allowed: true });
    expect(stop.short).toBe("a package registry can't be reached");
  });

  it("keeps the generic words for an install that failed for any other reason", () => {
    const plain = stopOf("INSTALL_FAILED");
    expect(plain.cause).toBe("Installing the project's dependencies failed, so nothing could be built. Fix the project's setup, then start the step again.");
    expect(plain.fixer).toBe("requester");
    expect(plain.short).toBe("setup failed");
  });

  it("is the typed stop a blocked workflow carries, read back with its parameters", () => {
    expect(typedStopOf({ state: "BLOCKED", blockReason: stop.cause, blockStop: { reason: stop.cause, stop } })).toMatchObject({ code: "INSTALL_FAILED", params: { registry: "NuGet", host: "api.nuget.org" } });
  });
});

// E2E-C r2 alarm 3 (HO-01): a Composer line with no `--prefer-source` (a project setup read before P4) fetched `dist` zipballs from api.github.com, which the DNS firewall blocked. The reader names Composer's ecosystem rightly;
// the words must not call GitHub's API "the Packagist registry", and must not tell an admin to allow a host Rovara keeps closed on purpose.
describe("a restore stopped at a host Rovara keeps closed (GitHub's API)", () => {
  const HO01 = "Failed to download phar-io/version from dist: curl error 6 while downloading https://api.github.com/repos/phar-io/version/zipball/abc: Could not resolve host: api.github.com";

  it("reads as Composer at api.github.com, and the words say Composer tried GitHub's API, which Rovara keeps closed, and that Rovara installs from source; Get ready refreshes the setup", () => {
    const block = setupNetworkBlockOf(failed({ command: "composer install", outputTail: HO01 }));
    expect(block).toEqual({ registry: "Packagist", host: "api.github.com" });
    const stop = stopOf("INSTALL_FAILED", { ...block! });
    expect(stop.cause).toContain("Composer tried to download packages from GitHub's API (api.github.com), which Rovara keeps closed");
    expect(stop.cause).toContain("Rovara installs them from source instead");
    expect(stop.cause).toContain("run Get ready again to refresh the project's setup");
    expect(stop.cause).not.toContain("Packagist");
    expect(stop.cause).not.toMatch(/allowed domains|allow it/u);
    expect(stop.cause.length).toBeLessThanOrEqual(300);
    expect(stop.short).toBe("setup tried a host Rovara keeps closed");
  });

  it("for every registry: a kept-closed host is never named the registry, nor offered to an admin to allow; any other host keeps the registry's words", () => {
    for (const [registry] of UNREACHABLE) {
      for (const host of KEPT_CLOSED_HOSTS) {
        const cause = stopOf("INSTALL_FAILED", { registry, host }).cause;
        expect(cause, `${registry} ${host}`).not.toMatch(/package registry|allowed domains|allow it/u);
        expect(cause, `${registry} ${host}`).toContain(host);
        expect(cause, `${registry} ${host}`).toContain("which Rovara keeps closed");
      }
      expect(stopOf("INSTALL_FAILED", { registry, host: "registry.example.com" }).cause).toContain(`Rovara could not reach the ${registry} package registry (registry.example.com)`);
    }
  });

  it("a host kept closed is really closed: it is not on the machines' default allow list", () => {
    for (const host of KEPT_CLOSED_HOSTS) expect(DEFAULT_AGENT_ALLOW_DOMAINS, host).not.toContain(host);
  });
});
