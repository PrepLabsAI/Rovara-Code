// The ONE caveat model (PROOF-NOTES-CONTRACT-1213, owner of the model: lane PROOF-RULES). A note is one fixed sentence shown beside a verdict. A note NEVER changes a verdict: the verdict says what is proven, a note says what a person
// should know beside it. Every lane that has a caveat (a fake answered, a service could not start, the clean proof run was not used, a prompt check could not run, a page check could not run) adds a KIND and its words HERE and
// calls `proofNote` or `caveatNotes`; it never adds a mark, a field or a sentence of its own. Words are plain, one sentence, no trailing full stop, never check output or file text: `detail` is a short phrase from a closed set.

export const PROOF_NOTE_KINDS = ["could_not_run", "matched_by_reviewer", "fake", "service_not_started", "not_clean", "prompt_check", "stand_in_sign_in", "process_not_by_test", "suite_pass_not_by_check", "implementation_detail", "doubted_not_counted"] as const;
export type ProofNoteKind = (typeof PROOF_NOTE_KINDS)[number];

/** The kinds a CHECK can carry as a caveat (`matched_by_reviewer` belongs to the requirement's test match, `implementation_detail` to the requirement's place under its parent and `doubted_not_counted` to the separate proof that stands beside the doubted check, not to a check). */
export type CaveatKind = Exclude<ProofNoteKind, "matched_by_reviewer" | "implementation_detail" | "doubted_not_counted">;

/** What a check carries that a person should know when it is evidence of a requirement. `failed`: a fake- or AI-answered check failed (it never counts against a requirement another test proved). */
export interface CheckCaveat { kind: CaveatKind; detail?: string | undefined; failed?: boolean | undefined }

/** The most notes a requirement or a check carries on the record. */
export const PROOF_NOTES_MAX = 5;

const CHECK_WORDS: Readonly<Record<string, string>> = { page: "the page check", signed_in: "the signed-in check" };
const PROMPT_WORDS: Readonly<Record<string, string>> = {
  no_key: "the prompt check couldn't run: no AI key is set up for this project",
  cap_reached: "the prompt check couldn't run: the AI spend cap was reached",
  scripted: "the AI answers in this check were scripted by Rovara",
  real: "this check ran against a real AI model",
};
const oneLine = (detail: string | undefined, fallback: string): string => (detail === undefined || detail.trim() === "" ? fallback : detail.replace(/[\r\n]+/gu, " ").trim().replace(/\.$/u, ""));

/**
 * The words of one note. `detail` by kind:
 *  - could_not_run: "page: <reason>" or "signed_in: <reason>" (the check's own fixed sentence; a leading "Couldn't check:" is dropped);
 *  - fake: the service the fake stood in for (with `failed`: the check against it failed and does not count); service_not_started: the service; stand_in_sign_in: the provider;
 *  - not_clean: a fixed reason; prompt_check: "no_key", "cap_reached", "scripted" or "real".
 */
export function proofNote(kind: ProofNoteKind, detail?: string, options: { failed?: boolean | undefined } = {}): string {
  switch (kind) {
    case "could_not_run": {
      const [which, ...rest] = (detail ?? "").split(": ");
      return `${CHECK_WORDS[which ?? ""] ?? "a check"} couldn't run: ${oneLine(rest.join(": ").replace(/^(?:Couldn't check|Browser check)\s*[:-]\s*/iu, ""), "no reason was recorded")}`;
    }
    case "matched_by_reviewer": return "matched by the reviewer, not by test name";
    case "implementation_detail": return "implementation detail: does not decide the parent";
    case "doubted_not_counted": return "a check the plan check doubted also passed; it is not counted as proof";
    case "fake": return options.failed === true
      ? `a check against a Rovara-made fake of ${oneLine(detail, "a service")} failed; that does not count against this requirement`
      : `checked against a Rovara-made fake of ${oneLine(detail, "a service")}`;
    case "service_not_started": return `the check couldn't run: Rovara could not start ${oneLine(detail, "a service it needs")}`;
    case "stand_in_sign_in": return `signed in through a Rovara stand-in for ${oneLine(detail, "the sign-in service")}`;
    case "process_not_by_test": return "a test of the code cannot show this: it asks for something to be run and reported, so only the run itself can";
    case "suite_pass_not_by_check": return "a check the plan proposed cannot show this: only the project's own run of its whole test suite can";
    case "not_clean": return `the clean proof run could not be used${detail === undefined ? "" : `: ${oneLine(detail, "")}`}`;
    case "prompt_check": return PROMPT_WORDS[detail ?? ""] ?? `the prompt check couldn't run: ${oneLine(detail, "no reason was recorded")}`;
  }
}

/** THE function every lane uses: a check's caveats as requirement notes (distinct, in order, at most `PROOF_NOTES_MAX`). Pure. */
export function caveatNotes(caveats: readonly CheckCaveat[] | undefined): string[] {
  return [...new Set((caveats ?? []).map((caveat) => proofNote(caveat.kind, caveat.detail, { failed: caveat.failed })))].slice(0, PROOF_NOTES_MAX);
}

/**
 * Whether a check with this caveat, when it could not run (or, for a fake- or AI-answered check, failed), is SET ASIDE from the requirement's verdict when other evidence proved the requirement (owner 2026-12-13): it adds its note and
 * lowers nothing. A check that ran for real and failed is never set aside.
 */
export const caveatSetsAside = (caveat: CheckCaveat, state: "passed" | "failed" | "not_checked"): boolean =>
  state === "not_checked" || (state === "failed" && caveat.failed === true && (caveat.kind === "fake" || caveat.kind === "prompt_check"));
