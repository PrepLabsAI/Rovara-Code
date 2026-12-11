// What the executor says of one page assertion on one side (rung 2). A leaf module: `evidence.ts` and `browser-evidence.ts` both read it, and they import each other's neighbours, so it imports nothing.
/** `pass` and `fail` are verdicts; `not_run` is "could not check" (the app did not start, the page did not load, the run ran out of time); `needs_sign_in` is "could not check" for one reason the executor could see: a signed-out visit was sent to another page (a login page) or met a login form, so what the page lacks says nothing about the change. Never page text. */
export const BROWSER_EVIDENCE_ASSERTION_RESULTS = ["pass", "fail", "not_run", "needs_sign_in"] as const;
export type BrowserEvidenceAssertionResult = (typeof BROWSER_EVIDENCE_ASSERTION_RESULTS)[number];
