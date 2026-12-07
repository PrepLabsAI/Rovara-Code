import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { CatalogLive } from "../../packages/model-gateway/src/model-catalog-view.js";
import { answerOfferedModels, offeredModelsFor, OFFERED_FACTS_HEADER, OFFERED_FACTS_HEADER_VALUE, type OfferedModelsHandlerOptions } from "../../packages/model-gateway/src/offered-models.js";
import type { CatalogModel, CatalogSnapshot, CatalogSource, OperatorRetirement } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import type { CatalogOverlay, OperatorRetirements } from "../../packages/model-gateway/src/model-catalog-store.js";
import { OfferedAgentModelsSchema } from "../../packages/contracts/src/agent-model-choice.js";
beforeAll(denyNetwork);

const T = Date.UTC(2026, 11, 6, 12);
const DAY = 86_400_000;
const price = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: "litellm" as const, fetchedAt: T, pricedAt: T };
const verified = (name: string, over: Partial<CatalogModel> = {}): CatalogModel => ({ name, id: name, version: name, origin: "discovered", discoveredAt: T, seenAt: T, price, probe: { version: name, at: T, passed: true, by: "auto", inputTokens: 1, outputTokens: 1, costMicros: 1, reasoning: "none" }, ...over });
const snap = (source: CatalogSource, models: CatalogModel[]): CatalogSnapshot => ({ version: 1, source, savedAt: T, models });
const entry = (on: string, replacement?: string): OperatorRetirement => ({ on: Date.parse(`${on}T00:00:00Z`), ...(replacement === undefined ? {} : { replacement }), page: "https://developers.openai.com/api/docs/deprecations", actor: "arn:aws:sts::111111111111:assumed-role/Op/me", at: T });
async function live(snaps: Partial<Record<CatalogSource, CatalogSnapshot>>, now: () => number, retirements: OperatorRetirements = {}) {
  const view = new CatalogLive({
    catalog: Object.fromEntries((["rovara", "openai", "anthropic", "openrouter"] as const).map((s) => [s, { load: async () => snaps[s] }])) as never,
    overlay: { overlay: async (): Promise<CatalogOverlay> => ({ version: 0, entries: {} }) },
    retirements: { all: async () => retirements },
  }, now);
  await view.reload();
  return view;
}
const SEED = new Map([["claude-opus-5-5", "us.anthropic.claude-opus-5-5"]]);

describe("a retiring model is offered while it is served, never as a new default, and gone from its day", () => {
  it("the first model of Rovara's list (the default) is never a retiring one, whatever the order the list came in", async () => {
    const view = await live({ rovara: snap("rovara", [verified("a.old-v1:0", { endOfLifeAt: T + 10 * DAY }), verified("b.fresh-v1:0")]) }, () => T);
    const models = [...view.rovaraModels(SEED).keys()];
    expect(models[0]).toBe("claude-opus-5-5");
    expect(models.indexOf("a.old-v1:0")).toBeGreaterThan(models.indexOf("b.fresh-v1:0"));
    // With no seed ahead of it, the first is still the one that is not retiring.
    const bare = [...(await live({ rovara: snap("rovara", [verified("a.old-v1:0", { endOfLifeAt: T + 10 * DAY }), verified("b.fresh-v1:0")]) }, () => T)).rovaraModels(new Map()).keys()];
    expect(bare[0]).toBe("b.fresh-v1:0");
  });
  it("an own-key list puts every retiring model after all the others, so the source's default is never a retiring one", async () => {
    const view = await live({ openai: snap("openai", [verified("gpt-5", { endOfLifeAt: T + 5 * DAY }), verified("gpt-6.2-sol"), verified("gpt-6.1-terra")]) }, () => T);
    expect(view.keyModelNames("openai", ["gpt-6.2-sol", "gpt-6.1-terra"])).toEqual(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-5"]);
    expect(view.keyModelNames("openai", [])[0]).not.toBe("gpt-5");
    const dated = await live({ openai: snap("openai", [verified("gpt-5"), verified("gpt-6.2-sol")]) }, () => T, { "openai/gpt-5": entry("2026-12-11", "gpt-6.2-sol") });
    expect(dated.keyModelNames("openai", [])).toEqual(["gpt-6.2-sol", "gpt-5"]);
  });
  it("from its day on the model is no longer offered or served on that source; a day earlier it still is", async () => {
    const snaps = { openai: snap("openai", [verified("gpt-5", { endOfLifeAt: Date.UTC(2026, 11, 11) }), verified("gpt-6.2-sol")]) };
    const before = await live(snaps, () => Date.UTC(2026, 11, 10, 23, 59, 59));
    expect(before.keyModelServed("openai", [], "gpt-5")).toBe(true);
    expect(before.keyModelNames("openai", [])).toContain("gpt-5");
    const after = await live(snaps, () => Date.UTC(2026, 11, 11));
    expect(after.keyModelServed("openai", [], "gpt-5")).toBe(false);
    expect(after.keyModelNames("openai", [])).not.toContain("gpt-5");
    expect(after.retiredAt("openai", "gpt-5", Date.UTC(2026, 11, 11))).toEqual({ on: "2026-12-11" });
    expect(before.retiredAt("openai", "gpt-5", Date.UTC(2026, 11, 10))).toBeUndefined();
  });
  it("a seed that has been shut down is no longer offered even though the code still names it", async () => {
    const snaps = { openai: snap("openai", [verified("gpt-6.2-sol", { origin: "seed", endOfLifeAt: Date.UTC(2026, 11, 11) }), verified("gpt-6.1-terra", { origin: "seed" })]) };
    const after = await live(snaps, () => Date.UTC(2026, 11, 12));
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: after })).toEqual({ ok: true, models: ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna"] });
  });
  it("an operator's dated entry reaches the serving view at its next refresh (not at the next daily run), the provider's own date wins over it, and clearing it takes it off", async () => {
    const snaps = { openai: snap("openai", [verified("gpt-5"), verified("gpt-6.2-sol")]) };
    expect((await live(snaps, () => T)).retirement("openai", "gpt-5")).toBeUndefined();
    const entries: Record<string, OperatorRetirement> = { "openai/gpt-5": entry("2026-12-11", "gpt-6.2-sol") };
    const withEntry = await live(snaps, () => T, entries);
    expect(withEntry.retirement("openai", "gpt-5")).toEqual({ on: "2026-12-11", replacement: "gpt-6.2-sol" });
    const providerWins = await live({ openai: snap("openai", [verified("gpt-5", { endOfLifeAt: Date.UTC(2026, 11, 20) })]) }, () => T, entries);
    expect(providerWins.retirement("openai", "gpt-5")?.on).toBe("2026-12-20");
  });
  it("a model shut down lately is reported newest first and bounded; an old one is not", async () => {
    const view = await live({ openai: snap("openai", [verified("m-1", { endOfLifeAt: T - 2 * DAY }), verified("m-2", { endOfLifeAt: T - 5 * DAY }), verified("m-3", { endOfLifeAt: T - 200 * DAY }), verified("m-4", { endOfLifeAt: T + 3 * DAY })]) }, () => T);
    expect(view.retiredRecently("openai", T, 90, 32).map((r) => r.model)).toEqual(["m-1", "m-2"]);
    expect(view.retiredRecently("openai", T, 90, 1).map((r) => r.model)).toEqual(["m-1"]);
  });
});

describe("the offered answer carries retirement as data, and the contract accepts exactly that", () => {
  const optionsFor = (view: CatalogLive, now = T): OfferedModelsHandlerOptions => ({
    verify: async () => ({ iss: "install", cid: `org_${"a".repeat(20)}`, aud: "rovara-model-gateway-offered-models", jti: "j", iat: 1, nbf: 1, exp: 2 }) as never,
    sources: { sourceFor: async () => "openai_key" }, disabled: new Set<string>(), switchedOn: new Set(["openai"]), chat: { openai: true }, now: () => now,
    keys: { connected: async () => true, keyFor: async () => "k" } as never, catalog: view,
  });
  // A reader of this release asks for the full rows; an older broker (no header) is answered without `retiring` and `retired`, which its strict parser refuses.
  const ask = (opts: OfferedModelsHandlerOptions, asks = true) => answerOfferedModels(opts, { method: "GET", url: `/v1/service/companies/org_${"a".repeat(20)}/offered-models`, headers: { authorization: "Bearer t", ...(asks ? { [OFFERED_FACTS_HEADER]: OFFERED_FACTS_HEADER_VALUE } : {}) } });
  it("a still-offered model with a date says `retiring` (the day and the replacement); a shut-down one lately is in `retired`; a model with no date adds nothing", async () => {
    const view = await live({ openai: snap("openai", [verified("gpt-6.2-sol"), verified("gpt-5"), verified("gpt-4.1")]) }, () => T, { "openai/gpt-5": entry("2026-12-11", "gpt-6.2-sol"), "openai/gpt-4.1": entry("2026-12-03", "gpt-6.1-terra") });
    const answer = await ask(optionsFor(view));
    expect(JSON.stringify(answer.body)).not.toContain("error");
    expect(answer.status).toBe(200);
    const body = answer.body as { models: Array<Record<string, unknown>>; retired?: unknown[] };
    const by = (name: string) => body.models.find((m) => m.model === name);
    expect(by("gpt-5")).toMatchObject({ retiring: { on: "2026-12-11", replacement: "gpt-6.2-sol" } });
    expect(by("gpt-6.2-sol")).not.toHaveProperty("retiring");
    expect(by("gpt-4.1")).toBeUndefined();
    expect(body.retired).toEqual([{ model: "gpt-4.1", on: "2026-12-03", replacement: "gpt-6.1-terra" }]);
    expect(body.models[0]!.model).toBe("gpt-6.2-sol");
    expect(OfferedAgentModelsSchema.safeParse(body).success).toBe(true);
    // An older broker (no header) gets the same models with no `retiring` and no `retired`: its strict parser would refuse them.
    const older = (await ask(optionsFor(view), false)).body as Record<string, unknown>;
    expect(Object.keys(older)).toEqual(["version", "models"]);
    expect(JSON.stringify(older)).not.toMatch(/retir/u);
  });
  it("no retirement anywhere: the answer is byte for byte what it was before (no `retiring`, no `retired`)", async () => {
    const view = await live({ openai: snap("openai", [verified("gpt-6.2-sol")]) }, () => T);
    const body = (await ask(optionsFor(view))).body as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["version", "models"]);
    expect(JSON.stringify(body)).not.toMatch(/retir/u);
  });
  it("the contract is strict about the day and the replacement name", () => {
    const ok = { version: 1, models: [{ model: "gpt-5", retiring: { on: "2026-12-11", replacement: "gpt-6.2-sol" } }], retired: [{ model: "gpt-4.1", on: "2026-12-03" }] };
    expect(OfferedAgentModelsSchema.safeParse(ok).success).toBe(true);
    for (const bad of [{ on: "2026-12-11T00:00:00Z" }, { on: "11 December" }, { on: "2026-13-11" }, { on: "2026-12-11", extra: 1 }, { on: "2026-12-11", replacement: "bad name" }]) {
      expect(OfferedAgentModelsSchema.safeParse({ version: 1, models: [{ model: "gpt-5", retiring: bad }] }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
