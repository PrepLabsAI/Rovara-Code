// FF rung 3 (FABLE-E2E-REVIEW-1211 3.10): HOW a signed-in check signed in, as DATA. A check that signed in through one of Rovara's stand-ins for a hosted sign-in service is not a check of that service, and every surface
// that words a signed-in result reads that from this mark, never from a sentence somebody remembered to swap. Browser-safe and pure.
import { z } from "zod";

/** The hosted sign-in services Rovara has a stand-in for (the verifier's `HOSTED_PROVIDER_IDS` is this list). */
export const HOSTED_SIGN_IN_PROVIDERS = ["supabase", "firebase", "auth0", "clerk"] as const;
export type HostedSignInProvider = (typeof HOSTED_SIGN_IN_PROVIDERS)[number];

/** `by: "app"` is the app's own sign-in (its form, its session library, a session Rovara made with the app's own key). `by: "standin"` is a Rovara stand-in for a hosted service, and names it. */
export const SignInMarkSchema = z.object({ by: z.enum(["standin", "app"]), provider: z.enum(HOSTED_SIGN_IN_PROVIDERS).optional() }).strict().superRefine((mark, context) => {
  if (mark.by === "standin" && mark.provider === undefined) context.addIssue({ code: "custom", path: ["provider"], message: "a stand-in sign-in names the service it stands in for" });
  if (mark.by === "app" && mark.provider !== undefined) context.addIssue({ code: "custom", path: ["provider"], message: "the app's own sign-in names no service" });
});
export type SignInMark = z.infer<typeof SignInMarkSchema>;

export const APP_SIGN_IN: SignInMark = Object.freeze({ by: "app" as const });

const PROVIDER_NAMES: Readonly<Record<HostedSignInProvider, string>> = { supabase: "Supabase", firebase: "Firebase", auth0: "Auth0", clerk: "Clerk" };
export const signInProviderName = (provider: HostedSignInProvider): string => PROVIDER_NAMES[provider];

/** The sentence of a proven signed-in check that signed in through a stand-in: it says so, and never that the real service was signed in to. */
export function signedInStandInWords(provider: HostedSignInProvider): string {
  const name = PROVIDER_NAMES[provider];
  return `Signed in as the admin and as the member through a Rovara sandbox stand-in for ${name}, not the real ${name} service. The stand-in applies the same role rule as the app reads; the real ${name} was not contacted.`;
}

/** The words beside "Proven: signed-in browser check" for a stand-in sign-in: `(Rovara stand-in for Auth0)`, or for no named service `(Rovara stand-in for the sign-in service)`. */
export const standInProvenByNote = (provider: HostedSignInProvider | undefined): string => `Rovara stand-in for ${provider === undefined ? "the sign-in service" : PROVIDER_NAMES[provider]}`;
