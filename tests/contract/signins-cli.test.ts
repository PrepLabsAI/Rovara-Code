// #1648: `rovara signins` and `rovara signins link <slack|github>` against a scripted broker, with the test as the browser coming back to the CLI's loopback callback.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4413";
const ISSUER = `${ORIGIN}/v1/auth`;
const LINK_ID = `lnk_${"i".repeat(43)}`, LINK_CODE = `lnc_${"c".repeat(43)}`;
const PROVIDER = "https://github.com/login/oauth/authorize?client_id=x&state=" + LINK_ID;
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };
type Reply = { status?: number; body: Record<string, unknown> };

async function cli(script: (call: Call) => Reply) {
  const home = await mkdtemp(join(tmpdir(), "rovara-signins-cli-"));
  dirs.push(home);
  await saveDeveloperEnvironment(home, "laptop", entry);
  const tokenStore = new InMemoryTokenStore();
  await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "person-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  const out: string[] = [], err: string[] = [], calls: Call[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const call = { method: init?.method ?? "GET", path: target.pathname, body };
    calls.push(call);
    const reply = script(call);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], { fetchImplementation, tokenStore, environments: { home }, stdout: { write: (text: string) => out.push(text) }, stderr: { write: (text: string) => err.push(text) } });
  return { run, text: () => out.join(""), errors: () => err.join(""), calls };
}

/** The broker for a link: start answers the provider's page; finish answers the method. */
const linking = (finish: Reply = { body: { requestId: "r", method: "github" } }) => ({ path }: Call): Reply =>
  path === "/v1/dev/me/sign-ins/link" ? { body: { requestId: "r", authorizeUrl: PROVIDER, linkId: LINK_ID } }
    : path === "/v1/dev/me/sign-ins/link/finish" ? finish
      : { status: 404, body: { error: { code: "NOT_FOUND", message: "not found" } } };

/** The browser: once the CLI has printed the provider's page, come back to its callback with `query`. */
async function browserBack(h: Awaited<ReturnType<typeof cli>>, query: (start: Record<string, unknown>) => Record<string, string>) {
  await vi.waitFor(() => { expect(h.errors()).toContain(PROVIDER); });
  const start = h.calls.find((call) => call.path === "/v1/dev/me/sign-ins/link")!.body!;
  const back = new URL(String(start["returnTo"]));
  for (const [key, value] of Object.entries(query(start))) back.searchParams.set(key, value);
  return fetch(back);
}

describe("rovara signins", () => {
  it("lists the first way you sign in and each connected one, and says how to connect the rest", async () => {
    const h = await cli(() => ({ body: { requestId: "r", signIns: [{ method: "oidc", primary: true }, { method: "github", primary: false, linkedAt: "2026-11-20T10:00:00.000Z" }] } }));
    expect(await h.run(["signins"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "GET", path: "/v1/dev/me/sign-ins", body: undefined }]);
    expect(h.text()).toBe([
      "You sign in to AgentX environment laptop with:",
      "  your company sign-in (the first way you signed in; it can't be removed)",
      "  GitHub (connected 2026-11-20)",
      "To connect Slack too: rovara signins link slack",
      "",
    ].join("\n"));
  });

  it("--json gives the list", async () => {
    const h = await cli(() => ({ body: { requestId: "r", signIns: [{ method: "slack", primary: true }] } }));
    expect(await h.run(["--json", "signins"]), h.errors()).toBe(0);
    expect(JSON.parse(h.text())).toMatchObject({ ok: true, data: { signIns: [{ method: "slack", primary: true }] } });
  });
});

describe("rovara signins link", () => {
  it("starts with a PKCE challenge and this computer's callback, and finishes with the browser's code and the matching verifier", async () => {
    const h = await cli(linking());
    const running = h.run(["signins", "link", "github", "--no-browser"]);
    const page = await browserBack(h, (start) => ({ state: String(start["state"]), link_id: LINK_ID, link_code: LINK_CODE }));
    expect(page.status).toBe(200);
    expect(await running, h.errors()).toBe(0);
    const start = h.calls[0]!.body!, finish = h.calls[1]!.body!;
    expect(start).toMatchObject({ method: "github" });
    expect(String(start["returnTo"])).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/u);
    expect(finish).toMatchObject({ linkId: LINK_ID, linkCode: LINK_CODE });
    expect(createHash("sha256").update(String(finish["verifier"])).digest("base64url")).toBe(start["challenge"]);
    expect(h.errors()).toContain(`Open this link in a browser on this computer and sign in with GitHub: ${PROVIDER}`);
    expect(h.text()).toBe("Connected GitHub to your account. You can now sign in to AgentX environment laptop with it too.\n");
  });

  it("ignores a callback with another state, then takes this one's", async () => {
    const h = await cli(linking());
    const running = h.run(["signins", "link", "github", "--no-browser"]);
    expect((await browserBack(h, () => ({ state: "someone-else-0000", link_id: LINK_ID, link_code: LINK_CODE }))).status).toBe(400);
    expect((await browserBack(h, (start) => ({ state: String(start["state"]), link_id: LINK_ID, link_code: LINK_CODE }))).status).toBe(200);
    expect(await running, h.errors()).toBe(0);
  });

  it("stops at once when the provider's sign-in was cancelled or refused, and connects nothing", async () => {
    for (const [error, words] of [["cancelled", "the sign-in was cancelled"], ["refused", "that sign-in can't be connected to your account"]] as const) {
      const h = await cli(linking());
      const running = h.run(["signins", "link", "slack", "--no-browser"]);
      await vi.waitFor(() => { expect(h.errors()).toContain(PROVIDER); });
      await browserBack(h, (start) => ({ state: String(start["state"]), link_error: error }));
      expect(await running).not.toBe(0);
      expect(h.errors()).toContain(words);
      expect(h.calls.map((call) => call.path)).toEqual(["/v1/dev/me/sign-ins/link"]);
    }
  });

  it("prints the server's refusal of the start or the finish in its words", async () => {
    const refusedStart = await cli(() => ({ status: 403, body: { error: { code: "FORBIDDEN", message: "That sign-in can't be connected to your account." } } }));
    expect(await refusedStart.run(["signins", "link", "slack", "--no-browser"])).not.toBe(0);
    expect(refusedStart.errors()).toContain("That sign-in can't be connected to your account.");
    const refusedFinish = await cli(linking({ status: 403, body: { error: { code: "FORBIDDEN", message: "That sign-in can't be connected to your account." } } }));
    const running = refusedFinish.run(["signins", "link", "github", "--no-browser"]);
    await browserBack(refusedFinish, (start) => ({ state: String(start["state"]), link_id: LINK_ID, link_code: LINK_CODE }));
    expect(await running).not.toBe(0);
    expect(refusedFinish.errors()).toContain("That sign-in can't be connected to your account.");
  });

  it("refuses a method that cannot be connected before sending anything", async () => {
    const h = await cli(linking());
    expect(await h.run(["signins", "link", "oidc"])).not.toBe(0);
    expect(h.calls).toEqual([]);
  });
});
