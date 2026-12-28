// OP-RULES 1227 (owner B, H3): the mark a proof row carries when its requirement was proven by reading a file AND the independent text review confirmed it as file text and passed it, for this exact code. The summary reads it
// (proof-summary.ts) to let the review stand over the words' list where the words only name something. Internal to the broker (not stored, not sent); absent on every other row.

/** `{ textReviewed: true }` for a row proven by reading a file (`file_content`) whose text review passed; `{}` for every other row. */
export const textReviewedMark = (basis: string | undefined, reviewPassed: boolean): { textReviewed?: true } => (basis === "file_content" && reviewPassed ? { textReviewed: true } : {});
