import { Type } from "typebox";

/**
 * A string that is one of `values`, written as `enum` and not as an anyOf of literals: Bedrock refuses a request whose tools hold more than 16 anyOf/type-array
 * parameters (packages/model-gateway/src/bedrock-tool-schema.ts), and an anyOf of literals is one of them. Same values accepted, same validation.
 */
export const oneOfStrings = <const T extends readonly string[]>(values: T, options: { description?: string } = {}) => Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
