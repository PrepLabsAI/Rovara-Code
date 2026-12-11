// FF rung 3 (FABLE-E2E-REVIEW-1211 2.7) in a real Chromium: a signed-in assertion has rung 2's guards. The page here paints late, paints nothing, or never shows the element; the old driver read a "hidden" after a fixed 600 ms (a
// free pass on a slow page) and a positive after 3 s. A missing Chromium FAILS on CI.
import { createServer, type Server } from "node:http";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { E2E_ACCOUNTS_FILE_SEED_PROFILE, SignedInRecipeSchema, type SignedInPageAssertion, type SignedInRecipe } from "@agentx/contracts";
import { createChromiumSignedInDriver } from "../../packages/verifier/src/executor/signed-in-chromium.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";

chromiumMustBeInstalledOnCi();
const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" }, { profileId: "member", roleRef: "member", tenantRef: "tenant-a" }];
const recipe: SignedInRecipe = SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "c", secretEnv: "SESSION_SECRET", sessionCookieName: "sid", roles, network: "internal", egress: "none",
});
const heading = { role: "heading", name: "Orders" } as const;
const exportButton = { role: "button", name: "Export CSV" } as const;

const PAGES: Readonly<Record<string, string>> = {
  // A client-rendered page: nothing at all for 900 ms (longer than the old fixed 600 ms), then the heading and the button together.
  "/slow": `<!doctype html><html><body></body><script>setTimeout(() => { document.body.innerHTML = '<h1>Orders</h1><button>Export CSV</button>'; }, 900);</script></html>`,
  "/blank": `<!doctype html><html><body></body></html>`,
  "/steady": `<!doctype html><html><body><h1>Orders</h1><p>Order 1</p></body></html>`,
  "/": `<!doctype html><html><body><h1>Home</h1><a href="/logout">Sign out</a></body></html>`,
};

let browser: Browser | undefined;
let server: Server | undefined;
let origin = "";
beforeAll(async () => {
  if (skipWithoutChromium) return;
  browser = await chromium.launch();
  server = createServer((request, response) => {
    const body = PAGES[new URL(request.url ?? "/", "http://x").pathname];
    response.writeHead(body === undefined ? 404 : 200, { "content-type": "text/html" });
    response.end(body ?? "<h1>Not found</h1>");
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
});
afterAll(async () => { await browser?.close(); server?.closeAllConnections(); await new Promise<void>((done) => { if (server === undefined) done(); else server.close(() => done()); }); });

async function sessionFor() {
  const driver = createChromiumSignedInDriver({
    browser: browser!, origin, accounts: [{ profileId: "admin", email: "a@example.test", password: "not a real password" }], signingSecret: "s".repeat(32),
    minter: async () => ({ name: "sid", value: "1" }), app: { start: async () => "ready", stop: async () => undefined },
  });
  const signed = await driver.signIn({ side: "base", path: "c", recipe, roleProfileId: "admin" });
  if (signed.status !== "ok") throw new Error(`sign-in did not work: ${signed.status}`);
  return { driver, session: signed.session };
}
const at = (id: string, route: string, kind: SignedInPageAssertion["kind"], by: SignedInPageAssertion["by"]): SignedInPageAssertion => ({ id, route, kind, by });

describe.skipIf(skipWithoutChromium)("a signed-in assertion has rung 2's guards", () => {
  it("a hidden assertion is not a free pass on a slow page: read after the page's positive has had its time, it sees the button and fails", async () => {
    const { driver, session } = await sessionFor();
    const positive = at("pc2.1", "/slow", "visible", heading);
    const negative = at("pc2.2", "/slow", "hidden", exportButton);
    const group = [positive, negative];
    // Asked in the order of the run (the positive first), and in the opposite order, in two fresh sessions.
    expect(await driver.evaluate(session, positive, group)).toBe("pass");
    expect(await driver.evaluate(session, negative, group)).toBe("fail");
    const second = await sessionFor();
    expect(await second.driver.evaluate(second.session, negative, group)).toBe("fail");
    expect(await second.driver.evaluate(second.session, positive, group)).toBe("pass");
    await driver.closeSession(session); await second.driver.closeSession(second.session);
  }, 60_000);

  it("a blank page is couldn't check for a positive and for a hidden alike, never a failed positive or a passed hidden", async () => {
    const { driver, session } = await sessionFor();
    expect(await driver.evaluate(session, at("pc2.1", "/blank", "visible", heading), [at("pc2.1", "/blank", "visible", heading), at("pc2.2", "/blank", "hidden", exportButton)])).toBe("not_run");
    expect(await driver.evaluate(session, at("pc2.2", "/blank", "hidden", exportButton))).toBe("not_run");
    await driver.closeSession(session);
  }, 60_000);

  it("a page that shows something and lacks the element: the positive fails and the hidden passes, and the evaluation is time-capped", async () => {
    const { driver, session } = await sessionFor();
    const started = Date.now();
    expect(await driver.evaluate(session, at("pc1.1", "/steady", "visible", exportButton))).toBe("fail");
    expect(await driver.evaluate(session, at("pc1.2", "/steady", "hidden", exportButton))).toBe("pass");
    // Rung 2's settle is at most 3 s a page (the plus a page load), never an open-ended wait.
    expect(Date.now() - started).toBeLessThan(15_000);
    await driver.closeSession(session);
  }, 60_000);

  it("a page that does not exist fails a positive and passes a hidden for a person who may not see it, as before", async () => {
    const { driver, session } = await sessionFor();
    expect(await driver.evaluate(session, at("pc1.1", "/missing", "visible", exportButton))).toBe("fail");
    expect(await driver.evaluate(session, at("pc1.2", "/missing", "hidden", exportButton))).toBe("pass");
    await driver.closeSession(session);
  }, 60_000);

  it("a session the app does not take for signed in (no sign-out control on /) is not a sign-in", async () => {
    const driver = createChromiumSignedInDriver({
      browser: browser!, origin, accounts: [{ profileId: "admin", email: "a@example.test", password: "not a real password" }], signingSecret: "s".repeat(32),
      minter: async () => ({ name: "sid", value: "1" }), app: { start: async () => "ready", stop: async () => undefined },
    });
    const withMarker = SignedInRecipeSchema.parse({ ...recipe, signedInMarker: { path: "/", by: { text: "Welcome back, Dr. Nobody" } } });
    expect(await driver.signIn({ side: "base", path: "c", recipe: withMarker, roleProfileId: "admin" })).toMatchObject({ status: "failed" });
    const signed = await driver.signIn({ side: "base", path: "c", recipe, roleProfileId: "admin" });
    expect(signed.status).toBe("ok");
    if (signed.status === "ok") await driver.closeSession(signed.session);
  }, 60_000);
});
