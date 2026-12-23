// BV9 calibration, the picture script (12-22): a cell's own page (`path`) and the drop of a twin whose old and new pictures are byte-identical (`scripts/vision-calibration.ts`).
import { describe, expect, it } from "vitest";
import { cellPathOf, twinDropped } from "../../scripts/vision-calibration.js";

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
});
