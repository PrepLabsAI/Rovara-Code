import { describe, expect, it } from "vitest";
import { MODEL_DISPLAY_NAME_MAX, MODEL_DISPLAY_NAME_OVERRIDES, modelDisplayName, prettyModelName } from "../../packages/contracts/src/model-display-name.js";
import { MODEL_DISPLAY_NAME_OVERRIDES as GATEWAY_OVERRIDES, prettyModelName as gatewayPretty, gatewayDisplayName } from "../../packages/model-gateway/src/model-display-name.js";

/** One table both copies of the prettifier must read the same (contracts for Code, model-gateway for the catalog). */
export const DISPLAY_NAME_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["us.amazon.ergo-1.0", "Ergo 1.0"],
  ["global.amazon.ergo-1.0", "Ergo 1.0"],
  ["amazon.ergo-1.0", "Ergo 1.0"],
  ["qwen.qwen3-coder-480b-a35b-v1:0", "Qwen3 Coder 480B"],
  ["zai.glm-4.7", "GLM 4.7"],
  ["moonshot.kimi-k2-thinking", "Kimi K2 Thinking"],
  ["claude-haiku-4-5", "Claude Haiku 4.5"],
  ["us.anthropic.claude-haiku-4-5-20251001-v1:0", "Claude Haiku 4.5"],
  ["claude-opus-5-5", "Claude Opus 5.5"],
  ["us.amazon.nova-2-lite-v1:0", "Nova 2 Lite"],
  ["openai.gpt-oss-120b-1:0", "GPT-OSS 120B"],
  ["gpt-5-mini", "GPT 5 Mini"],
  ["deepseek.v3.2", "DeepSeek V3.2"],
  ["minimax.minimax-m2", "MiniMax M2"],
  ["google/gemini-2.5-pro", "Gemini 2.5 Pro"],
  ["deepseek/deepseek-r1:free", "DeepSeek R1 (free)"],
];

describe("friendly model names", () => {
  it.each(DISPLAY_NAME_ROWS)("reads %s as %s", (id, name) => {
    expect(prettyModelName(id)).toBe(name);
  });

  it("the gateway's copy reads every row the same as Code's", () => {
    for (const [id] of DISPLAY_NAME_ROWS) expect(gatewayPretty(id)).toBe(prettyModelName(id));
  });

  it("prefers the provider's own name, and falls back to the prettified id when it is unusable", () => {
    expect(modelDisplayName("us.amazon.ergo-1.0", "Amazon Ergo")).toBe("Amazon Ergo");
    expect(modelDisplayName("us.amazon.ergo-1.0", "  Amazon \n Ergo ")).toBe("Amazon Ergo");
    for (const bad of [undefined, "", "   ", "x".repeat(MODEL_DISPLAY_NAME_MAX + 1), "bad\u0007name"]) expect(modelDisplayName("us.amazon.ergo-1.0", bad)).toBe("Ergo 1.0");
    expect(gatewayDisplayName("us.amazon.ergo-1.0", "Amazon Ergo")).toBe("Amazon Ergo");
    expect(gatewayDisplayName("us.amazon.ergo-1.0", "x".repeat(MODEL_DISPLAY_NAME_MAX + 1))).toBe("Ergo 1.0");
  });

  it("names Ergo from the override map, in both copies, whatever the prettifier would make of it", () => {
    expect(MODEL_DISPLAY_NAME_OVERRIDES["amazon.ergo-1.0"]).toBe("Ergo 1.0");
    expect(GATEWAY_OVERRIDES["amazon.ergo-1.0"]).toBe("Ergo 1.0");
    expect(GATEWAY_OVERRIDES).toEqual(MODEL_DISPLAY_NAME_OVERRIDES);
  });

  it("never returns an empty or over-long name", () => {
    for (const id of ["a", "x".repeat(300), "us.", "-"]) {
      const name = prettyModelName(id);
      expect(name.length).toBeGreaterThan(0);
      expect(name.length).toBeLessThanOrEqual(MODEL_DISPLAY_NAME_MAX);
    }
  });
});
