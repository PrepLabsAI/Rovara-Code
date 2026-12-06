// The old browser pages answer a 302 to the web app once the broker knows its origin (WEB_APP_ORIGIN): the Slack link page (`/review/link/<code>`) goes to the person's Account page, the People confirmation page
// goes to the app's own. Nothing else about the request is read; the code and the ids are carried in the address only.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { companyRouteHarness } from "../support/company-route-harness.js";
import { routeDeveloperRequest } from "../../packages/broker/src/aws/developer-routes.js";
import { webAppOriginOf } from "../../packages/broker/src/aws/slack-company-wiring.js";

const ORIGIN = "https://app.rovara.test";
const CODE = "A".repeat(16) + "b".repeat(16);

async function get(h: ReturnType<typeof companyRouteHarness>, path: string) {
  return await routeDeveloperRequest(h.deps, { method: "GET", path, headers: {}, requestId: "r" }, new URL(path, "https://api.example.test")) as { statusCode: number; headers: Record<string, string>; body: string };
}

describe("the old pages move to the app", () => {
  it("the Slack link page redirects to the Account page's own link route, with the code in the address and no referrer", async () => {
    const h = companyRouteHarness();
    h.deps.developer.webAppOrigin = ORIGIN;
    const answer = await get(h, `/review/link/${CODE}`);
    expect(answer.statusCode).toBe(302);
    expect(answer.headers["location"]).toBe(`${ORIGIN}/app/account/slack/link/${CODE}`);
    expect(answer.headers["referrer-policy"]).toBe("no-referrer");
    expect(answer.body).toBe("");
  });

  it("the People confirmation page redirects to the app's page with `<task>.<request>`", async () => {
    const h = companyRouteHarness();
    h.deps.developer.webAppOrigin = ORIGIN;
    const task = randomUUID(), request = randomUUID();
    const answer = await get(h, `/review/${task}/task/people/confirm/${request.toUpperCase()}`);
    expect(answer.statusCode).toBe(302);
    expect(answer.headers["location"]).toBe(`${ORIGIN}/app/people/confirm/${task}.${request}`);
  });

  it("without the origin the old pages serve themselves as before (a person with no session is sent to sign in, never to the app)", async () => {
    const h = companyRouteHarness();
    const people = await get(h, `/review/${randomUUID()}/task/people/confirm/${randomUUID()}`);
    expect(people.statusCode).toBe(302);
    expect(people.headers["location"]).not.toContain(ORIGIN);
    expect(people.headers["location"]).not.toContain("/app/");
    const link = await get(h, `/review/link/${CODE}`).catch((error: unknown) => error);
    expect(JSON.stringify((link as { headers?: unknown }).headers ?? {})).not.toContain(ORIGIN);
  });

  it("never an open redirect: the target is the configured origin and a code of 32 URL-safe characters, whatever Host, forwarded or Origin headers say, and any other address is not redirected at all", async () => {
    const h = companyRouteHarness();
    h.deps.developer.webAppOrigin = ORIGIN;
    const hostile = { host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "http", origin: "https://evil.example", referer: "https://evil.example/", location: "https://evil.example" };
    for (const [path, expected] of [[`/review/link/${CODE}`, `${ORIGIN}/app/account/slack/link/${CODE}`], [`/review/link/${CODE}/confirm`, `${ORIGIN}/app/account/slack/link/${CODE}`]] as const) {
      const answer = await routeDeveloperRequest(h.deps, { method: "GET", path, headers: hostile, requestId: "r" }, new URL(path, "https://evil.example")) as { statusCode: number; headers: Record<string, string> };
      expect({ path, status: answer.statusCode, location: answer.headers["location"] }).toEqual({ path, status: 302, location: expected });
    }
    // a "code" that could carry a path, a scheme or a second address is not a code: no redirect to anywhere
    for (const bad of ["..%2F..%2Fevil", "https:%2F%2Fevil.example", `${CODE}/../../x`, `${CODE.slice(0, 31)}.`, `${CODE}x`, "@evil.example", "//evil.example"]) {
      const path = `/review/link/${bad}`;
      const answer = await routeDeveloperRequest(h.deps, { method: "GET", path, headers: hostile, requestId: "r" }, new URL(path, "https://api.example.test")).catch((error: unknown) => error) as { statusCode?: number; headers?: Record<string, string> };
      expect(JSON.stringify(answer.headers ?? {}), bad).not.toContain("evil");
      expect(answer.headers?.["location"], bad).toBeUndefined();
    }
  });

  it("the origin is fixed configuration read once, and only a plain https origin counts: no path, query, fragment, credentials, other scheme or garbage", () => {
    expect(webAppOriginOf("https://app.rovara.test")).toBe(ORIGIN);
    expect(webAppOriginOf("https://app.rovara.test/")).toBe(ORIGIN);
    for (const bad of [undefined, "", "app.rovara.test", "http://app.rovara.test", "javascript:alert(1)", "//evil.example", "https://app.rovara.test/x", "https://app.rovara.test?next=1", "https://app.rovara.test#x", "https://user:pw@app.rovara.test", "https://a.test, https://evil.example"]) {
      expect(webAppOriginOf(bad), String(bad)).toBeUndefined();
    }
  });
});
