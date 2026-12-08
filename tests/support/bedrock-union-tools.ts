// Tool lists shaped like what a vendor's MCP server sends: every optional field written as a union with null, as Go and zod servers do. Used by the Bedrock tool-union tests.

/** One Anthropic tool whose input schema has exactly two unions: a nullable array (a type array) and a nullable string (an anyOf with null). */
export function unionTool(index: number): Record<string, unknown> {
  return {
    name: `vendor__tool_${index}`,
    description: `Tool ${index}.`,
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "the item" },
        labels: { type: ["null", "array"], items: { type: "string" }, description: "labels to set" },
        note: { anyOf: [{ type: "string" }, { type: "null" }], description: "a note" },
      },
      required: ["id", "labels"],
      additionalProperties: false,
    },
  };
}

/** `count` tools of two unions each: 44 unions with 22 tools, the figure Bedrock refused in beta. */
export const unionTools = (count = 22): Array<Record<string, unknown>> => Array.from({ length: count }, (_, index) => unionTool(index));

/** The same tools as they must be sent: no union left, `labels` an array that is no longer required, `note` a string. */
export function safeTool(index: number): Record<string, unknown> {
  return {
    name: `vendor__tool_${index}`,
    description: `Tool ${index}.`,
    input_schema: {
      type: "object",
      properties: { id: { type: "string", description: "the item" }, labels: { type: "array", items: { type: "string" }, description: "labels to set" }, note: { type: "string", description: "a note" } },
      required: ["id"],
      additionalProperties: false,
    },
  };
}

/** A strict tool as Pi sends it (constrained-sampling.js, makeStrictJsonSchema): every optional field made required and nullable, so `fields` fields are `fields` unions. */
export function strictWireTool(name: string, fields: number): Record<string, unknown> {
  const names = Array.from({ length: fields }, (_, index) => `f${index}`);
  return {
    name, description: `The answer ${name}.`, strict: true,
    input_schema: { type: "object", properties: Object.fromEntries(names.map((field) => [field, { anyOf: [{ type: "string", description: field }, { type: "null" }] }])), required: names, additionalProperties: false },
  };
}

/** The same tool as it must be sent: the fields optional and plain, still strict unless `strict` is false. */
export function strictSafeTool(name: string, fields: number, strict = true): Record<string, unknown> {
  const names = Array.from({ length: fields }, (_, index) => `f${index}`);
  return {
    name, description: `The answer ${name}.`, ...(strict ? { strict: true } : {}),
    input_schema: { type: "object", properties: Object.fromEntries(names.map((field) => [field, { type: "string", description: field }])), required: [], additionalProperties: false },
  };
}
