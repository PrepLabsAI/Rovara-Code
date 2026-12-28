// OP-FIX-PROOFWORDS 1227 (item 5): the words of a `hasName` measure check (an accessible name the page must give an element) named the element and never the name it must have, so the plan card, the coder's line and the reviewer's
// `says` all read "checks the accessible name of button "Save"" for a check that asks for "Save order": a reader (and the independent reviewer) could not tell what was checked. `hasRole` names its role; now `hasName` names its name.
import { describe, expect, it } from "vitest";
import { PageMeasureCheckSchema, pageMeasureCheckLine, pageMeasureCheckSentence, pageMeasureExpectationWords } from "@agentx/contracts";

const check = (name: string) => PageMeasureCheckSchema.parse({ id: "pm1", proves: ["1"], route: "/orders", expect: [{ kind: "accessible", test: { op: "hasName", by: { role: "button", name: "Save" }, name } }] });

describe("the words of a hasName check name the name that is checked", () => {
  it("in the expectation's words", () => {
    expect(pageMeasureExpectationWords(check("Save order").expect[0]!)).toBe('checks the accessible name of button "Save": "Save order"');
  });
  it("in the plan card's sentence and the coder's line", () => {
    expect(pageMeasureCheckSentence(check("Save order"))).toContain('"Save order"');
    expect(pageMeasureCheckLine(check("Save order"))).toContain('checks the accessible name of button "Save": "Save order"');
  });
  it("two checks for different names read differently", () => {
    expect(pageMeasureExpectationWords(check("Save order").expect[0]!)).not.toBe(pageMeasureExpectationWords(check("Cancel order").expect[0]!));
  });
  it("hasRole keeps its words", () => {
    const role = PageMeasureCheckSchema.parse({ id: "pm2", proves: ["1"], route: "/", expect: [{ kind: "accessible", test: { op: "hasRole", by: { text: "Orders" }, role: "heading" } }] });
    expect(pageMeasureExpectationWords(role.expect[0]!)).toBe('checks "Orders" is a heading');
  });
});
