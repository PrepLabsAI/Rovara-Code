// R3-2 (signed-in page checks): the minimal shapes this lane needs from lanes that are built in parallel and not pushed when this lane was written.
// Nothing here is new design: each item copies the name and the meaning of the sibling's own member, so the swap at merge time is an import change and nothing else.
//
// RECONCILE at merge, in this order (each line: what to delete here, what to import instead):
//   1. Rung 2 (branch m2/op-rung2-1210, `packages/contracts/src/page-checks.ts`, `browser-evidence.ts`):
//        - `SignedInPageAssertion`     -> `PageAssertion` (same fields: id, route, kind, by, equals).
//        - `SignedInAssertionResult`   -> `BrowserEvidenceAssertionResult` ("pass" | "fail" | "not_run").
//        - `SIGNED_IN_ASSERTION_ID`    -> `PAGE_ASSERTION_ID`.
//        - `assertionsNameTheClaimLike`-> `assertionsNameTheClaim` (the same naming rule, G8).
//        - the plan's frozen assertions are `pageAssertionsOf(plan.pageChecks)`; `signedInRoleChecks` below are NOT in rung 2's plan member and must be added to the plan beside `pageChecks`
//          (or derived from it by role) in the planner lane; until then the caller passes them.
//   2. N3 (branch m2/op-n3-1210, `project-profile.ts`, `browser-evidence-derived.ts`): the derived recipe must carry a `SignedInRecipe` (below) next to the browser-evidence recipe. N3 owns where it is stored;
//      this lane only reads it through `SignedInRecipeSchema`.
//   3. R3-1 (branch m2/op-r3-1-1210, `auth-scan.ts`, the profile's `app.auth`): `sessionPath` and `secretEnv` of the recipe come from its `sessionKind` and `secretEnv`. `signedInSessionPathFor` below is the one place that
//      maps one to the other; if R3-1 names its kinds differently, change the `switch` only.
// Browser-safe and pure: nothing here imports a Node module.

/** The id of one assertion of the plan's page checks: `pc1.1`, `pc2.3` (rung 2's `PAGE_ASSERTION_ID`). */
export const SIGNED_IN_ASSERTION_ID = /^pc[1-9][0-9]?\.[1-9]$/u;

/** Rung 2's three results of one assertion on one side: `not_run` is "could not check". */
export const SIGNED_IN_ASSERTION_RESULTS = ["pass", "fail", "not_run"] as const;
export type SignedInAssertionResult = (typeof SIGNED_IN_ASSERTION_RESULTS)[number];

/** Rung 2's `PageAssertion`: data only. A role and a name, or a text; `visible`, `hidden` or `text` (with `equals`). */
export type SignedInPageAssertion = Readonly<{
  id: string;
  route: string;
  kind: "visible" | "hidden" | "text";
  by: Readonly<{ role: string; name: string }> | Readonly<{ text: string }>;
  equals?: string | undefined;
}>;

/** A positive assertion says something IS there (`visible`, `text`); a negative one (`hidden`) says it is not. */
export const isPositiveSignedInAssertion = (assertion: Pick<SignedInPageAssertion, "kind">): boolean => assertion.kind !== "hidden";

const normalised = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();
const MIN_NAME_LENGTH = 3;
const namedTexts = (assertion: Pick<SignedInPageAssertion, "by" | "equals">): string[] => [
  ...("name" in assertion.by ? [assertion.by.name] : [assertion.by.text]), ...(assertion.equals === undefined ? [] : [assertion.equals]),
];
const quotedTextsOf = (claimText: string): string[] => [...claimText.matchAll(/"([^"]+)"|“([^”]+)”/gu)].map((match) => normalised(match[1] ?? match[2] ?? "")).filter((text) => text.length > 0);

/**
 * Rung 2's naming rule (`pageAssertionsNameTheClaim`, G8), copied: some positive assertion's role name, text or `equals` (three characters or more) appears in the requirement's own words, any case; and when the
 * requirement quotes a text, each quoted text is named, exactly, by a positive assertion.
 */
export function assertionsNameTheClaimLike(assertions: ReadonlyArray<Pick<SignedInPageAssertion, "kind" | "by" | "equals">>, claimText: string): boolean {
  const positives = assertions.filter(isPositiveSignedInAssertion);
  const claim = normalised(claimText);
  const named = positives.flatMap(namedTexts).map(normalised);
  return quotedTextsOf(claimText).every((quoted) => named.includes(quoted))
    && positives.some((assertion) => namedTexts(assertion).map(normalised).some((text) => text.length >= MIN_NAME_LENGTH && claim.includes(text)));
}

/** What R3-1's auth scan says about how the app keeps a session (`app.auth.sessionKind` of the profile). */
export type SignedInAuthKind = "jwt" | "db" | "cookie-store" | "memory" | "hosted";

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
