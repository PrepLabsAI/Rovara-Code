// #1704: `rovara project machine-size <project>` against a scripted broker: feature-on card (with and without card lines,
// peak memory present and absent), feature-off (NOT_AVAILABLE_HERE -> answer, exit 0), --json, no `set` subcommand, and refusals in the server's own words.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MACHINE_STORED_ONLY_LINE, NOT_IN_A_COMPANY_MESSAGE } from "@agentx/contracts";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { createCliProgram, executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4417";
const ISSUER = `${ORIGIN}/v1/auth`;
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const CHOICES = [
  { id: "arm64-2-8", label: "ARM, 2 vCPU, 8 GB", costNote: "The standard size, about $0.09 an hour." },
  { id: "arm64-4-16", label: "ARM, 4 vCPU, 16 GB", costNote: "About 2 times the cost of the standard size, about $0.17 an hour." },
  { id: "x86_64-4-16", label: "x86, 4 vCPU, 16 GB", costNote: "About 2.5 times the cost of the standard size, about $0.22 an hour." },
];

/** Exact hosted route response shape from packages/broker/src/aws/developer-routes.ts (`formatMachineSizeResponse`). */
const HOSTED_MEASURED = {
  measuredPeakMemoryMiB: 6144,
  testTimeMs: 120_000,
  suggestedSize: "arm64-4-16",
  currentSize: "arm64-2-8",
  storedOnlyLine: MACHINE_STORED_ONLY_LINE,
  choices: CHOICES,
};

const HOSTED_UNMEASURED = {
  measuredPeakMemoryMiB: null,
  testTimeMs: null,
  suggestedSize: null,
  currentSize: null,
  storedOnlyLine: MACHINE_STORED_ONLY_LINE,
  choices: CHOICES,
};

const CARD_WITH_LINES = {
  ...HOSTED_MEASURED,
  lines: [
    "Suggested machine: ARM, 4 vCPU, 16 GB",
    "Why: peak memory 6144 MiB; memory headroom 1.5x; peak memory includes file cache; suite 2 min; current chip retained; an ARM run does not prove x86 compatibility",
    "Your choice: ARM, 2 vCPU, 8 GB",
    MACHINE_STORED_ONLY_LINE,
  ],
};

type Call = { method: string; path: string; authorization: string | null };
type Reply = { status?: number; body: Record<string, unknown> };

async function cli(script: (call: Call) => Reply, options: { signedIn?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), "rovara-machine-size-cli-"));
  dirs.push(home);
  await saveDeveloperEnvironment(home, "laptop", entry);
  const tokenStore = new InMemoryTokenStore();
  if (options.signedIn !== false) {
    await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "member-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  }
  const out: string[] = [], err: string[] = [], calls: Call[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const call: Call = { method: init?.method ?? "GET", path: target.pathname, authorization: headers.get("authorization") };
    calls.push(call);
    const reply = script(call);
    return new Response(JSON.stringify({ ...reply.body, requestId: `req-${calls.length}` }), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], {
    fetchImplementation, tokenStore, environments: { home },
    stdout: { write: (text: string) => out.push(text) },
    stderr: { write: (text: string) => err.push(text) },
  });
  return { run, text: () => out.join(""), errors: () => err.join(""), calls };
}

describe("rovara project machine-size", () => {
  it("calls GET /v1/dev/projects/{project}/machine-size as the signed-in person and prints sizes, peak memory, and offered sizes", async () => {
    const h = await cli(() => ({ body: HOSTED_MEASURED }));
    expect(await h.run(["project", "machine-size", "payments"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "GET", path: "/v1/dev/projects/payments/machine-size", authorization: "Bearer member-token" }]);
    expect(h.errors()).toBe("");
    expect(h.text()).toBe([
      "Machine size for payments:",
      "  Suggested size: arm64-4-16 (ARM, 4 vCPU, 16 GB)",
      "  Chosen size: arm64-2-8 (ARM, 2 vCPU, 8 GB)",
      "  Measured peak memory: 6144 MiB",
      "  Measured test time: 2 min",
      `  ${MACHINE_STORED_ONLY_LINE}`,
      "Offered sizes:",
      "  * arm64-2-8  ARM, 2 vCPU, 8 GB — The standard size, about $0.09 an hour.",
      "    arm64-4-16  ARM, 4 vCPU, 16 GB — About 2 times the cost of the standard size, about $0.17 an hour. (suggested)",
      "    x86_64-4-16  x86, 4 vCPU, 16 GB — About 2.5 times the cost of the standard size, about $0.22 an hour.",
      "Change the machine size on the Rovara web page.",
      "",
    ].join("\n"));
  });

  it("prints card lines (headline, reasons, choice) without repeating the stored-only line when present", async () => {
    const h = await cli(() => ({ body: CARD_WITH_LINES }));
    expect(await h.run(["project", "machine-size", "payments"]), h.errors()).toBe(0);
    const output = h.text();
    expect(output).toContain("  Suggested machine: ARM, 4 vCPU, 16 GB");
    expect(output).toContain("  Why: peak memory 6144 MiB; memory headroom 1.5x; peak memory includes file cache; suite 2 min; current chip retained; an ARM run does not prove x86 compatibility");
    expect(output).toContain("  Your choice: ARM, 2 vCPU, 8 GB");
    expect(output).toContain("  Suggested size: arm64-4-16 (ARM, 4 vCPU, 16 GB)");
    expect(output).toContain("  Chosen size: arm64-2-8 (ARM, 2 vCPU, 8 GB)");
    expect(output).toContain("  Measured peak memory: 6144 MiB");
    expect(output.split(MACHINE_STORED_ONLY_LINE)).toHaveLength(2);
  });

  it("omits measured peak memory and test time when absent, and shows none for unmeasured/unchosen sizes", async () => {
    const h = await cli(() => ({ body: HOSTED_UNMEASURED }));
    expect(await h.run(["project", "machine-size", "payments"]), h.errors()).toBe(0);
    const output = h.text();
    expect(output).toContain("  Suggested size: none (not measured)");
    expect(output).toContain("  Chosen size: none yet");
    expect(output).not.toContain("Measured peak memory");
    expect(output).not.toContain("Measured test time");
    expect(output).not.toContain("null");
  });

  it("prints the server's 'not set up here' words and exits 0 when machine-size suggestions are switched off", async () => {
    const h = await cli(() => ({ status: 404, body: { error: { code: "NOT_AVAILABLE_HERE", message: "Machine size suggestions are not set up here." } } }));
    expect(await h.run(["project", "machine-size", "payments"]), h.errors()).toBe(0);
    expect(h.text()).toBe("Machine size suggestions are not set up here.\n");
    expect(h.errors()).toBe("");
  });

  it("--json when switched off exits 0 and prints the server's NOT_AVAILABLE_HERE answer", async () => {
    const h = await cli(() => ({ status: 404, body: { error: { code: "NOT_AVAILABLE_HERE", message: "Machine size suggestions are not set up here." } } }));
    expect(await h.run(["--json", "project", "machine-size", "payments"]), h.errors()).toBe(0);
    expect(h.errors()).toBe("");
    expect(JSON.parse(h.text())).toMatchObject({
      ok: true,
      data: {
        env: "laptop",
        url: ORIGIN,
        error: { code: "NOT_AVAILABLE_HERE", message: "Machine size suggestions are not set up here." },
      },
    });
  });

  it("--json prints the route's answer as is", async () => {
    const h = await cli(() => ({ body: HOSTED_MEASURED }));
    expect(await h.run(["--json", "project", "machine-size", "payments"]), h.errors()).toBe(0);
    expect(h.errors()).toBe("");
    expect(JSON.parse(h.text())).toMatchObject({
      ok: true,
      data: { env: "laptop", url: ORIGIN, ...HOSTED_MEASURED },
    });
  });

  it("prints the server's own words and exits non-zero on refusals (404 project not found, 403 forbidden, 503 unavailable)", async () => {
    const missing = await cli(() => ({ status: 404, body: { error: { code: "NOT_FOUND", message: "project not found" } } }));
    expect(await missing.run(["project", "machine-size", "unknown-proj"])).toBe(4);
    expect(missing.text()).toBe("");
    expect(missing.errors()).toBe("project not found\n");

    const noCompany = await cli(() => ({ status: 403, body: { error: { code: "FORBIDDEN", message: NOT_IN_A_COMPANY_MESSAGE } } }));
    expect(await noCompany.run(["project", "machine-size", "payments"])).toBe(4);
    expect(noCompany.text()).toBe("");
    expect(noCompany.errors()).toContain(NOT_IN_A_COMPANY_MESSAGE);

    const unavailable = await cli(() => ({ status: 503, body: { error: { code: "RUNTIME_UNAVAILABLE", message: "Machine size settings are unavailable. Try again in a moment." } } }));
    expect(await unavailable.run(["project", "machine-size", "payments"])).toBe(6);
    expect(unavailable.text()).toBe("");
    expect(unavailable.errors()).toBe("Machine size settings are unavailable. Try again in a moment.\n");

    const jsonRefusal = await cli(() => ({ status: 404, body: { error: { code: "NOT_FOUND", message: "project not found" } } }));
    expect(await jsonRefusal.run(["--json", "project", "machine-size", "unknown-proj"])).toBe(4);
    expect(jsonRefusal.text()).toBe("");
    expect(JSON.parse(jsonRefusal.errors())).toEqual({ ok: false, error: { code: "NOT_FOUND", message: "project not found" } });
  });

  it("exits non-zero with AUTH_REQUIRED when not signed in or when the server answers 401", async () => {
    const unsigned = await cli(() => ({ body: HOSTED_MEASURED }), { signedIn: false });
    expect(await unsigned.run(["project", "machine-size", "payments"])).toBe(3);
    expect(unsigned.calls).toEqual([]);
    expect(unsigned.errors()).toContain("not signed in");

    const expired = await cli(() => ({ status: 401, body: { error: { code: "AUTH_REQUIRED", message: "Sign in again." } } }));
    expect(await expired.run(["project", "machine-size", "payments"])).toBe(3);
    expect(expired.errors()).toContain("sign-in");
  });

  it("refuses invalid project names locally without calling the server, and does not clash with global --project", async () => {
    const bad = await cli(() => ({ body: HOSTED_MEASURED }));
    for (const invalid of ["../evil", "Payments", "bad name"]) {
      expect(await bad.run(["project", "machine-size", invalid])).toBe(2);
    }
    expect(bad.calls).toEqual([]);
    expect(bad.errors()).toContain("must be a project name");

    const positional = await cli(() => ({ body: HOSTED_MEASURED }));
    expect(await positional.run(["--project", "ignored", "project", "machine-size", "payments"]), positional.errors()).toBe(0);
    expect(positional.calls[0]?.path).toBe("/v1/dev/projects/payments/machine-size");
  });

  it("has no set subcommand (choices are website-only)", async () => {
    const project = createCliProgram().commands.find((candidate) => candidate.name() === "project");
    const machineSize = project?.commands.find((candidate) => candidate.name() === "machine-size");
    expect(machineSize).toBeDefined();
    expect(machineSize?.commands).toEqual([]);
    expect(machineSize?.description()).toContain("website");
  });

  it("neutralizes terminal control characters in server text and rejects unexpected 200 bodies", async () => {
    const escaped = await cli(() => ({
      body: { ...HOSTED_MEASURED, storedOnlyLine: "Stored\x1b[31m only" },
    }));
    expect(await escaped.run(["project", "machine-size", "payments"]), escaped.errors()).toBe(0);
    expect(escaped.text()).not.toContain("\x1b");
    expect(escaped.text()).toContain("Stored[U+001B][31m only");

    const malformed = await cli(() => ({ body: { unexpected: true } }));
    expect(await malformed.run(["project", "machine-size", "payments"])).toBe(6);
    expect(malformed.errors()).toContain("unexpected");
  });
});
