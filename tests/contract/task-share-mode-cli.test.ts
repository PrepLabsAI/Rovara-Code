// #1673: `rovara admin task share-mode` switches a shared task's mode as the person signed in with `rovara login`, through POST /v1/dev/tasks/{taskId}/share-mode, never the
// install admin's sign-in or its /v1/admin route. Against a scripted broker.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4414";
const ISSUER = `${ORIGIN}/v1/auth`;
const TASK = "44444444-4444-4444-8444-444444444444";
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

type Call = { method: string; path: string; authorization: string | undefined; body: Record<string, unknown> | undefined };
type Reply = { status?: number; body: Record<string, unknown> };

async function cli(script: (call: Call) => Reply) {
  const home = await mkdtemp(join(tmpdir(), "rovara-share-mode-"));
  dirs.push(home);
  await saveDeveloperEnvironment(home, "laptop", entry);
  const tokenStore = new InMemoryTokenStore();
  await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "person-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  const out: string[] = [], err: string[] = [], calls: Call[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const call: Call = {
      method: init?.method ?? "GET", path: target.pathname, authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
      body: typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined,
    };
    calls.push(call);
    const reply = script(call);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], { fetchImplementation, tokenStore, environments: { home }, stdout: { write: (text: string) => out.push(text) }, stderr: { write: (text: string) => err.push(text) } });
  return { run, text: () => out.join(""), errors: () => err.join(""), calls };
}

const shared = (mode: string, extra: Record<string, unknown> = {}) => ({ body: { task: { taskId: TASK, share: { mode, channelId: "C0123456789", sharedReason: "requested", ...extra } } } });

describe("rovara admin task share-mode", () => {
  it("sends the signed-in person's session to the developer route, and says what the task is now", async () => {
    const h = await cli(() => shared("view"));
    expect(await h.run(["admin", "task", "share-mode", "--task", TASK, "--mode", "view"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "POST", path: `/v1/dev/tasks/${TASK}/share-mode`, authorization: "Bearer person-token", body: { requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown, shareMode: "view" } }]);
    expect(h.text()).toBe(`Task ${TASK} is view only.\n`);
  });

  it("says when the project keeps it view only, and gives the answer with --json", async () => {
    const h = await cli(() => shared("view", { modeReason: "continue_not_allowed" }));
    expect(await h.run(["admin", "task", "share-mode", "--task", TASK, "--mode", "continue"]), h.errors()).toBe(0);
    expect(h.text()).toBe(`Task ${TASK} stays view only: its project does not allow continue.\n`);
    const json = await cli(() => shared("continue"));
    expect(await json.run(["--json", "admin", "task", "share-mode", "--task", TASK, "--mode", "continue"]), json.errors()).toBe(0);
    expect((JSON.parse(json.text()) as { data: Record<string, unknown> }).data).toMatchObject({ env: "laptop", url: ORIGIN, task: { taskId: TASK, share: { mode: "continue" } } });
  });

  it("prints the server's refusal in its own words", async () => {
    const h = await cli(() => ({ status: 404, body: { error: { code: "TASK_NOT_FOUND", message: `no task ${TASK} of yours` } } }));
    expect(await h.run(["admin", "task", "share-mode", "--task", TASK, "--mode", "view"])).not.toBe(0);
    expect(h.errors()).toContain(`no task ${TASK} of yours`);
  });

  it("without a rovara login sign-in, says to sign in and sends nothing", async () => {
    const home = await mkdtemp(join(tmpdir(), "rovara-share-mode-"));
    dirs.push(home);
    const err: string[] = [];
    const calls: string[] = [];
    const fetchImplementation: typeof fetch = async (input) => { calls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url); return new Response("{}"); };
    expect(await executeCli(["admin", "task", "share-mode", "--task", TASK, "--mode", "view"],
      { fetchImplementation, tokenStore: new InMemoryTokenStore(), environments: { home }, stdout: { write: () => true }, stderr: { write: (text: string) => err.push(text) } })).not.toBe(0);
    expect(err.join("")).toContain("login");
    expect(calls).toEqual([]);
  });
});
