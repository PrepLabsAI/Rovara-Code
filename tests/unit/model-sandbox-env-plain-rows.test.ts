// PRODUCT-AI S3: the sandbox's variables per product row (freshEvalEnvironment and plainProductVariables). Its own file because model-helper-block.test.ts lets only model-sandbox-env* tests import that module.
import { describe, expect, it } from "vitest";
import { PRODUCT_FAMILIES, PRODUCT_ROWS, PRODUCT_PLAIN_ROWS } from "@agentx/contracts";
import { freshEvalEnvironment } from "../../packages/worker/src/verification/eval-bridged-exec.js";
import { MODEL_DUMMY_KEY, plainProductVariables } from "../../packages/worker/src/model-sandbox-env.js";

const TOKEN = "runtoken0123456789";

describe("the sandbox's variables per row (freshEvalEnvironment)", () => {
  const lines = (text: string) => Object.fromEntries(text.trim().split("\n").map((line) => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)]; }));
  const input = (rowId: string) => ({ rowId, token: TOKEN, side: "new" as const, runs: 1 as const, ids: ["q"], helperIp: "172.30.7.9" });
  const COMMON = ["HOME", "ROVARA_EVAL_SIDE", "ROVARA_EVAL_RUNS", "ROVARA_EVAL_IDS"];
  it("OpenAI and OpenRouter set the OpenAI SDK's base URL (with /v1, the row and the exec's token) and a dummy key; Anthropic its own pair with no /v1", () => {
    const base = `http://rovara-models:8080/p`;
    expect(lines(freshEvalEnvironment(input("openai")))).toMatchObject({ OPENAI_BASE_URL: `${base}/openai/x/${TOKEN}/v1`, OPENAI_API_KEY: MODEL_DUMMY_KEY });
    expect(lines(freshEvalEnvironment(input("openrouter")))).toMatchObject({ OPENAI_BASE_URL: `${base}/openrouter/x/${TOKEN}/v1`, OPENAI_API_KEY: MODEL_DUMMY_KEY });
    expect(lines(freshEvalEnvironment(input("anthropic")))).toMatchObject({ ANTHROPIC_BASE_URL: `${base}/anthropic/x/${TOKEN}`, ANTHROPIC_API_KEY: MODEL_DUMMY_KEY });
  });
  it("AI-STORES V3-4: the project's own address sets the OpenAI SDK's pair (the helper's address with the row `endpoint`, never the customer's address or key); nothing else", () => {
    const env = lines(freshEvalEnvironment(input("endpoint")));
    expect(env).toMatchObject({ OPENAI_BASE_URL: `http://rovara-models:8080/p/endpoint/x/${TOKEN}/v1`, OPENAI_API_KEY: MODEL_DUMMY_KEY });
    expect(Object.keys(env).filter((name) => /LITELLM|BASE_URL|API_KEY|ENDPOINT|HOST/u.test(name)).sort()).toEqual(["OPENAI_API_KEY", "OPENAI_BASE_URL"]);
    expect(Object.values(env).join("\n")).not.toMatch(/https:\/\//u);
  });
  it("each row sets exactly the table's variables plus the box's common ones: nothing of another row, no real key, no Google or AWS name on a plain row", () => {
    for (const row of PRODUCT_ROWS) {
      const names = Object.keys(lines(freshEvalEnvironment(input(row)))).sort();
      expect(names, row).toEqual([...PRODUCT_FAMILIES[row].boxVariables, ...COMMON].sort());
    }
  });
  it("the real gateway token is never in the file (only the exec's own bridge token and the dummy key)", () => {
    for (const row of PRODUCT_PLAIN_ROWS) expect(freshEvalEnvironment({ ...input(row), token: MODEL_DUMMY_KEY })).not.toContain("task-token");
  });
  it("refuses a token or a row that is not plain, and a row that is not a plain-token row for the builder", () => {
    for (const token of ["", "a/b", "../x", "a b", "a\nb=1"]) expect(() => plainProductVariables("openai", token), JSON.stringify(token)).toThrow();
    for (const row of ["gemini", "bedrock", "cohere", "OPENAI", "a b", "__proto__"]) expect(() => plainProductVariables(row, TOKEN), row).toThrow();
  });
});

