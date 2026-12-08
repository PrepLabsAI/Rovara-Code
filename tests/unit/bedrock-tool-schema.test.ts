// The Bedrock tool-schema normaliser (packages/model-gateway/src/bedrock-tool-schema.ts): Bedrock refuses a request with more than 16 union-typed tool
// parameters, so the tools are rewritten without changing what a non-null value means. Pure cases; the routes' use of it is in the model-gateway tests.
import { describe, expect, it } from "vitest";
import { STRICT_TOOL_LIMITS, bedrockSafeTools, countToolUnions, strictComplexity } from "../../packages/model-gateway/src/bedrock-tool-schema.js";
import { safeTool, strictSafeTool, strictWireTool, unionTool, unionTools } from "../support/bedrock-union-tools.js";

const tool = (properties: Record<string, unknown>, required: string[] = [], extra: Record<string, unknown> = {}) => ({ name: "t", description: "d", input_schema: { type: "object", properties, required, ...extra } });
const only = (tools: unknown) => (bedrockSafeTools(tools).tools as Array<{ input_schema: Record<string, unknown> }>)[0]!.input_schema;
const props = (tools: unknown) => only(tools).properties as Record<string, unknown>;

describe("counting", () => {
  it("counts a type array, an anyOf and a oneOf at any depth, and nothing else", () => {
    expect(countToolUnions([unionTool(0)])).toBe(2);
    expect(countToolUnions(unionTools(22))).toBe(44);
    expect(countToolUnions([tool({ a: { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } }, b: { oneOf: [{ type: "string" }, { type: "number" }] } })])).toBe(2);
    expect(countToolUnions([tool({ a: { type: "string", enum: ["x", "y"], default: { anyOf: 1 } }, b: { type: "string", const: "z" } })])).toBe(0);
    expect(countToolUnions("not tools")).toBe(0);
  });

  it("a property NAMED anyOf, type or enum is a property, not a union", () => {
    expect(countToolUnions([tool({ anyOf: { type: "string" }, type: { type: "string" }, oneOf: { type: "string" } })])).toBe(0);
    const out = props([tool({ anyOf: { type: "string" }, type: { type: ["string", "null"] } })]);
    expect(out).toEqual({ anyOf: { type: "string" }, type: { type: "string" } });
  });
});

describe("making nullable parameters plain", () => {
  it("type [x, null] becomes x, in either order, and a required one is no longer required", () => {
    const out = only([tool({ a: { type: ["string", "null"] }, b: { type: ["null", "array"], items: { type: "string" } }, c: { type: "string" } }, ["a", "b", "c"])]);
    expect(out.properties).toEqual({ a: { type: "string" }, b: { type: "array", items: { type: "string" } }, c: { type: "string" } });
    expect(out.required).toEqual(["c"]);
  });

  it("anyOf and oneOf [x, null] become x, keeping the words and every constraint of x", () => {
    const out = props([tool({
      a: { anyOf: [{ type: "string", minLength: 1 }, { type: "null" }], description: "the a" },
      b: { oneOf: [{ type: "integer", minimum: 1, description: "inner" }, { const: null }] },
    })]);
    expect(out).toEqual({ a: { type: "string", minLength: 1, description: "the a" }, b: { type: "integer", minimum: 1, description: "inner" } });
  });

  it("works through arrays, objects and definitions at any depth", () => {
    const out = only([tool({ list: { type: "array", items: { type: "object", properties: { n: { type: ["number", "null"] } }, required: ["n"] } } }, [], { $defs: { x: { anyOf: [{ type: "string" }, { type: "null" }] } } })]);
    expect(countToolUnions([{ input_schema: out }])).toBe(0);
    expect(((out.properties as Record<string, { items: { required: string[] } }>).list!).items.required).toEqual([]);
    expect(out.$defs).toEqual({ x: { type: "string" } });
  });

  it("keeps a real union of several types (only the null is taken out) and an enum without its null", () => {
    expect(props([tool({ a: { type: ["string", "number", "null"] }, b: { type: ["string", "null"], enum: ["x", null] } })])).toEqual({ a: { type: ["string", "number"] }, b: { type: "string", enum: ["x"] } });
  });

  it("a one-entry type array is its entry, and an all-null union stays null", () => {
    expect(props([tool({ a: { type: ["string"] }, b: { type: ["null"] }, c: { anyOf: [{ type: "null" }] } })])).toEqual({ a: { type: "string" }, b: { type: "null" }, c: { type: "null" } });
  });
});

describe("a union of consts is one enum", () => {
  it("anyOf and oneOf of const strings, and of enums, become one enum with a type", () => {
    const out = props([tool({
      a: { anyOf: [{ const: "open" }, { const: "closed" }, { const: "all" }], description: "the state" },
      b: { oneOf: [{ type: "string", const: "x" }, { type: "string", enum: ["y", "z"] }] },
      c: { anyOf: [{ const: 1 }, { const: 2 }] },
    })]);
    expect(out).toEqual({ a: { type: "string", enum: ["open", "closed", "all"], description: "the state" }, b: { type: "string", enum: ["x", "y", "z"] }, c: { type: "integer", enum: [1, 2] } });
  });

  it("keeps each value's own words in the description, and drops a null value (the parameter is optional)", () => {
    const out = props([tool({ a: { anyOf: [{ const: "asc", description: "oldest first" }, { const: "desc", description: "newest first" }, { type: "null" }], description: "order" } }, ["a"])]);
    expect(out).toEqual({ a: { type: "string", enum: ["asc", "desc"], description: "order Values: asc: oldest first; desc: newest first" } });
  });

  it("a union of objects or of plain types is not collapsed", () => {
    const objects = { anyOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "object", properties: { b: { type: "string" } } }] };
    expect(props([tool({ a: objects })])).toEqual({ a: objects });
    expect(props([tool({ a: { anyOf: [{ type: "string" }, { type: "number" }] } })])).toEqual({ a: { anyOf: [{ type: "string" }, { type: "number" }] } });
  });
});

describe("the strict-tool limits (20 tools, 24 optional parameters, 16 unions, over all strict tools of a request)", () => {
  it("passes the tools through untouched when there is no union and no strict tool, and changes nothing", () => {
    const tools = [safeTool(0), safeTool(1)];
    const done = bedrockSafeTools(tools);
    expect(done.tools).toEqual(tools);
    expect(done.report).toEqual({ before: { strictTools: 0, optional: 0, unions: 0 }, after: { strictTools: 0, optional: 0, unions: 0 }, unstrict: [] });
  });

  it("vendor tools with 44 unions (not strict) become none, keeping names, descriptions and meaning", () => {
    const done = bedrockSafeTools(unionTools(22));
    expect(countToolUnions(done.tools)).toBe(0);
    expect(done.tools).toEqual(Array.from({ length: 22 }, (_, index) => safeTool(index)));
  });

  it("the shape Pi gives a strict answer tool (every field required and nullable) becomes optional plain fields, and stays strict when it fits", () => {
    const done = bedrockSafeTools([strictWireTool("submit_a", 12)]);
    expect(done.tools).toEqual([strictSafeTool("submit_a", 12)]);
    expect(done.report).toEqual({ before: { strictTools: 1, optional: 0, unions: 12 }, after: { strictTools: 1, optional: 12, unions: 0 }, unstrict: [] });
  });

  it("the beta request: two strict tools with 44 unions between them. Unions go to 0; the optional limit (24) then takes strict off the later tool only", () => {
    const done = bedrockSafeTools([strictWireTool("submit_a", 22), strictWireTool("submit_b", 22)]);
    expect(countToolUnions(done.tools)).toBe(0);
    expect(done.tools).toEqual([strictSafeTool("submit_a", 22), strictSafeTool("submit_b", 22, false)]);
    expect(done.report.unstrict).toEqual(["submit_b"]);
    expect(done.report.after).toEqual({ strictTools: 1, optional: 22, unions: 0 });
  });

  it("a strict tool that cannot fit alone is no longer strict; the other strict tools stay", () => {
    const done = bedrockSafeTools([strictWireTool("small", 3), strictWireTool("huge", STRICT_TOOL_LIMITS.optional + 1)]);
    expect(done.report.unstrict).toEqual(["huge"]);
    expect(strictComplexity(done.tools)).toEqual({ strictTools: 1, optional: 3, unions: 0 });
  });

  it("more than 20 strict tools: strict comes off until 20 are left", () => {
    const tools = Array.from({ length: 23 }, (_, index) => strictWireTool(`t${index}`, 1));
    const done = bedrockSafeTools(tools);
    expect(strictComplexity(done.tools).strictTools).toBe(STRICT_TOOL_LIMITS.tools);
    expect(done.report.unstrict).toEqual(["t22", "t21", "t20"]);
  });

  it("real unions inside a strict tool (a discriminated union of objects) are kept while they fit, and count against the 16", () => {
    const real = { name: "r", description: "d", strict: true, input_schema: { type: "object", required: ["v"], additionalProperties: false, properties: { v: { anyOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "object", properties: { b: { type: "string" } } }] } } } };
    const done = bedrockSafeTools([real]);
    expect(done.tools).toEqual([real]);
    expect(done.report.after).toEqual({ strictTools: 1, optional: 2, unions: 1 });
  });

  it("does not change its input, gives the same answer twice, and is a fixed point", () => {
    const tools = [strictWireTool("a", 22), strictWireTool("b", 22), ...unionTools(3)];
    const frozen = JSON.stringify(tools);
    const once = bedrockSafeTools(tools);
    expect(JSON.stringify(tools)).toBe(frozen);
    expect(JSON.stringify(bedrockSafeTools(tools).tools)).toBe(JSON.stringify(once.tools));
    expect(bedrockSafeTools(once.tools).tools).toEqual(once.tools);
  });

  it("anything that is not a tool with an input_schema (a server tool, a malformed entry) goes through", () => {
    const tools = [{ type: "web_search_20250305", name: "web_search" }, "junk", null, unionTool(0)];
    const done = bedrockSafeTools(tools);
    expect((done.tools as unknown[]).slice(0, 3)).toEqual(tools.slice(0, 3));
    expect(countToolUnions(done.tools)).toBe(0);
    expect(bedrockSafeTools(undefined).tools).toBeUndefined();
  });
});
