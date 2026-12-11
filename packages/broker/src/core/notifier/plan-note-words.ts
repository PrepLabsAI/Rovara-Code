// UX lane I (1211): what a person is told when they reply or comment while a plan waits for review. The reply is saved as a note for the next step, and it does NOT change the plan: the plan changes only through
// Ask for changes on the Rovara page. One sentence for Slack and Linear, so the two never say different things. Constants only (the Slack ingress reads it apart from the broker).

/** A plain https address, or nothing: a link in these words is never anything else. */
const pageOf = (url: string | undefined): string | undefined => (url !== undefined && url.length <= 400 && /^https:\/\/[^\s<>|]+$/u.test(url) ? url : undefined);

/** "Saved as a note. It doesn't change the plan; use Ask for changes on the Rovara page: <link>". */
export function planNoteSavedWords(url?: string | undefined): string {
  const link = pageOf(url);
  return `Saved as a note. It doesn't change the plan; use Ask for changes on the Rovara page${link === undefined ? "." : `: ${link}`}`;
}

/** "Approve on the Rovara page: <link>": Linear cannot approve a plan, so its card and its session say where. */
export const approveOnPageWords = (url?: string | undefined): string => {
  const link = pageOf(url);
  return `Approve on the Rovara page${link === undefined ? "." : `: ${link}`}`;
};
