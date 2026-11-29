// #1694, #1695: `rovara company learning-model` and `rovara company learning-model set` against a scripted broker:
// what is sent, local Claude-only validation, what is printed and asked, non-TTY/--yes handling, and refusals in the server's own words.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4414";
const ISSUER = `${ORIGIN}/v1/auth`;
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const LEARNING_PATH = "/v1/dev/company/learning-model";
const VIEW = {
  model: "claude-sonnet-5-5",
  source: "company",
  offered: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
  preselect: "claude-sonnet-5-5",
};

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };
type Reply = { status?: number; body: Record<string, unknown> };

interface CliOptions {
  answers?: boolean[];
  useConfirm?: boolean;
  stdin?: Readable & { isTTY?: boolean };
}

/** The broker: GET /v1/dev/company/learning-model always answers VIEW unless `script` overrides it.
 *  Like the deployed broker, every answer carries its request's id (#1708). */
async function cli(script: (call: Call, calls: Call[]) => Reply | undefined = () => undefined, options: CliOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), "rovara-company-learning-model-"));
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
      ?? (call.method === "GET" && call.path === LEARNING_PATH
        ? { body: VIEW }
        : { status: 404, body: { error: { code: "NOT_FOUND", message: `unscripted ${call.method} ${call.path}` } } });
    return new Response(JSON.stringify({ ...reply.body, requestId: `req-${calls.length}` }), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const confirm = options.useConfirm === false
    ? undefined
    : async (question: string) => { asked.push(question); return answers.shift() ?? false; };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], {
    fetchImplementation,
    tokenStore,
    environments: { home },
    ...(confirm === undefined ? {} : { confirm }),
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    stdout: { write: (text: string) => out.push(text) },
    stderr: { write: (text: string) => err.push(text) },
  });
  const changes = () => calls.filter((call) => call.method !== "GET");
  return { run, text: () => out.join(""), errors: () => err.join(""), calls, changes, asked };
}

describe("rovara company learning-model", () => {
  it("shows the company's learning model, company source, and offered Claude models with the current one marked", async () => {
    const h = await cli();
    expect(await h.run(["company", "learning-model"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "GET", path: LEARNING_PATH, body: undefined }]);
    expect(h.text()).toBe([
      "Your company's lessons learn with: claude-sonnet-5-5 (chosen by your company)",
      "Claude models offered to your company now:",
      "    claude-haiku-5-5",
      "  * claude-sonnet-5-5",
      "    claude-opus-5-5",
      "",
    ].join("\n"));
  });

  it("shows install source and warns when the current model is not offered", async () => {
    const h = await cli((call) => call.method === "GET" && call.path === LEARNING_PATH
      ? { body: { model: "claude-haiku-4-5", source: "install", offered: ["claude-sonnet-5-5"], preselect: "claude-sonnet-5-5" } }
      : undefined);
    expect(await h.run(["company", "learning-model"]), h.errors()).toBe(0);
    expect(h.text()).toContain("Your company's lessons learn with: claude-haiku-4-5 (the install's default)");
    expect(h.text()).toContain("This model isn't offered to your company now, so lessons can't learn until another is chosen: rovara company learning-model set <claude-model-id>");
    expect(h.text()).toContain("    claude-sonnet-5-5");
  });

  it("says no Claude model is available so lessons can't learn when the offered list is empty", async () => {
    const h = await cli((call) => call.method === "GET" && call.path === LEARNING_PATH
      ? { body: { model: "claude-haiku-5-5", source: "install", offered: [], preselect: null } }
      : undefined);
    expect(await h.run(["company", "learning-model"]), h.errors()).toBe(0);
    expect(h.text()).toBe([
      "Your company's lessons learn with: claude-haiku-5-5 (the install's default)",
      "  No Claude model is available to your company now, so lessons can't learn until one is.",
      "",
    ].join("\n"));
  });

  it("--json prints the route's answer as is", async () => {
    const h = await cli();
    expect(await h.run(["--json", "company", "learning-model"]), h.errors()).toBe(0);
    expect((JSON.parse(h.text()) as { ok: boolean; data: unknown })).toMatchObject({ ok: true, data: VIEW });
  });

  it("prints a server refusal in its own words and exits non-zero", async () => {
    const h = await cli((call) => call.method === "GET" && call.path === LEARNING_PATH
      ? { status: 503, body: { error: { code: "RUNTIME_UNAVAILABLE", message: "The AI models this company can use could not be read just now; nothing was changed. Try again in a moment." } } }
      : undefined);
    expect(await h.run(["company", "learning-model"])).not.toBe(0);
    expect(h.errors()).toContain("The AI models this company can use could not be read just now; nothing was changed. Try again in a moment.");
  });
});

describe("rovara company learning-model set", () => {
  const put = (call: Call): Reply | undefined => {
    if (call.method !== "PUT" || call.path !== LEARNING_PATH) return undefined;
    const model = call.body?.model as string | null;
    const nextModel = model ?? "claude-haiku-5-5";
    return {
      body: {
        ...VIEW,
        model: nextModel,
        source: model === null ? "install" : "company",
        preselect: nextModel,
      },
    };
  };

  it("reads the current setting, prints before -> after, asks, and sends the offered Claude model", async () => {
    const h = await cli(put, { answers: [true] });
    expect(await h.run(["company", "learning-model", "set", "claude-opus-5-5"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("This changes the model your company's lessons learn with from claude-sonnet-5-5 (chosen by your company) to claude-opus-5-5.");
    expect(h.asked).toEqual(["Apply this change?"]);
    expect(h.calls).toEqual([
      { method: "GET", path: LEARNING_PATH, body: undefined },
      { method: "PUT", path: LEARNING_PATH, body: { model: "claude-opus-5-5" } },
    ]);
    expect(h.text()).toBe("Your company's lessons now learn with claude-opus-5-5 (chosen by your company).\n");
  });

  it("--json prints the route's answer after the change", async () => {
    const h = await cli(put, { answers: [true] });
    expect(await h.run(["--json", "company", "learning-model", "set", "claude-opus-5-5", "--yes"]), h.errors()).toBe(0);
    expect(h.asked).toEqual([]);
    expect(JSON.parse(h.text()) as { ok: boolean; data: unknown }).toMatchObject({
      ok: true,
      data: {
        applied: true,
        model: "claude-opus-5-5",
        source: "company",
        offered: VIEW.offered,
        preselect: "claude-opus-5-5",
      },
    });
  });

  it("--default sends { model: null } and returns to the install's default", async () => {
    const h = await cli(put, { answers: [true] });
    expect(await h.run(["company", "learning-model", "set", "--default"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("from claude-sonnet-5-5 (chosen by your company) to the install's default learning model.");
    expect(h.changes()).toEqual([{ method: "PUT", path: LEARNING_PATH, body: { model: null } }]);
    expect(h.text()).toBe("Your company's lessons now learn with claude-haiku-5-5 (the install's default).\n");
  });

  it("--default sends nothing when already using the install's default", async () => {
    const h = await cli((call) => call.method === "GET"
      ? { body: { ...VIEW, model: "claude-haiku-5-5", source: "install" } }
      : put(call), { answers: [true] });
    expect(await h.run(["company", "learning-model", "set", "--default"]), h.errors()).toBe(0);
    expect(h.changes()).toEqual([]);
    expect(h.asked).toEqual([]);
    expect(h.text()).toBe("Your company's lessons already use the install's default learning model (claude-haiku-5-5).\n");
  });

  it("refuses a Claude model that isn't in the offered list and sends no PUT", async () => {
    const h = await cli(put, { answers: [true] });
    expect(await h.run(["company", "learning-model", "set", "claude-haiku-4-5"])).not.toBe(0);
    expect(h.errors()).toContain("claude-haiku-4-5 isn't offered to your company now; choose one of: claude-haiku-5-5, claude-sonnet-5-5, claude-opus-5-5");
    expect(h.calls).toEqual([{ method: "GET", path: LEARNING_PATH, body: undefined }]);
    expect(h.changes()).toEqual([]);
    expect(h.asked).toEqual([]);
  });

  it("refuses a Claude model when the offered list is empty and sends no PUT", async () => {
    const h = await cli((call) => call.method === "GET"
      ? { body: { model: "claude-haiku-5-5", source: "install", offered: [], preselect: null } }
      : put(call), { answers: [true] });
    expect(await h.run(["company", "learning-model", "set", "claude-sonnet-5-5"])).not.toBe(0);
    expect(h.errors()).toContain("claude-sonnet-5-5 isn't offered to your company now; no Claude model is available to your company now");
    expect(h.changes()).toEqual([]);
    expect(h.asked).toEqual([]);
  });

  it("refuses non-Claude models and Bedrock us.anthropic. ids locally before any HTTP call", async () => {
    for (const invalid of ["zai.glm-5", "gpt-5", "us.anthropic.claude-sonnet-4-6", "us.anthropic.claude-haiku-4-5-20251001-v1:0"]) {
      const h = await cli(put, { answers: [true] });
      expect(await h.run(["company", "learning-model", "set", invalid]), invalid).not.toBe(0);
      expect(h.calls, invalid).toEqual([]);
      expect(h.asked, invalid).toEqual([]);
      expect(h.errors(), invalid).toContain("is not a Claude model id");
    }
  });

  it("refuses both a model and --default, or neither, before any HTTP call", async () => {
    const both = await cli(put, { answers: [true] });
    expect(await both.run(["company", "learning-model", "set", "claude-opus-5-5", "--default"])).not.toBe(0);
    expect(both.calls).toEqual([]);
    const neither = await cli(put, { answers: [true] });
    expect(await neither.run(["company", "learning-model", "set"])).not.toBe(0);
    expect(neither.calls).toEqual([]);
  });

  it("declining the prompt changes nothing; setting the current company model sends no PUT", async () => {
    const declined = await cli(put, { answers: [false] });
    expect(await declined.run(["company", "learning-model", "set", "claude-opus-5-5"]), declined.errors()).toBe(0);
    expect(declined.text()).toBe("Nothing changed.\n");
    expect(declined.changes()).toEqual([]);

    const same = await cli(put, { answers: [true] });
    expect(await same.run(["company", "learning-model", "set", "claude-sonnet-5-5"]), same.errors()).toBe(0);
    expect(same.text()).toBe("Your company's lessons already learn with claude-sonnet-5-5.\n");
    expect(same.changes()).toEqual([]);
    expect(same.asked).toEqual([]);
  });

  it("--yes applies without asking; non-TTY without --yes refuses and changes nothing", async () => {
    const pipe = new PassThrough();
    const nonTty = await cli(put, { useConfirm: false, stdin: pipe });
    expect(await nonTty.run(["company", "learning-model", "set", "claude-opus-5-5"])).toBe(7);
    expect(nonTty.errors()).toContain("[CONFIRMATION_UNAVAILABLE]");
    expect(nonTty.errors()).toContain("pass --yes");
    expect(nonTty.calls).toEqual([]);

    const withYes = await cli(put, { useConfirm: false, stdin: new PassThrough() });
    expect(await withYes.run(["company", "learning-model", "set", "claude-opus-5-5", "--yes"]), withYes.errors()).toBe(0);
    expect(withYes.changes()).toEqual([{ method: "PUT", path: LEARNING_PATH, body: { model: "claude-opus-5-5" } }]);
    expect(withYes.text()).toBe("Your company's lessons now learn with claude-opus-5-5 (chosen by your company).\n");
  });

  it("a plain member is refused in the server's own words and exits non-zero", async () => {
    const h = await cli(
      (call) => call.method === "PUT"
        ? { status: 403, body: { error: { code: "FORBIDDEN", message: "Only a company owner or admin can change the model lessons learn with." } } }
        : undefined,
      { answers: [true] },
    );
    expect(await h.run(["company", "learning-model", "set", "claude-opus-5-5"])).not.toBe(0);
    expect(h.errors()).toContain("Only a company owner or admin can change the model lessons learn with.");
  });
});
