// R3-2 (signed-in page checks): the minimal shapes this lane needs from lanes that are built in parallel and not pushed when this lane was written.
// Nothing here is new design: each item copies the name and the meaning of the sibling's own member, so the swap at merge time is an import change and nothing else.
//
// RECONCILED: rung 2's page-check shapes (m2/op-rung2-1210, `page-checks.ts`, `browser-evidence.ts`) are imported below, not copied.
// STILL OPEN (each names the file to take it from when it exists):
//   - The plan's frozen assertions are `pageAssertionsOf(plan.pageChecks)` (page-checks.ts). The per-role pairs (`SignedInRoleCheck`) are NOT in rung 2's plan member: a planner lane must add them beside `pageChecks`, or derive
//     them by role; until then the caller passes them.
//   - N3 (m2/op-n3-1210, `project-profile.ts`, `browser-evidence-derived.ts`): the derived recipe does not carry a `SignedInRecipe` yet. TODO(N3): store it next to the browser-evidence recipe and read it through
//     `SignedInRecipeSchema`; `buildSignedInRecipe` (verifier/src/host/signed-in-host-run.ts) derives it from the profile in the meantime.
//   - `signedInSessionPathFor` below is superseded by `sessionPathOf` (R3-3, verifier/src/executor/signed-in-minters.ts) and `chooseSignedInPath` (verifier/src/host/signed-in-host-hooks.ts); kept for the recipe schema's own tests.
// Browser-safe and pure: nothing here imports a Node module.

import { BROWSER_EVIDENCE_ASSERTION_RESULTS, type BrowserEvidenceAssertionResult } from "./browser-evidence.js";
import type { AuthSessionKind } from "./project-profile.js";
import { PAGE_ASSERTION_ID, pageAssertionsNameTheClaim, isPositivePageExpectation, type PageAssertion } from "./page-checks.js";

// Rung 2's own exports, under the names this lane's files use.
/** The id of one assertion of the plan's page checks: `pc1.1`, `pc2.3`. */
export const SIGNED_IN_ASSERTION_ID = PAGE_ASSERTION_ID;
/** The three results of one assertion on one side: `not_run` is "could not check". */
export const SIGNED_IN_ASSERTION_RESULTS = BROWSER_EVIDENCE_ASSERTION_RESULTS;
export type SignedInAssertionResult = BrowserEvidenceAssertionResult;
/** One assertion of the plan: data only. */
export type SignedInPageAssertion = PageAssertion;
/** A positive assertion says something IS there (`visible`, `text`); a negative one (`hidden`) says it is not. */
export const isPositiveSignedInAssertion = (assertion: Pick<SignedInPageAssertion, "kind">): boolean => isPositivePageExpectation(assertion.kind);
/** Rung 2's naming rule (G8). */
export const assertionsNameTheClaimLike = pageAssertionsNameTheClaim;

/** How the app keeps a session: R3-1's `app.auth.sessionKind` of the profile. */
export type SignedInAuthKind = AuthSessionKind;

/**
 * The session path R3-2 runs for what the auth scan found, or null when none can be run (a hosted provider is rung 4's sentence; a memory store cannot be minted and needs the app's own sign-up).
 *   a  the app's own seeded accounts, signed in through its own form.
 *   b  the app's own sign-up in the sandbox (R3-4 supplies the driver).
 *   c  a session Rovara mints with the run's secret (R3-3 supplies one helper per stack).
 */
export function signedInSessionPathFor(input: { sessionKind: SignedInAuthKind; hasSecretEnv: boolean; hasSignUp: boolean; hasSeededAccounts: boolean }): "a" | "b" | "c" | null {
  switch (input.sessionKind) {
    case "hosted": return null;
    case "jwt": case "db": return input.hasSecretEnv ? "c" : input.hasSeededAccounts ? "a" : input.hasSignUp ? "b" : null;
    case "cookie-store": case "memory": return input.hasSeededAccounts ? "a" : input.hasSignUp ? "b" : null;
  }
}
