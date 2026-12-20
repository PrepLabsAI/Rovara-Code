// REQUIREMENT KIND (Batch B, lane B2; DEEP-CHECK-1215 cluster D). The planner tags each requirement of a coding plan with its kind, with a short reason, instead of the proof table guessing the kind from the requirement's
// words. The kind only picks WHICH proof rule applies to a row; it never lowers a rule's bar (`core/proof/row-kind.ts` in the broker reads it, and a tag that would loosen a rule needs the old reading to agree).
//   behaviour: new or changed behaviour; its test fails on today's code and passes after the change.
//   keep:      behaviour that stays as it is (a refactor, a move); its test of today's behaviour passes before and after.
//   detail:    how the code is written (a file, a helper, where something sits); it never decides its parent.
//   file-text: the text of a file (a document, a comment, a docstring, a constant); a check that reads the file proves it.
//   run-inclusion: the change's new tests are part of the project's own test run ("the clamp tests run as part of npm test"). Only the run record shows it (`run-record-proof.ts`): the project's unchanged test command ran
//              and passed tests from the test file the change added, and the run on the unchanged code could have none of them. No test of the code can show it.
//   placement: where the request asks code or tests to go ("the tests are in test/clamp.test.js"). Only the change's own file list shows it (`placement-proof.ts`): the change adds or edits that exact path. The kind is the planner's
//              tag, confirmed by the independent kind review, never guessed from the words when the proof is read.
// A plan written before this member has no tags: its rows keep the word reading (the fallback). No I/O.

export const REQUIREMENT_KINDS = ["behaviour", "keep", "detail", "file-text", "run-inclusion", "placement"] as const;
export type RequirementKind = (typeof REQUIREMENT_KINDS)[number];

/** The most characters a kind's reason holds: one short line. */
export const REQUIREMENT_KIND_REASON_MAX_CHARS = 160;

/** Spellings that mean exactly one kind (US spelling, snake_case, capitals): read as that kind. Anything else is no tag. */
const KIND_SPELLINGS: Readonly<Record<string, RequirementKind>> = {
  behaviour: "behaviour", behavior: "behaviour",
  keep: "keep",
  detail: "detail",
  filetext: "file-text",
  runinclusion: "run-inclusion",
  placement: "placement",
};

/** The kind a planner wrote, read tolerantly (`behavior`, `File_Text`, `KEEP`); undefined for anything that is not one of the kinds, so an unknown value leaves the row untagged (the word reading), never refuses the plan. */
export function requirementKindOf(value: unknown): RequirementKind | undefined {
  if (typeof value !== "string") return undefined;
  return KIND_SPELLINGS[value.toLowerCase().replace(/[\s_-]/gu, "")];
}
