import { describe, expect, it } from "vitest";
import { answerTaskCapRead, TASK_CAP_READ_TOKEN_KIND } from "../../packages/model-gateway/src/task-cap-read.js";
import { NO_CAP, StaticBudgetCaps } from "../../packages/model-gateway/src/company-caps.js";
import { withTaskLimit } from "../../packages/model-gateway/src/caps.js";
import { keepGoingOf } from "../../packages/broker/src/core/task-flow/keep-going.js";
import { StaticInstallRegistry } from "../../packages/model-gateway/src/installs.js";
import { createSignedTokenVerifier } from "../../packages/model-gateway/src/token.js";
import { companyTaskCapReader, companyTaskFiguresReader, withCompanyTaskCap } from "../../packages/broker/src/core-host/company-task-cap-read.js";
import { hostedTaskCeilingUsd, hostedTaskMaximumUsd, taskCapOf, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { taskLimitFreezeOps } from "../../packages/broker/src/core/task-flow/task-limit.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { signingWorld } from "../support/model-gateway.js";

const COMPANY = "org_00000000000000000000";
const ISSUER = "https://install-a.example/v1/auth";
const settings: HostedAdmissionSettings = { taskCapMicros: 50_000_000, companyDayCapMicros: 100_000_000 };

/** The broker's reader talking to the gateway's real route and the real token check, with only the network replaced. */
function world(config: ConstructorParameters<typeof StaticBudgetCaps>[0] | "missing", funded?: () => boolean) {
  const w = signingWorld();
  const now = 1_800_000_000_000;
  const verify = createSignedTokenVerifier({ registry: new StaticInstallRegistry([{ issuer: ISSUER, jwksUrl: `${ISSUER}/.well-known/jwks.json`, taskKids: [w.published.kid] }]), readJwks: async () => [w.published], now: () => now }, TASK_CAP_READ_TOKEN_KIND);
  const caps = capsOf(config);
  const calls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(url.pathname);
    const answer = await answerTaskCapRead({ verify, caps, funding: funded && { source: async () => undefined, ready: async () => funded() } }, { method: init?.method ?? "GET", url: url.pathname, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])) });
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  };
  return { reader: companyTaskCapReader({ gatewayUrl: "https://gateway.example", issuer: ISSUER, signer: w.signer, fetch, now: () => now }), calls, verify, caps };
}
function capsOf(config: ConstructorParameters<typeof StaticBudgetCaps>[0] | "missing") {
  return config === "missing" ? { capsFor: async () => ({}) as never } : new StaticBudgetCaps(config);
}

describe("the company's per-task cap, from the gateway that enforces it (finding F2)", () => {
  it("requires a new positive funding check on every signed public request", async () => {
    const company = "org_plg1aaaaaaaaaaaaaaaa";
    const config = { companyMonth: 100_000_000, task: 10_000_000 };
    let open = true;
    const w = world(config, () => open);
    expect(await w.reader(company, "web")).toBe(10_000_000);
    open = false;
    await expect(w.reader(company, "web")).rejects.toThrow();
    expect(w.calls).toHaveLength(3); // Initial success plus the bounded 503 retry. No stale success.
    await expect(world(config).reader(company, "web")).rejects.toThrow();
  });

  it("the gateway answers with the cap the agent route holds a company's task to, signed and per company", async () => {
    const w = world({ companyMonth: 100_000_000, task: 10_000_000 });
    expect(await w.reader(COMPANY, "web")).toBe(10_000_000);
    expect(w.calls).toEqual([`/v1/service/companies/${COMPANY}/task-cap/web`]);
  });

  it("no per-task cap set (the open cap), no settings row, an unsigned call and another company's token all read as no cap known, never as a number", async () => {
    expect(await world({ companyMonth: 100_000_000 }).reader(COMPANY, "web")).toBeUndefined();
    expect(await world("missing").reader(COMPANY, "web")).toBeUndefined();
    const w = world({ companyMonth: 100_000_000, task: 5_000_000 });
    const route = (headers: Record<string, string>, url = `/v1/service/companies/${COMPANY}/task-cap/web`) => answerTaskCapRead({ verify: w.verify, caps: w.caps }, { method: "GET", url, headers });
    expect((await route({})).status).toBe(401);
    expect((await route({ authorization: "Bearer not-a-token" })).status).toBe(401);
    expect((await route({ authorization: "Bearer x", "x-api-key": "y" })).status).toBe(401);
    expect((await answerTaskCapRead({ verify: w.verify, caps: w.caps }, { method: "POST", url: `/v1/service/companies/${COMPANY}/task-cap/web`, headers: {} })).status).toBe(405);
    expect((await route({}, "/v1/service/companies/org_1/task-cap/web")).status).toBe(404);
  });

  it("an older gateway without the route, or a gateway that does not answer, is no cap known; the answer is remembered briefly", async () => {
    const w = signingWorld();
    let status = 404, calls = 0, clock = 1_800_000_000_000;
    const reader = companyTaskCapReader({ gatewayUrl: "https://gateway.example", issuer: ISSUER, signer: w.signer, now: () => clock, fetch: async () => { calls++; return new Response(JSON.stringify({ version: 1, company: COMPANY, project: "web", taskCapMicros: 7_000_000 }), { status }); } });
    expect(await reader(COMPANY, "web")).toBeUndefined();
    expect(await reader(COMPANY, "web")).toBeUndefined();
    expect(calls).toBe(1);
    status = 200; clock += 11_000;
    expect(await reader(COMPANY, "web")).toBe(7_000_000);
    expect(await reader(COMPANY, "web")).toBe(7_000_000);
    expect(calls).toBe(2);
    // A thrown fetch is no answer, and a name that is not a project name is never asked.
    const down = companyTaskCapReader({ gatewayUrl: "https://gateway.example", issuer: ISSUER, signer: w.signer, fetch: async () => { throw new Error("down"); } });
    expect(await down(COMPANY, "web")).toBeUndefined();
    expect(await reader(COMPANY, "Bad Name")).toBeUndefined();
    expect(calls).toBe(2);
  });

  it("an answer for another company or project, or with extra members, is ignored", async () => {
    const w = signingWorld();
    const read = (body: unknown) => companyTaskCapReader({ gatewayUrl: "https://gateway.example", issuer: ISSUER, signer: w.signer, fetch: async () => new Response(JSON.stringify(body)) })(COMPANY, "web");
    expect(await read({ version: 1, company: "org_11111111111111111111", project: "web", taskCapMicros: 1 })).toBeUndefined();
    expect(await read({ version: 1, company: COMPANY, project: "other", taskCapMicros: 1 })).toBeUndefined();
    expect(await read({ version: 1, company: COMPANY, project: "web", taskCapMicros: 1, extra: true })).toBeUndefined();
    expect(await read({ version: 1, company: COMPANY, project: "web", taskCapMicros: -1 })).toBeUndefined();
  });

  it("the ceiling of a project's tasks is the lowest of its own setting and the company's per-task figure; with neither it is the $10 bootstrap, never above the install's cap", async () => {
    const store = new MemoryDocumentStore();
    const cap = (project: number | undefined, company: number | undefined) => withCompanyTaskCap(async () => project, async () => company);
    expect(await cap(undefined, undefined)(COMPANY, "web")).toBeUndefined();
    expect(await cap(8, undefined)(COMPANY, "web")).toBe(8);
    expect(await cap(undefined, 6)(COMPANY, "web")).toBe(6);
    expect(await cap(8, 6)(COMPANY, "web")).toBe(6);
    expect(await cap(4, 6)(COMPANY, "web")).toBe(4);
    // The project's own read keeps its rule: when it cannot be read the caller refuses.
    await expect(withCompanyTaskCap(async () => { throw new Error("down"); }, async () => 1)(COMPANY, "web")).rejects.toThrow();
    expect(withCompanyTaskCap(async () => 3, undefined)).toBeTypeOf("function");
    const max = async (company: number | undefined) => (await taskCapOf({ store, settings, projectTaskCap: cap(undefined, company) }, COMPANY, "t-new", "web")).micros;
    expect(await max(undefined)).toBe(10_000_000);
    expect(await max(4_000_000)).toBe(4_000_000);
    // The company's per-task hard cap bounds the ceiling, it is not the ceiling: with nothing else set a task starts at the $10 bootstrap, whatever a high cap says.
    expect(await max(900_000_000)).toBe(10_000_000);
  });

  it("the ceiling is the project's own setting, else the company's default task limit, else the $10 bootstrap, and never above the company's hard cap", async () => {
    const ceiling = (project: number | undefined, companyDefault: number | undefined, hardCap: number | undefined) => withCompanyTaskCap(async () => project, async () => hardCap, async () => companyDefault)(COMPANY, "web");
    // Project setting > company default > bootstrap (no figure here: the $10 stands downstream).
    expect(await ceiling(8_000_000, 30_000_000, undefined)).toBe(8_000_000);
    expect(await ceiling(undefined, 30_000_000, undefined)).toBe(30_000_000);
    expect(await ceiling(undefined, undefined, undefined)).toBeUndefined();
    // The hard cap bounds each of them, and bounds the bootstrap when it is lower.
    expect(await ceiling(8_000_000, 30_000_000, 5_000_000)).toBe(5_000_000);
    expect(await ceiling(undefined, 30_000_000, 20_000_000)).toBe(20_000_000);
    expect(await ceiling(undefined, undefined, 4_000_000)).toBe(4_000_000);
    expect(await ceiling(undefined, undefined, 90_000_000)).toBe(10_000_000);
    // Without a company reader there is no company figure at all: the project's own read.
    expect(await withCompanyTaskCap(async () => 3, undefined, async () => 30_000_000)(COMPANY, "web")).toBe(3);
    // A task starts with the company's default as its limit and the quote, the cap and the ceiling read one figure.
    const store = new MemoryDocumentStore();
    const projectTaskCap = withCompanyTaskCap(async () => undefined, async () => 100_000_000, async () => 30_000_000);
    expect(await hostedTaskCeilingUsd({ companyId: COMPANY, settings, projectTaskCap })({ companyId: COMPANY, project: "web" })).toBe(30);
    expect((await taskCapOf({ store, settings, projectTaskCap }, COMPANY, "t-new", "web")).micros).toBe(30_000_000);
  });

  it("the gateway reads the company's default task limit from the settings record Cloud writes and answers it beside the cap, only when one is set; the broker reads both from one ask", async () => {
    const w = signingWorld();
    const now = 1_800_000_000_000;
    const verify = createSignedTokenVerifier({ registry: new StaticInstallRegistry([{ issuer: ISSUER, jwksUrl: `${ISSUER}/.well-known/jwks.json`, taskKids: [w.published.kid] }]), readJwks: async () => [w.published], now: () => now }, TASK_CAP_READ_TOKEN_KIND);
    const figures = (caps: Record<string, number>) => {
      let calls = 0;
      const bodies: unknown[] = [];
      const source = { capsFor: async () => ({ task: 7_000_000, projectMonth: 9_000_000, companyMonth: 100_000_000, ...caps }) };
      const fetch: typeof globalThis.fetch = async (input, init) => {
        calls++;
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const answer = await answerTaskCapRead({ verify, caps: source }, { method: "GET", url: url.pathname, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])) });
        bodies.push(answer.body);
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      };
      return { read: companyTaskFiguresReader({ gatewayUrl: "https://gateway.example", issuer: ISSUER, signer: w.signer, fetch, now: () => now }), calls: () => calls, bodies: () => bodies };
    };
    const withDefault = figures({ taskDefault: 30_000_000 });
    expect(await withDefault.read(COMPANY, "web")).toEqual({ capMicros: 7_000_000, defaultMicros: 30_000_000 });
    expect(await withDefault.read(COMPANY, "web")).toEqual({ capMicros: 7_000_000, defaultMicros: 30_000_000 });
    expect(withDefault.calls(), "one ask serves both figures").toBe(1);
    const without = figures({});
    expect(await without.read(COMPANY, "web")).toEqual({ capMicros: 7_000_000, defaultMicros: undefined });
    // The default alone, with no hard cap set (the open cap): the ceiling is still known.
    const open = figures({ task: Number.MAX_SAFE_INTEGER, taskDefault: 12_000_000 });
    expect(await open.read(COMPANY, "web")).toEqual({ capMicros: undefined, defaultMicros: 12_000_000 });
    // The answer carries the default only when there is one, so a reader that does not know the member still reads every answer of a company without one.
    expect(without.bodies()).toEqual([{ version: 1, company: COMPANY, project: "web", taskCapMicros: 7_000_000 }]);
  });

  it("a task starts with the company's per-task figure as its ceiling; a limit it has is held under that figure when it is the hard cap: the ceiling reader, the cap and the start quote read one figure", async () => {
    const store = new MemoryDocumentStore();
    const projectTaskCap = withCompanyTaskCap(async () => undefined, async () => 6_000_000);
    const task = { companyId: COMPANY, project: "web" };
    expect(await hostedTaskCeilingUsd({ companyId: COMPANY, settings, projectTaskCap })(task)).toBe(6);
    expect((await taskCapOf({ store, settings, projectTaskCap }, COMPANY, "t-new", "web")).micros).toBe(6_000_000);
    // A limit stored on the task above the company's per-task HARD cap is held to that cap, as the gateway holds it (its task row is the lower of the hard cap and the token's limit).
    await store.put({ item: { pk: "DEVTASK#t1", sk: "META", entityType: "DEVELOPER_TASK", companyId: COMPANY, taskId: "t1", project: "web", taskLimitMicros: 12_000_000 } });
    expect((await taskCapOf({ store, settings, projectTaskCap }, COMPANY, "t1", "web")).micros).toBe(6_000_000);
    // The plan's raise is bounded by the hard cap too: no limit is ever raised past what the gateway honours.
    const flow = { taskMaximumUsd: hostedTaskMaximumUsd({ companyId: COMPANY, settings, projectTaskCap }), taskCapUsd: async () => 6 };
    const ops = await taskLimitFreezeOps(flow)({ task: { companyId: COMPANY, taskId: "t1", project: "web", runEstimate: { highUsd: 10.01 } }, before: { stage: "PLAN_REVIEW", state: "WAITING" } as never, after: { stage: "IMPLEMENT", state: "READY" } as never });
    expect(JSON.stringify(ops)).not.toContain("20020000");
  });

  it("MUST FIX 2: an approved raise above the task's old limit takes effect at the broker AND the gateway, up to the company's per-task hard cap and never past it", async () => {
    const store = new MemoryDocumentStore();
    // Ceiling $10 (bootstrap), company hard cap $50, install net $50 (settings above).
    const hardCap = 50_000_000;
    const projectTaskCap = withCompanyTaskCap(async () => undefined, async () => hardCap);
    const maximumUsd = hostedTaskMaximumUsd({ companyId: COMPANY, settings: { ...settings, taskCapMicros: 200_000_000 }, projectTaskCap });
    expect(await maximumUsd({ companyId: COMPANY, taskId: "t2", project: "web" }), "the most a limit may be is the hard cap, not the install's larger net").toBe(50);
    // A task whose limit three answers raised from $10 to $25: the broker holds it to $25, and so does the gateway's task row (the token carries tlim $25 under a $50 hard cap).
    await store.put({ item: { pk: "DEVTASK#t2", sk: "META", entityType: "DEVELOPER_TASK", companyId: COMPANY, taskId: "t2", project: "web", taskLimitMicros: 25_000_000, keepGoingAddedMicros: 15_000_000 } });
    expect((await taskCapOf({ store, settings, projectTaskCap }, COMPANY, "t2", "web")).micros).toBe(25_000_000);
    const gatewayCaps = { task: hardCap, projectMonth: NO_CAP, companyMonth: 500_000_000 };
    expect(withTaskLimit(gatewayCaps, { tlim: 25_000_000 }).task, "the raise above the old $10 limit is the gateway's number").toBe(25_000_000);
    expect(withTaskLimit(gatewayCaps, { tlim: 10_000_000 }).task).toBe(10_000_000);
    // Past the hard cap the gateway holds the task to the cap whatever the token says, so the broker never offers a raise past it: the card offers only what is left under it, then nothing.
    expect(withTaskLimit(gatewayCaps, { tlim: 60_000_000 }).task).toBe(hardCap);
    const flow = (limitMicros: number) => ({ taskMaximumUsd: async () => maximumUsd({ companyId: COMPANY, taskId: "t2", project: "web" }), taskCapUsd: async () => limitMicros / 1_000_000 });
    const task = (limitMicros: number) => ({ companyId: COMPANY, taskId: "t2", project: "web", taskLimitMicros: limitMicros, keepGoingAddedMicros: limitMicros - 10_000_000 }) as never;
    // D4 (2026-12-07): the task owner answers any amount inside the company's budget, so $25 -> $30 under a $50 hard cap is still the owner's.
    expect(await keepGoingOf(flow(25_000_000), task(25_000_000))).toMatchObject({ moreMicros: 5_000_000, answerer: "task_owner" });
    expect(await keepGoingOf(flow(48_000_000), task(48_000_000))).toMatchObject({ moreMicros: 2_000_000 });
    expect(await keepGoingOf(flow(50_000_000), task(50_000_000))).toBeUndefined();
    // A hard cap the broker cannot read (an older gateway, a gateway that does not answer) leaves the install's net: the gateway still enforces its own cap on every call, so nothing can spend past it.
    const unknown = withCompanyTaskCap(async () => undefined, async () => undefined);
    expect(await hostedTaskMaximumUsd({ companyId: COMPANY, settings, projectTaskCap: unknown })({ companyId: COMPANY, taskId: "t2", project: "web" })).toBe(50);
    expect(await hostedTaskMaximumUsd({ companyId: COMPANY, settings })({ companyId: COMPANY, taskId: "t2", project: "web" })).toBe(50);
  });
});
