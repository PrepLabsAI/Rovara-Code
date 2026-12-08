// #1692, #1693, #1696-#1698: `rovara company model [set]` and `rovara company models [set|clear]` against a scripted broker: what is sent, what is printed and asked,
// and refusals in the server's own words.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelSelectionStateSchema, STAGE_IDS } from "@agentx/contracts";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4413";
const ISSUER = `${ORIGIN}/v1/auth`;
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const SONNET = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
const OPUS = { provider: "anthropic", modelId: "claude-opus-5-5" };
const ENGINE_VIEW = { model: "claude-sonnet-5-5", source: "company", offered: ["claude-sonnet-5-5", "claude-opus-5-5", "zai.glm-5"], preselect: "claude-sonnet-5-5" };
const REVIEWS = new Set(["code_review", "security_review"]);
const STATE = ModelSelectionStateSchema.parse({
  version: 1, revision: 3, reviewDefault: "different-company", runLimit: { enforced: false }, install: SONNET,
  steps: STAGE_IDS.map((stage) => REVIEWS.has(stage)
    ? { stage, setting: { model: OPUS }, effective: { model: OPUS, thinkingLevel: "high", reason: "PROJECT_CHOICE", sameModelAsChecked: false, priceUsdPerMillion: { input: 15, output: 75, source: "catalog" } } }
    : { stage, setting: null, effective: { model: SONNET, thinkingLevel: null, reason: "INSTALL_MODEL", sameModelAsChecked: false } }),
  models: [
    { model: SONNET, company: "anthropic", label: "Claude Sonnet 5.5", priced: true, usable: true },
    { model: OPUS, company: "anthropic", label: "Claude Opus 5.5", priced: true, usable: true },
    { model: { provider: "amazon-bedrock", modelId: "zai.glm-5" }, company: "other", label: "GLM 5", priced: false, usable: false },
  ],
});
const OFFERED = { version: 1, models: [{ model: "claude-sonnet-5-5", price: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } }, { model: "claude-opus-5-5" }, { model: "zai.glm-5" }] };

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };
type Reply = { status?: number; body: Record<string, unknown> };

/** The broker: the engine model and the step models always answer their reads; `script` answers everything else (or overrides those).
 *  Like the deployed broker, every answer carries its request's id (#1708). */
async function cli(script: (call: Call, calls: Call[]) => Reply | undefined = () => undefined, answers: boolean[] = []) {
  const home = await mkdtemp(join(tmpdir(), "rovara-company-models-"));
  dirs.push(home);
  await saveDeveloperEnvironment(home, "laptop", entry);
  const tokenStore = new InMemoryTokenStore();
  await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "member-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  const out: string[] = [], err: string[] = [], calls: Call[] = [], asked: string[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const call = { method: init?.method ?? "GET", path: target.pathname, body };
    calls.push(call);
    const reply: Reply = script(call, calls)
      ?? (call.method === "GET" && call.path === "/v1/dev/company/engine-model" ? { body: ENGINE_VIEW }
        : call.method === "GET" && call.path === "/v1/app/agent-models" ? { body: { state: STATE, offered: OFFERED } }
          : { status: 404, body: { error: { code: "NOT_FOUND", message: `unscripted ${call.method} ${call.path}` } } });
    return new Response(JSON.stringify({ ...reply.body, requestId: `req-${calls.length}` }), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const confirm = async (question: string) => { asked.push(question); return answers.shift() ?? false; };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], { fetchImplementation, tokenStore, environments: { home }, confirm, stdout: { write: (text: string) => out.push(text) }, stderr: { write: (text: string) => err.push(text) } });
  const changes = () => calls.filter((call) => call.method !== "GET");
  return { run, text: () => out.join(""), errors: () => err.join(""), calls, changes, asked };
}

describe("rovara company model", () => {
  it("shows the company's model, where it comes from, and the offered models with the current one marked", async () => {
    const h = await cli();
    expect(await h.run(["company", "model"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "GET", path: "/v1/dev/company/engine-model", body: undefined }]);
    expect(h.text()).toBe([
      "Your company's tasks run on: claude-sonnet-5-5 (chosen by your company)",
      "Models offered to your company now:",
      "  * claude-sonnet-5-5",
      "    claude-opus-5-5",
      "    zai.glm-5",
      "",
    ].join("\n"));
  });

  it("says when the install default is no longer offered, so tasks won't start", async () => {
    const h = await cli((call) => call.method === "GET" && call.path === "/v1/dev/company/engine-model"
      ? { body: { ...ENGINE_VIEW, model: "claude-haiku-5-5", source: "install" } } : undefined);
    expect(await h.run(["company", "model"]), h.errors()).toBe(0);
    expect(h.text()).toContain("claude-haiku-5-5 (the install's default)");
    expect(h.text()).toContain("isn't offered to your company now, so tasks won't start");
  });

  it("says why a model other than the install default is in use when the company's sources can't run the default", async () => {
    const h = await cli((call) => call.method === "GET" && call.path === "/v1/dev/company/engine-model"
      ? { body: { ...ENGINE_VIEW, model: "zai.glm-5", source: "install", defaultNotOffered: "claude-haiku-5-5" } } : undefined);
    expect(await h.run(["company", "model"]), h.errors()).toBe(0);
    expect(h.text()).toContain("zai.glm-5 (the install's default)");
    expect(h.text()).toContain("Rovara is using this model because your AI sources can't run its default, claude-haiku-5-5");
    expect(h.text()).not.toContain("tasks won't start");
  });

  it("--json gives the route's answer", async () => {
    const h = await cli();
    expect(await h.run(["--json", "company", "model"]), h.errors()).toBe(0);
    expect((JSON.parse(h.text()) as { data: unknown }).data).toMatchObject(ENGINE_VIEW);
  });
});

describe("rovara company model set", () => {
  const put = (call: Call) => (call.method === "PUT" ? { body: { ...ENGINE_VIEW, model: (call.body?.model as string | null) ?? "claude-haiku-5-5", source: call.body?.model === null ? "install" : "company" } } : undefined);

  it("shows the change, asks, and sends the offered model", async () => {
    const h = await cli(put, [true]);
    expect(await h.run(["company", "model", "set", "claude-opus-5-5"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("This changes the model your company's tasks run on from claude-sonnet-5-5 (chosen by your company) to claude-opus-5-5.");
    expect(h.asked).toEqual(["Apply this change?"]);
    expect(h.changes()).toEqual([{ method: "PUT", path: "/v1/dev/company/engine-model", body: { model: "claude-opus-5-5" } }]);
    expect(h.text()).toBe("Your company's tasks now run on claude-opus-5-5 (chosen by your company).\n");
  });

  it("--default sends null and goes back to the install's default", async () => {
    const h = await cli(put, [true]);
    expect(await h.run(["company", "model", "set", "--default"]), h.errors()).toBe(0);
    expect(h.changes()).toEqual([{ method: "PUT", path: "/v1/dev/company/engine-model", body: { model: null } }]);
    expect(h.text()).toContain("(the install's default)");
  });

  it("refuses a model that isn't offered, naming the offered ones, and sends nothing", async () => {
    const h = await cli(put, [true]);
    expect(await h.run(["company", "model", "set", "gpt-9"])).not.toBe(0);
    expect(h.errors()).toContain("gpt-9 isn't offered to your company now; choose one of: claude-sonnet-5-5, claude-opus-5-5, zai.glm-5");
    expect(h.changes()).toEqual([]);
    expect(h.asked).toEqual([]);
  });

  it("refuses both a model and --default, before any call", async () => {
    const h = await cli(put, [true]);
    expect(await h.run(["company", "model", "set", "claude-opus-5-5", "--default"])).not.toBe(0);
    expect(h.calls).toEqual([]);
  });

  it("a no at the question changes nothing; the current model is not sent again", async () => {
    const declined = await cli(put, [false]);
    expect(await declined.run(["company", "model", "set", "claude-opus-5-5"]), declined.errors()).toBe(0);
    expect(declined.text()).toBe("Nothing changed.\n");
    expect(declined.changes()).toEqual([]);
    const same = await cli(put, [true]);
    expect(await same.run(["company", "model", "set", "claude-sonnet-5-5"]), same.errors()).toBe(0);
    expect(same.text()).toBe("Your company's tasks already run on claude-sonnet-5-5.\n");
    expect(same.changes()).toEqual([]);
  });

  it("a plain member is told what the server says", async () => {
    const h = await cli((call) => call.method === "PUT" ? { status: 403, body: { error: { code: "FORBIDDEN", message: "Only an owner or an administrator of the company can change its model." } } } : undefined, [true]);
    expect(await h.run(["company", "model", "set", "claude-opus-5-5"])).not.toBe(0);
    expect(h.errors()).toContain("Only an owner or an administrator of the company can change its model.");
  });
});

describe("rovara company models", () => {
  it("says 'Step-up model' (not 'Strongest'), the 'was' line for a model the Use AI from choice turned off, and what the price on each pattern card is of", async () => {
    const price = { small: { typicalMicros: 120_000, upToMicros: 300_000 }, standard: { typicalMicros: 900_000, upToMicros: 2_000_000 }, priced: true, basis: "default" as const, basisWords: "Priced as a Quick task (the whole run)." };
    const card = (pattern: string, name: string) => ({ pattern, name, forWords: "x", steps: Object.fromEntries(STAGE_IDS.map((stage) => [stage, "fast"])), separateSession: [], price });
    const setup = { pattern: null, stepUp: true, proposal: { pattern: "balanced", slots: { strong: OPUS, fast: SONNET }, oneModel: false, stepUp: { provider: "anthropic", modelId: "claude-fable-5-2" }, was: { strong: { provider: "openai", modelId: "gpt-6.2-sol" } } }, patterns: [card("balanced", "Balanced")] };
    const h = await cli((call) => call.method === "GET" && call.path === "/v1/app/agent-models" ? { body: { state: { ...STATE, setup }, offered: OFFERED } } : undefined);
    expect(await h.run(["company", "models"]), h.errors()).toBe(0);
    expect(h.text()).toContain("Step-up model you can choose: ");
    expect(h.text()).not.toContain("Strongest model you can choose");
    expect(h.text()).toMatch(/Strong: was .*sol/iu);
    expect(h.text()).toContain("Priced as a Quick task (the whole run).");
  });

  it("lists each step's model and why, the shared settings, and the models a step can be set to", async () => {
    const h = await cli();
    expect(await h.run(["company", "models"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "GET", path: "/v1/app/agent-models", body: undefined }]);
    const text = h.text();
    expect(text).toContain("(setting revision 3)");
    expect(text).toContain("  plan             claude-sonnet-5-5 (not set, your company's model; no price)");
    expect(text).toContain("  code review      claude-opus-5-5 (set for this step, chosen for this step, thinking high; $15.00 in, $75.00 out per million tokens)");
    expect(text).toContain("Understand and plan share one setting. Code review and security review are each their own.");
    expect(text).toContain("Checking steps nobody set use the strongest model of a different AI company");
    expect(text).toContain("  claude-sonnet-5-5 ($3.00 in, $15.00 out per million tokens)");
    expect(text).toContain("  zai.glm-5 (refused lately)");
  });
});

describe("rovara company models set", () => {
  const post = (call: Call) => (call.method === "POST" ? { body: { ok: true, revision: 4, lessSafe: ["Moves the company build default to a weaker model"] } } : undefined);

  it("reads the revision, shows the change, asks, and sends the step's choice", async () => {
    const h = await cli(post, [true]);
    expect(await h.run(["company", "models", "set", "build", "claude-opus-5-5"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("This sets the build step to claude-opus-5-5; build runs on claude-sonnet-5-5 now.");
    expect(h.changes()).toEqual([{ method: "POST", path: "/v1/app/agent-models", body: { action: "set", stage: "build", choice: { model: OPUS }, expectedRevision: 3 } }]);
    expect(h.text()).toBe("The build step now runs on claude-opus-5-5.\n  Less safe than before: Moves the company build default to a weaker model\n");
  });

  it("sends thinking and the backup model, and a security review pin changes only the security review", async () => {
    const h = await cli(post, [true]);
    expect(await h.run(["company", "models", "set", "security-review", "claude-sonnet-5-5", "--thinking", "High", "--fallback", "zai.glm-5"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("This sets the security review step to claude-sonnet-5-5 (thinking high, backup zai.glm-5)");
    expect(h.errors()).not.toContain("share one setting");
    expect(h.changes()[0]!.body).toEqual({
      action: "set", stage: "security_review", expectedRevision: 3,
      choice: { model: SONNET, thinkingLevel: "high", fallbackModel: { provider: "amazon-bedrock", modelId: "zai.glm-5" } },
    });
    expect(h.text()).toMatch(/^The security review step now runs on claude-sonnet-5-5\./u);
  });

  it("refuses an unknown step or thinking level before any call, and a model that isn't offered before any change", async () => {
    const step = await cli(post, [true]);
    expect(await step.run(["company", "models", "set", "deploy", "claude-opus-5-5"])).not.toBe(0);
    expect(step.errors()).toContain("the step is one of understand, plan, plan_check, build, code_review, security_review, pull_request");
    expect(step.calls).toEqual([]);
    const thinking = await cli(post, [true]);
    expect(await thinking.run(["company", "models", "set", "build", "claude-opus-5-5", "--thinking", "max"])).not.toBe(0);
    expect(thinking.calls).toEqual([]);
    const model = await cli(post, [true]);
    expect(await model.run(["company", "models", "set", "build", "gpt-9"])).not.toBe(0);
    expect(model.errors()).toContain("the model gpt-9 isn't offered to your company now");
    expect(model.changes()).toEqual([]);
  });

  it("a change made meanwhile is refused in the server's words, once", async () => {
    const h = await cli((call) => call.method === "POST" ? { status: 409, body: { error: { code: "CHANGE_STALE", message: "The model setting changed since this page was drawn. Reload it and try again." } } } : undefined, [true]);
    expect(await h.run(["company", "models", "set", "build", "claude-opus-5-5"])).toBe(1);
    expect(h.errors()).toContain("The model setting changed since this page was drawn.");
    expect(h.changes()).toHaveLength(1);
  });
});

describe("rovara company models clear", () => {
  it("sends nothing when the step has no model of its own", async () => {
    const h = await cli(undefined, [true]);
    expect(await h.run(["company", "models", "clear", "build"]), h.errors()).toBe(0);
    expect(h.text()).toBe("Nothing is set for the build step; it follows your company's model already.\n");
    expect(h.changes()).toEqual([]);
    expect(h.asked).toEqual([]);
  });

  it("clears a step's setting and shows the model it runs on afterwards", async () => {
    const cleared = ModelSelectionStateSchema.parse({ ...STATE, revision: 4, steps: STATE.steps.map((step) => ({ ...step, setting: null, effective: { ...step.effective!, model: SONNET, reason: "INSTALL_MODEL" } })) });
    const h = await cli((call, calls) => {
      if (call.method === "POST") return { body: { ok: true, revision: 4, lessSafe: [] } };
      if (call.method === "GET" && call.path === "/v1/app/agent-models" && calls.some((earlier) => earlier.method === "POST")) return { body: { state: cleared, offered: OFFERED } };
      return undefined;
    }, [true]);
    expect(await h.run(["company", "models", "clear", "code_review"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("This clears the model set for the code review step (code review runs on claude-opus-5-5 now), so it follows your company's model again.");
    expect(h.changes()).toEqual([{ method: "POST", path: "/v1/app/agent-models", body: { action: "clear", stage: "code_review", expectedRevision: 3 } }]);
    expect(h.text()).toBe("Cleared the code review step; code review now runs on claude-sonnet-5-5.\n");
  });
});
