// The Bedrock tool-schema normaliser (packages/model-gateway/src/bedrock-tool-schema.ts): Bedrock refuses a request with more than 16 union-typed tool
// parameters, so the tools are rewritten without changing what a non-null value means. Pure cases; the routes' use of it is in the model-gateway tests.
import { describe, expect, it } from "vitest";
import { STRICT_GRAMMAR_BUDGET, STRICT_TOOL_LIMITS, bedrockSafeTools, countToolUnions, grammarCost, strictComplexity, strictRefused, strictToolsFit, withoutStrict } from "../../packages/model-gateway/src/bedrock-tool-schema.js";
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
    const done = bedrockSafeTools([strictWireTool("submit_a", 7)]);
    expect(done.tools).toEqual([strictSafeTool("submit_a", 7)]);
    expect(done.report).toEqual({ before: { strictTools: 1, optional: 0, unions: 7 }, after: { strictTools: 1, optional: 7, unions: 0 }, unstrict: [] });
  });

  it("the beta request's shape: strict tools with 28 unions between them. Unions go to 0; the optional limit (24) then takes strict off the later tool only", () => {
    const done = bedrockSafeTools(["a", "b", "c", "d"].map((letter) => strictWireTool(`submit_${letter}`, 7)));
    expect(countToolUnions(done.tools)).toBe(0);
    expect(done.tools).toEqual([strictSafeTool("submit_a", 7), strictSafeTool("submit_b", 7), strictSafeTool("submit_c", 7), strictSafeTool("submit_d", 7, false)]);
    expect(done.report.unstrict).toEqual(["submit_d"]);
    expect(done.report.after).toEqual({ strictTools: 3, optional: 21, unions: 0 });
  });

  it("the original beta request (two strict tools of 22 fields, 44 unions): no union is left and neither tool is strict, the second by the optional limit and the first by the grammar budget", () => {
    const done = bedrockSafeTools([strictWireTool("submit_a", 22), strictWireTool("submit_b", 22)]);
    expect(countToolUnions(done.tools)).toBe(0);
    expect(done.tools).toEqual([strictSafeTool("submit_a", 22, false), strictSafeTool("submit_b", 22, false)]);
    expect(done.report.unstrict).toEqual(["submit_b", "submit_a"]);
    expect(done.report.after).toEqual({ strictTools: 0, optional: 0, unions: 0 });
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

// Beta 2026-12-08: Bedrock refused submit_requirements with "The compiled grammar is too large": 18 optional parameters in all (inside the 24), 16 of them in ONE object.
describe("the grammar budget (STRICT_GRAMMAR_BUDGET): the size of the compiled grammar is not published, so it is estimated and held to a budget", () => {
  /** An object tool with `optional` plain optional string fields, `required` required ones, and a nested object array holding `inner` optional fields. */
  const tool = (name: string, optional: number, inner = 0, strict = true): Record<string, unknown> => ({
    name, description: `The answer ${name}.`, ...(strict ? { strict: true } : {}),
    input_schema: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id: { type: "string" },
        ...Object.fromEntries(Array.from({ length: optional }, (_, index) => [`o${index}`, { type: "string" }])),
        ...(inner === 0 ? {} : { rows: { type: "array", items: { type: "object", required: [], additionalProperties: false, properties: Object.fromEntries(Array.from({ length: inner }, (_, index) => [`i${index}`, { type: "string" }])) } } }),
      },
    },
  });
  const sizeOf = (t: Record<string, unknown>): number => grammarCost(t.input_schema);

  it("costs an object by its properties plus 2 to the power of its optional ones, a union by its branches, an enum by its values, and adds nested schemas up", () => {
    expect(grammarCost({ type: "object", properties: { a: { type: "string" } }, required: ["a"] })).toBe(2);
    expect(grammarCost({ type: "object", properties: { a: { type: "string" }, b: { type: "string" } } })).toBe(2 + 4);
    expect(grammarCost({ type: "string", enum: ["x", "y", "z"] })).toBe(3);
    expect(grammarCost({ anyOf: [{ type: "string" }, { type: "number" }] })).toBe(4);
    expect(grammarCost({ type: "array", items: { type: "object", properties: { a: { type: "string" } } } })).toBe(1 + 2);
    expect(grammarCost("not a schema")).toBe(0);
  });

  it("is what ranks the requirements shape: ONE object of 16 optional fields is a far bigger grammar than 18 optional fields over several objects", () => {
    const flat = tool("flat", 16);
    const spread = tool("spread", 3, 3);
    expect(sizeOf(flat)).toBeGreaterThan(65_000);
    expect(sizeOf(spread)).toBeLessThan(40);
    expect(strictComplexity([flat]).optional).toBeLessThan(STRICT_TOOL_LIMITS.optional);
    expect(strictToolsFit([flat])).toBe(false);
    expect(strictToolsFit([spread])).toBe(true);
  });

  it("takes strict off a tool over the per-tool budget (and only that tool), and keeps its name, words and fields", () => {
    const done = bedrockSafeTools([tool("small", 4), tool("big", 16), tool("also_small", 2, 2)]);
    expect(done.report.unstrict).toEqual(["big"]);
    expect(done.tools).toEqual([tool("small", 4), tool("big", 16, 0, false), tool("also_small", 2, 2)]);
    expect(strictToolsFit(done.tools)).toBe(true);
  });

  it("an object with 8 optional fields still fits; 9 do not (the line is stated, not accidental)", () => {
    expect(sizeOf(tool("eight", 8))).toBeLessThanOrEqual(STRICT_GRAMMAR_BUDGET.tool);
    expect(sizeOf(tool("nine", 9))).toBeGreaterThan(STRICT_GRAMMAR_BUDGET.tool);
    expect(bedrockSafeTools([tool("eight", 8)]).report.unstrict).toEqual([]);
    expect(bedrockSafeTools([tool("nine", 9)]).report.unstrict).toEqual(["nine"]);
  });

  it("the budget is inclusive, to the unit: a tool costing exactly `tool` stays strict and one unit more does not; strict tools costing exactly `total` together all stay strict, one unit more and the later one goes", () => {
    // The stated numbers (a change to them is a decision, not a drift): 8 optional parameters in one object fit, 9 do not.
    expect(STRICT_GRAMMAR_BUDGET).toEqual({ tool: 512, total: 1024 });
    // A plain object of n required fields costs n + 2 ** 0 (no optional one): n = 511 is exactly 512.
    const exact = (name: string, cost: number): Record<string, unknown> => {
      const names = Array.from({ length: cost - 1 }, (_, index) => `f${index}`);
      return { name, description: name, strict: true, input_schema: { type: "object", required: names, additionalProperties: false, properties: Object.fromEntries(names.map((field) => [field, { type: "string" }])) } };
    };
    expect(sizeOf(exact("a", STRICT_GRAMMAR_BUDGET.tool))).toBe(STRICT_GRAMMAR_BUDGET.tool);
    expect(strictToolsFit([exact("a", STRICT_GRAMMAR_BUDGET.tool)])).toBe(true);
    expect(bedrockSafeTools([exact("a", STRICT_GRAMMAR_BUDGET.tool + 1)]).report.unstrict).toEqual(["a"]);
    const half = STRICT_GRAMMAR_BUDGET.total / 2;
    expect(strictToolsFit([exact("a", half), exact("b", half)])).toBe(true);
    expect(bedrockSafeTools([exact("a", half), exact("b", half)]).report.unstrict).toEqual([]);
    expect(bedrockSafeTools([exact("a", half), exact("b", half), exact("c", 2)]).report.unstrict).toEqual(["b"]);
  });

  it("holds the strict tools TOGETHER to the total: the biggest loses strict first, the later one on a tie, until they fit", () => {
    // Wide tools (many plain required fields, no optional one) are far under the per-tool budget and under every count, so only the total can bind: 11 of them cost 101 each, 1111 > 1024.
    const wide = (name: string, fields: number): Record<string, unknown> => {
      const names = Array.from({ length: fields }, (_, index) => `f${index}`);
      return { name, description: name, strict: true, input_schema: { type: "object", required: names, additionalProperties: false, properties: Object.fromEntries(names.map((field) => [field, { type: "string" }])) } };
    };
    const tools = Array.from({ length: 11 }, (_, index) => wide(`t${index}`, 100));
    expect(sum(tools.map(sizeOf))).toBeGreaterThan(STRICT_GRAMMAR_BUDGET.total);
    expect(tools.every((entry) => sizeOf(entry) <= STRICT_GRAMMAR_BUDGET.tool)).toBe(true);
    const done = bedrockSafeTools(tools);
    expect(done.report.unstrict).toEqual(["t10"]);
    expect(strictToolsFit(done.tools)).toBe(true);
    const varied = bedrockSafeTools([wide("a", 100), wide("bigger", 140), ...Array.from({ length: 9 }, (_, index) => wide(`c${index}`, 100))]);
    expect(varied.report.unstrict).toEqual(["bigger"]);
  });

  it("counts only strict tools: any number of non-strict big tools passes untouched", () => {
    const tools = [tool("a", 16, 0, false), tool("b", 16, 0, false)];
    expect(strictToolsFit(tools)).toBe(true);
    const done = bedrockSafeTools(tools);
    expect(done.report.unstrict).toEqual([]);
    expect(done.tools).toEqual(tools);
  });

  it("a request inside the budget is byte for byte what it was (the same tools, the same bytes: a prompt cache is not disturbed)", () => {
    const tools = [tool("a", 4), tool("b", 2, 2)];
    expect(strictToolsFit(tools)).toBe(true);
    expect(JSON.stringify(bedrockSafeTools(tools).tools)).toBe(JSON.stringify(tools));
  });
});

describe("strictRefused and withoutStrict: the safety net's two reads", () => {
  const bytes = (text: string) => Buffer.from(JSON.stringify({ message: text }));
  it("reads Bedrock's grammar words, Anthropic's complexity words and the union words, on a 400 only", () => {
    expect(strictRefused(400, bytes("The compiled grammar is too large, which would cause performance issues. Simplify your tool schemas or reduce the number of strict tools."))).toBe(true);
    expect(strictRefused(400, bytes("Schema is too complex for compilation."))).toBe(true);
    expect(strictRefused(400, bytes("Schemas contains too many parameters with union types (44 parameters with type arrays or anyOf)."))).toBe(true);
    expect(strictRefused(400, bytes("temperature is deprecated for this model"))).toBe(false);
    expect(strictRefused(400, undefined)).toBe(false);
    expect(strictRefused(500, bytes("The compiled grammar is too large"))).toBe(false);
  });
  it("takes strict off every tool and changes nothing else; none strict (or no tools, or not JSON) is undefined: nothing to retry", () => {
    const body = { anthropic_version: "x", max_tokens: 5, messages: [{ role: "user", content: "hi" }], tools: [{ name: "a", strict: true, input_schema: { type: "object" } }, { name: "b", input_schema: { type: "object" } }, { name: "c", strict: false, input_schema: { type: "object" } }] };
    const done = JSON.parse(withoutStrict(Buffer.from(JSON.stringify(body)))!.toString("utf8")) as typeof body;
    expect(done).toEqual({ ...body, tools: [{ name: "a", input_schema: { type: "object" } }, { name: "b", input_schema: { type: "object" } }, { name: "c", strict: false, input_schema: { type: "object" } }] });
    expect(withoutStrict(Buffer.from(JSON.stringify({ ...body, tools: [{ name: "b", input_schema: {} }] })))).toBeUndefined();
    expect(withoutStrict(Buffer.from(JSON.stringify({ messages: [] })))).toBeUndefined();
    expect(withoutStrict(Buffer.from("not json"))).toBeUndefined();
  });
});
const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
