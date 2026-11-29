// #1700, #1701: `rovara project setup-limits <project>` and `rovara project setup-limits set <project>` against a scripted broker:
// read view (all 5 limits, default/cap/effective/max, budget dollars formatting, revision, --json, refusals) and set (lowering 1+ limits,
// missing/invalid flags, over-max/over-cap local refusal, raising local refusal with website note, stale revision conflict, confirmation/--yes/non-TTY refusal, --json).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { SETUP_AGENT_LIMITS_DEFAULT, SETUP_AGENT_LIMITS_MAX } from "@agentx/contracts";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { formatLimitValue, parseBudgetUsdToCents } from "../../packages/cli/src/project/setup-limits.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4417";
const ISSUER = `${ORIGIN}/v1/auth`;
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const DEFAULTS = { ...SETUP_AGENT_LIMITS_DEFAULT };
const MAXIMA = { ...SETUP_AGENT_LIMITS_MAX };
const BASE_VIEW = { revision: 0, limits: {}, companyLock: {}, effective: DEFAULTS, defaults: DEFAULTS, maxima: MAXIMA };

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };
type Reply = { status?: number; body: Record<string, unknown> };

async function cli(
  script: (call: Call, calls: Call[]) => Reply | undefined = () => undefined,
  options: { answers?: boolean[]; useRealConfirmer?: boolean; stdin?: PassThrough & { isTTY?: boolean } } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "rovara-setup-limits-"));
  dirs.push(home);
  await saveDeveloperEnvironment(home, "laptop", entry);
  const tokenStore = new InMemoryTokenStore();
  await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "member-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  const out: string[] = [], err: string[] = [], calls: Call[] = [], asked: string[] = [];
  const answers = [...(options.answers ?? [])];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const call = { method: init?.method ?? "GET", path: target.pathname, body };
    calls.push(call);
    const reply: Reply = script(call, calls)
      ?? (call.method === "GET" && call.path === "/v1/app/projects/payments/setup-agent/limits" ? { body: BASE_VIEW }
        : { status: 404, body: { error: { code: "NOT_FOUND", message: `unscripted ${call.method} ${call.path}` } } });
    return new Response(JSON.stringify({ ...reply.body, requestId: `req-${calls.length}` }), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const confirm = options.useRealConfirmer === true ? undefined : async (question: string) => { asked.push(question); return answers.shift() ?? false; };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], {
    fetchImplementation, tokenStore, environments: { home },
    ...(confirm === undefined ? {} : { confirm }),
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    stdout: { write: (text: string) => out.push(text) },
    stderr: { write: (text: string) => err.push(text) },
  });
  const puts = () => calls.filter((call) => call.method === "PUT");
  return { run, text: () => out.join(""), errors: () => err.join(""), calls, puts, asked };
}

describe("rovara project setup-limits", () => {
  it("shows all five limits with defaults, maxima, revision, budget in dollars, and the running-run note", async () => {
    const h = await cli();
    expect(await h.run(["project", "setup-limits", "payments"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "GET", path: "/v1/app/projects/payments/setup-agent/limits", body: undefined }]);
    expect(h.text()).toBe([
      "Setup limits for payments (revision 0):",
      "  commands       effective 40 (project default, default 40, max 120)",
      "  sameStepTries  effective 3 (project default, default 3, max 5)",
      "  wallClockMin   effective 45 min (project default, default 45 min, max 120 min)",
      "  budgetCents    effective $4.00 (project default, default $4.00, max $20.00)",
      "  hostAsks       effective 5 (project default, default 5, max 10)",
      "A run already going keeps the limits it started with.",
      "",
    ].join("\n"));
  });

  it("shows project values, company caps, and effective values cut to the cap", async () => {
    const customView = {
      revision: 3,
      limits: { commands: 25, budgetCents: 300, hostAsks: 2 },
      companyLock: { commands: 20, budgetCents: 250 },
      effective: { commands: 20, sameStepTries: 3, wallClockMin: 45, budgetCents: 250, hostAsks: 2 },
      defaults: DEFAULTS,
      maxima: MAXIMA,
    };
    const h = await cli((call) => call.method === "GET" ? { body: customView } : undefined);
    expect(await h.run(["project", "setup-limits", "payments"]), h.errors()).toBe(0);
    expect(h.text()).toContain("Setup limits for payments (revision 3):");
    expect(h.text()).toContain("  commands       effective 20 (project 25, company cap 20, default 40, max 120)");
    expect(h.text()).toContain("  sameStepTries  effective 3 (project default, default 3, max 5)");
    expect(h.text()).toContain("  wallClockMin   effective 45 min (project default, default 45 min, max 120 min)");
    expect(h.text()).toContain("  budgetCents    effective $2.50 (project $3.00, company cap $2.50, default $4.00, max $20.00)");
    expect(h.text()).toContain("  hostAsks       effective 2 (project 2, default 5, max 10)");
  });

  it("--json prints the route's answer as is", async () => {
    const h = await cli();
    expect(await h.run(["--json", "project", "setup-limits", "payments"]), h.errors()).toBe(0);
    const parsed = JSON.parse(h.text()) as { ok: boolean; data: Record<string, unknown> };
    expect(parsed.ok).toBe(true);
    expect(parsed.data).toMatchObject(BASE_VIEW);
  });

  it("prints the server's own words and exits non-zero on refusal", async () => {
    const h = await cli(() => ({ status: 404, body: { error: { code: "NOT_FOUND", message: "project not found" } } }));
    expect(await h.run(["project", "setup-limits", "missing"])).toBe(4);
    expect(h.errors()).toContain("project not found");
  });

  it("refuses a path traversal project name locally before any call", async () => {
    const h = await cli();
    expect(await h.run(["project", "setup-limits", ".."])).not.toBe(0);
    expect(h.calls).toEqual([]);
  });
});

describe("rovara project setup-limits set", () => {
  const withView = (view: Record<string, unknown>, after?: Record<string, unknown>) => (call: Call): Reply | undefined => {
    if (call.method === "GET" && call.path === "/v1/app/projects/payments/setup-agent/limits") return { body: view };
    if (call.method === "PUT" && call.path === "/v1/app/projects/payments/setup-agent/limits") {
      const limits = (call.body?.["limits"] ?? {}) as Record<string, number>;
      const effective = { ...DEFAULTS, ...limits };
      return { body: after ?? { ...view, revision: (view["revision"] as number) + 1, limits, effective } };
    }
    return undefined;
  };

  it("reads the current view, shows before -> after, asks, sends the merged limits with a fresh UUID and expectedRevision, and notes next run vs running run", async () => {
    const current = {
      revision: 2,
      limits: { wallClockMin: 30, commands: 35 },
      companyLock: {},
      effective: { ...DEFAULTS, wallClockMin: 30, commands: 35 },
      defaults: DEFAULTS,
      maxima: MAXIMA,
    };
    const h = await cli(withView(current), { answers: [true] });
    expect(await h.run(["project", "setup-limits", "set", "payments", "--commands", "20", "--budget-usd", "2.50"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("This changes setup limits for payments (revision 2):");
    expect(h.errors()).toContain("  commands: 35 -> 20");
    expect(h.errors()).toContain("  budgetCents: default ($4.00) -> $2.50");
    expect(h.asked).toEqual(["Apply this change?"]);
    expect(h.puts()).toHaveLength(1);
    const sent = h.puts()[0]!;
    expect(sent.path).toBe("/v1/app/projects/payments/setup-agent/limits");
    expect(sent.body).toMatchObject({
      expectedRevision: 2,
      limits: { wallClockMin: 30, commands: 20, budgetCents: 250 },
    });
    expect(sent.body?.["requestId"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
    expect(h.text()).toContain("Updated setup limits for payments (revision 3):");
    expect(h.text()).toContain("The next run uses the new limits; a run already going keeps the limits it started with.");
  });

  it("lowers all five limits at once", async () => {
    const h = await cli(withView(BASE_VIEW), { answers: [true] });
    expect(await h.run(["project", "setup-limits", "set", "payments", "--commands", "15", "--same-step-tries", "2", "--wall-clock-min", "20", "--budget-usd", "1.75", "--host-asks", "3"]), h.errors()).toBe(0);
    expect(h.puts()[0]!.body).toMatchObject({
      expectedRevision: 0,
      limits: { commands: 15, sameStepTries: 2, wallClockMin: 20, budgetCents: 175, hostAsks: 3 },
    });
  });

  it("refuses when no limit flag is given, before any HTTP call", async () => {
    const h = await cli(withView(BASE_VIEW), { answers: [true] });
    expect(await h.run(["project", "setup-limits", "set", "payments"])).toBe(2);
    expect(h.errors()).toContain("give at least one limit to set");
    expect(h.calls).toEqual([]);
  });

  it("refuses invalid numeric and budget-usd flag values before any HTTP call", async () => {
    for (const args of [
      ["--commands", "0"], ["--commands", "-1"], ["--commands", "1.5"], ["--commands", "abc"],
      ["--same-step-tries", "0"], ["--wall-clock-min", "-5"], ["--host-asks", "2.5"],
      ["--budget-usd", "0"], ["--budget-usd", "0.00"], ["--budget-usd", "-1"], ["--budget-usd", "1.234"], ["--budget-usd", "2."], ["--budget-usd", "abc"],
    ]) {
      const h = await cli(withView(BASE_VIEW), { answers: [true] });
      expect(await h.run(["project", "setup-limits", "set", "payments", ...args]), args.join(" ")).toBe(2);
      expect(h.calls, args.join(" ")).toEqual([]);
    }
  });

  it("refuses a value above the maximum locally with no PUT", async () => {
    const overCommands = await cli(withView(BASE_VIEW), { answers: [true] });
    expect(await overCommands.run(["project", "setup-limits", "set", "payments", "--commands", "121"])).toBe(2);
    expect(overCommands.errors()).toContain("commands: must be at most 120");
    expect(overCommands.puts()).toEqual([]);
    expect(overCommands.asked).toEqual([]);

    const overBudget = await cli(withView(BASE_VIEW), { answers: [true] });
    expect(await overBudget.run(["project", "setup-limits", "set", "payments", "--budget-usd", "20.01"])).toBe(2);
    expect(overBudget.errors()).toContain("budgetCents: must be at most $20.00");
    expect(overBudget.puts()).toEqual([]);
  });

  it("refuses a value above the company cap locally with no PUT", async () => {
    const capped = { ...BASE_VIEW, companyLock: { commands: 20, budgetCents: 250 }, effective: { ...DEFAULTS, commands: 20, budgetCents: 250 } };
    const overCommands = await cli(withView(capped), { answers: [true] });
    expect(await overCommands.run(["project", "setup-limits", "set", "payments", "--commands", "21"])).toBe(2);
    expect(overCommands.errors()).toContain("commands: the company's cap is 20");
    expect(overCommands.puts()).toEqual([]);
    expect(overCommands.asked).toEqual([]);

    const overBudget = await cli(withView(capped), { answers: [true] });
    expect(await overBudget.run(["project", "setup-limits", "set", "payments", "--budget-usd", "2.51"])).toBe(2);
    expect(overBudget.errors()).toContain("budgetCents: the company's cap is $2.50");
    expect(overBudget.puts()).toEqual([]);
  });

  it("refuses raising a limit locally with a note that raises are made on the website, sending no PUT", async () => {
    const aboveDefault = await cli(withView(BASE_VIEW), { answers: [true] });
    expect(await aboveDefault.run(["project", "setup-limits", "set", "payments", "--commands", "50"])).toBe(4);
    expect(aboveDefault.errors()).toContain("cannot raise");
    expect(aboveDefault.errors()).toContain("website");
    expect(aboveDefault.puts()).toEqual([]);
    expect(aboveDefault.asked).toEqual([]);

    const lowered = { ...BASE_VIEW, revision: 1, limits: { commands: 15, budgetCents: 200 }, effective: { ...DEFAULTS, commands: 15, budgetCents: 200 } };
    const aboveStored = await cli(withView(lowered), { answers: [true] });
    expect(await aboveStored.run(["project", "setup-limits", "set", "payments", "--budget-usd", "3.00"])).toBe(4);
    expect(aboveStored.errors()).toContain("cannot raise from $2.00 to $3.00");
    expect(aboveStored.errors()).toContain("website");
    expect(aboveStored.puts()).toEqual([]);
  });

  it("prints the server's words and stops with non-zero exit when the revision changed meanwhile", async () => {
    const stale = "The limits changed since you looked. Read them again.";
    const h = await cli((call) => {
      if (call.method === "GET") return { body: { ...BASE_VIEW, revision: 1 } };
      if (call.method === "PUT") return { status: 409, body: { error: { code: "CHANGE_STALE", message: stale } } };
      return undefined;
    }, { answers: [true] });
    expect(await h.run(["project", "setup-limits", "set", "payments", "--commands", "20"])).toBe(1);
    expect(h.errors()).toContain(stale);
    expect(h.puts()).toHaveLength(1);
  });

  it("prints the server's own words on permission refusal and exits non-zero", async () => {
    const refused = "Only company owners and admins, or this project's admins, can change the project's setup limits.";
    const h = await cli((call) => {
      if (call.method === "GET") return { body: BASE_VIEW };
      if (call.method === "PUT") return { status: 403, body: { error: { code: "FORBIDDEN", message: refused } } };
      return undefined;
    }, { answers: [true] });
    expect(await h.run(["project", "setup-limits", "set", "payments", "--commands", "20"])).toBe(4);
    expect(h.errors()).toContain(refused);
  });

  it("changes nothing when declined at the prompt, or when already set to the same values", async () => {
    const declined = await cli(withView(BASE_VIEW), { answers: [false] });
    expect(await declined.run(["project", "setup-limits", "set", "payments", "--commands", "20"]), declined.errors()).toBe(0);
    expect(declined.text()).toBe("Nothing changed.\n");
    expect(declined.puts()).toEqual([]);

    const already = { ...BASE_VIEW, revision: 1, limits: { commands: 20 }, effective: { ...DEFAULTS, commands: 20 } };
    const same = await cli(withView(already), { answers: [true] });
    expect(await same.run(["project", "setup-limits", "set", "payments", "--commands", "20"]), same.errors()).toBe(0);
    expect(same.text()).toContain("already set to those values");
    expect(same.asked).toEqual([]);
    expect(same.puts()).toEqual([]);
  });

  it("--yes applies without asking; non-TTY without --yes refuses and changes nothing; TTY asks on stderr", async () => {
    const yes = await cli(withView(BASE_VIEW));
    expect(await yes.run(["project", "setup-limits", "set", "payments", "--commands", "20", "--yes"]), yes.errors()).toBe(0);
    expect(yes.asked).toEqual([]);
    expect(yes.errors()).toContain("commands: default (40) -> 20");
    expect(yes.puts()).toHaveLength(1);

    const pipe = new PassThrough();
    const nonTty = await cli(withView(BASE_VIEW), { useRealConfirmer: true, stdin: pipe });
    expect(await nonTty.run(["project", "setup-limits", "set", "payments", "--commands", "20"])).toBe(7);
    expect(nonTty.errors()).toContain("[CONFIRMATION_UNAVAILABLE]");
    expect(nonTty.errors()).toContain("pass --yes");
    expect(nonTty.calls).toEqual([]);

    const terminal: PassThrough & { isTTY?: boolean } = new PassThrough();
    terminal.isTTY = true;
    terminal.write("y\r");
    const interactive = await cli(withView(BASE_VIEW), { useRealConfirmer: true, stdin: terminal });
    expect(await interactive.run(["project", "setup-limits", "set", "payments", "--commands", "20"]), interactive.errors()).toBe(0);
    expect(interactive.errors()).toContain("Apply this change? [y/N]");
    expect(interactive.puts()).toHaveLength(1);
  });

  it("--json prints the route's answer after the change", async () => {
    const after = {
      revision: 1,
      limits: { commands: 20, budgetCents: 250 },
      companyLock: {},
      effective: { ...DEFAULTS, commands: 20, budgetCents: 250 },
      defaults: DEFAULTS,
      maxima: MAXIMA,
    };
    const h = await cli(withView(BASE_VIEW, after));
    expect(await h.run(["--json", "project", "setup-limits", "set", "payments", "--commands", "20", "--budget-usd", "2.50", "--yes"]), h.errors()).toBe(0);
    const parsed = JSON.parse(h.text()) as { ok: boolean; data: Record<string, unknown> };
    expect(parsed.ok).toBe(true);
    expect(parsed.data).toMatchObject({ applied: true, ...after });
  });
});

describe("budget dollar parsing and formatting", () => {
  it("converts dollars to exact whole cents without floating-point drift", () => {
    expect(parseBudgetUsdToCents("0.01")).toBe(1);
    expect(parseBudgetUsdToCents("0.5")).toBe(50);
    expect(parseBudgetUsdToCents("0.05")).toBe(5);
    expect(parseBudgetUsdToCents("2")).toBe(200);
    expect(parseBudgetUsdToCents("19.99")).toBe(1999);
    expect(parseBudgetUsdToCents("20.00")).toBe(2000);
    expect(formatLimitValue("budgetCents", 1)).toBe("$0.01");
    expect(formatLimitValue("budgetCents", 400)).toBe("$4.00");
    expect(formatLimitValue("budgetCents", 2000)).toBe("$20.00");
  });
});
