// THE SHAPE OF A REVIEWER'S REPLY, as a JSON schema a Claude model can be held to (OP 1228, step 2). The test review's, the kind review's and the grown tier's code and security reviews' (OP 1229) replies have one. The schema is the format the prompt already asks for (`testReviewPrompt`,
// `kindReviewPrompt`, `grownReviewPrompt`), key for key and in the prompt's order; it adds nothing to it and takes nothing out that the readers accept.
//
// WHAT IT IS NOT  It is no reader. A reply that matches it is still read by the same strict reader (`outcomesOfReply`, `kindOutcomesOfReply`, `oneReview`), and nothing that reader refuses becomes easier to reach: the schema only keeps a Claude model
//                 from writing text that is not the format (a quote in a reason ends a string early, a sentence after the list). It sets no default, carries no description and names no value as the likely one, so it cannot lean the answer.
// WHAT IT ADMITS  Every reply the readers accept when the model followed the prompt: any `reason`, either `pass`, a `kind` or none, a `doubt` or none, `line` a string or null, `masked` either way, empty lists, any `id` (the readers drop the
//                 ids nobody asked), and an answer for fewer or more ids than were asked. It leaves out what the readers accept only by accident and the prompt never asks for (a `gap` the reader drops from `checks`, extra keys inside a
//                 condition or member entry, a `kind` that is not one of the six): `tests/unit/review-reply-schemas-1228.test.ts` lists them and keeps the list exact.
// WHAT IT NEEDS  Claude's structured outputs (`output_config.format`): every object closed (`additionalProperties: false`), no length or count limits (the readers keep those), nothing recursive. The schema is a constant: the same bytes on
//                every call, so the provider's compiled copy of it is found again. A change to one byte is a new schema to compile (the first use can take about 90 seconds, so keep it fixed).
import { REQUIREMENT_KINDS } from "@agentx/contracts";

/** What rides in a request's `output_config.format`. */
export interface ReplyFormat { readonly type: "json_schema"; readonly schema: Readonly<Record<string, unknown>> }

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === "object") for (const inner of Object.values(value)) deepFreeze(inner);
  return Object.freeze(value);
};

/** An object whose keys are all listed: `required` ones first in the prompt's order, the optional ones after their place in the prompt. */
const closed = (properties: Record<string, unknown>, required: readonly string[]) => ({ type: "object", properties, required: [...required], additionalProperties: false });
const ANSWER = closed({ pass: { type: "boolean" }, reason: { type: "string" } }, ["pass", "reason"]);
const KIND = { type: "string", enum: [...REQUIREMENT_KINDS] };
const LINE = { type: ["string", "null"] };
const list = (items: unknown) => ({ type: "array", items });

/** One requirement's answer; `more` is what a review that shows several plan-check doubts of one requirement adds after `doubt`. */
const testAnswer = (more: Record<string, unknown> = {}) => closed({
  id: { type: "string" },
  checks: ANSWER,
  failsForRightReason: ANSWER,
  real: ANSWER,
  kind: KIND,
  doubt: ANSWER,
  ...more,
  conditions: list(closed({ condition: { type: "string" }, line: LINE }, ["condition", "line"])),
  members: list(closed({ member: { type: "string" }, line: LINE, masked: { type: "boolean" } }, ["member", "line", "masked"])),
}, ["id", "checks", "failsForRightReason", "real", "conditions", "members"]);

/** The test review's reply: `{"answers": [{id, checks, failsForRightReason, real, kind, doubt?, conditions, members}]}`. `kind` and `doubt` are optional because the reader reads an answer without them (no kind: the stricter rule; no doubt: it holds). */
export const TEST_REVIEW_FORMAT: ReplyFormat = deepFreeze({
  type: "json_schema" as const,
  schema: closed({ answers: list(testAnswer()) }, ["answers"]),
});

/** Owner 2026-12-30: the reply when a requirement of the call is shown several plan-check doubts: the same, and `doubts: [{n, pass, reason}]`, one answer for each. Its own constant, sent only then, so every other call's bytes stay as they were. */
export const TEST_REVIEW_DOUBTS_FORMAT: ReplyFormat = deepFreeze({
  type: "json_schema" as const,
  schema: closed({ answers: list(testAnswer({ doubts: list(closed({ n: { type: "integer" }, pass: { type: "boolean" }, reason: { type: "string" } }, ["n", "pass", "reason"])) })) }, ["answers"]),
});

/** The kind review's reply: `{"answers": [{id, kind, says?}]}`; `says` only for a file-text row. */
export const KIND_REVIEW_FORMAT: ReplyFormat = deepFreeze({
  type: "json_schema" as const,
  schema: closed({ answers: list(closed({ id: { type: "string" }, kind: KIND, says: ANSWER }, ["id", "kind"])) }, ["answers"]),
});

/** The grown tier's code and security reviews' reply: `{"findings": [{text, mustFix}]}`, both keys always there (the reader refuses an answer without one). */
export const GROWN_REVIEW_FORMAT: ReplyFormat = deepFreeze({
  type: "json_schema" as const,
  schema: closed({ findings: list(closed({ text: { type: "string" }, mustFix: { type: "boolean" } }, ["text", "mustFix"])) }, ["findings"]),
});
