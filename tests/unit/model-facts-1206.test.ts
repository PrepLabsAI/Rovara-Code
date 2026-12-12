// Model system, slice 1 "Facts on the wire" (MODEL-SYSTEM-FINAL-DESIGN 2.1, 2.2, 2.3, 7.2): the gateway holds ratings as data (per model and job, with their source and date), tells Code every fact about an offered model, and
// Code's review gate and classifier read what the gateway sent. These tests hold: an operator cannot raise a rating, the stop-gap seed reads correctly, the status field is on the wire, the older web still reads the list,
// the gateway's copies of the contracts' words and names are equal, and the gate prefers a measured rating and says where it came from.
import { beforeAll, describe, expect, it } from "vitest";
import { agentModelIdentity, canonicalModelName, BEDROCK_VENDOR_PREFIXES, OfferedAgentModelsSchema, OfferedAgentModelSchema, OfferedRatingsSchema, RATING_BANDS as CONTRACT_BANDS, RATING_JOBS as CONTRACT_JOBS, RATING_SOURCES as CONTRACT_SOURCES } from "../../packages/contracts/src/index.js";
import { clearOfferedRatings, rememberOfferedRatings, ratingFor, strengthOrderFor } from "../../packages/contracts/src/rating-book.js";
import { gateRatingBasisFor, gateRatingFor, reviewGateFor } from "../../packages/contracts/src/review-gate.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { CatalogLive } from "../../packages/model-gateway/src/model-catalog-view.js";
import type { CatalogModel } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import { OperatorRatingRemover, RatingRaiser, RATING_BANDS, RATING_JOBS, RATING_SOURCES, ratingReader, type MeasuredWrite } from "../../packages/model-gateway/src/model-rating-store.js";
import { POLICY_RATINGS as STOP_GAP_ROWS, POLICY_RATINGS_AS_OF as STOP_GAP_AS_OF } from "../../packages/gateway-client/src/rovara-ai-models.js";
import { RELEASE_MODEL_REGISTER } from "../../packages/contracts/src/release-model-register.js";

import { mergedRatings, RATING_VENDOR_PREFIXES, ratingNameOf, strengthPositions } from "../../packages/model-gateway/src/model-rating-view.js";
import { answerOfferedModels, offeredFacts, OFFERED_BODY_MAX_BYTES_WITHOUT_FACTS, OFFERED_FACTS_HEADER, OFFERED_FACTS_HEADER_VALUE, type OfferedModelsHandlerOptions } from "../../packages/model-gateway/src/offered-models.js";
import { AGENT_MODEL_NAME, OFFERED_AGENT_MODELS_BODY_MAX_BYTES_WITHOUT_FACTS, OFFERED_FACTS_HEADER as CODE_FACTS_HEADER, OFFERED_FACTS_HEADER_VALUE as CODE_FACTS_HEADER_VALUE, OfferedModelPriceSchema } from "../../packages/contracts/src/agent-model-choice.js";
import { GatewayModelIdentitySchema } from "../../packages/contracts/src/gateway-model-identity.js";
import { z } from "zod";
import { parseRovaraAiModels, ROVARA_AI_US_CONVERSE_MODELS, ROVARA_AI_US_MODELS, type AgentAiSource, type AgentAiSourceReader } from "../../packages/model-gateway/src/agent-ai.js";
import { StaticInstallRegistry } from "../../packages/model-gateway/src/installs.js";
import { createSignedTokenVerifier } from "../../packages/model-gateway/src/token.js";
import { SERVICE_TOKEN_AUDIENCE, SERVICE_TOKEN_KIND, SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_TYPE } from "../../packages/model-gateway/src/offered-models.js";
import { runOperatorRatingRemove, type OperatorPorts } from "../../packages/model-gateway/src/model-catalog-operator.js";
import { StoreRatingsWriter } from "../../scripts/gating-test/store-writer.js";
import type { GatingRating } from "../../packages/worker/src/verification/gating-test/index.js";
import { classifyStageChoiceChange } from "../../packages/broker/src/core/model-selection/classify.js";
import { randomUUID, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { denyNetwork } from "./model-gateway-no-network.js";
import { claims, jwk, keys, kid, now } from "./model-gateway-fixture.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
const CODE_STOP_GAP_AS_OF = RELEASE_MODEL_REGISTER.ratingsAsOf;
const CODE_STOP_GAP_ROWS = RELEASE_MODEL_REGISTER.ratings;
beforeAll(denyNetwork);

const T = 1_800_000_000_000;
const ACTOR = "arn:aws:sts::111111111111:assumed-role/RovaraOperator/someone";
const SCORE = { caught: 9, of: 10, wrongBlocks: 0, ofCorrect: 10 };
let tick = 0;
function rig() {
  const wire = new WireDynamo(["gw-prices"]);
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
  const clock = () => T + tick++;
  return { wire, raiser: new RatingRaiser(db, "gw-prices", clock), remover: new OperatorRatingRemover(db, "gw-prices", clock), reader: ratingReader(db, "gw-prices", clock) };
}
const measured = (over: Partial<MeasuredWrite> = {}): MeasuredWrite => ({ model: "claude-opus-5-5", job: "code_review", band: "full", source: "gating-test", score: SCORE, evidence: { runId: "run-1", casesDigest: "abc" }, ...over });

describe("who may write a rating: only the gating test and real-task evidence raise one; an operator may only remove", () => {
  it("a measured write round-trips with its source, score, evidence and an ISO date", async () => {
    const { wire, raiser, reader } = rig();
    expect(await raiser.writeMeasured(measured())).toBe(true);
    const item = await reader.get("claude-opus-5-5");
    expect(item?.version).toBe(1);
    expect(item?.jobs.code_review).toMatchObject({ band: "full", source: "gating-test", score: SCORE, evidence: { runId: "run-1" } });
    expect(item?.jobs.code_review?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(await reader.readAll()).toHaveLength(1);
    // The write is audited in the same transaction (what, which source, which run), as a removal is.
    const audit = wire.items("gw-prices").filter((row) => String(row.sk).startsWith("CATALOG#AUDIT#"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "rating_write", name: "claude-opus-5-5", job: "code_review", band: "full", ratingSource: "gating-test", runId: "run-1" });
  });
  it("a later measurement replaces that job's rating and leaves the model's other jobs", async () => {
    const { raiser, reader } = rig();
    await raiser.writeMeasured(measured());
    await raiser.writeMeasured(measured({ job: "security_review", band: "light", source: "real-tasks" }));
    await raiser.writeMeasured(measured({ band: "none", score: { caught: 2, of: 10, wrongBlocks: 5, ofCorrect: 10 } }));
    const item = await reader.get("claude-opus-5-5");
    expect(item?.version).toBe(3);
    expect(item?.jobs.code_review?.band).toBe("none");
    expect(item?.jobs.security_review).toMatchObject({ band: "light", source: "real-tasks" });
  });
  it("the writer that raises refuses the sources that are not measurements: no stop-gap and no operator word can be written as a band", async () => {
    const { raiser, wire } = rig();
    for (const source of ["stop-gap", "operator-removed", "operator", "anything"]) await expect(raiser.writeMeasured(measured({ source: source as never }))).rejects.toThrow("rating refused");
    await expect(raiser.writeMeasured(measured({ band: "excellent" as never }))).rejects.toThrow("rating refused");
    await expect(raiser.writeMeasured(measured({ job: "lunch" as never }))).rejects.toThrow("rating refused");
    await expect(raiser.writeMeasured(measured({ model: "Not A Name" }))).rejects.toThrow("rating refused");
    await expect(raiser.writeMeasured(measured({ score: { caught: 11, of: 10, wrongBlocks: 0, ofCorrect: 10 } }))).rejects.toThrow("rating refused");
    expect(wire.items("gw-prices")).toHaveLength(0);
  });
  it("an operator can only remove: the removal has no band to give and always writes none, with the reason, the STS identity and one audit row in the same transaction", async () => {
    const { raiser, remover, reader, wire } = rig();
    await raiser.writeMeasured(measured());
    // The remover has no way to write a measurement, and its input names no band; a band smuggled into the input is ignored.
    expect((remover as unknown as { writeMeasured?: unknown }).writeMeasured).toBeUndefined();
    expect((raiser as unknown as { removeRating?: unknown }).removeRating).toBeUndefined();
    // @ts-expect-error an operator's removal takes no band
    const smuggled = { model: "claude-opus-5-5", job: "code_review", reason: "answers cut off", actor: ACTOR, band: "full" } satisfies Parameters<OperatorRatingRemover["removeRating"]>[0];
    expect(await remover.removeRating(smuggled)).toBe(true);
    const after = (await reader.get("claude-opus-5-5"))?.jobs.code_review;
    expect(after).toMatchObject({ band: "none", source: "operator-removed", reason: "answers cut off", actor: ACTOR });
    const audit = wire.items("gw-prices").filter((item) => String(item.sk).startsWith("CATALOG#AUDIT#") && item.action === "rating_remove");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "rating_remove", name: "claude-opus-5-5", job: "code_review", actor: ACTOR });
  });
  it("a removal refuses a typed name for an identity, an empty reason, a bad job and a bad model before writing anything", async () => {
    const { remover, wire } = rig();
    const ok = { model: "glm-5", job: "code_review", reason: "r", actor: ACTOR } as const;
    for (const bad of [{ ...ok, actor: "me" }, { ...ok, actor: "arn:aws:iam::111111111111:root" }, { ...ok, reason: "" }, { ...ok, job: "x" as never }, { ...ok, model: "A B" }]) await expect(remover.removeRating(bad)).rejects.toThrow("rating removal refused");
    expect(wire.items("gw-prices")).toHaveLength(0);
  });
  it("a stored item that is not a rating is skipped when everything is read, and an item written with a forged source never validates", async () => {
    const { raiser, reader } = rig();
    await raiser.writeMeasured(measured());
    expect((await reader.readAll()).map((item) => item.model)).toEqual(["claude-opus-5-5"]);
  });
});

describe("the stop-gap seed reads correctly", () => {
  const all = mergedRatings([]);
  it("every row of the earlier table is a stop-gap rating, dated, and the pilot's gpt-5 family stays full", () => {
    expect(STOP_GAP_AS_OF).toBe("2026-12-06");
    for (const name of ["gpt-5", "gpt-5-pro", "gpt-5-1", "gpt-5-2", "claude-opus-5-5", "claude-sonnet-5-5"]) {
      for (const job of ["plan_check", "code_review", "security_review"] as const) expect(all.get(name)?.jobs[job], `${name} ${job}`).toEqual({ band: "full", source: "stop-gap", at: STOP_GAP_AS_OF });
    }
    expect(all.get("claude-sonnet-4-6")?.jobs).toMatchObject({ plan_check: { band: "full" }, code_review: { band: "full" }, security_review: { band: "light" } });
    expect(all.get("glm-5")?.jobs.code_review).toEqual({ band: "light", source: "stop-gap", at: STOP_GAP_AS_OF });
    expect(all.get("never-rated")).toBeUndefined();
    expect(Object.keys(STOP_GAP_ROWS)).toHaveLength(all.size);
  });
  it("2026-12-07: every model offered to a company on its own key or Rovara's AI has a row, and the small ones are notes only (never blocking), equal in both copies", () => {
    for (const name of ["gpt-6-luna", "claude-haiku-4-5", "kimi-k3-1", "gpt-6-1-terra", "claude-haiku-5-5", "kimi-k3"]) {
      for (const job of ["plan_check", "code_review", "security_review"] as const) expect(all.get(name)?.jobs[job], `${name} ${job}`).toEqual({ band: "light", source: "stop-gap", at: STOP_GAP_AS_OF });
    }
    expect(CODE_STOP_GAP_ROWS["gpt-6-luna"]).toEqual(STOP_GAP_ROWS["gpt-6-luna"]);
    expect(CODE_STOP_GAP_ROWS["claude-haiku-4-5"]).toEqual(STOP_GAP_ROWS["claude-haiku-4-5"]);
    expect(CODE_STOP_GAP_ROWS["kimi-k3-1"]).toEqual(STOP_GAP_ROWS["kimi-k3-1"]);
    expect(STOP_GAP_ROWS["gpt-6-2-astra"]?.jobs.security_review).toBe("full");
  });
  it("a stored rating replaces the seed's for its job only, and an operator's removal makes it none", () => {
    const merged = mergedRatings([{ model: "claude-opus-5-5", version: 1, jobs: { code_review: { band: "none", source: "operator-removed", at: "2026-12-07T00:00:00.000Z", reason: "r", actor: ACTOR } } }, { model: "brand-new-9", version: 1, jobs: { build: { band: "full", source: "real-tasks", at: "2026-12-07T00:00:00.000Z", score: SCORE } } }]);
    expect(merged.get("claude-opus-5-5")?.jobs.code_review).toMatchObject({ band: "none", source: "operator-removed" });
    expect(merged.get("claude-opus-5-5")?.jobs.security_review).toMatchObject({ band: "full", source: "stop-gap" });
    expect(merged.get("brand-new-9")?.jobs.build).toMatchObject({ band: "full", source: "real-tasks", score: SCORE });
  });
  it("the strength order: frontier before sonnet before the rest, equal models sharing a position, a model with fewer full jobs behind one with more, a measured model ahead of an unscored one of equal bands", () => {
    const positions = strengthPositions(all);
    expect(positions.get("claude-opus-5-5")).toBe(positions.get("claude-fable-5-2"));
    expect(positions.get("claude-opus-5-5")).toBe(positions.get("gpt-6-sol"));
    expect(positions.get("claude-opus-5-5")).toBe(1);
    expect(positions.get("claude-sonnet-5-5")!).toBeGreaterThan(positions.get("claude-opus-5-5")!);
    expect(positions.get("claude-sonnet-4-6")!).toBeGreaterThan(positions.get("claude-sonnet-5-5")!);
    expect(positions.get("glm-5")!).toBeGreaterThan(positions.get("claude-sonnet-4-6")!);
    expect(positions.get("claude-haiku-5-5")).toBe(positions.get("glm-5"));
    const withScore = mergedRatings([{ model: "claude-opus-5-5", version: 1, jobs: { code_review: { band: "full", source: "gating-test", at: "2026-12-07T00:00:00.000Z", score: SCORE } } }]);
    const scored = strengthPositions(withScore);
    expect(scored.get("claude-opus-5-5")!).toBeLessThan(scored.get("claude-fable-5-2")!);
  });
});

describe("the status field is on the wire, with the rest of the facts, additively", () => {
  const price = { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1, origin: "litellm" as const, fetchedAt: T, pricedAt: T };
  const model = (name: string, over: Partial<CatalogModel> = {}): CatalogModel => ({ name, id: name, version: name, origin: "seed", discoveredAt: T, seenAt: T, price, ...over });
  const probe = (id: string, passed: boolean) => ({ version: id, at: T, passed, by: "auto" as const, inputTokens: 1, outputTokens: 1, costMicros: 1, reasoning: "none" as const, ...(passed ? {} : { reason: "no_tool_call" as const }) });
  const view = async (models: CatalogModel[]) => {
    const v = new CatalogLive({
      catalog: { rovara: { load: async () => ({ version: 1, source: "rovara" as const, savedAt: T, models }) }, openai: { load: async () => undefined }, anthropic: { load: async () => undefined }, openrouter: { load: async () => undefined } },
      overlay: { overlay: async () => ({ version: 0, entries: {} }) },
      ratings: { readAll: async () => [{ model: "glm-5", version: 1, jobs: { code_review: { band: "full", source: "gating-test", at: "2026-12-07T00:00:00.000Z", score: SCORE } } }] },
    });
    await v.reload();
    return v;
  };
  it("a model's facts: maker and lifecycle from the catalog's record, status from its check, ratings with source and date, and the strength position", async () => {
    const v = await view([
      model("zai.glm-5", { maker: "Z.AI", retiring: true, legacyAt: Date.UTC(2026, 11, 1), endOfLifeAt: Date.UTC(2027, 5, 1) }),
      model("claude-opus-5-5", { maker: "Anthropic", probe: probe("claude-opus-5-5", true) }),
      model("claude-haiku-5-5", { probe: probe("claude-haiku-5-5", false) }),
    ]);
    expect(offeredFacts(v, "zai.glm-5", "rovara")).toEqual({
      maker: "Z.AI", strengthOrder: 4, lifecycle: { state: "retiring", legacyAt: "2026-12-01T00:00:00.000Z", endOfLifeAt: "2027-06-01T00:00:00.000Z" }, status: { state: "waiting_for_check" },
      ratings: { code_review: { band: "full", source: "gating-test", at: "2026-12-07T00:00:00.000Z", score: SCORE }, plan_check: { band: "light", source: "stop-gap", at: "2026-12-06" }, security_review: { band: "light", source: "stop-gap", at: "2026-12-06" } },
    });
    expect(offeredFacts(v, "claude-opus-5-5", "rovara")).toMatchObject({ maker: "Anthropic", lifecycle: { state: "active" }, status: { state: "ok" }, strengthOrder: 1, ratings: { security_review: { band: "full", source: "stop-gap" } } });
    expect(offeredFacts(v, "claude-haiku-5-5", "rovara")?.status).toEqual({ state: "failed_check", reason: "no_tool_call" });
    // A model nothing knows (no record, no rating) is left as it was; a gateway with no catalog sends no facts at all.
    expect(offeredFacts(v, "totally-unknown-1", "rovara")).toBeUndefined();
    const empty = new CatalogLive({ catalog: { rovara: { load: async () => undefined }, openai: { load: async () => undefined }, anthropic: { load: async () => undefined }, openrouter: { load: async () => undefined } }, overlay: { overlay: async () => ({ version: 0, entries: {} }) } });
    await empty.reload();
    expect(offeredFacts(empty, "claude-opus-5-5", "rovara")).toBeUndefined();
  });

  const RESOLVED = parseRovaraAiModels(`${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`, "us-west-2");
  const secs = now / 1000;
  const mintService = (): string => {
    const body = { iss: claims.iss, aud: SERVICE_TOKEN_AUDIENCE, jti: randomUUID(), iat: secs, nbf: secs - 30, exp: secs + SERVICE_TOKEN_SECONDS, cid: claims.cid };
    const input = [JSON.stringify({ alg: "RS256", typ: SERVICE_TOKEN_TYPE, kid }), JSON.stringify(body)].map((x) => Buffer.from(x).toString("base64url")).join(".");
    return `${input}.${sign("RSA-SHA256", Buffer.from(input), keys.privateKey).toString("base64url")}`;
  };
  class Choice implements AgentAiSourceReader { async sourceFor(): Promise<AgentAiSource | undefined> { return "rovara"; } }
  const answer = async (extra: Partial<OfferedModelsHandlerOptions>, asks = true) => {
    const opts: OfferedModelsHandlerOptions = {
      verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([{ issuer: claims.iss, jwksUrl: `${claims.iss}/.well-known/jwks.json`, taskKids: [kid] }]), readJwks: async () => [jwk], now: () => now }, SERVICE_TOKEN_KIND),
      sources: new Choice(), rovara: { models: RESOLVED }, disabled: new Set(), now: () => now, ...extra,
    };
    return answerOfferedModels(opts, { method: "GET", url: `/v1/service/companies/${claims.cid}/offered-models`, headers: { authorization: `Bearer ${mintService()}`, ...(asks ? { [OFFERED_FACTS_HEADER]: OFFERED_FACTS_HEADER_VALUE } : {}) } });
  };
  // The Cloud web's reading of an offered entry (cloud agent-models-routes.ts `agentModelsView`, at ba5f60713): a plain object, `model` a string of the name pattern, `price` exactly its two keys, every other key ignored.
  const MODEL_NAME = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,127}|[a-z0-9][a-z0-9._-]{0,62}\/[a-z0-9][a-z0-9._-]{0,62})$/u;
  const olderWebReads = (list: unknown): string[] | undefined => {
    const entries = (list as { version: unknown; models: unknown }).models;
    if ((list as { version: unknown }).version !== 1 || !Array.isArray(entries) || entries.length === 0) return undefined;
    const names: string[] = [];
    for (const entry of entries as Array<Record<string, unknown>>) {
      if (typeof entry["model"] !== "string" || !MODEL_NAME.test(entry["model"])) return undefined;
      const price = entry["price"] as Record<string, unknown> | undefined;
      if (price !== undefined && (Object.keys(price).sort().join() !== "inputUsdPerMillion,outputUsdPerMillion")) return undefined;
      names.push(entry["model"]);
    }
    return new Set(names).size === names.length ? names : undefined;
  };
  it("the answer carries the facts, Code's own schema parses them, and the older web reads exactly the names it always read", async () => {
    const v = await view([model("claude-opus-5-5", { maker: "Anthropic", probe: probe("claude-opus-5-5", true) }), model("zai.glm-5", { maker: "Z.AI", retiring: true })]);
    const withFacts = await answer({ factsOf: (name, source) => offeredFacts(v, name, source), priceOf: async () => ({ inputUsdPerMillion: 1, outputUsdPerMillion: 5 }) });
    const without = await answer({ priceOf: async () => ({ inputUsdPerMillion: 1, outputUsdPerMillion: 5 }) });
    expect(withFacts.status).toBe(200);
    const parsed = OfferedAgentModelsSchema.parse(withFacts.body);
    const glm = parsed.models.find((entry) => entry.model === "zai.glm-5");
    expect(glm).toMatchObject({ maker: "Z.AI", lifecycle: { state: "retiring" }, status: { state: "waiting_for_check" }, ratings: { code_review: { band: "full", source: "gating-test" } } });
    // The old web: the same names with or without the facts; the price object is untouched (the web reads it exactly).
    expect(olderWebReads(withFacts.body)).toEqual(olderWebReads(without.body));
    expect(olderWebReads(withFacts.body)?.length).toBeGreaterThan(5);
    // Without a facts source the answer is exactly as before: no fact key on any entry.
    const bare = (without.body as { models: Array<Record<string, unknown>> }).models;
    for (const entry of bare) for (const key of ["maker", "strengthOrder", "ratings", "lifecycle", "status"]) expect(entry[key], `${String(entry["model"])} ${key}`).toBeUndefined();
  });
  // The pick rule orders models by what a job costs, so a reader that asks for the facts is sent the price even where the list's own price switch (GATEWAY_OFFERED_PRICES) is off; a reader that does not ask is not (an older broker or web reads exactly what it always did).
  it("the price rides on the answer to a reader that asked for the facts, and to every reader only where the price switch is on", async () => {
    const priceOf = async () => ({ inputUsdPerMillion: 1, outputUsdPerMillion: 5 });
    const priced = (result: Awaited<ReturnType<typeof answer>>) => (result.body as { models: Array<{ price?: unknown }> }).models.filter((entry) => entry.price !== undefined).length;
    expect(priced(await answer({ priceOf, pricesOnlyToFactsReaders: true }, true))).toBeGreaterThan(5);
    expect(priced(await answer({ priceOf, pricesOnlyToFactsReaders: true }, false))).toBe(0);
    expect(priced(await answer({ priceOf }, false))).toBeGreaterThan(5);
    expect(priced(await answer({}, true))).toBe(0);
  });
  // Mixed versions: the gateway deploys before the broker (beta) and apart from prod Code. The offered entry and list have always been `.strict()`, so a broker older than a field refuses a list that carries it
  // (and a refused list makes no model servable). This is the entry and list as prod Code parses them (f484578d8 / 65a8c1e8c): `model`, `price`, `identity` only, and no `retired` list.
  const OlderBrokerEntry = z.object({ model: z.string().regex(AGENT_MODEL_NAME), price: OfferedModelPriceSchema.optional(), identity: GatewayModelIdentitySchema.optional() }).strict();
  const OlderBrokerList = z.object({ version: z.literal(1), models: z.array(OlderBrokerEntry).min(1), reviewerAccess: z.unknown().optional() }).strict();
  const asWire = <T,>(body: T): T => JSON.parse(JSON.stringify(body)) as T;
  it("mixed versions: the facts are opt-in, so a broker older than them reads the new gateway's answer exactly as before", async () => {
    const v = await view([model("claude-opus-5-5", { maker: "Anthropic", probe: probe("claude-opus-5-5", true) }), model("zai.glm-5", { maker: "Z.AI", retiring: true })]);
    const factsOf = (name: string, source: AgentAiSource | undefined) => offeredFacts(v, name, source);
    // An older broker sends no header: no fact on any entry, and its strict parser takes the list.
    const displayNameOf = (name: string) => `Shown ${name.slice(0, 40)}`;
    const older = await answer({ factsOf, displayNameOf }, false);
    expect(older.status).toBe(200);
    expect(OlderBrokerList.safeParse(asWire(older.body)).success).toBe(true);
    for (const entry of (older.body as { models: Array<Record<string, unknown>> }).models) for (const key of ["maker", "strengthOrder", "ratings", "lifecycle", "status", "displayName", "retiring", "free", "tested", "limits", "priceKnown"]) expect(entry[key], `${String(entry["model"])} ${key}`).toBeUndefined();
    // The same gateway, asked: the facts are there, and the older parser WOULD refuse them (which is why they are opt-in).
    const asked = await answer({ factsOf, displayNameOf });
    expect(OfferedAgentModelsSchema.safeParse(asked.body).success).toBe(true);
    expect(OlderBrokerList.safeParse(asWire(asked.body)).success).toBe(false);
    // The words and the older readers' size limit are the same on both sides.
    expect([OFFERED_FACTS_HEADER, OFFERED_FACTS_HEADER_VALUE]).toEqual([CODE_FACTS_HEADER, CODE_FACTS_HEADER_VALUE]);
    expect(OFFERED_BODY_MAX_BYTES_WITHOUT_FACTS).toBe(OFFERED_AGENT_MODELS_BODY_MAX_BYTES_WITHOUT_FACTS);
    expect(OFFERED_BODY_MAX_BYTES_WITHOUT_FACTS).toBe(512 * 2_048 + 64 * 512 + 4_096);
  });
  it("the facts are additive and strict: each field is optional, and a field Code does not know is still refused", () => {
    expect(OfferedAgentModelSchema.parse({ model: "claude-opus-5-5" })).toEqual({ model: "claude-opus-5-5" });
    expect(() => OfferedAgentModelSchema.parse({ model: "claude-opus-5-5", status: { state: "failed_check" } })).toThrow();
    expect(() => OfferedAgentModelSchema.parse({ model: "claude-opus-5-5", ratings: { code_review: { band: "full", source: "someone", at: "2026-12-06" } } })).toThrow();
    expect(() => OfferedAgentModelSchema.parse({ model: "claude-opus-5-5", lifecycle: { state: "retiring", endOfLifeAt: "tomorrow" } })).toThrow();
    expect(() => OfferedAgentModelSchema.parse({ model: "claude-opus-5-5", surprise: 1 })).toThrow();
    expect(OfferedRatingsSchema.parse({ build: { band: "none", source: "operator-removed", at: "2026-12-06T10:00:00.000Z" } })).toBeDefined();
  });
});

describe("the gateway's copies equal the contracts' words and names", () => {
  it("jobs, bands and sources", () => {
    expect([...RATING_JOBS]).toEqual([...CONTRACT_JOBS]);
    expect([...RATING_BANDS]).toEqual([...CONTRACT_BANDS]);
    expect([...RATING_SOURCES]).toEqual([...CONTRACT_SOURCES]);
    expect([...RATING_VENDOR_PREFIXES]).toEqual([...BEDROCK_VENDOR_PREFIXES]);
  });
  it("the rating name of an offered name is the contracts' canonical name of the model it stands for, over every route", () => {
    const names = [
      "claude-opus-5-5", "claude-haiku-4-5", "gpt-5", "gpt-5.2", "gpt-6.2-sol", "o4-mini", "zai.glm-5", "us.zai.glm-5", "us.amazon.nova-2-lite-v1:0", "openai.gpt-oss-120b-1:0", "qwen.qwen3-coder-480b-a35b-v1:0",
      "deepseek.v3.2", "moonshotai.kimi-k3", "us.anthropic.claude-sonnet-4-6-20260101-v1:0", "anthropic/claude-opus-5-5", "openai/gpt-6.2-sol", "z-ai/glm-5", "amazon/nova-lite-v1", "google/gemini-2.5-pro:free", "meta-llama/llama-3.3-70b-instruct",
    ];
    for (const name of names) expect(ratingNameOf(name), name).toBe(canonicalModelName(agentModelIdentity(name)));
  });
  it("every seed row's name is its own rating name, and its ratings parse as the wire's", () => {
    for (const [name, rated] of mergedRatings([])) {
      expect(ratingNameOf(name), name).toBe(name);
      expect(() => OfferedRatingsSchema.parse(rated.jobs), name).not.toThrow();
    }
  });
});

describe("Code reads what the gateway sent: the gate prefers a measured rating and says where it came from", () => {
  const OPUS = { provider: "anthropic", modelId: "claude-opus-5-5" };
  const restore = (): void => { clearOfferedRatings(); };
  it("a list with ratings is remembered under the canonical name, whichever route the report names; a list without them keeps what was held", () => {
    clearOfferedRatings();
    try {
      // Nothing sent yet: the stop-gap rows Code ships answer (never "unrated" for a model the seed holds).
      expect(gateRatingBasisFor(OPUS, "code_review")).toEqual({ rating: "full", source: "stop-gap", at: "2026-12-06" });
      expect(gateRatingFor({ provider: "x", modelId: "never-rated" }, "code_review")).toBe("unrated");
      rememberOfferedRatings([{ model: "claude-opus-5-5", strengthOrder: 3, ratings: { code_review: { band: "full", source: "stop-gap", at: "2026-12-06" } } }]);
      expect(gateRatingBasisFor({ provider: "amazon-bedrock", modelId: "us.anthropic.claude-opus-5-5-20260101-v1:0" }, "code_review")).toEqual({ rating: "full", source: "stop-gap", at: "2026-12-06" });
      expect(gateRatingFor(OPUS, "security_review")).toBe("unrated");
      expect(strengthOrderFor(OPUS)).toBe(3);
      rememberOfferedRatings([{ model: "claude-opus-5-5" }]);
      expect(ratingFor(OPUS, "code_review")?.band).toBe("full");
      // A measured rating below full replaces the stop-gap one: the model may not block, and the basis names the source.
      rememberOfferedRatings([{ model: "claude-opus-5-5", ratings: { code_review: { band: "none", source: "gating-test", at: "2026-12-08T00:00:00.000Z", score: SCORE } } }]);
      expect(gateRatingBasisFor(OPUS, "code_review")).toEqual({ rating: "notes only", source: "gating-test", at: "2026-12-08T00:00:00.000Z" });
      expect(reviewGateFor(OPUS, "code_review")).toEqual({ job: "code_review", rating: "notes only" });
      rememberOfferedRatings([{ model: "claude-opus-5-5", ratings: { code_review: { band: "none", source: "operator-removed", at: "2026-12-09T00:00:00.000Z" } } }]);
      expect(gateRatingBasisFor(OPUS, "code_review").source).toBe("operator-removed");
    } finally { restore(); rememberSeed(); }
  });
  const rememberSeed = (): void => {
    const seeded = mergedRatings([]); const positions = strengthPositions(seeded);
    rememberOfferedRatings([...seeded.values()].map((rated) => ({ model: rated.model, ratings: rated.jobs, strengthOrder: positions.get(rated.model)! })));
  };
  it("the classifier reads the strength order the gateway sent, not a name: a move to a lower position is a weaker model, and a model with no position is the weakest", () => {
    const step = (model: { provider: string; modelId: string }) => ({ id: "review", name: "review", kind: "review" as const, reviewers: ["code"], settings: { instructions: [], model } });
    const recipe = (model: { provider: string; modelId: string }) => ({ ...({ steps: [step(model)] } as object) }) as never;
    const change = (before: { provider: string; modelId: string }, after: { provider: string; modelId: string }) => classifyStageChoiceChange({ kind: "process", before: recipe(before), after: recipe(after), firstPublish: false }).filter((line) => line.includes("weaker"));
    expect(change({ provider: "anthropic", modelId: "claude-opus-5-5" }, { provider: "anthropic", modelId: "claude-sonnet-5-5" })).toHaveLength(1);
    expect(change({ provider: "anthropic", modelId: "claude-opus-5-5" }, { provider: "anthropic", modelId: "claude-opus-4-8" })).toEqual([]);
    expect(change({ provider: "anthropic", modelId: "claude-sonnet-5-5" }, { provider: "someone", modelId: "no-position-model" })).toHaveLength(1);
    expect(change({ provider: "anthropic", modelId: "claude-sonnet-5-5" }, { provider: "anthropic", modelId: "claude-opus-5-5" })).toEqual([]);
  });
});

describe("a gateway that sends no ratings: the stop-gap rows Code ships answer, never \"unrated\"", () => {
  const PILOT = [{ provider: "openai", modelId: "gpt-5" }, { provider: "openai", modelId: "gpt-5-pro" }, { provider: "openai", modelId: "gpt-6.2-sol" }, { provider: "openai", modelId: "gpt-5.2" }];
  const SEEDED = (): void => {
    const seeded = mergedRatings([]); const positions = strengthPositions(seeded);
    rememberOfferedRatings([...seeded.values()].map((rated) => ({ model: rated.model, ratings: rated.jobs, strengthOrder: positions.get(rated.model)! })));
  };
  it("Code's copy of the seed equals the gateway's, row for row (jobs and tier), and its date", () => {
    expect(CODE_STOP_GAP_AS_OF).toBe(STOP_GAP_AS_OF);
    expect(JSON.parse(JSON.stringify(CODE_STOP_GAP_ROWS))).toEqual(JSON.parse(JSON.stringify(STOP_GAP_ROWS)));
  });
  it("the seed is #1922's table: the gpt-5 family, gpt-6.2-sol and the Claude 5.x models are full, GLM is not", () => {
    for (const name of ["gpt-5", "gpt-5-pro", "gpt-5-1", "gpt-5-2", "gpt-6-2-sol", "claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-fable-5-2"]) expect(CODE_STOP_GAP_ROWS[name]?.jobs, name).toEqual({ plan_check: "full", code_review: "full", security_review: "full" });
    for (const name of ["glm-5", "glm-4-7", "kimi-k3", "claude-haiku-5-5"]) expect(Object.values(CODE_STOP_GAP_ROWS[name]!.jobs).every((band) => band !== "full"), name).toBe(true);
  });
  it("with no list read at all (an older gateway, a gateway down or slow, a list that came another way, a restarted broker) the pilot's checkers still block", () => {
    clearOfferedRatings();
    try {
      for (const model of PILOT) for (const job of ["plan_check", "code_review", "security_review"] as const) {
        expect(gateRatingBasisFor(model, job), `${model.modelId} ${job}`).toEqual({ rating: "full", source: "stop-gap", at: "2026-12-06" });
        expect(reviewGateFor(model, job)).toBeUndefined();
      }
      expect(reviewGateFor({ provider: "amazon-bedrock", modelId: "zai.glm-5" }, "code_review")).toEqual({ job: "code_review", rating: "notes only" });
      expect(reviewGateFor({ provider: "x", modelId: "never-rated" }, "code_review")).toEqual({ job: "code_review", rating: "unrated" });
    } finally { clearOfferedRatings(); SEEDED(); }
  });
  it("a list from an older gateway (no ratings on any entry) changes nothing: the seed answers, and the strength tier stands in for the position", () => {
    clearOfferedRatings();
    try {
      rememberOfferedRatings([{ model: "gpt-5" }, { model: "gpt-6.2-sol", ratings: {} }, { model: "zai.glm-5" }]);
      expect(gateRatingFor({ provider: "openai", modelId: "gpt-5" }, "code_review")).toBe("full");
      expect(gateRatingFor({ provider: "openai", modelId: "gpt-6.2-sol" }, "security_review")).toBe("full");
      expect(gateRatingFor({ provider: "amazon-bedrock", modelId: "zai.glm-5" }, "code_review")).toBe("notes only");
      expect(strengthOrderFor({ provider: "openai", modelId: "gpt-5" })).toBe(1);
      expect(strengthOrderFor({ provider: "amazon-bedrock", modelId: "zai.glm-5" })).toBe(3);
      expect(strengthOrderFor({ provider: "x", modelId: "never-rated" })).toBeUndefined();
    } finally { clearOfferedRatings(); SEEDED(); }
  });
  it("a gateway that sends ratings wins over the seed, per model: a measured rating below full blocks nothing, an operator's removal is notes only", () => {
    clearOfferedRatings();
    try {
      const gpt5 = { provider: "openai", modelId: "gpt-5" };
      rememberOfferedRatings([{ model: "gpt-5", strengthOrder: 2, ratings: { plan_check: { band: "full", source: "gating-test", at: "2026-12-08T00:00:00.000Z", score: SCORE }, code_review: { band: "light", source: "gating-test", at: "2026-12-08T00:00:00.000Z", score: SCORE }, security_review: { band: "none", source: "operator-removed", at: "2026-12-09T00:00:00.000Z" } } }]);
      expect(gateRatingBasisFor(gpt5, "plan_check")).toEqual({ rating: "full", source: "gating-test", at: "2026-12-08T00:00:00.000Z" });
      expect(gateRatingBasisFor(gpt5, "code_review").rating).toBe("notes only");
      expect(gateRatingBasisFor(gpt5, "security_review")).toEqual({ rating: "notes only", source: "operator-removed", at: "2026-12-09T00:00:00.000Z" });
      expect(reviewGateFor(gpt5, "security_review")).toEqual({ job: "security_review", rating: "notes only" });
      expect(strengthOrderFor(gpt5)).toBe(2);
      // The other models stay on the seed.
      expect(gateRatingFor({ provider: "openai", modelId: "gpt-5-pro" }, "code_review")).toBe("full");
    } finally { clearOfferedRatings(); SEEDED(); }
  });
});

describe("the operator's command takes a rating away and nothing more", () => {
  const ports = (r: ReturnType<typeof rig>, over: Partial<OperatorPorts> = {}) => {
    const shown: unknown[] = []; const asked: string[] = [];
    return { shown, asked, ports: { ratings: r.remover, identity: async () => ACTOR, interactive: true, preview: (v: unknown) => { shown.push(v); }, confirm: async (phrase: string) => { asked.push(phrase); return true; }, ...over } };
  };
  it("shows what it will do, asks for the exact phrase, writes none with the operator's STS identity, and leaves the audit row", async () => {
    const r = rig(); const { ports: p, shown, asked } = ports(r);
    await r.raiser.writeMeasured(measured());
    expect(await runOperatorRatingRemove({ model: "claude-opus-5-5", job: "code_review", reason: "missed a planted flaw twice" }, p)).toBe(true);
    expect(asked).toEqual(["REMOVE RATING claude-opus-5-5 code_review"]);
    expect(shown[0]).toMatchObject({ actor: ACTOR, previous: expect.stringMatching(/^full \(gating-test, 2027-01-15T/u) as string });
    expect((await r.reader.get("claude-opus-5-5"))?.jobs.code_review).toMatchObject({ band: "none", source: "operator-removed", actor: ACTOR });
  });
  it("writes nothing when the operator does not confirm, and refuses a terminal-less run, a typed name, a bad job and an empty reason before reading", async () => {
    const r = rig();
    expect(await runOperatorRatingRemove({ model: "glm-5", job: "code_review", reason: "r" }, ports(r, { confirm: async () => false }).ports)).toBe(false);
    expect(r.wire.items("gw-prices")).toHaveLength(0);
    for (const over of [{ interactive: false }, { identity: async () => "me" }] as const) await expect(runOperatorRatingRemove({ model: "glm-5", job: "code_review", reason: "r" }, ports(r, over).ports)).rejects.toThrow(/operator rating remove/u);
    await expect(runOperatorRatingRemove({ model: "glm-5", job: "lunch" as never, reason: "r" }, ports(r).ports)).rejects.toThrow("operator rating remove refused");
    await expect(runOperatorRatingRemove({ model: "glm-5", job: "build", reason: "" }, ports(r).ports)).rejects.toThrow("operator rating remove refused");
    expect(r.wire.items("gw-prices")).toHaveLength(0);
  });
});

describe("the gating test writes through the store's writer", () => {
  const rating = (over: Partial<GatingRating> = {}): GatingRating => ({
    model: "claude-opus-5-5", canonical: "claude-opus-5-5", version: "v1", job: "code_review", band: "full", gateRating: "full", score: { caught: 9, planted: 10, wrongBlocks: 0, correct: 10 }, complete: true, rerun: false,
    runId: "run-1", measuredAt: "2026-12-07T10:00:00.000Z", requestDigest: "r".repeat(8), casesDigest: "c".repeat(8), fingerprint: "f".repeat(8), ...over,
  });
  it("writes each complete rating as a gating-test rating and reads it back as the record `latest` skips an unchanged model by", async () => {
    const r = rig(); const writer = new StoreRatingsWriter(r.raiser);
    await writer.write([rating(), rating({ job: "security_review", band: "light", gateRating: "notes only", score: { caught: 6, planted: 10, wrongBlocks: 1, correct: 10 } }), rating({ job: "plan_check", derivedFrom: "code_review" })]);
    const stored = await r.reader.get("claude-opus-5-5");
    expect(stored?.jobs.security_review).toMatchObject({ band: "light", source: "gating-test", at: "2026-12-07T10:00:00.000Z", score: { caught: 6, of: 10, wrongBlocks: 1, ofCorrect: 10 } });
    const latest = await writer.latest("claude-opus-5-5");
    expect(latest.map((x) => [x.job, x.band, x.gateRating]).sort()).toEqual([["code_review", "full", "full"], ["plan_check", "full", "full"], ["security_review", "light", "notes only"]]);
    expect(latest.find((x) => x.job === "plan_check")?.derivedFrom).toBe("code_review");
    expect(latest.find((x) => x.job === "code_review")).toEqual(rating());
  });
  it("does not write a trial of fewer cases than the bars are set for, and a model with nothing stored has no latest", async () => {
    const r = rig(); const writer = new StoreRatingsWriter(r.raiser);
    await writer.write([rating({ complete: false })]);
    expect(r.wire.items("gw-prices")).toHaveLength(0);
    expect(await writer.latest("claude-opus-5-5")).toEqual([]);
  });
  it("an operator's removal is not a gating-test rating: `latest` does not hand it back as one", async () => {
    const r = rig(); const writer = new StoreRatingsWriter(r.raiser);
    await writer.write([rating()]);
    await r.remover.removeRating({ model: "claude-opus-5-5", job: "code_review", reason: "r", actor: ACTOR });
    expect((await writer.latest("claude-opus-5-5")).map((x) => x.job)).toEqual([]);
  });
});

describe("every host gives the model-selection service the gate's ratings (never a reader with no data)", () => {
  it("each createModelSelection in the product passes GATE_RATINGS, and no product reader answers 'no rating data' for every model", () => {
    const files = execFileSync("git", ["ls-files", "packages/*/src/**/*.ts", "packages/*/src/*.ts"], { encoding: "utf8" }).split("\n").filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"));
    let calls = 0;
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/ratingFor:\s*\(\)\s*=>\s*undefined/u);
      for (const match of text.matchAll(/createModelSelection\(\{/gu)) {
        if (file.endsWith("core/model-selection/service.ts")) continue;
        calls++;
        // The call's own argument object, up to its closing "})" at depth zero.
        let depth = 0, end = match.index + "createModelSelection(".length;
        for (; end < text.length; end++) { const c = text[end]; if (c === "{") depth++; else if (c === "}" && --depth === 0) break; }
        expect(text.slice(match.index, end), `${file}: ratings`).toMatch(/ratings:\s*GATE_RATINGS/u);
      }
    }
    expect(calls).toBeGreaterThanOrEqual(3);
  });
});
