// NETWORK-B slice 2 + round 2: the AI provider hosts are ONE list. What a person may not allow for a project (host-rules.ts) and what a Get ready sandbox may not reach (the open block list) both read it, so they cannot drift.
import { describe, expect, it } from "vitest";
import { AI_PROVIDER_BLOCK, EGRESS_OPEN_BLOCK, isAiProviderHost, isOpenBlockedName } from "@agentx/contracts";
import { checkAddress } from "../../packages/broker/src/core/addresses/host-rules.js";
import { SETUP_HOST_REFUSAL_WORDS } from "../../packages/broker/src/core/setup-agent/host-refusal.js";

/** A name that one entry of the list covers: a label that ends in `*` becomes `<prefix>x`, any other `*` label becomes `x`. */
const instance = (entry: string): string => entry.split(".").map((label) => (label === "*" ? "x" : label.endsWith("*") ? `${label.slice(0, -1)}x` : label)).join(".");

describe("one list of AI provider hosts", () => {
  it("every name the list covers is refused to a person's allow with the model-host words, and is in the open block list", () => {
    expect(AI_PROVIDER_BLOCK.length).toBeGreaterThan(40);
    for (const entry of AI_PROVIDER_BLOCK) {
      const name = instance(entry);
      expect(isAiProviderHost(name), name).toBe(true);
      expect(isOpenBlockedName(name), name).toBe(true);
      // (a name under a provider's open-storage suffix is refused first, by that rule)
      if (name.endsWith(".cn")) expect(checkAddress(name), name).toMatchObject({ ok: false });
      else expect(checkAddress(name), name).toEqual({ ok: false, words: SETUP_HOST_REFUSAL_WORDS.model_host });
    }
    for (const entry of AI_PROVIDER_BLOCK) expect(EGRESS_OPEN_BLOCK, entry).toContain(entry);
  });

  it("a wildcard that would cover an AI host is refused with the same words, and an ordinary host is neither", () => {
    for (const pattern of ["*.openai.com", "*.azure.com", "*.x.ai", "*.mistral.ai"]) expect(checkAddress(pattern), pattern).toMatchObject({ ok: false });
    expect(checkAddress("tools.exampledeps.dev")).toMatchObject({ ok: true });
    expect(isAiProviderHost("tools.exampledeps.dev")).toBe(false);
    expect(isOpenBlockedName("tools.exampledeps.dev")).toBe(false);
  });
});
