// Tool schemas as Anthropic-on-Bedrock accepts them (InvokeModel for a Claude id, on Rovara's own account and on a company's own).
//
// A tool sent with `strict: true` is compiled into a grammar, and the API limits the strict schemas of ONE request together: at most 20 strict tools, 24 optional
// parameters and 16 parameters with a union (an `anyOf` or a `type` array). Past that Bedrock answers a ValidationException ("Schemas contains too many parameters
// with union types (44 ...) ... limit: 16"). Source: https://platform.claude.com/docs/en/build-with-claude/structured-outputs (Schema complexity limits).
// Non-strict tools are not counted.
//
// Those counts are not the whole rule. The API (and Bedrock with it) also holds the COMPILED GRAMMAR of the strict tools to a size it does not publish: Anthropic's page says
// "there are additional internal limits on the compiled grammar size" (a 400 "Schema is too complex for compilation"), and Bedrock answers a ValidationException "The compiled
// grammar is too large, which would cause performance issues. Simplify your tool schemas or reduce the number of strict tools." (beta 2026-12-08: submit_requirements, 18 optional
// parameters in all but 16 of them in ONE object (the evidence item), so within every count above). The page names what makes a grammar big: "Each optional parameter roughly doubles a portion of the grammar's
// state space", and nested objects with optional fields compound it. The size is not published, so it is estimated here, on the safe side (`grammarCost`), and held to a budget: a
// strict tool over the per-tool budget, or strict tools together over the request's, lose `strict` (the biggest first), like a tool over a count. Past that the gateway also sends a
// request the provider still refuses for its grammar ONCE more without `strict` (`withoutStrict`, server.ts): the safety net for a size the estimate got wrong.
//
// Where the unions come from: Pi, asked for strict sampling on an answer tool (`constrainedSampling: prefer`, structured-answer.ts), makes the schema "strict" the
// OpenAI way: EVERY optional property becomes required and nullable (`anyOf: [x, {type: "null"}]`). submit_plan alone is 42 such unions on the wire. Anthropic's strict
// mode does not need that (it supports optional properties), so the rewrite below undoes it. Connector and source tools bring their own schemas too (a vendor's
// MCP server writes `type: ["string", "null"]` for optional fields), which the same rewrite makes plain.
//
// What it does to the request's tools (names, descriptions and what any non-null value means stay as they were):
//   1. Every tool's `input_schema`: `type: [x, "null"]` and `anyOf|oneOf: [x, {type:"null"}]` become x; a property that was required and nullable is no longer required
//      (the model leaves it out where it would have sent null); an `anyOf|oneOf` whose every entry is only a const or an enum becomes one `enum`.
//   2. If the strict tools STILL exceed a limit above, `strict` is taken off the biggest strict tool (the later one on a tie), one at a time, until they fit. That
//      tool is then an ordinary tool: Pi still checks its arguments, and an answer tool already has its refusal and text fallbacks (structured-answer.ts).
// Pure and deterministic: the same tools give the same bytes (a prompt cache is not disturbed), and nothing is mutated. Used by invokeCall (Rovara's AI and a company's own
// Bedrock) and by anthropicKeyCall (a company's own Anthropic key: the same limits hold on the Messages API; Anthropic docs, "Structured outputs", "Schema complexity limits").

type Json = Record<string, unknown>;

/** The API's limits over all the strict tools of one request (see the header). */
export const STRICT_TOOL_LIMITS = Object.freeze({ tools: 20, optional: 24, unions: 16 });
/**
 * Our own budget for the estimated grammar size (`grammarCost`), on the safe side of a limit nobody publishes. Read against the real tools (tests/contract/bedrock-grammar-size.test.ts): Pi's coding
 * tools (read, bash, edit, write) cost 3 to 7 each (20 together, a coding step that Bedrock accepts); every other tool Rovara writes costs under 160 whether strict or not (a review, the understanding tool);
 * the requirements, design and plan tools carry an evidence object of 16 optional parameters and cost over 65,000 (Bedrock refused the requirements tool). So the budget sits far from both: one object with
 * up to 8 optional parameters still fits (2 ** 8 = 256), 9 or more does not. A strict tool over `tool` is an ordinary tool (Pi still checks its arguments); strict tools together over `total` lose `strict`, biggest first.
 */
export const STRICT_GRAMMAR_BUDGET = Object.freeze({ tool: 512, total: 1024 });
/** A schema nested deeper than this is left as it is (a tool schema is never this deep; this bounds the walk). */
const DEPTH_MAX = 64;

/** What the limits count in a request's strict tools (and, for `unionsAll`, the unions in every tool). */
export interface StrictComplexity { strictTools: number; optional: number; unions: number }
export interface ToolSchemaReport { before: StrictComplexity; after: StrictComplexity; /** The names of the tools that were no longer strict. */ unstrict: string[] }

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isNullSchema = (value: unknown): boolean => isObject(value) && (value.type === "null" || (Object.hasOwn(value, "const") && value.const === null));
const isUnion = (node: Json): boolean => Array.isArray(node.type) || Array.isArray(node.anyOf) || Array.isArray(node.oneOf);

/** The keywords whose value is one schema, a list of schemas or a map of schemas. Everything else (enum, const, default, examples, required...) is data, never walked. */
const SCHEMA_KEYS = ["items", "additionalProperties", "additionalItems", "contains", "propertyNames", "not", "if", "then", "else", "unevaluatedProperties", "unevaluatedItems"] as const;
const SCHEMA_LIST_KEYS = ["allOf", "anyOf", "oneOf", "prefixItems", "items"] as const;
const SCHEMA_MAP_KEYS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"] as const;

/** A copy of the node with `f` applied to each schema it holds, in a fixed order (properties in their own order). */
function mapChildren(node: Json, f: (child: unknown, key: string) => unknown): Json {
  const out: Json = { ...node };
  for (const key of SCHEMA_KEYS) if (isObject(node[key])) out[key] = f(node[key], key);
  for (const key of SCHEMA_LIST_KEYS) if (Array.isArray(node[key])) out[key] = (node[key] as unknown[]).map((child) => f(child, key));
  for (const key of SCHEMA_MAP_KEYS) if (isObject(node[key])) out[key] = Object.fromEntries(Object.entries(node[key]).map(([name, child]) => [name, f(child, `${key}.${name}`)]));
  return out;
}

/** The schemas a node holds, in the same order as mapChildren. */
function childrenOf(node: Json): unknown[] {
  const found: unknown[] = [];
  mapChildren(node, (child) => { found.push(child); return child; });
  return found;
}

/** The number of unions in one schema, the schema itself included. */
function countNode(node: unknown, depth = 0): number {
  if (!isObject(node) || depth > DEPTH_MAX) return 0;
  return (isUnion(node) ? 1 : 0) + childrenOf(node).reduce<number>((sum, child) => sum + countNode(child, depth + 1), 0);
}

/** The unions in the tools of a request, all of them (a `type` array, an `anyOf`; a `oneOf` too, which is the safe side). */
export function countToolUnions(tools: unknown): number {
  if (!Array.isArray(tools)) return 0;
  return tools.reduce<number>((sum, tool) => sum + (isObject(tool) ? countNode(tool.input_schema) : 0), 0);
}

/** The most optional parameters of one object the estimate counts (2 ** 20 is far past any budget; it keeps the number finite). */
const OPTIONAL_EXPONENT_MAX = 20;

/**
 * An estimate of the compiled grammar of one schema, in arbitrary units (see the header; the real size is not published). Each object costs its properties plus 2 ** (its optional parameters), since
 * every optional parameter "roughly doubles a portion of the grammar's state space"; each union costs two per branch (a union is "especially expensive"); each enum value one. Nested schemas add up.
 * Pure and deterministic. Not a prediction of the provider's number: a way to rank schemas and to keep the strict ones far under whatever it is.
 */
export function grammarCost(node: unknown, depth = 0): number {
  if (!isObject(node) || depth > DEPTH_MAX) return 0;
  let cost = 0;
  if (isObject(node.properties)) {
    const names = Object.keys(node.properties);
    const required = Array.isArray(node.required) ? (node.required as unknown[]) : [];
    cost += names.length + 2 ** Math.min(names.filter((name) => !required.includes(name)).length, OPTIONAL_EXPONENT_MAX);
  }
  if (Array.isArray(node.type)) cost += 2 * node.type.length;
  for (const key of ["anyOf", "oneOf"] as const) if (Array.isArray(node[key])) cost += 2 * (node[key] as unknown[]).length;
  if (Array.isArray(node.enum)) cost += node.enum.length;
  return childrenOf(node).reduce<number>((sum, child) => sum + grammarCost(child, depth + 1), cost);
}

interface Normalized { schema: unknown; nullable: boolean }

const omit = (node: Json, key: string): Json => Object.fromEntries(Object.entries(node).filter(([name]) => name !== key));

/** `type: [x, "null"]` as x (and a one-entry type array as its entry): whether null was there, and the type without it. */
function withoutNullType(node: Json): Normalized {
  if (!Array.isArray(node.type)) return { schema: node, nullable: false };
  const all = node.type as unknown[];
  const types = all.filter((type) => type !== "null");
  if (types.length === 0) return { schema: { ...node, type: "null" }, nullable: false };
  const nullable = types.length < all.length;
  const enumerated = nullable && Array.isArray(node.enum) ? (node.enum as unknown[]).filter((value) => value !== null) : undefined;
  return { schema: { ...node, type: types.length === 1 ? types[0] : types, ...(enumerated === undefined || enumerated.length === 0 ? {} : { enum: enumerated }) }, nullable };
}

/** An entry that is only a const or an enum (and words about it): the values it allows, else undefined. */
function constValues(entry: unknown): unknown[] | undefined {
  if (!isObject(entry) || !Object.keys(entry).every((key) => ["const", "enum", "type", "title", "description"].includes(key))) return undefined;
  if (Object.hasOwn(entry, "const")) return [entry.const];
  return Array.isArray(entry.enum) && entry.enum.length > 0 ? (entry.enum as unknown[]) : undefined;
}

const jsonTypeOf = (value: unknown): string => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" ? (Number.isInteger(value) ? "integer" : "number") : typeof value);

/** `anyOf` of consts and enums as one enum, or undefined when an entry is anything else. */
function collapseToEnum(node: Json, key: "anyOf" | "oneOf", entries: readonly unknown[]): Json | undefined {
  const lists = entries.map(constValues);
  if (node.enum !== undefined || node.const !== undefined || lists.some((values) => values === undefined)) return undefined;
  const values = [...new Set((lists as unknown[][]).flat())];
  const types = [...new Set(values.map(jsonTypeOf))];
  const notes = entries.flatMap((entry, index) => {
    const words = (entry as Json).description;
    return typeof words === "string" && words !== "" ? [`${String((lists[index] as unknown[])[0])}: ${words}`] : [];
  });
  const rest = omit(node, key);
  const description = notes.length === 0 ? rest.description : `${typeof rest.description === "string" && rest.description !== "" ? `${rest.description} ` : ""}Values: ${notes.join("; ")}`;
  const typed = rest.type === undefined && types.length === 1 && types[0] !== "null" ? { type: types[0] } : {};
  return { ...rest, ...typed, enum: values, ...(description === undefined ? {} : { description }) };
}

/** The one entry left of a union once its null is gone, merged up into the node (the node's own words win over the entry's). */
function mergeOnlyEntry(node: Json, key: "anyOf" | "oneOf", only: unknown, nullable: boolean): Normalized {
  const rest = omit(node, key);
  if (only === true) return { schema: rest, nullable };
  if (!isObject(only)) return { schema: nullable ? { ...rest, [key]: [only] } : node, nullable };
  const description = typeof rest.description === "string" && rest.description !== "" ? rest.description : only.description;
  return { schema: { ...rest, ...only, ...(typeof description === "string" ? { description } : {}) }, nullable };
}

/** An `anyOf` or `oneOf` without its null entry; one entry left is that entry; consts and enums become one enum. */
function flattenUnion(node: Json, key: "anyOf" | "oneOf"): Normalized {
  const entries = node[key] as unknown[];
  const kept = entries.filter((entry) => !isNullSchema(entry));
  const nullable = kept.length < entries.length;
  const rest = omit(node, key);
  if (kept.length === 0) return { schema: entries.length === 0 ? node : { ...rest, type: "null" }, nullable: false };
  if (kept.length === 1) return mergeOnlyEntry(node, key, kept[0], nullable);
  const collapsed = collapseToEnum(node, key, kept);
  if (collapsed !== undefined) return { schema: collapsed, nullable };
  return { schema: nullable ? { ...rest, [key]: kept } : node, nullable };
}

/** The properties of an object that were nullable and required: no longer required (the model omits them where it would have sent null). */
function relaxRequired(node: Json, nullableNames: readonly string[]): Json {
  if (nullableNames.length === 0 || !Array.isArray(node.required)) return node;
  return { ...node, required: (node.required as unknown[]).filter((name) => !nullableNames.includes(name as string)) };
}

/** One schema with the lossless rewrites applied, children first. */
function normalize(schema: unknown, depth = 0): Normalized {
  if (!isObject(schema) || depth > DEPTH_MAX) return { schema, nullable: false };
  const nullableNames: string[] = [];
  let node = mapChildren(schema, (child, key) => {
    const done = normalize(child, depth + 1);
    if (done.nullable && key.startsWith("properties.")) nullableNames.push(key.slice("properties.".length));
    return done.schema;
  });
  node = relaxRequired(node, nullableNames);
  const typed = withoutNullType(node);
  node = typed.schema as Json;
  let nullable = typed.nullable;
  for (const key of ["anyOf", "oneOf"] as const) {
    if (!Array.isArray(node[key])) continue;
    const flat = flattenUnion(node, key);
    node = flat.schema as Json; nullable = nullable || flat.nullable;
  }
  // A one-entry union merged up can leave a type array on the merged node.
  const again = withoutNullType(node);
  return { schema: again.schema, nullable: nullable || again.nullable };
}

/** Properties not listed in `required`, at any depth: what the API calls optional parameters. */
function optionalOf(node: unknown, depth = 0): number {
  if (!isObject(node) || depth > DEPTH_MAX) return 0;
  const own = isObject(node.properties) ? Object.keys(node.properties).filter((name) => !(Array.isArray(node.required) && (node.required as unknown[]).includes(name))).length : 0;
  return childrenOf(node).reduce<number>((sum, child) => sum + optionalOf(child, depth + 1), own);
}

const isStrict = (tool: unknown): tool is Json => isObject(tool) && tool.strict === true && isObject(tool.input_schema);

/** The strict tools of a request, counted the way the API counts them. */
export function strictComplexity(tools: unknown): StrictComplexity {
  const strict = Array.isArray(tools) ? tools.filter(isStrict) : [];
  return { strictTools: strict.length, optional: strict.reduce((sum, tool) => sum + optionalOf(tool.input_schema), 0), unions: strict.reduce((sum, tool) => sum + countNode(tool.input_schema), 0) };
}
const fits = (c: StrictComplexity): boolean => c.strictTools <= STRICT_TOOL_LIMITS.tools && c.optional <= STRICT_TOOL_LIMITS.optional && c.unions <= STRICT_TOOL_LIMITS.unions;
/** The estimated grammar cost of each strict tool (`grammarCost`), in the order of the list. */
const strictCosts = (tools: unknown): number[] => (Array.isArray(tools) ? tools.filter(isStrict).map((tool) => grammarCost(tool.input_schema)) : []);
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
/** Whether the strict tools are within the grammar budget: each one, and all of them together. */
const withinGrammarBudget = (tools: unknown): boolean => { const costs = strictCosts(tools); return costs.every((cost) => cost <= STRICT_GRAMMAR_BUDGET.tool) && sum(costs) <= STRICT_GRAMMAR_BUDGET.total; };
/** Whether the strict tools of a request are within the API's limits (the counts) and Rovara's grammar budget as they are (no rewrite needed to be accepted). */
export const strictToolsFit = (tools: unknown): boolean => fits(strictComplexity(tools)) && withinGrammarBudget(tools);

/**
 * The request's `tools` as Bedrock takes them: every schema made plain, and the strict tools within the API's limits. A list that holds no tool with an
 * `input_schema` (or no list) goes through unchanged, as does a server tool.
 */
export function bedrockSafeTools(tools: unknown): { tools: unknown; report: ToolSchemaReport } {
  const before = strictComplexity(tools);
  if (!Array.isArray(tools)) return { tools, report: { before, after: before, unstrict: [] } };
  let sent: unknown[] = tools.map((tool: unknown): unknown => (isObject(tool) && isObject(tool.input_schema) ? { ...tool, input_schema: normalize(tool.input_schema).schema } : tool));
  const unstrict: string[] = [];
  const dropBiggest = (weigh: (tool: Json) => number): void => {
    // The biggest strict tool (the later one on a tie) stops being strict.
    let biggest = -1; let size = -1;
    sent.forEach((tool, index) => {
      if (!isStrict(tool)) return;
      const weight = weigh(tool);
      if (weight >= size) { biggest = index; size = weight; }
    });
    const tool = sent[biggest] as Json;
    unstrict.push(typeof tool.name === "string" ? tool.name : String(biggest));
    sent = sent.map((entry, index) => (index === biggest ? omit(entry as Json, "strict") : entry));
  };
  // The counts first (unions and optional parameters together decide which tool is the biggest), then the estimated grammar.
  while (!fits(strictComplexity(sent))) dropBiggest((tool) => countNode(tool.input_schema) + optionalOf(tool.input_schema));
  while (!withinGrammarBudget(sent)) dropBiggest((tool) => grammarCost(tool.input_schema));
  return { tools: sent, report: { before, after: strictComplexity(sent), unstrict } };
}

/** Bedrock's and Anthropic's words for a request whose strict tools were refused for their schemas: the grammar too large, a schema too complex to compile, too many union-typed parameters. Read only to classify (never logged or passed on). */
const STRICT_REFUSED_WORDS = /compiled grammar is too large|too complex for compilation|too many parameters with union types/iu;
/** Whether a provider's 400 answer says the strict tools of the request were refused for their schemas (not for anything else in the request). */
export const strictRefused = (status: number, body: Uint8Array | undefined): boolean => status === 400 && body !== undefined && STRICT_REFUSED_WORDS.test(Buffer.from(body).toString("utf8"));

/**
 * The same request body with `strict` taken off every tool, or undefined when no tool of it is strict (the request would be the same: there is nothing to retry). Everything else is as it was. Pi checks every
 * tool's arguments itself, and an answer tool has its refusal and text fallbacks (structured-answer.ts), so a tool that is not strict is still checked; only the provider's own sampling is no longer held to the schema.
 */
export function withoutStrict(bytes: Uint8Array): Buffer | undefined {
  let body: unknown;
  try { body = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { return undefined; }
  if (!isObject(body) || !Array.isArray(body.tools) || !body.tools.some(isStrict)) return undefined;
  return Buffer.from(JSON.stringify({ ...body, tools: body.tools.map((tool: unknown) => (isObject(tool) && tool.strict === true ? omit(tool, "strict") : tool)) }));
}
