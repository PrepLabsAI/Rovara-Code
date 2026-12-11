// Plan section 10 as data (scripts/release-data/security-guards.json): the seven guards, each with the evidence it claims and what is missing. A row cannot claim code that is not there.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface Guard { id: string; title: string; plan: string; state: string; evidence: Array<{ path: string; contains: string }>; missing: string; copy?: string }
const file = JSON.parse(readFileSync("scripts/release-data/security-guards.json", "utf8")) as { schema: number; guards: Guard[] };

describe("the section 10 guard register", () => {
  it("lists the seven guards in order, each with a title, the plan's words and what is missing", () => {
    expect(file.guards.map((g) => g.id)).toEqual(["S1", "S2", "S3", "S4", "S5", "S6", "S7"]);
    for (const g of file.guards) for (const text of [g.title, g.plan, g.missing]) expect(text.trim()).not.toBe("");
  });

  it("uses only the four states, and in_force names nothing missing in Code only if it has evidence", () => {
    for (const g of file.guards) {
      expect(["in_force", "partial", "not_built", "other_lane"]).toContain(g.state);
      if (g.state === "in_force" || g.state === "partial") expect(g.evidence.length).toBeGreaterThan(0);
    }
  });

  it("every evidence row names a file that exists and holds the text claimed", () => {
    for (const g of file.guards) {
      for (const row of g.evidence) {
        expect(existsSync(row.path), `${g.id}: ${row.path} exists`).toBe(true);
        expect(readFileSync(row.path, "utf8"), `${g.id}: ${row.path} holds "${row.contains}"`).toContain(row.contains);
      }
    }
  });

  it("gives Cloud the dialog sentence word for word", () => {
    expect(file.guards.find((g) => g.id === "S6")?.copy).toBe("Use a test key. Never a production key.");
  });
});
