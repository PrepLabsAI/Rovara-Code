// The hosted developer router hands the core host's own environment routes to the core (SCAN, SESSION-1), the way it hands start-estimates: a request a person sends must reach the core with its method, path and
// query intact, and where no core is wired the answer is a fixed "not available" refusal, never "route not found". `PUT .../environment/{repo}` stays the router's own, even for a repository named "scan".
import { describe, expect, it, vi } from "vitest";
import { AgentXError } from "@agentx/contracts";
import { routeDeveloperRequest, type DeveloperRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { sharedSignInWorld as world } from "../support/company-shared-signin-world.js";

const P = "/v1/dev/projects/payments";
type Answer = { status: number; body: Record<string, unknown> };

async function callOn(deps: DeveloperRouteDependencies, method: string, path: string, authorization: string, body?: unknown): Promise<Answer> {
  const request = { method, path, headers: { authorization }, requestId: "r", ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  try { return { status: 200, body: await routeDeveloperRequest(deps, request, new URL(path, "https://broker.example.test")) as Record<string, unknown> }; }
  catch (error) {
    if (!(error instanceof AgentXError)) throw error;
    return { status: error.statusCode, body: { error: { code: error.code, message: error.message.slice(error.code.length + 2), reason: (error as { detail?: { reason?: string } }).detail?.reason } } };
  }
}

const ROWS: Array<[string, string, string]> = [
  ["GET", `${P}/environment/scan?repo=api`, "scan"],
  ["POST", `${P}/environment/session`, "start"],
  ["GET", `${P}/environment/session?task=t1`, "read"],
  ["POST", `${P}/environment/session/stop`, "stop"],
  ["POST", `${P}/environment/session/skip`, "skip"],
  ["GET", `${P}/environment/session/journal?task=t1&after=7`, "journal"],
  ["GET", `${P}/environment/builds`, "builds"],
  ["POST", `${P}/environment/builds`, "rebuild now"],
];

async function setUp(core: "wired" | "absent" | "silent") {
  const w = world();
  await w.setup();
  const cli = await w.signIn("owner", { cli: true });
  const route = vi.fn(async (request: { method: string; path: string }) => ({ statusCode: request.method === "POST" && request.path.endsWith("/environment/session") ? 202 : 200, headers: {}, body: JSON.stringify({ reached: request.path }) }));
  const developer = { ...w.routes.developer, ...(core === "wired" ? { coreTasks: { route } } : core === "silent" ? { coreTasks: { route: async () => undefined } } : { coreTasks: undefined }) };
  return { deps: { ...w.routes, developer } as unknown as DeveloperRouteDependencies, authorization: `Bearer ${cli.access!}`, route };
}

describe("the hosted developer router and the core host's environment routes", () => {
  it.each(ROWS)("sends %s %s to the core with its method, path and query intact, and answers the core's value (a started run's 202 too)", async (method, path) => {
    const { deps, authorization, route } = await setUp("wired");
    const body = method === "POST" ? { requestId: "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11" } : undefined;
    expect(await callOn(deps, method, path, authorization, body)).toEqual({ status: 200, body: { reached: path } });
    expect(route).toHaveBeenCalledTimes(1);
    expect(route.mock.calls[0]![0]).toMatchObject({ method, path });
  });

  it.each(ROWS)("answers the fixed not-available words for %s %s when no core is wired or the core has no answer, never 'route not found'", async (method, path) => {
    for (const core of ["absent", "silent"] as const) {
      const { deps, authorization } = await setUp(core);
      const answer = await callOn(deps, method, path, authorization, method === "POST" ? {} : undefined);
      expect(answer.status).toBe(404);
      expect(answer.body).toMatchObject({ error: { code: "NOT_FOUND" } });
      expect((answer.body["error"] as { message: string; reason?: string }).message).toMatch(path.includes("/scan") ? /environment scan is not available/ : path.includes("/builds") ? /Saved machines are not available/ : /Get ready session is not available/);
      expect((answer.body["error"] as { reason?: string }).reason).not.toBe("route_not_served");
    }
  });

  it("leaves the router's own environment routes alone: a repository named scan or session is still a PUT, and a method the core does not serve is not forwarded", async () => {
    const { deps, authorization, route } = await setUp("wired");
    for (const [method, path] of [["PUT", `${P}/environment/scan`], ["PUT", `${P}/environment/session`], ["PUT", `${P}/environment/builds`], ["DELETE", `${P}/environment/scan`], ["POST", `${P}/environment/scan`], ["GET", `${P}/environment/session/stop`], ["POST", `${P}/environment/session/journal`]] as const) {
      await callOn(deps, method, path, authorization, method === "GET" || method === "DELETE" ? undefined : {});
    }
    expect(route).not.toHaveBeenCalled();
    expect((await callOn(deps, "POST", `${P}/environment/session/journal`, authorization, {})).body).toMatchObject({ error: { reason: "route_not_served" } });
  });
});
