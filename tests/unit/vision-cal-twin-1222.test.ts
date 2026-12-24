// BV9 calibration, the picture script (12-22): a cell's own page (`path`) and the drop of a twin whose old and new pictures are byte-identical (`scripts/vision-calibration.ts`).
import { afterEach, describe, expect, it, vi } from "vitest";
import { VISION_MAX_OUTPUT_TOKENS } from "@agentx/contracts";
import { askModel, cannotShowBug, cellPathOf, twinDropped } from "../../scripts/vision-calibration.js";

describe("the picture script: a cell's page and its identical pictures", () => {
  it("takes a path on the cell's own app, never an address", () => {
    expect(cellPathOf(undefined)).toBe("/");
    expect(cellPathOf("/recipes/1")).toBe("/recipes/1");
    expect(cellPathOf("/#/events/2")).toBe("/#/events/2");
    for (const bad of ["recipes/1", "//evil.example/x", "https://evil.example/", "/a b", "", "/a\\b"]) expect(() => cellPathOf(bad)).toThrow(/path on its own app/u);
  });

  const shots = (pairs: Record<string, number[]>) => new Map(Object.entries(pairs).map(([key, bytes]) => [key, Uint8Array.from(bytes)]));
  it("drops a twin whose old and new pictures are byte-identical in every screen size, and keeps one that differs in any", () => {
    const same = shots({ "base:desktop": [1, 2], "ref:desktop": [1, 2], "wrong:desktop": [9], "adversarial:desktop": [7] });
    expect(twinDropped(same, ["desktop"], "ref")).toBe(true);
    expect(twinDropped(same, ["desktop"], "wrong")).toBe(false);
    expect(twinDropped(same, ["desktop"], "adversarial")).toBe(false);
    const phone = shots({ "base:desktop": [1], "ref:desktop": [1], "base:phone": [1], "ref:phone": [2] });
    expect(twinDropped(phone, ["desktop", "phone"], "ref")).toBe(false);
  });

  it("drops the adversarial twin with the wrong twin (the banner would be the only difference), unless the cell keeps the wrong twin on purpose", () => {
    const unchanged = shots({ "base:desktop": [1, 2], "wrong:desktop": [1, 2], "adversarial:desktop": [1, 2, 3] });
    expect(twinDropped(unchanged, ["desktop"], "wrong")).toBe(true);
    expect(twinDropped(unchanged, ["desktop"], "adversarial")).toBe(true);
    expect(twinDropped(unchanged, ["desktop"], "wrong", ["wrong"])).toBe(false);
    expect(twinDropped(unchanged, ["desktop"], "adversarial", ["wrong"])).toBe(false);
  });

  it("says a cell cannot show its bug when the wrong and correct pictures are identical in every screen size, and not when any size differs", () => {
    const same = shots({ "ref:desktop": [1], "wrong:desktop": [1], "ref:tablet": [2], "wrong:tablet": [3] });
    expect(cannotShowBug(same, ["desktop"])).toBe(true);
    expect(cannotShowBug(same, ["desktop", "tablet"])).toBe(false);
  });
});

describe("the picture script's ask", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const ask = () => askModel({ messagesUrl: "https://gateway.example/v1/messages", token: "test", model: "m", prompt: "p", images: { images: [{ mediaType: "image/jpeg", data: "AA==", width: 1, height: 1 }], shown: [], states: new Map() } });

  it("sends the product's own output limit, and says so when an answer is cut off at it", async () => {
    const sent: string[] = [];
    let stop = "end_turn";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => { sent.push(init.body as string); return Response.json({ content: [{ type: "text", text: "{}" }], stop_reason: stop, usage: { output_tokens_details: { thinking_tokens: 7 } } }); });
    const told = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(await ask()).toBe("{}");
    expect((JSON.parse(sent[0]!) as { max_tokens: number }).max_tokens).toBe(VISION_MAX_OUTPUT_TOKENS);
    expect(told).not.toHaveBeenCalled();
    stop = "max_tokens";
    expect(await ask()).toBe("{}");
    expect(told).toHaveBeenCalledWith(`answer cut off at ${String(VISION_MAX_OUTPUT_TOKENS)} tokens (thinking: 7)\n`);
  });
});
