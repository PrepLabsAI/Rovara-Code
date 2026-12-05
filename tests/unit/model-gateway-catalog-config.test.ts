import { describe, expect, it } from "vitest";
import { parseRovaraAiModels, ROVARA_AI_MODELS_MAX, ROVARA_AI_MODELS_MAX_CEILING, ROVARA_AI_US_CONVERSE_MODELS, ROVARA_AI_US_MODELS } from "../../packages/model-gateway/src/agent-ai.js";
import { GATEWAY_ENV } from "../../packages/model-gateway/src/deploy.js";
import { readCatalogJobConfig, readRovaraAiModelsMax } from "../../packages/model-gateway/src/model-catalog-wiring.js";

const fail = (variable: string): never => { throw new Error(variable); };
const SECRET = "arn:aws:secretsmanager:us-east-1:111111111111:secret:rovara/openai-AbCdEf";
const seedsEnv = `${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`;

describe("the size limit: 64 by default, configurable, never fixed at 24", () => {
  const pairs = (n: number) => Array.from({ length: n }, (_, i) => `qwen.m${String(i)}=qwen.m${String(i)}`).join(",");
  it("takes lists past the old 24 and 32 up to the default, and refuses one past it", () => {
    expect(ROVARA_AI_MODELS_MAX).toBeGreaterThan(32);
    expect(parseRovaraAiModels(pairs(33), "us-east-1").size).toBe(33);
    expect(parseRovaraAiModels(pairs(ROVARA_AI_MODELS_MAX), "us-east-1").size).toBe(ROVARA_AI_MODELS_MAX);
    expect(() => parseRovaraAiModels(pairs(ROVARA_AI_MODELS_MAX + 1), "us-east-1")).toThrow();
  });
  it("an install raises it with GATEWAY_ROVARA_AI_MODELS_MAX, within the ceiling; a bad value stops the process at start", () => {
    expect(readRovaraAiModelsMax({}, fail)).toBe(ROVARA_AI_MODELS_MAX);
    expect(readRovaraAiModelsMax({ [GATEWAY_ENV.rovaraAiModelsMax]: "200" }, fail)).toBe(200);
    expect(parseRovaraAiModels(pairs(100), "us-east-1", 200).size).toBe(100);
    for (const bad of ["0", "-1", "1.5", "abc", "", String(ROVARA_AI_MODELS_MAX_CEILING + 1), "1000"]) expect(() => readRovaraAiModelsMax({ [GATEWAY_ENV.rovaraAiModelsMax]: bad }, fail)).toThrow(GATEWAY_ENV.rovaraAiModelsMax);
  });
  it("the built-in seeds, Ergo included, still parse and keep their names", () => {
    const seeds = parseRovaraAiModels(seedsEnv, "us-east-1");
    expect(seeds.get("us.amazon.ergo-1.0")).toBe("us.amazon.ergo-1.0");
    expect(seeds.get("claude-opus-5-5")).toBe("us.anthropic.claude-opus-5-5");
  });
});

describe("the catalog job's settings", () => {
  it("absent GATEWAY_CATALOG_SOURCES: no catalog work at all (the price job as before)", () => {
    expect(readCatalogJobConfig({}, "us-east-1", fail)).toBeUndefined();
    expect(readCatalogJobConfig({ [GATEWAY_ENV.rovaraAiModels]: seedsEnv }, "us-east-1", fail)).toBeUndefined();
  });
  it("reads the providers, the seeds, the day's probe cap and one named secret per key provider", () => {
    const config = readCatalogJobConfig({ [GATEWAY_ENV.catalogSources]: "rovara,openai", [GATEWAY_ENV.rovaraAiModels]: seedsEnv, [GATEWAY_ENV.catalogProbeDailyCapMicros]: "500000", [GATEWAY_ENV.catalogOpenAiKeySecret]: SECRET }, "us-east-1", fail)!;
    expect(config.sources).toEqual(["rovara", "openai"]);
    expect(config.rovaraSeeds.get("us.amazon.ergo-1.0")).toBe("us.amazon.ergo-1.0");
    expect(config.dailyCapMicros).toBe(500_000);
    expect(config.keySecrets).toEqual({ openai: SECRET });
    expect(config.region).toBe("us-east-1");
  });
  it.each([
    ["an unknown provider", { [GATEWAY_ENV.catalogSources]: "rovara,bogus" }, GATEWAY_ENV.catalogSources],
    ["a repeated provider", { [GATEWAY_ENV.catalogSources]: "rovara,rovara" }, GATEWAY_ENV.catalogSources],
    ["an empty list", { [GATEWAY_ENV.catalogSources]: "" }, GATEWAY_ENV.catalogSources],
    ["rovara without an allow-list", { [GATEWAY_ENV.catalogSources]: "rovara" }, GATEWAY_ENV.rovaraAiModels],
    ["a zero cap", { [GATEWAY_ENV.catalogSources]: "openai", [GATEWAY_ENV.catalogProbeDailyCapMicros]: "0" }, GATEWAY_ENV.catalogProbeDailyCapMicros],
    ["a cap that is not a number", { [GATEWAY_ENV.catalogSources]: "openai", [GATEWAY_ENV.catalogProbeDailyCapMicros]: "$5" }, GATEWAY_ENV.catalogProbeDailyCapMicros],
    ["a key that is not a secret ARN", { [GATEWAY_ENV.catalogSources]: "openai", [GATEWAY_ENV.catalogOpenAiKeySecret]: "sk-live-not-an-arn" }, GATEWAY_ENV.catalogOpenAiKeySecret],
  ])("stops at start for %s", (_n, env, variable) => { expect(() => readCatalogJobConfig({ ...env }, "us-east-1", fail)).toThrow(variable); });
});
