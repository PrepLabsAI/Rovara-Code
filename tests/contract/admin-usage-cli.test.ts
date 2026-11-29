// Issue #1705: `rovara admin usage` — queries GET /v1/admin/usage with the install admin sign-in,
// enforces the 30-day window locally, renders per-group rows with a Total row and warnings, prints
// the route's answer as is under --json, and propagates server refusals verbatim.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatCostUsd,
  formatDurationMs,
  formatUsageText,
  parseUsageGroupBy,
  resolveUsageWindow,
} from "../../packages/cli/src/admin/usage.js";
import { tokenStoreKey } from "../../packages/cli/src/auth.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const NOW = Date.parse("2026-09-24T12:00:00.000Z");

const deployment = {
  controlPlaneUrl: "http://127.0.0.1:8787",
  auth: {
    issuer: "https://identity.example.test",
    clientId: "agentx-client",
    audience: "agentx-api",
  },
};

const tempDirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function cliContext(options: { signedIn?: boolean; expired?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "agentx-cli-usage-"));
  tempDirs.push(directory);
  const deploymentFile = join(directory, "deployment.yaml");
  await writeFile(deploymentFile, JSON.stringify(deployment), "utf8");
  const tokens = new InMemoryTokenStore();
  if (options.signedIn !== false) {
    await tokens.set(tokenStoreKey(deployment.auth), {
      accessToken: "admin-usage-secret-token",
      expiresAt: options.expired === true ? Date.now() - 60_000 : Date.now() + 60_000,
    });
  }
  const globals = ["--config-dir", directory, "--deployment-file", deploymentFile, "--allow-loopback"];
  const run = async (args: string[], fetchImplementation: typeof fetch) => {
    let stdout = "";
    let stderr = "";
    const exitCode = await executeCli([...globals, ...args], {
      fetchImplementation,
      tokenStore: tokens,
      stdout: { write(text: string) { stdout += text; } },
      stderr: { write(text: string) { stderr += text; } },
    });
    return { exitCode, stdout, stderr };
  };
  return { run };
}

describe("admin usage flag parsing and 30-day window validation", () => {
  it("defaults --group-by to project and accepts all four values", () => {
    expect(parseUsageGroupBy(undefined)).toBe("project");
    for (const value of ["project", "requester", "origin", "day"] as const) {
      expect(parseUsageGroupBy(value)).toBe(value);
    }
  });

  it.each(["model", "", "projects", "week"])("refuses invalid --group-by %j", (value) => {
    expect(() => parseUsageGroupBy(value)).toThrow(/CONFIG_INVALID: --group-by must be project, requester, origin or day/);
  });

  it("defaults to the last 7 days when --since and --until are omitted", () => {
    expect(resolveUsageWindow({}, NOW)).toEqual({
      since: new Date(NOW - 7 * DAY_MS).toISOString(),
      until: new Date(NOW).toISOString(),
    });
  });

  it("accepts relative durations for --since and --until", () => {
    expect(resolveUsageWindow({ since: "24h" }, NOW)).toEqual({
      since: new Date(NOW - 24 * HOUR_MS).toISOString(),
      until: new Date(NOW).toISOString(),
    });
    expect(resolveUsageWindow({ since: "7d", until: "24h" }, NOW)).toEqual({
      since: new Date(NOW - 7 * DAY_MS).toISOString(),
      until: new Date(NOW - 24 * HOUR_MS).toISOString(),
    });
    expect(resolveUsageWindow({ since: "30m", until: "60s" }, NOW)).toEqual({
      since: new Date(NOW - 30 * 60_000).toISOString(),
      until: new Date(NOW - 60_000).toISOString(),
    });
    expect(resolveUsageWindow({ since: "2w" }, NOW)).toEqual({
      since: new Date(NOW - 14 * DAY_MS).toISOString(),
      until: new Date(NOW).toISOString(),
    });
    expect(resolveUsageWindow({ since: "30d" }, NOW)).toEqual({
      since: new Date(NOW - 30 * DAY_MS).toISOString(),
      until: new Date(NOW).toISOString(),
    });
  });

  it("accepts ISO 8601 timestamps (with Z, fractional seconds, or offsets) and defaults since to 7d before --until", () => {
    expect(
      resolveUsageWindow({ since: "2026-09-20T00:00:00Z", until: "2026-09-23T12:30:00.500Z" }, NOW),
    ).toEqual({
      since: "2026-09-20T00:00:00.000Z",
      until: "2026-09-23T12:30:00.500Z",
    });
    expect(resolveUsageWindow({ since: "2026-09-22T10:00:00+02:00" }, NOW)).toEqual({
      since: "2026-09-22T08:00:00.000Z",
      until: "2026-09-24T12:00:00.000Z",
    });
    expect(resolveUsageWindow({ until: "2026-09-20T12:00:00.000Z" }, NOW)).toEqual({
      since: "2026-09-13T12:00:00.000Z",
      until: "2026-09-20T12:00:00.000Z",
    });
  });

  it("refuses windows older than 30 days with the server's rule", () => {
    for (const options of [
      { since: "31d" },
      { since: "721h" },
      { since: "5w" },
      { since: "999999999d" },
      { since: new Date(NOW - 31 * DAY_MS).toISOString() },
      { since: new Date(NOW - 35 * DAY_MS).toISOString(), until: new Date(NOW - 32 * DAY_MS).toISOString() },
      { until: new Date(NOW - 25 * DAY_MS).toISOString() },
    ]) {
      expect(() => resolveUsageWindow(options, NOW), JSON.stringify(options)).toThrow(/at most the last 30 days/);
    }
  });

  it("refuses windows spanning more than 30 days", () => {
    expect(() =>
      resolveUsageWindow(
        {
          since: new Date(NOW - DAY_MS).toISOString(),
          until: new Date(NOW + 40 * DAY_MS).toISOString(),
        },
        NOW,
      ),
    ).toThrow(/at most 30 days/);
  });

  it("refuses --since after --until", () => {
    expect(() => resolveUsageWindow({ since: "24h", until: "7d" }, NOW)).toThrow(/--since must be before --until/);
  });

  it.each([
    "yesterday",
    "7 days",
    "0d",
    "-7d",
    "2026-09-20",
    "2026-02-31T00:00:00.000Z",
    "2026-09-24T24:00:00.000Z",
    "not-a-time",
  ])("refuses invalid time %j", (value) => {
    expect(() => resolveUsageWindow({ since: value }, NOW)).toThrow(/CONFIG_INVALID: --since must be/);
    expect(() => resolveUsageWindow({ until: value }, NOW)).toThrow(/CONFIG_INVALID: --until must be/);
  });
});

describe("admin usage formatting", () => {
  it("formats durations and USD costs clearly", () => {
    expect(formatDurationMs(0)).toBe("0s");
    expect(formatDurationMs(450)).toBe("450ms");
    expect(formatDurationMs(45_000)).toBe("45s");
    expect(formatDurationMs(60_000)).toBe("1m");
    expect(formatDurationMs(150_000)).toBe("2m 30s");
    expect(formatDurationMs(3_600_000)).toBe("1h");
    expect(formatDurationMs(3_665_000)).toBe("1h 1m 5s");

    expect(formatCostUsd(0)).toBe("$0.00");
    expect(formatCostUsd(0.0045)).toBe("$0.0045");
    expect(formatCostUsd(0.01)).toBe("$0.01");
    expect(formatCostUsd(0.5)).toBe("$0.50");
    expect(formatCostUsd(1234.5)).toBe("$1,234.50");
  });

  it("renders one row per group, a Total row with summed values, and sanitizes terminal control characters", () => {
    const text = formatUsageText({
      groupBy: "requester",
      since: "2026-09-17T12:00:00.000Z",
      until: "2026-09-24T12:00:00.000Z",
      groups: [
        {
          key: "developer:Maya\u001b[31m Chen (aaaaaaaa)",
          turns: 4,
          tasks: 2,
          taskDurationMs: 150_000,
          inputTokens: 12_500,
          outputTokens: 1_200,
          costUsd: 0.1,
          costUnknown: 2,
        },
        {
          key: "slack:U0PRIYA001",
          turns: 1,
          tasks: 3,
          taskDurationMs: 45_000,
          inputTokens: 2_000,
          outputTokens: 300,
          costUsd: 0.2,
          costUnknown: 1,
        },
      ],
      truncated: false,
    });
    expect(text).toContain("Usage by requester (2026-09-17T12:00:00.000Z to 2026-09-24T12:00:00.000Z)");
    expect(text).toContain("Requester");
    expect(text).toContain("Turns");
    expect(text).toContain("Tasks");
    expect(text).toContain("Task time");
    expect(text).toContain("Input tokens");
    expect(text).toContain("Output tokens");
    expect(text).toContain("Cost (USD)");
    expect(text).toContain("Unpriced");
    expect(text).not.toContain("\u001b[31m");
    expect(text).toContain("developer:Maya[U+001B][31m Chen (aaaaaaaa)");
    expect(text).toContain("2m 30s");
    expect(text).toContain("12,500");
    expect(text).toContain("1,200");
    expect(text).toContain("$0.10");
    // Total row sums 4+1=5 turns, 2+3=5 tasks, 195s=3m 15s, 14,500 input, 1,500 output, 0.1+0.2=$0.30, 2+1=3 unpriced.
    const totalLine = text.trimEnd().split("\n").at(-1);
    expect(totalLine).toMatch(/^Total\s+5\s+5\s+3m 15s\s+14,500\s+1,500\s+\$0\.30\s+3$/);
  });

  it("clearly warns when truncated and/or when unreadable items were skipped", () => {
    const both = formatUsageText({
      groupBy: "project",
      since: "2026-09-17T12:00:00.000Z",
      until: "2026-09-24T12:00:00.000Z",
      groups: [],
      truncated: true,
      skipped: 3,
    });
    expect(both).toContain("No usage recorded in this window.");
    expect(both).toContain("truncated");
    expect(both).toContain("5,000");
    expect(both).toContain("3 unreadable items were skipped");

    const singleSkipped = formatUsageText({
      groupBy: "day",
      since: "2026-09-17T12:00:00.000Z",
      until: "2026-09-24T12:00:00.000Z",
      groups: [],
      truncated: false,
      skipped: 1,
    });
    expect(singleSkipped).toContain("1 unreadable item was skipped");
    expect(singleSkipped).not.toContain("truncated");
  });
});

describe("rovara admin usage CLI", () => {
  it("calls GET /v1/admin/usage with default group_by=project and 7d window using the admin token", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { run } = await cliContext();
    const calls: Array<{ url: URL; auth: string | null }> = [];
    const fetchImplementation = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return Response.json({
        groupBy: "project",
        since: url.searchParams.get("since"),
        until: url.searchParams.get("until"),
        groups: [
          {
            key: "payments",
            turns: 3,
            tasks: 2,
            taskDurationMs: 120_000,
            inputTokens: 10_000,
            outputTokens: 1_500,
            costUsd: 0.75,
            costUnknown: 1,
          },
          {
            key: "ledger",
            turns: 1,
            tasks: 1,
            taskDurationMs: 30_000,
            inputTokens: 2_500,
            outputTokens: 500,
            costUsd: 0.25,
            costUnknown: 0,
          },
        ],
        truncated: false,
      });
    });

    const { exitCode, stdout, stderr } = await run(["admin", "usage"], fetchImplementation);
    expect(exitCode, stderr).toBe(0);
    expect(stderr).toBe("");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe("/v1/admin/usage");
    expect(calls[0]!.url.searchParams.get("group_by")).toBe("project");
    expect(calls[0]!.url.searchParams.get("since")).toBe("2026-09-17T12:00:00.000Z");
    expect(calls[0]!.url.searchParams.get("until")).toBe("2026-09-24T12:00:00.000Z");
    expect(calls[0]!.auth).toBe("Bearer admin-usage-secret-token");
    expect(stdout).toContain("payments");
    expect(stdout).toContain("ledger");
    expect(stdout).toMatch(/Total\s+4\s+3\s+2m 30s\s+12,500\s+2,000\s+\$1\.00\s+1/);
  });

  it.each(["project", "requester", "origin", "day"] as const)(
    "passes --group-by %s, --since and --until to GET /v1/admin/usage",
    async (groupBy) => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const { run } = await cliContext();
      const seen: URL[] = [];
      const fetchImplementation = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        seen.push(url);
        return Response.json({
          groupBy,
          since: url.searchParams.get("since"),
          until: url.searchParams.get("until"),
          groups: [
            {
              key: `sample-${groupBy}`,
              turns: 2,
              tasks: 1,
              taskDurationMs: 60_000,
              inputTokens: 500,
              outputTokens: 50,
              costUsd: 0.05,
              costUnknown: 0,
            },
          ],
          truncated: false,
        });
      });

      const { exitCode, stdout, stderr } = await run(
        ["admin", "usage", "--group-by", groupBy, "--since", "24h", "--until", "2026-09-24T12:00:00.000Z"],
        fetchImplementation,
      );
      expect(exitCode, stderr).toBe(0);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.searchParams.get("group_by")).toBe(groupBy);
      expect(seen[0]!.searchParams.get("since")).toBe("2026-09-23T12:00:00.000Z");
      expect(seen[0]!.searchParams.get("until")).toBe("2026-09-24T12:00:00.000Z");
      expect(stdout).toContain(`Usage by ${groupBy}`);
      expect(stdout).toContain(`sample-${groupBy}`);
    },
  );

  it("refuses windows over 30 days, older than 30 days, or invalid flags locally before any HTTP call", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { run } = await cliContext({ signedIn: false });
    const fetchImplementation = vi.fn<typeof fetch>();

    for (const [args, pattern] of [
      [["admin", "usage", "--since", "31d"], /at most the last 30 days/],
      [["admin", "usage", "--since", "2026-08-20T00:00:00Z"], /at most the last 30 days/],
      [
        ["admin", "usage", "--since", "2026-09-23T00:00:00Z", "--until", "2026-11-01T00:00:00Z"],
        /at most 30 days/,
      ],
      [["admin", "usage", "--since", "24h", "--until", "7d"], /--since must be before --until/],
      [["admin", "usage", "--group-by", "model"], /--group-by must be project, requester, origin or day/],
      [["admin", "usage", "--since", "yesterday"], /--since must be/],
    ] as const) {
      const { exitCode, stdout, stderr } = await run([...args], fetchImplementation);
      expect(exitCode, args.join(" ")).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toMatch(pattern);
    }
    expect(fetchImplementation).not.toHaveBeenCalled();
  });

  it("requires an unexpired install admin sign-in (login --admin)", async () => {
    const fetchImplementation = vi.fn<typeof fetch>();
    for (const options of [{ signedIn: false }, { signedIn: true, expired: true }]) {
      const { run } = await cliContext(options);
      const { exitCode, stdout, stderr } = await run(["admin", "usage"], fetchImplementation);
      expect(exitCode).toBe(3);
      expect(stdout).toBe("");
      expect(stderr).toContain("login --admin");
    }
    expect(fetchImplementation).not.toHaveBeenCalled();
  });

  it("--json prints the route's answer as is, preserving extra fields", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { run } = await cliContext();
    const routeAnswer = {
      groupBy: "origin",
      since: "2026-09-17T12:00:00.000Z",
      until: "2026-09-24T12:00:00.000Z",
      groups: [
        {
          key: "slack",
          turns: 5,
          tasks: 2,
          taskDurationMs: 90_000,
          inputTokens: 4_000,
          outputTokens: 600,
          costUsd: 0.42,
          costUnknown: 1,
          futureGroupField: "kept",
        },
      ],
      truncated: true,
      skipped: 2,
      requestId: "req-usage-1",
    };
    const fetchImplementation = vi.fn<typeof fetch>(async () => Response.json(routeAnswer));

    const { exitCode, stdout, stderr } = await run(["--json", "admin", "usage", "--group-by", "origin"], fetchImplementation);
    expect(exitCode, stderr).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({ ok: true, data: routeAnswer });
  });

  it("prints truncation and skipped warnings clearly in text output", async () => {
    const { run } = await cliContext();
    const fetchImplementation = vi.fn<typeof fetch>(async () =>
      Response.json({
        groupBy: "project",
        since: "2026-09-17T12:00:00.000Z",
        until: "2026-09-24T12:00:00.000Z",
        groups: [
          {
            key: "payments",
            turns: 5_000,
            tasks: 5_000,
            taskDurationMs: 3_600_000,
            inputTokens: 1_000_000,
            outputTokens: 200_000,
            costUsd: 12.34,
            costUnknown: 4,
          },
        ],
        truncated: true,
        skipped: 7,
      }),
    );

    const { exitCode, stdout, stderr } = await run(["admin", "usage"], fetchImplementation);
    expect(exitCode, stderr).toBe(0);
    expect(stdout).toContain("payments");
    expect(stdout).toContain("5,000");
    expect(stdout).toContain("1h");
    expect(stdout).toContain("1,000,000");
    expect(stdout).toContain("$12.34");
    expect(stdout).toContain("Warning: results were truncated");
    expect(stdout).toContain("Warning: 7 unreadable items were skipped");
  });

  it("prints a server refusal in the server's own words and exits non-zero", async () => {
    const { run } = await cliContext();
    const fetchForbidden = vi.fn<typeof fetch>(async () =>
      Response.json({ error: { code: "FORBIDDEN", message: "administrator claim is required" } }, { status: 403 }),
    );
    const forbidden = await run(["admin", "usage"], fetchForbidden);
    expect(forbidden.exitCode).toBe(4);
    expect(forbidden.stdout).toBe("");
    expect(forbidden.stderr).toContain("administrator claim is required");

    const fetchJsonRefusal = vi.fn<typeof fetch>(async () =>
      Response.json(
        { error: { code: "CONFIG_INVALID", message: "AgentX keeps these records 30 days; ask for at most the last 30 days" } },
        { status: 400 },
      ),
    );
    const refusedJson = await run(["--json", "admin", "usage"], fetchJsonRefusal);
    expect(refusedJson.exitCode).toBe(2);
    expect(refusedJson.stdout).toBe("");
    expect(JSON.parse(refusedJson.stderr)).toEqual({
      ok: false,
      error: {
        code: "CONFIG_INVALID",
        message: "AgentX keeps these records 30 days; ask for at most the last 30 days",
      },
    });
  });

  it("exits non-zero when the control plane is unreachable or returns an invalid body", async () => {
    const { run } = await cliContext();
    const unreachable = await run(
      ["admin", "usage"],
      vi.fn<typeof fetch>(async () => {
        throw new TypeError("fetch failed for http://127.0.0.1:8787");
      }),
    );
    expect(unreachable.exitCode).toBe(6);
    expect(unreachable.stderr).toContain("could not reach AgentX to read usage");
    expect(unreachable.stderr).not.toContain("127.0.0.1");

    const invalid = await run(
      ["admin", "usage"],
      vi.fn<typeof fetch>(async () => Response.json({ unexpected: true })),
    );
    expect(invalid.exitCode).toBe(6);
    expect(invalid.stderr).toContain("invalid usage response");
  });
});
