// #1699: `rovara project settings <project>` against a scripted broker and against the real developer route:
// positional <project>, every setting & origin, company-bound indicators, preset vs none, revision/last-changed metadata,
// website-only note, unknown/other-company project ("project not found"), --json, and server refusals.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentXError, NOT_IN_A_COMPANY_MESSAGE, POLICY_FIELDS, orgProjectCatalogKey, projectRevisionKey, resolvePolicy,
  type PolicyRows, type ResolvedPolicy,
} from "@agentx/contracts";
import { routeDeveloperRequest, type DeveloperRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { createCliProgram, executeCli } from "../../packages/cli/src/main.js";
import { PROJECT_SETTINGS_WEBSITE_NOTE } from "../../packages/cli/src/project/settings.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { COMPANY, ISSUER as HOOK_ISSUER, fakeService, makeKey, settingsFor, signerOf } from "../unit/policy-hook-fixture.js";

const ORIGIN = "http://127.0.0.1:4419";
const ISSUER = `${ORIGIN}/v1/auth`;
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

type Call = { method: string; path: string; auth: string | null; body: Record<string, unknown> | undefined };
type Reply = { status?: number; body: Record<string, unknown> };

function displayValues(resolved: ResolvedPolicy) {
  return Object.fromEntries(Object.entries(resolved.values).map(([field, value]) => [field, {
    ...value,
    origin: value.origin === "company_minimum" ? "company minimum" : value.origin === "company_limit" ? "company limit" : value.origin.replaceAll("_", " "),
  }]));
}

function settingsPayload(options: {
  preset?: "lightweight" | "balanced" | "careful" | null;
  overrides?: NonNullable<PolicyRows["project"]>;
  companyLocks?: NonNullable<PolicyRows["companyLocks"]>;
  companyCeilings?: NonNullable<PolicyRows["companyCeilings"]>;
  revision?: number;
  updatedAt?: string | null;
  updatedBy?: string | null;
  installOff?: boolean;
} = {}) {
  const preset = options.preset ?? null;
  const overrides = options.overrides ?? {};
  const baseRows: PolicyRows = { ...(preset === null ? {} : { preset }), project: overrides };
  const stored = resolvePolicy(baseRows);
  const resolved = resolvePolicy({
    ...baseRows,
    ...(options.companyLocks === undefined ? {} : { companyLocks: options.companyLocks }),
    ...(options.companyCeilings === undefined ? {} : { companyCeilings: options.companyCeilings }),
  }, options.installOff === true ? { installOff: true } : {});
  const clamped = POLICY_FIELDS.flatMap((field) => {
    const applied = resolved.values[field.id]!;
    const chosen = stored.values[field.id]!.value;
    const kind = applied.companyBound?.kind;
    if (applied.clampedBy === undefined || kind === undefined) return [];
    if (chosen === null && kind === "limit" && !Object.hasOwn(overrides, field.id)) return [];
    return [{
      field: field.id, bound: kind, chosen, applied: applied.value,
      notice: kind === "minimum" ? "raised to your company's minimum" : "lowered to your company's limit",
    }];
  });
  return {
    preset,
    overrides,
    revision: options.revision ?? 0,
    updatedAt: options.updatedAt ?? null,
    updatedBy: options.updatedBy ?? null,
    resolved,
    values: displayValues(resolved),
    clamped,
  };
}

async function cli(script: (call: Call) => Reply, options: { signedIn?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), "rovara-project-settings-cli-"));
  dirs.push(home);
  await saveDeveloperEnvironment(home, "laptop", entry);
  const tokenStore = new InMemoryTokenStore();
  if (options.signedIn !== false) {
    await tokenStore.set(developerTokenKey(ISSUER), {
      accessToken: "member-token",
      refreshToken: `agxr_${"a".repeat(43)}`,
      expiresAt: Date.now() + 3_600_000,
    });
  }
  const out: string[] = [], err: string[] = [], calls: Call[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const headers = new Headers(init?.headers);
    const call: Call = { method: init?.method ?? "GET", path: target.pathname, auth: headers.get("authorization"), body };
    calls.push(call);
    const reply = script(call);
    return new Response(JSON.stringify({ ...reply.body, requestId: `req-${calls.length}` }), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], {
    fetchImplementation, tokenStore, environments: { home },
    stdout: { write: (text: string) => out.push(text) },
    stderr: { write: (text: string) => err.push(text) },
  });
  return { run, text: () => out.join(""), errors: () => err.join(""), calls };
}

describe("rovara project settings <project>", () => {
  it("shows defaults, preset none, all 12 settings, revision 0, never changed, and the website-only note", async () => {
    const payload = settingsPayload();
    const h = await cli(() => ({ body: payload }));
    expect(await h.run(["project", "settings", "web"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "GET", path: "/v1/dev/projects/web/settings", auth: "Bearer member-token", body: undefined }]);
    expect(h.text()).toBe([
      "Project settings for web (revision 0)",
      "  Preset: none",
      "  Last changed: never",
      "Settings:",
      "  preset_level            none (default)",
      "  real_check              their_ci_fix (Rovara default)",
      "  ci_fix_rounds           3 (Rovara default)",
      "  round_time_minutes      30 min (Rovara default)",
      "  model_budget_usd        none (Rovara default)",
      "  machine_budget_minutes  none (default)",
      "  extra_review            no (Rovara default)",
      "  after_merge_revert      off (default)",
      "  mutation_spot_check     off (default)",
      "  prompt_side_by_side     off (default)",
      "  browser_evidence        off (default)",
      "  device_evidence         off (default)",
      PROJECT_SETTINGS_WEBSITE_NOTE,
      "",
    ].join("\n"));
  });

  it.each(["lightweight", "balanced", "careful"] as const)("shows preset %s with revision and last-changed metadata", async (preset) => {
    const payload = settingsPayload({
      preset,
      revision: 3,
      updatedAt: "2026-11-29T15:00:00.000Z",
      updatedBy: "alice@example.com",
    });
    const h = await cli(() => ({ body: payload }));
    expect(await h.run(["project", "settings", "payments"]), h.errors()).toBe(0);
    const text = h.text();
    expect(text).toContain("Project settings for payments (revision 3)");
    expect(text).toContain(`  Preset: ${preset}`);
    expect(text).toContain("  Last changed: 2026-11-29T15:00:00.000Z by alice@example.com");
    expect(text).toContain(`  preset_level            ${preset} (preset)`);
    expect(text).toContain(PROJECT_SETTINGS_WEBSITE_NOTE);
  });

  it("shows changed-here overrides, company minimum raises, company limit cuts, un-clamped company bounds, and default-null company limits", async () => {
    const payload = settingsPayload({
      preset: "balanced",
      overrides: {
        ci_fix_rounds: 2,
        round_time_minutes: 45,
        model_budget_usd: 10,
        extra_review: false,
        browser_evidence: "on",
      },
      companyLocks: {
        real_check: "rovara_real_run",
        ci_fix_rounds: 3,
        model_budget_usd: 5,
        machine_budget_minutes: 60,
        extra_review: true,
      },
      revision: 7,
      updatedAt: "2026-11-29T18:30:00.000Z",
      updatedBy: "d".repeat(64),
    });
    const h = await cli(() => ({ body: payload }));
    expect(await h.run(["project", "settings", "api"]), h.errors()).toBe(0);
    const text = h.text();
    expect(text).toContain("Project settings for api (revision 7)");
    expect(text).toContain("  Preset: balanced");
    expect(text).toContain(`  Last changed: 2026-11-29T18:30:00.000Z by ${"d".repeat(64)}`);
    // Raised by company minimum (preset chose their_ci_fix)
    expect(text).toContain("  real_check              rovara_real_run (company minimum; raised to your company's minimum, was their_ci_fix)");
    // Stricter local override satisfies company limit (not clamped)
    expect(text).toContain("  ci_fix_rounds           2 (changed here; company limit 3)");
    // Explicit override with no company bound
    expect(text).toContain("  round_time_minutes      45 min (changed here)");
    // Explicit budget override lowered by company limit (in clamped array)
    expect(text).toContain("  model_budget_usd        $5.00 (company limit; lowered to your company's limit, was $10.00)");
    // Null default (not explicitly overridden) capped by company limit (clampedBy set, not in clamped array)
    expect(text).toContain("  machine_budget_minutes  60 min (company limit; lowered to your company's limit)");
    // Explicit false overridden by company minimum true
    expect(text).toContain("  extra_review            yes (company minimum; raised to your company's minimum, was no)");
    // Explicit enum override
    expect(text).toContain("  browser_evidence        on (changed here)");
    expect(text).toContain(PROJECT_SETTINGS_WEBSITE_NOTE);
  });

  it("handles install-off origin and partial updatedAt/updatedBy metadata cleanly", async () => {
    const payload = settingsPayload({
      preset: "careful",
      revision: 2,
      updatedAt: "2026-11-29T10:00:00.000Z",
      updatedBy: null,
      installOff: true,
    });
    const h = await cli(() => ({ body: payload }));
    expect(await h.run(["project", "settings", "web"]), h.errors()).toBe(0);
    expect(h.text()).toContain("  Last changed: 2026-11-29T10:00:00.000Z\n");
    expect(h.text()).toContain("  real_check              none (install off)");
  });

  it("escapes control characters from untrusted server strings in text output", async () => {
    const payload = settingsPayload({
      revision: 1,
      updatedAt: "2026-11-29T10:00:00.000Z",
      updatedBy: "alice\u001b[31m-evil",
    });
    const h = await cli(() => ({ body: payload }));
    expect(await h.run(["project", "settings", "web"]), h.errors()).toBe(0);
    expect(h.text()).not.toContain("\u001b");
    expect(h.text()).toContain("alice[U+001B][31m-evil");
  });

  it("uses positional <project> without clashing with global --project", async () => {
    const h = await cli(() => ({ body: settingsPayload() }));
    expect(await h.run(["--project", "global-other", "project", "settings", "positional-web"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "GET", path: "/v1/dev/projects/positional-web/settings", auth: "Bearer member-token", body: undefined }]);
    expect(h.text()).toContain("Project settings for positional-web (revision 0)");
  });

  it("exposes no set subcommand on `rovara project settings`", () => {
    const program = createCliProgram();
    const project = program.commands.find((candidate) => candidate.name() === "project");
    const settings = project?.commands.find((candidate) => candidate.name() === "settings");
    expect(settings).toBeDefined();
    expect(settings!.commands).toEqual([]);
    expect(settings!.description()).toContain("website");
  });

  it("--json prints the route's answer as is", async () => {
    const payload = settingsPayload({
      preset: "balanced",
      overrides: { model_budget_usd: 12 },
      companyLocks: { model_budget_usd: 5 },
      revision: 4,
      updatedAt: "2026-11-29T12:00:00.000Z",
      updatedBy: "bob",
    });
    const h = await cli(() => ({ body: payload }));
    expect(await h.run(["--json", "project", "settings", "web"]), h.errors()).toBe(0);
    const parsed = JSON.parse(h.text()) as { ok: boolean; data: Record<string, unknown> };
    expect(parsed.ok).toBe(true);
    expect(parsed.data).toMatchObject(payload);
  });

  it("prints \"project not found\" and exits non-zero for an unknown or other company's project", async () => {
    const h = await cli(() => ({ status: 404, body: { error: { code: "NOT_FOUND", message: "project not found" } } }));
    expect(await h.run(["project", "settings", "unknown-project"])).toBe(4);
    expect(h.errors()).toBe("project not found\n");
    expect(h.text()).toBe("");
  });

  it("prints the server's own words and exits non-zero on refusals (403, 503) and reports ended sign-in (401)", async () => {
    const forbidden = await cli(() => ({ status: 403, body: { error: { code: "FORBIDDEN", message: NOT_IN_A_COMPANY_MESSAGE } } }));
    expect(await forbidden.run(["project", "settings", "web"])).toBe(4);
    expect(forbidden.errors()).toBe(`${NOT_IN_A_COMPANY_MESSAGE}\n`);

    const unavailable = await cli(() => ({ status: 503, body: { error: { code: "RUNTIME_UNAVAILABLE", message: "policy_unavailable" } } }));
    expect(await unavailable.run(["project", "settings", "web"])).toBe(6);
    expect(unavailable.errors()).toBe("policy_unavailable\n");

    const expired = await cli(() => ({ status: 401, body: { error: { code: "AUTH_REQUIRED", message: "token expired" } } }));
    expect(await expired.run(["project", "settings", "web"])).toBe(3);
    expect(expired.errors()).toContain("sign-in for laptop has ended");
  });

  it("refuses empty or path-traversal project names and missing sign-in before any HTTP call", async () => {
    const empty = await cli(() => ({ body: settingsPayload() }));
    expect(await empty.run(["project", "settings", "   "])).not.toBe(0);
    expect(empty.calls).toEqual([]);

    const traversal = await cli(() => ({ body: settingsPayload() }));
    expect(await traversal.run(["project", "settings", ".."])).not.toBe(0);
    expect(traversal.calls).toEqual([]);

    const signedOut = await cli(() => ({ body: settingsPayload() }), { signedIn: false });
    expect(await signedOut.run(["project", "settings", "web"])).toBe(3);
    expect(signedOut.calls).toEqual([]);
  });

  it("refuses an unexpected response body cleanly", async () => {
    const h = await cli(() => ({ body: { unexpected: true } }));
    expect(await h.run(["project", "settings", "web"])).toBe(6);
    expect(h.errors()).toContain("Rovara answered the project settings with something unexpected");
  });

  it("matches the live GET /v1/dev/projects/{project}/settings route for own project, unknown project, and another company's project", async () => {
    const OTHER_COMPANY = "org_bbbbbbbbbbbbbbbbbbbb";
    const now = 1_800_000_000_000;
    const person = "d".repeat(64);
    const db = new FakeDynamoDb();
    const install = makeKey("install");
    const hookKey = makeKey("hook");
    const service = fakeService({ key: hookKey, now: () => now, answer: () => ({ locks: { model_budget_usd: 5, extra_review: true } }) });
    const deps: DeveloperRouteDependencies = {
      documentClient: db,
      tableName: "state",
      companies: { companyOf: vi.fn(async () => COMPANY) },
      now: () => now,
      developer: {
        issuer: HOOK_ISSUER,
        env: "test",
        methods: { slack: true, oidc: false },
        signInTableName: "signin",
        channelMembers: async () => ({ ok: false, error: "slack_unavailable" }),
        verifyAccessToken: async () => ({
          iss: HOOK_ISSUER, aud: "agentx-developer", sub: person, amr: "slack", env: "test", sid: "session",
          iat: now / 1000, exp: now / 1000 + 3600, companyId: COMPANY,
        }),
        policyHook: { settings: settingsFor(hookKey), install: { issuer: HOOK_ISSUER, signer: signerOf(install) }, fetch: service.fetch },
      },
    };
    db.set({ pk: "SESSION#session", sk: "META", sessionId: "session", developerId: person, amr: "slack", startedAt: new Date(now).toISOString(), endsAt: now / 1000 + 3600 });
    db.set({ pk: `DEVELOPER#${person}`, sk: "META", displayName: "Test", revoked: false });
    // Own company's project "web" + stored settings row
    db.set({ ...projectRevisionKey(COMPANY, "web", 1), entityType: "PROJECT", definition: { name: "web", revision: 1 } });
    db.set({ ...orgProjectCatalogKey(COMPANY, "web"), entityType: "PROJECT_CATALOG", name: "web", latestRevision: 1 });
    db.set({
      pk: `ORG#${COMPANY}#PROJECT_SETTINGS#web`, sk: "META", entityType: "PROJECT_SETTINGS",
      companyId: COMPANY, projectName: "web", preset: "balanced",
      overrides: { model_budget_usd: 12, extra_review: false },
      revision: 2, updatedAt: new Date(now).toISOString(), updatedBy: person,
    });
    // Another company's project "secret-app"
    db.set({ ...projectRevisionKey(OTHER_COMPANY, "secret-app", 1), entityType: "PROJECT", definition: { name: "secret-app", revision: 1 } });
    db.set({ ...orgProjectCatalogKey(OTHER_COMPANY, "secret-app"), entityType: "PROJECT_CATALOG", name: "secret-app", latestRevision: 1 });

    const home = await mkdtemp(join(tmpdir(), "rovara-project-settings-live-"));
    dirs.push(home);
    await saveDeveloperEnvironment(home, "laptop", entry);
    const tokenStore = new InMemoryTokenStore();
    await tokenStore.set(developerTokenKey(ISSUER), {
      accessToken: "member-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000,
    });

    const fetchImplementation: typeof fetch = async (input, init) => {
      const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      try {
        const body = await routeDeveloperRequest(deps, {
          method: init?.method ?? "GET", path: target.pathname, headers, requestId: "live-req",
        }, target);
        return Response.json(body, { status: 200 });
      } catch (error) {
        if (error instanceof AgentXError) {
          const message = error.message.startsWith(`${error.code}: `) ? error.message.slice(error.code.length + 2) : error.message;
          return Response.json({ error: { code: error.code, message } }, { status: error.statusCode });
        }
        throw error;
      }
    };

    const run = async (argv: string[]) => {
      const out: string[] = [], err: string[] = [];
      const code = await executeCli(["--env", "laptop", ...argv], {
        fetchImplementation, tokenStore, environments: { home },
        stdout: { write: (text: string) => out.push(text) },
        stderr: { write: (text: string) => err.push(text) },
      });
      return { code, out: out.join(""), err: err.join("") };
    };

    // Own project: human-readable
    const own = await run(["project", "settings", "web"]);
    expect(own.code, own.err).toBe(0);
    expect(own.out).toContain("Project settings for web (revision 2)");
    expect(own.out).toContain("  Preset: balanced");
    expect(own.out).toContain(`  Last changed: ${new Date(now).toISOString()} by ${person}`);
    expect(own.out).toContain("  model_budget_usd        $5.00 (company limit; lowered to your company's limit, was $12.00)");
    expect(own.out).toContain("  extra_review            yes (company minimum; raised to your company's minimum, was no)");
    expect(own.out).toContain(PROJECT_SETTINGS_WEBSITE_NOTE);

    // Own project: --json matches live route response verbatim
    const ownJson = await run(["--json", "project", "settings", "web"]);
    expect(ownJson.code, ownJson.err).toBe(0);
    const jsonData = (JSON.parse(ownJson.out) as { ok: boolean; data: Record<string, unknown> }).data;
    expect(jsonData).toMatchObject({
      preset: "balanced",
      overrides: { model_budget_usd: 12, extra_review: false },
      revision: 2,
      updatedAt: new Date(now).toISOString(),
      updatedBy: person,
      clamped: [
        { field: "model_budget_usd", bound: "limit", chosen: 12, applied: 5, notice: "lowered to your company's limit" },
        { field: "extra_review", bound: "minimum", chosen: false, applied: true, notice: "raised to your company's minimum" },
      ],
    });

    // Unknown project -> "project not found"
    const unknown = await run(["project", "settings", "does-not-exist"]);
    expect(unknown.code).toBe(4);
    expect(unknown.err).toBe("project not found\n");

    // Another company's project -> "project not found"
    const foreign = await run(["project", "settings", "secret-app"]);
    expect(foreign.code).toBe(4);
    expect(foreign.err).toBe("project not found\n");
  });
});
