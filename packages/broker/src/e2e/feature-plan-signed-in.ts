// ONE-PLAN 1210 (plan card): what the planner is told about SIGNED-IN browser checks. The offer comes from the project profile's `auth` (R3-1): the planner may plan a signed-in scenario only when Rovara has a way to sign in to this app inside its
// sandbox (`sessionPathOf`, R3-3: `c` a session Rovara mints for the app's stack, `b` a sign-up the app has; a hosted provider has neither). Pure: a profile in, a small member of the planning context and a few sentences out.
import { E2E_SIGNED_IN_ROLES, type AuthFacts, type E2EScenario } from "@agentx/contracts";
import { sessionPathOf } from "@agentx/verifier";

export type FeatureE2ESignedIn =
  | { sessionPath: NonNullable<E2EScenario["sessionPath"]>; roles: string[] }
  /** The app has a sign-in Rovara cannot drive in its sandbox: a hosted provider, or a stack with no way in. The planner keeps the test-only proof. */
  | { sessionPath: null; why: "hosted" | "no-path" };

/** The offer for an app's auth facts; undefined when the profile says nothing about auth (the planner is then told nothing and plans as before). */
export function signedInOfferOf(auth: Pick<AuthFacts, "library" | "stack" | "sessionKind" | "signUp"> | undefined): FeatureE2ESignedIn | undefined {
  if (auth === undefined) return undefined;
  const sessionPath = sessionPathOf(auth);
  if (sessionPath !== undefined) return { sessionPath, roles: [...E2E_SIGNED_IN_ROLES] };
  return { sessionPath: null, why: auth.sessionKind === "hosted" ? "hosted" : "no-path" };
}

/** The sentences for the planner, empty when the context carries no offer. */
export function describeSignedInScenarios(offer: FeatureE2ESignedIn | undefined): string {
  if (offer === undefined) return "";
  if (offer.sessionPath === null) {
    return [
      "Signed-in browser checks are NOT available for this project: Rovara cannot sign in to its app in its sandbox" + (offer.why === "hosted" ? " (it signs in through a hosted provider)." : "."),
      "Do not set `sessionPath` or `role` on any scenario. A requirement that needs a signed-in person keeps its test-only proof (a command that runs the code, never a page). If it has none, give it a `noCheck` with kind `hosted_auth` when the app signs in through a hosted provider, else `other`, so the card says it was not proven in a browser.",
    ].join("\n");
  }
  return [
    `Signed-in browser checks ARE available for this project (sign-in path ${offer.sessionPath}). A scenario may carry two optional members, \`sessionPath\` and \`role\`, and then it runs signed in as a test account Rovara makes in its sandbox: set both or neither, \`sessionPath\` exactly "${offer.sessionPath}", \`role\` one of ${offer.roles.map((role) => `"${role}"`).join(", ")}.`,
    "Plan a signed-in scenario when a requirement is about a page or an action behind sign-in, or is a permission or role requirement. Plan one browser scenario for each role the requirement names (an admin who sees it and a member who does not), each with a positive assertion for what that role sees and a hidden assertion for what it must not see.",
    "A requirement that a member cannot see something (the UI half of a permission) gets the member's signed-in browser scenario. Its server half (the member who calls it directly is refused) stays a test, never a page.",
    "A requirement about a page a signed-out visitor sees, or about a signed-out target (`rovara-anonymous`), gets no `sessionPath` and no `role`; neither does a requirement that has no page.",
  ].join("\n");
}
