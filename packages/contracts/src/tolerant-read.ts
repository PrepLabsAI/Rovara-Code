// ONE-PLAN 1210 (PLAN.md section 4, P2 and P4): the pieces of a TOLERANT read. Reads between Rovara's parts, and anything shown to a person, never fail as a whole because one decoration is
// wrong: unknown fields are ignored (callers use `z.looseObject`), a malformed optional member is left out, a bad list item is dropped, and over-long text is shortened. Strict parsing stays
// only at outside boundaries (webhooks, tokens, money writes, tenancy, internet input). Pure zod, browser-safe.
import { z } from "zod";

const ELLIPSIS = "…";

/** Text shortened to `max` characters (code points), never refused for its length: an over-long headline loses its tail, not the card it sits on. */
export function shortText(max: number): z.ZodType<string, unknown> {
  return z.string().transform((value) => {
    const chars = [...value];
    return chars.length <= max ? value : `${chars.slice(0, Math.max(0, max - 1)).join("")}${ELLIPSIS}`;
  });
}

/** An optional member that never invalidates the whole: missing or malformed reads as `undefined`. */
export function maybe<T>(schema: z.ZodType<T, unknown>): z.ZodType<T | undefined, unknown> {
  return schema.optional().catch(undefined);
}

/** A list that never invalidates the whole: a missing or non-array value reads as empty, items that do not parse are dropped, and at most `max` items are kept. */
export function listOf<T>(item: z.ZodType<T, unknown>, max = Number.MAX_SAFE_INTEGER): z.ZodType<T[], unknown> {
  return z.array(z.unknown()).optional().catch(undefined).transform((values) => {
    const kept: T[] = [];
    for (const value of values ?? []) {
      if (kept.length >= max) break;
      const parsed = item.safeParse(value);
      if (parsed.success) kept.push(parsed.data);
    }
    return kept;
  });
}
