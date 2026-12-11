// Browser testing in a project's setup (owner decision 421: SOURCE-BACKED, nothing typed): the rows it keeps and the words it says. Nothing here holds a password, a token or a secret of any kind: the
// user kinds, the start command and the sign-in page all come from the repository's own files, and every test login is made up fresh for each check by the sandbox.
//
//   E2E_BROWSER_STATE  (the project's own partition)  the one served fault of the 90-day renewal
//   E2E_BROWSER_SIGNIN#<hash>  (the project's own partition)  the result of the latest real browser check for one kind of user: signed in, or refused
import { createHash } from "node:crypto";
import { z } from "zod";
import { projectPk, type DocumentKey, type OrgId } from "@agentx/contracts";

/** The renewal fault. */
export const browserStateKey = (orgId: OrgId, project: string): DocumentKey => ({ pk: projectPk(orgId, project), sk: "E2E_BROWSER_STATE" });
export const browserSignInKey = (orgId: OrgId, project: string, profileId: string): DocumentKey => ({
  pk: projectPk(orgId, project), sk: `E2E_BROWSER_SIGNIN#${createHash("sha256").update(profileId, "utf8").digest("hex").slice(0, 32)}`,
});
export const BROWSER_SIGNIN_SK_PREFIX = "E2E_BROWSER_SIGNIN#";

/** The most kinds of user one approval can store (two rows each, in the approval's one transaction). */
export const BROWSER_USER_KINDS_MAX = 16;

export const BrowserProofSchema = z.object({ screenshotMode: z.enum(["failed", "all"]), video: z.boolean() }).strict();
export type BrowserProof = z.infer<typeof BrowserProofSchema>;
const text = (max: number) => z.string().max(max);
/** One kind of user the repository declares. */
export const BrowserUserKindSchema = z.object({ profileId: text(120), roleRef: text(200), signInPath: text(500).nullable() }).strict();
export type BrowserUserKind = z.infer<typeof BrowserUserKindSchema>;

/** One application as the repository describes it. `recipeSource`: "repo" when its own contract declares how to start it, "inferred" for Rovara's usual way. */
export const BrowserFoundApplicationSchema = z.object({
  applicationId: text(120), recipeSource: z.enum(["repo", "inferred"]),
  build: z.array(text(300)).max(16), start: text(300), healthPath: text(500), healthStatus: z.number().int(),
  userKinds: z.array(BrowserUserKindSchema).max(BROWSER_USER_KINDS_MAX),
  /** Whether the repository declares how to sign in (a user kind with a login form). False: signed-out pages only. */
  signInDeclared: z.boolean(),
  /** Where the file goes and its text, when the repository declares no sign-in: valid against the contract's own schema, and it needs a seed step beside it. */
  snippet: z.object({ path: text(200), text: text(8_000), needsSeedStep: z.literal(true) }).strict().nullable(),
}).strict();
export type BrowserFoundApplication = z.infer<typeof BrowserFoundApplicationSchema>;

export const BrowserFoundSchema = z.object({
  applications: z.array(BrowserFoundApplicationSchema).max(4),
  /** Why nothing can be set up from this repository: it names no web or API application Rovara can start, or it needs input Rovara cannot take. */
  problem: z.enum(["no-application", "needs-input", "too-many-user-kinds", "more-than-one-repository"]).nullable(),
}).strict();
export type BrowserFound = z.infer<typeof BrowserFoundSchema>;

export const BrowserStateRowSchema = z.object({
  renewalFault: z.object({ at: z.string(), code: z.literal("accounts-refresh-failed") }).strict().optional(),
}).passthrough();
export type BrowserStateRow = z.infer<typeof BrowserStateRowSchema>;

export const BrowserSignInRowSchema = z.object({ profileId: text(120), status: z.enum(["ok", "refused"]), checkedAt: z.string() }).passthrough();

/** The fixed words. Nothing a caller sent is ever echoed, and nothing says "nothing was changed". */
export const BROWSER_TESTING_WORDS = {
  projectNotFound: "That project doesn't exist, or you don't have access to it.",
  notAllowed: "Only a company owner or admin can change browser testing. Ask your company's admins.",
  unreadable: "Rovara couldn't read this project's browser testing just now. Try again in a minute.",
  invalid: "The request wasn't in the shape Rovara expects.",
  stale: "This changed while you were looking. Refresh to see the current setup before you change anything.",
  anotherWaiting: "Another change is waiting for approval. Approve, reject or discard it first.",
  noDraft: "There is nothing to check yet. Start setting up first.",
  nothingWaiting: "There is no browser testing change waiting for a decision. Open the page again.",
  notChecked: "The setup check has not passed yet, so there is nothing to approve.",
  sandboxUnavailable: "Rovara can't start the test sandbox right now. What you set here is kept. Try again in a few minutes.",
  needsInput: "Rovara didn't find a web or API app it can start in this repository.",
  tooManyKinds: "This repository declares more kinds of user than one approval can hold. Remove some, then run the project setup again.",
  oneRepository: "Browser testing works on a project with one repository.",
  archived: "This project is archived. Unarchive it to change browser testing.",
  auditUnavailable: "Rovara couldn't record this change just now, so it was not made. Try again.",
  noProof: "Your approval could not be proved just now, so nothing was decided. Try again.",
  notHere: "Browser testing is decided on the project's Browser testing page.",
  adminOnly: "Only a company owner or admin can approve or reject browser testing.",
  accountsRefresh: "Rovara couldn't refresh this project's test accounts. Browser checks can't sign in until it does. Try again in a few minutes.",
} as const;
