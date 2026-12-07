import { z } from "zod";
import { parseTestChangeLine } from "./test-changes.js";

// FABLE-FIX-DESIGN-1207 2.5 (owner D9): the coder may say that a check Rovara wrote for the plan is itself wrong. It says so in its final message, one line per check:
//   Disputed check: <check id> :: <why the check is wrong>
// The id is one the plan's own checks carry (a fixed id, never free text), the reason is the coder's own words. A disputed check is not sent back again: the person is asked once, with the coder's reason shown as the
// coder's words. No model drops a check; only the person's "Continue without this check" does.

export const DISPUTED_CHECK_PREFIX = "Disputed check:";
/** The most disputes kept, and the most characters of the coder's reason. */
export const DISPUTED_CHECKS_MAX = 8;
export const DISPUTED_CHECK_REASON_MAX = 300;

const reasonText = z.string().trim().min(1).max(DISPUTED_CHECK_REASON_MAX).refine((value) => ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127), { error: "may not contain control characters" });

/** One check the coder disputes: the plan's check id and the coder's words. */
export const StatedCheckDisputeSchema = z.object({ checkId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u), reason: reasonText }).strict();
export type StatedCheckDispute = z.infer<typeof StatedCheckDisputeSchema>;
export const StatedCheckDisputesSchema = z.array(StatedCheckDisputeSchema).max(DISPUTED_CHECKS_MAX);

const oneLine = (value: string, max: number): string => value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, max);

/** The disputes in a coder's final message, one per `Disputed check: <id> :: <why>` line (at most 8, one per id). Anything else in the message is ignored. */
export function statedDisputesOf(message: string | undefined): StatedCheckDispute[] {
  if (message === undefined) return [];
  const out: StatedCheckDispute[] = [];
  for (const row of message.split(/\r?\n/u)) {
    const parsed = parseTestChangeLine(row, DISPUTED_CHECK_PREFIX);
    if (parsed === undefined) continue;
    const checked = StatedCheckDisputeSchema.safeParse({ checkId: parsed.test, reason: oneLine(parsed.text, DISPUTED_CHECK_REASON_MAX) });
    if (checked.success && !out.some((entry) => entry.checkId === checked.data.checkId)) out.push(checked.data);
    if (out.length >= DISPUTED_CHECKS_MAX) break;
  }
  return out;
}
