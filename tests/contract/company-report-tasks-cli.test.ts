// #1706: `rovara company report tasks` against a scripted broker (and wire-compatibility with the real readCompanyReportTasks):
// filters, global --project non-clash (#1610), oldest-start-first ordering, plain-text title, "No feature" fallback,
// cost in whole millionths -> currency, unpriced minimum (never $0), optional time split & send-back counts (blank when unknown, never 0),
// --limit <= 200 local validation, next cursor printing, --json passthrough (with broker requestId, #1708), and server refusals.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  REPORT_ADMIN_ONLY, REPORT_QUERY_REFUSED, REPORT_UNAVAILABLE, ReportTasksQuerySchema, taskPagePath,
  type OrgId, type ReportTaskRow, type ReportTasksResponse,
} from "@agentx/contracts";
import { readCompanyReportTasks } from "../../packages/broker/src/core/report/read.js";
import { reportStartItems } from "../../packages/broker/src/core/report/task-row.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { formatDurationMs, formatReportCost, parseReportTasksQuery } from "../../packages/cli/src/company/report-tasks.js";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { createCliProgram, executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4416";
const ISSUER = `${ORIGIN}/v1/auth`;
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FEATURE_ID = "ft_0123456789abcdef0123";
const MIN = 60_000;

function taskRow(overrides: Partial<ReportTaskRow> & { n?: number } = {}): ReportTaskRow {
  const { n = 1, ...rest } = overrides;
  const taskId = rest.taskId ?? id(n);
  return {
    taskId,
    project: "alpha",
    title: `Task ${n}`,
    origin: "linear",
    state: "merged",
    startedAt: `2026-11-0${n}T09:00:00.000Z`,
    prsOpened: 1,
    prsMerged: 1,
    prLinks: ["https://github.com/acme/alpha/pull/1"],
    costMicros: 1_250_000,
    currency: "USD",
    unpricedCalls: 0,
    ...rest,
  };
}

function pageResponse(overrides: Partial<ReportTasksResponse> = {}): ReportTasksResponse {
  return {
    tasks: [],
    next: "cursor_next_page_token",
    hasMore: false,
    skipped: 0,
    unreadable: 0,
    ...overrides,
  };
}

type Call = { method: string; path: string; search: string; params: Record<string, string>; authorization: string | null };
type Reply = { status?: number; body: Record<string, unknown> };

/** Scripted broker: adds broker `requestId` to every response (#1708) and captures full query parameters. */
async function cli(script: (call: Call, calls: Call[]) => Reply) {
  const home = await mkdtemp(join(tmpdir(), "rovara-report-tasks-"));
  dirs.push(home);
  await saveDeveloperEnvironment(home, "laptop", entry);
  const tokenStore = new InMemoryTokenStore();
  await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "admin-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  const out: string[] = [], err: string[] = [], calls: Call[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET",
      path: target.pathname,
      search: target.search,
      params: Object.fromEntries(target.searchParams.entries()),
      authorization: headers.get("authorization"),
    };
    calls.push(call);
    const reply = script(call, calls);
    return new Response(JSON.stringify({ ...reply.body, requestId: `req-${calls.length}` }), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], {
    fetchImplementation, tokenStore, environments: { home },
    stdout: { write: (text: string) => out.push(text) },
    stderr: { write: (text: string) => err.push(text) },
  });
  return { run, text: () => out.join(""), errors: () => err.join(""), calls };
}

describe("rovara company report tasks: command definition and global --project non-clash (#1610)", () => {
  it("registers --project-name on company report tasks and never defines --project", () => {
    const program = createCliProgram();
    const tasks = program.commands.find((c) => c.name() === "company")
      ?.commands.find((c) => c.name() === "report")
      ?.commands.find((c) => c.name() === "tasks");
    expect(tasks).toBeDefined();
    const longs = tasks!.options.map((o) => o.long);
    expect(longs).toContain("--project-name");
    expect(longs).not.toContain("--project");
  });

  it("ignores global --project and only sends project filter when --project-name is passed", async () => {
    const h = await cli(() => ({ body: pageResponse() }));
    expect(await h.run(["--project", "local-cfg", "company", "report", "tasks", "--from", "2026-11-01T00:00:00.000Z"]), h.errors()).toBe(0);
    expect(h.calls[0]?.params).toEqual({ from: "2026-11-01T00:00:00.000Z" });
    expect(h.calls[0]?.params.project).toBeUndefined();

    expect(await h.run(["--project", "local-cfg", "company", "report", "tasks", "--from", "2026-11-01T00:00:00.000Z", "--project-name", "payments"]), h.errors()).toBe(0);
    expect(h.calls[1]?.params).toEqual({ from: "2026-11-01T00:00:00.000Z", project: "payments" });
  });
});

describe("rovara company report tasks: filters and local validations", () => {
  it("sends all supported query parameters to GET /v1/app/org/report/tasks with Bearer auth", async () => {
    const h = await cli(() => ({ body: pageResponse() }));
    const code = await h.run([
      "company", "report", "tasks",
      "--from", "2026-11-01",
      "--to", "2026-11-15T12:30:00-05:00",
      "--project-name", "payments-api",
      "--origin", "Linear",
      "--state", "Merged",
      "--path", "Full",
      "--limit", "200",
    ]);
    expect(code, h.errors()).toBe(0);
    expect(h.calls).toEqual([{
      method: "GET",
      path: "/v1/app/org/report/tasks",
      search: h.calls[0]!.search,
      authorization: "Bearer admin-token",
      params: {
        from: "2026-11-01T00:00:00.000Z",
        to: "2026-11-15T17:30:00.000Z",
        project: "payments-api",
        origin: "linear",
        state: "merged",
        path: "full",
        limit: "200",
      },
    }]);
    // Every parameter validates against the route's own strict schema.
    expect(ReportTasksQuerySchema.safeParse({ ...h.calls[0]!.params, limit: 200 }).success).toBe(true);
  });

  it("supports --cursor continuation without --from", async () => {
    const h = await cli(() => ({ body: pageResponse() }));
    const code = await h.run(["company", "report", "tasks", "--cursor", "p.abc123", "--project-name", "alpha", "--limit", "50"]);
    expect(code, h.errors()).toBe(0);
    expect(h.calls[0]?.params).toEqual({ cursor: "p.abc123", project: "alpha", limit: "50" });
  });

  it("supports relative durations like 7d for --from", () => {
    const now = Date.parse("2026-11-20T12:00:00.000Z");
    expect(parseReportTasksQuery({ from: "7d" }, now)).toEqual({ from: "2026-11-13T12:00:00.000Z" });
  });

  it.each([
    ["limit above 200", ["--from", "2026-11-01", "--limit", "201"], "--limit must be a whole number from 1 to 200"],
    ["limit zero", ["--from", "2026-11-01", "--limit", "0"], "--limit must be a whole number from 1 to 200"],
    ["negative limit", ["--from", "2026-11-01", "--limit", "-5"], "--limit must be a whole number from 1 to 200"],
    ["fractional limit", ["--from", "2026-11-01", "--limit", "1.5"], "--limit must be a whole number from 1 to 200"],
    ["non-numeric limit", ["--from", "2026-11-01", "--limit", "abc"], "--limit must be a whole number from 1 to 200"],
    ["neither --from nor --cursor", [], "give --from <time>"],
    ["both --from and --cursor", ["--from", "2026-11-01", "--cursor", "c1"], "give --from or --cursor, not both"],
    ["--from after --to", ["--from", "2026-11-10", "--to", "2026-11-01"], "--from must not be after --to"],
    ["invalid calendar date", ["--from", "2026-02-31"], "not a valid calendar date"],
    ["invalid timestamp", ["--from", "yesterday"], "must be an ISO time"],
    ["invalid origin", ["--from", "2026-11-01", "--origin", "email"], "--origin must be one of"],
    ["invalid state", ["--from", "2026-11-01", "--state", "paused"], "--state must be one of"],
    ["invalid path", ["--from", "2026-11-01", "--path", "turbo"], "--path must be one of"],
    ["invalid project name", ["--from", "2026-11-01", "--project-name", "../bad"], "--project-name must be a project name"],
  ])("refuses %s locally without making any HTTP call", async (_name, flags, expectedMessage) => {
    const h = await cli(() => ({ body: pageResponse() }));
    expect(await h.run(["company", "report", "tasks", ...flags])).not.toBe(0);
    expect(h.errors()).toContain(expectedMessage);
    expect(h.calls).toEqual([]);
  });
});

describe("rovara company report tasks: rows, plain-text titles, features, costs, times and cursors", () => {
  it("prints one row per task oldest start first, with plain-text title, 'No feature' fallback, and no time columns when absent", async () => {
    const first = taskRow({
      n: 1,
      startedAt: "2026-11-02T08:15:00.000Z",
      project: "alpha",
      title: "Add checkout \x1b[31mred\x1b[0m \u202espoof",
      origin: "linear",
      state: "merged",
      taskPage: taskPagePath(id(1)),
      firstPrAt: "2026-11-02T10:30:00.000Z",
      feature: { id: FEATURE_ID, source: "chosen" },
      costMicros: 1_234_567,
      currency: "USD",
      unpricedCalls: 0,
    });
    const second = taskRow({
      n: 2,
      startedAt: "2026-11-03T14:00:00.000Z",
      project: "beta",
      title: "Fix login",
      origin: "slack",
      state: "open",
      prsOpened: 0,
      prsMerged: 0,
      prLinks: [],
      costMicros: 0,
      unpricedCalls: 0,
    });
    const h = await cli(() => ({ body: pageResponse({ tasks: [first, second] }) }));
    expect(await h.run(["company", "report", "tasks", "--from", "2026-11-01"]), h.errors()).toBe(0);
    const lines = h.text().trimEnd().split("\n");
    expect(lines).toHaveLength(3); // header + 2 rows
    // Header has base columns only (no time split or send-back columns when no row has them).
    expect(lines[0]).toContain("Started");
    expect(lines[0]).toContain("First PR");
    expect(lines[0]).toContain("Feature");
    expect(lines[0]).toContain("Cost");
    expect(lines[0]).toContain("Title");
    expect(lines[0]).not.toContain("Working");
    expect(lines[0]).not.toContain("Send-backs");

    // Oldest start first.
    expect(lines[1]).toContain("2026-11-02 08:15 UTC");
    expect(lines[1]).toContain("alpha");
    expect(lines[1]).toContain("linear");
    expect(lines[1]).toContain("merged");
    expect(lines[1]).toContain("2026-11-02 10:30 UTC");
    expect(lines[1]).toContain(FEATURE_ID);
    expect(lines[1]).toContain("$1.234567");
    // Title is plain text: never wrapped with taskPage URL, and ANSI/bidi sequences are neutralized.
    expect(lines[1]).toContain("Add checkout [U+001B][31mred[U+001B][0m [U+202E]spoof");
    expect(lines[1]).not.toContain("\x1b");
    expect(lines[1]).not.toContain("\u202e");
    expect(lines[1]).not.toContain("/review/");

    // Second row: absent firstPrAt is blank, absent feature is "No feature".
    expect(lines[2]).toContain("2026-11-03 14:00 UTC");
    expect(lines[2]).toContain("beta");
    expect(lines[2]).toContain("slack");
    expect(lines[2]).toContain("open");
    expect(lines[2]).toContain("No feature");
    expect(lines[2]).toContain("$0.00");
    expect(lines[2]).toContain("Fix login");
    // No next cursor printed when hasMore is false.
    expect(h.text()).not.toContain("cursor_next_page_token");
  });

  it("formats cost in whole millionths as currency and marks unpriced cost as a minimum (never $0)", () => {
    expect(formatReportCost(1_234_567, "USD", 0)).toBe("$1.234567");
    expect(formatReportCost(2_500_000, "USD", 0)).toBe("$2.50");
    expect(formatReportCost(0, undefined, 0)).toBe("$0.00");
    expect(formatReportCost(1_500_000, "EUR", 0)).toBe("EUR 1.50");
    expect(formatReportCost(1_234_567, "USD", 1)).toBe("at least $1.234567 (1 unpriced call)");
    expect(formatReportCost(500_000, "EUR", 3)).toBe("at least EUR 0.50 (3 unpriced calls)");
    // Critical rule: when costMicros is 0 and unpricedCalls > 0, NEVER show $0 or 0.00!
    const zeroWithUnpriced = formatReportCost(0, "USD", 2);
    expect(zeroWithUnpriced).toBe("unknown (minimum; 2 unpriced calls)");
    expect(zeroWithUnpriced).not.toMatch(/\$0|0\.00/u);
    expect(formatReportCost(0, undefined, 1)).toBe("unknown (minimum; 1 unpriced call)");
  });

  it("shows unpriced cost rows cleanly in CLI output without showing $0 for zero-priced unpriced tasks", async () => {
    const pricedPlusUnpriced = taskRow({ n: 1, title: "Partial price", costMicros: 3_400_000, currency: "USD", unpricedCalls: 1 });
    const onlyUnpriced = taskRow({ n: 2, title: "All unpriced", costMicros: 0, unpricedCalls: 3 });
    const h = await cli(() => ({ body: pageResponse({ tasks: [pricedPlusUnpriced, onlyUnpriced] }) }));
    expect(await h.run(["company", "report", "tasks", "--from", "2026-11-01"]), h.errors()).toBe(0);
    const lines = h.text().trimEnd().split("\n");
    expect(lines[1]).toContain("at least $3.40 (1 unpriced call)");
    expect(lines[2]).toContain("unknown (minimum; 3 unpriced calls)");
    expect(lines[2]).not.toMatch(/\$0|0\.00/u);
  });

  it("shows time split and send-back counts only when known, leaving unknown rows blank (never zero)", async () => {
    const known = taskRow({
      n: 1,
      startedAt: "2026-11-02T09:00:00.000Z",
      title: "With times",
      costMicros: 2_000_000,
      workingMs: 40 * MIN,
      waitingPeopleMs: { decisionsMs: 60 * MIN, prReviewMs: 120 * MIN },
      waitingSystemMs: 0,
      sendBacksRovara: 2,
      sendBacksPeople: 0,
      timesComplete: true,
    });
    const unknown = taskRow({
      n: 2,
      startedAt: "2026-11-03T09:00:00.000Z",
      title: "Legacy no times",
      costMicros: 1_000_000,
    });
    const h = await cli(() => ({ body: pageResponse({ tasks: [known, unknown] }) }));
    expect(await h.run(["company", "report", "tasks", "--from", "2026-11-01"]), h.errors()).toBe(0);
    const lines = h.text().trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    const header = lines[0]!;
    expect(header).toContain("Working");
    expect(header).toContain("Wait decisions");
    expect(header).toContain("Wait PR");
    expect(header).toContain("Wait system");
    expect(header).toContain("Send-backs (Rovara)");
    expect(header).toContain("Send-backs (people)");

    // Known row shows formatted durations and exact counts (including true 0s and 0).
    expect(lines[1]).toContain("40m");
    expect(lines[1]).toContain("1h");
    expect(lines[1]).toContain("2h");
    expect(lines[1]).toContain("0s");
    expect(lines[1]).toContain("With times");

    // Unknown row: slice every optional column position from the header and verify it is blank!
    const workingStart = header.indexOf("Working");
    const titleStart = header.indexOf("Title");
    const unknownMiddle = lines[2]!.slice(workingStart, titleStart);
    expect(unknownMiddle.trim()).toBe("");
    expect(lines[2]!.slice(titleStart)).toBe("Legacy no times");
  });

  it("formats durations accurately", () => {
    expect(formatDurationMs(0)).toBe("0s");
    expect(formatDurationMs(250)).toBe("250ms");
    expect(formatDurationMs(45_000)).toBe("45s");
    expect(formatDurationMs(90_000)).toBe("1m 30s");
    expect(formatDurationMs(3_600_000)).toBe("1h");
    expect(formatDurationMs(90_000_000)).toBe("1d 1h");
  });

  it("prints the next cursor and continuation command when hasMore is true, and reports unreadable rows", async () => {
    const h = await cli(() => ({
      body: pageResponse({
        tasks: [taskRow({ n: 1 })],
        next: "p.page2cursor",
        hasMore: true,
        unreadable: 2,
      }),
    }));
    const code = await h.run([
      "company", "report", "tasks",
      "--from", "2026-11-01",
      "--to", "2026-11-10",
      "--project-name", "alpha",
      "--state", "merged",
      "--limit", "10",
    ]);
    expect(code, h.errors()).toBe(0);
    expect(h.text()).toContain("2 unreadable rows were left out.");
    expect(h.text()).toContain("Next cursor: p.page2cursor");
    expect(h.text()).toContain("Continue: rovara company report tasks --to 2026-11-10T00:00:00.000Z --project-name alpha --state merged --limit 10 --cursor p.page2cursor");
    expect(h.text()).not.toContain("--from 2026-11-01");
  });

  it("handles empty pages both when done and when more rows remain to scan", async () => {
    const done = await cli(() => ({ body: pageResponse({ tasks: [], hasMore: false }) }));
    expect(await done.run(["company", "report", "tasks", "--from", "2026-11-01"]), done.errors()).toBe(0);
    expect(done.text()).toBe("No tasks found.\n");

    const more = await cli(() => ({ body: pageResponse({ tasks: [], next: "p.scan2", hasMore: true }) }));
    expect(await more.run(["company", "report", "tasks", "--from", "2026-11-01"]), more.errors()).toBe(0);
    expect(more.text()).toContain("No matching tasks in this scan.");
    expect(more.text()).toContain("Next cursor: p.scan2");
  });

  it("--json prints the route's answer as is", async () => {
    const payload = pageResponse({
      tasks: [taskRow({ n: 1, feature: { id: FEATURE_ID, source: "moved" }, costMicros: 999_999, unpricedCalls: 1 })],
      next: "p.jsoncursor",
      hasMore: true,
      skipped: 1,
      unreadable: 0,
    });
    const h = await cli(() => ({ body: payload }));
    expect(await h.run(["--json", "company", "report", "tasks", "--from", "2026-11-01"]), h.errors()).toBe(0);
    const parsed = JSON.parse(h.text()) as { ok: boolean; data: Record<string, unknown> };
    expect(parsed.ok).toBe(true);
    expect(parsed.data).toMatchObject(payload);
  });
});

describe("rovara company report tasks: server refusals and backend wire compatibility", () => {
  it.each([
    [403, "FORBIDDEN", REPORT_ADMIN_ONLY, 4],
    [400, "CONFIG_INVALID", REPORT_QUERY_REFUSED, 2],
    [503, "RUNTIME_UNAVAILABLE", REPORT_UNAVAILABLE, 6],
  ] as const)("prints the server's own words and exits non-zero on HTTP %d", async (status, code, message, expectedExit) => {
    const h = await cli(() => ({ status, body: { error: { code, message } } }));
    expect(await h.run(["company", "report", "tasks", "--from", "2026-11-01"])).toBe(expectedExit);
    expect(h.errors()).toContain(message);
  });

  it("wire-matches the real readCompanyReportTasks handler", async () => {
    const companyId = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
    const store = new MemoryDocumentStore();
    const taskId = id(7);
    const startedAt = "2026-11-05T10:00:00.000Z";
    const items = reportStartItems({ companyId, taskId, project: "payments", title: "Wire check", origin: "app", receivedAt: startedAt });
    expect((await store.transact(items)).applied).toBe(true);
    await store.put({ item: { pk: `DEVTASK#${taskId}`, sk: "META", entityType: "DEVELOPER_TASK", companyId, taskId, project: "payments", title: "Wire check", createdAt: startedAt } });

    const home = await mkdtemp(join(tmpdir(), "rovara-report-wire-"));
    dirs.push(home);
    await saveDeveloperEnvironment(home, "laptop", entry);
    const tokenStore = new InMemoryTokenStore();
    await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "owner-token", refreshToken: `agxr_${"b".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
    const out: string[] = [], err: string[] = [];
    const fetchImplementation: typeof fetch = async (input) => {
      const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const query: Record<string, unknown> = Object.fromEntries(target.searchParams.entries());
      if (typeof query.limit === "string") query.limit = Number(query.limit);
      const answer = await readCompanyReportTasks(store, companyId, query, Date.parse("2026-11-10T00:00:00.000Z"));
      return new Response(JSON.stringify({ ...answer, requestId: "req-wire" }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const exitCode = await executeCli(
      ["--env", "laptop", "company", "report", "tasks", "--from", "2026-11-01", "--project-name", "payments", "--limit", "10"],
      { fetchImplementation, tokenStore, environments: { home }, stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } },
    );
    expect(exitCode, err.join("")).toBe(0);
    expect(out.join("")).toContain("payments");
    expect(out.join("")).toContain("Wire check");
    expect(out.join("")).toContain("No feature");
  });
});
