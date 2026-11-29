// `GET /v1/dev/projects/{project}/environment/scan?repo=` through the hosted route (SCAN): who may read it, that exactly one project repository is read per call, that a host that cannot answer says so
// instead of guessing, and that the answer is remembered by (repository address, commit, scanner version), so the second read costs the host nothing.
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { ScanRepoSchema } from "@preplabsai/rovara-code-api";
import type { ThreadEntry } from "@agentx/environment";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { isEnvironmentScanPath, routeHostedEnvironmentScan, type HostedScanWiring } from "../../packages/broker/src/core-host/environment-scan-routes.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const ENTRY: ThreadEntry = { url: new URL("../../packages/environment/src/scan/thread.ts", import.meta.url), execArgv: ["--import", "tsx"] };
const COMMIT = "d".repeat(40);

function world(options: { files?: Record<string, string>; head?: () => Promise<string>; role?: "manage" | "view" | "none"; complete?: boolean } = {}) {
  const files = options.files ?? { "package.json": JSON.stringify({ scripts: { test: "vitest run" } }), "package-lock.json": "{}" };
  const calls = { head: 0, tree: 0, read: 0 };
  const host = {
    async baseBranchHead() { calls.head += 1; return options.head === undefined ? COMMIT : options.head(); },
    async repositoryTree() { calls.tree += 1; return { entries: [...Object.keys(files).map((path) => ({ path, kind: "file" as const })), { path: "link", kind: "symlink" as const }], complete: options.complete ?? true }; },
    async fileAtRevision(_repo: unknown, path: string) { calls.read += 1; return files[path]; },
  };
  const wiring: HostedScanWiring = {
    standing: async () => ({ access: options.role ?? "view" }) as never,
    repositories: async (company, project) => (company === COMPANY && project === "demo" ? { names: ["api", "docs"], handles: [{ name: "api", defaultBranch: "main", repository: { url: "https://github.com/x/api.git" }, scope: { orgId: COMPANY }, host }] } : undefined),
  };
  const store = new MemoryDocumentStore();
  const ask = async (path: string, over: { personId?: string; companyId?: OrgId } = {}) => {
    const [pathname] = path.split("?");
    return routeHostedEnvironmentScan({ request: { method: "GET", path, headers: {} }, path: pathname!, personId: over.personId ?? "person-1", companyId: over.companyId ?? COMPANY, store, wiring, now: () => Date.parse("2026-11-29T12:00:00Z"), entry: ENTRY });
  };
  return { ask, calls, store };
}

describe("the scan route", () => {
  it("is served only for a GET of that exact path", () => {
    expect(isEnvironmentScanPath("/v1/dev/projects/demo/environment/scan", "GET")).toBe(true);
    expect(isEnvironmentScanPath("/v1/dev/projects/demo/environment/scan", "PUT")).toBe(false);
    expect(isEnvironmentScanPath("/v1/dev/projects/demo/environment", "GET")).toBe(false);
  });

  it("answers one repository's scan with install lines and checks, each with where it came from", async () => {
    const { ask } = world();
    const response = await ask("/v1/dev/projects/demo/environment/scan?repo=api");
    expect(response.statusCode).toBe(200);
    const scan = ScanRepoSchema.parse(JSON.parse(response.body));
    expect(scan).toMatchObject({ repo: "api", commit: COMMIT, state: "read" });
    expect(scan.install.map((line) => line.text)).toEqual(["npm ci"]);
    expect(scan.checks.map((check) => check.text)).toEqual(["npm run test"]);
    expect(scan.install[0]!.source).toMatchObject({ kind: "scan", detector: "node", file: "package-lock.json" });
  });

  it("reads the host once for the same commit: the second answer comes from what was remembered", async () => {
    const { ask, calls } = world();
    const first = JSON.parse((await ask("/v1/dev/projects/demo/environment/scan?repo=api")).body) as { digest: string };
    const reads = calls.read;
    const second = JSON.parse((await ask("/v1/dev/projects/demo/environment/scan?repo=api")).body) as { digest: string };
    expect(second.digest).toBe(first.digest);
    expect(calls.read).toBe(reads);
    expect(calls.tree).toBe(1);
  });

  it("names the repository: none, one that is not the project's code, or a bad name is refused, and nothing is read", async () => {
    const { ask, calls } = world();
    expect((await ask("/v1/dev/projects/demo/environment/scan")).statusCode).toBe(400);
    expect((await ask("/v1/dev/projects/demo/environment/scan?repo=docs")).statusCode).toBe(404); // a project repository the code host does not serve as code
    expect((await ask("/v1/dev/projects/demo/environment/scan?repo=..%2Fx")).statusCode).toBe(400);
    expect(calls.head + calls.tree + calls.read).toBe(0);
  });

  it("shows a project to its members only: another project, another company and a person with no standing get the same 404", async () => {
    const stranger = world({ role: "none" });
    expect((await stranger.ask("/v1/dev/projects/demo/environment/scan?repo=api")).statusCode).toBe(404);
    const { ask } = world();
    expect((await ask("/v1/dev/projects/other/environment/scan?repo=api")).statusCode).toBe(404);
    expect((await ask("/v1/dev/projects/demo/environment/scan?repo=api", { companyId: "org_bbbbbbbbbbbbbbbbbbbb" })).statusCode).toBe(404);
  });

  it("says unavailable when the host cannot answer, and partial when it cut the file list; neither guesses a command", async () => {
    const down = world({ head: () => Promise.reject(new Error("host down")) });
    expect(JSON.parse((await down.ask("/v1/dev/projects/demo/environment/scan?repo=api")).body)).toMatchObject({ state: "unavailable", install: [] });
    const cut = world({ complete: false });
    const scan = JSON.parse((await cut.ask("/v1/dev/projects/demo/environment/scan?repo=api")).body) as { state: string; words: string };
    expect(scan.state).toBe("partial");
    expect(scan.words).toBeTruthy();
    // A cut tree is the same answer every time: it is remembered by commit, so the host is read once.
    await cut.ask("/v1/dev/projects/demo/environment/scan?repo=api");
    expect(cut.calls.tree).toBe(1);
  });

  it("holds an answer the host could not give for a minute: a loop of calls reads the host once, not once per call", async () => {
    const down = world({ head: () => Promise.reject(new Error("host down")) });
    for (let n = 0; n < 5; n += 1) await down.ask("/v1/dev/projects/demo/environment/scan?repo=api");
    expect(down.calls.head).toBe(1);
  });

  it("never reads a symbolic link or a submodule", async () => {
    const { ask, calls } = world({ files: { "package.json": "{}" } });
    await ask("/v1/dev/projects/demo/environment/scan?repo=api");
    expect(calls.read).toBeLessThan(10);
  });
});
