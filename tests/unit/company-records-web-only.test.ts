// A row of the Code API table marked `webAppOnly` is for the Rovara web app's own sign-in client and nobody else. It is enforced ONCE, where a caller is authenticated for a row, so a later handler cannot forget it:
// the CLI's token, a scoped client and a full-access client that is not the web app are refused on every such row; the web app's client reaches it; reads (rows without the mark) are not affected.
import { describe, expect, it } from "vitest";
import { signInClientKey } from "@agentx/contracts";
import { ROUTES } from "@preplabsai/rovara-code-api";
import { authenticateCaller } from "../../packages/broker/src/aws/developer-routes.js";
import { companyRouteHarness, PERSON, TIME } from "../support/company-route-harness.js";

const NOW = Date.parse(TIME);
function world() {
  const h = companyRouteHarness();
  const client = (kind: "web" | "full" | "scoped" | "cli") => {
    if (kind === "cli") { delete h.claims["azp"]; return `Bearer e30.${Buffer.from(JSON.stringify({})).toString("base64url")}.sig`; }
    const id = `client-${kind}`;
    h.claims["azp"] = id; h.claims["scope"] = "tasks:read";
    h.db.set({ pk: "SESSION#session", sk: "META", developerId: PERSON, amr: "slack", clientId: id, startedAt: TIME, endsAt: NOW / 1000 + 3600 });
    h.db.set({ ...signInClientKey(id), entityType: "SIGN_IN_CLIENT", clientId: id, installLevel: true, name: "Cloud", audience: "cloud-app", redirectUris: [], loopback: false, secretHash: "a".repeat(64), createdAt: "2026-01-01T00:00:00.000Z", updatedAt: TIME, updatedBy: "operator", ...(kind === "scoped" ? { scopes: ["tasks:read"] } : { fullAccess: true }), ...(kind === "web" ? { webApp: true } : {}) });
    return `Bearer e30.${Buffer.from(JSON.stringify({ azp: id })).toString("base64url")}.sig`;
  };
  return { h, client };
}
const marked = ROUTES.filter((route) => route.webAppOnly === true);
const reads = ROUTES.filter((route) => route.path.startsWith("/v1/app/org/") && route.method === "GET" && route.id?.startsWith("company."));

describe("webAppOnly rows", () => {
  it("there are rows marked, and they are the company-records writes", () => {
    expect(marked.map((route) => route.id).sort()).toEqual(["company.ai_source.save", "company.learning_switch.save", "company.limits.save", "company.rules.save", "project.rules.save"]);
  });

  it.each(marked.map((route) => [route.id ?? route.path, route] as const))("%s: refused for the CLI token, a scoped client and a full-access client that is not the web app; reached by the web app's client", async (_id, route) => {
    const w = world();
    for (const kind of ["cli", "scoped", "full"] as const) {
      await expect(authenticateCaller(w.h.deps, w.client(kind), route), kind).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    const caller = await authenticateCaller(w.h.deps, w.client("web"), route);
    expect(caller.webApp).toBe(true);
  });

  it.each(reads.map((route) => [route.id ?? route.path, route] as const))("%s: a read, so a full-access client that is not the web app still reaches it", async (_id, route) => {
    const w = world();
    const caller = await authenticateCaller(w.h.deps, w.client("full"), route);
    expect(caller.webApp).toBeUndefined();
  });
});
