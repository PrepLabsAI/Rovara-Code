// A project's browser-evidence recipe (TE-H1), kept in the app: how Rovara shows the project's pages before and after a change. The recipe is what a run needs: the app's start command and port, the page that says it is
// up, the pages with the repository files that make each one, and (several repositories) the repository the app lives in. Nothing secret is in it: a sign-in is a form and the NAME of the project's saved sign-in.
//
//   GET    /v1/app/projects/{project}/browser-evidence   the saved recipe, or `{ version: 0 }` when none is saved
//   PUT    /v1/app/projects/{project}/browser-evidence   save the whole recipe (`requestId`, `expectedVersion` (0: none saved yet), `recipe`)
//   DELETE /v1/app/projects/{project}/browser-evidence   take the saved recipe away (`requestId`, `expectedVersion`); browser evidence is then off for the project
//
// Only a live company owner or admin reads or changes it (the row `project.browser_testing`); a script token never reaches it. The recipe is checked whole by Code (its own schema, strict); this package keeps the shape
// a client builds against and reads tolerantly. This package imports nothing of Code's: the limits and words below are the ones Code and a client both say.
import { z } from "zod";

const RequestId = z.string().min(8).max(100).regex(/^[A-Za-z0-9_.:-]+$/u);

/** A recipe as a client builds it. The listed members are the ones Code reads today; Code's own schema decides what is valid (strict), so a member this list lacks is refused there, not here. */
export const ProjectBrowserEvidenceRecipeSchema = z.object({
  /** The command that starts the app in the sandbox (one plain line, at most 500 characters, no secret in it). */
  startCommand: z.string().min(1).max(500),
  /** The port the app listens on (1024 to 65535). */
  port: z.number().int().min(1_024).max(65_535),
  /** A path on the app that answers once it is up (default `/`). */
  readyPath: z.string().max(80).optional(),
  /** The pages' framework, when its page files map to routes by convention. */
  framework: z.enum(["nextjs"]).optional(),
  /**
   * The project repository (its name in the project) the app lives in. Required when the project has more than one repository; with one it may be left out. The pages' file globs are written relative to this repository
   * and matched only against its changed files.
   */
  repository: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u).optional(),
  /** The pages: a path on the app and the repository files (globs) that make it. At most 50. */
  routes: z.array(z.object({ path: z.string().max(80), files: z.array(z.string()).min(1).max(20) }).passthrough()).max(50),
  /** Extra elements to paint over (CSS selectors), at most 20. */
  mask: z.array(z.string().max(200)).max(20).optional(),
  signIn: z.object({}).passthrough().optional(),
  video: z.object({}).passthrough().optional(),
}).passthrough();
export type ProjectBrowserEvidenceRecipe = z.infer<typeof ProjectBrowserEvidenceRecipeSchema>;

/** `GET`, an applied `PUT` and an applied `DELETE`. `version` 0: nothing is saved (and then there is no recipe). */
export const ProjectBrowserEvidenceViewSchema = z.object({
  version: z.number().int().min(0),
  recipe: ProjectBrowserEvidenceRecipeSchema.optional(),
  updatedAt: z.string().optional(),
}).passthrough();
export type ProjectBrowserEvidenceView = z.infer<typeof ProjectBrowserEvidenceViewSchema>;

export const ProjectBrowserEvidenceSaveRequestSchema = z.object({
  requestId: RequestId,
  /** The version the person opened; 0 when nothing is saved yet. */
  expectedVersion: z.number().int().min(0),
  recipe: ProjectBrowserEvidenceRecipeSchema,
}).strict();
export type ProjectBrowserEvidenceSaveRequest = z.infer<typeof ProjectBrowserEvidenceSaveRequestSchema>;

export const ProjectBrowserEvidenceDeleteRequestSchema = z.object({
  requestId: RequestId,
  /** The version the person opened (at least 1: there is a saved recipe to take away). */
  expectedVersion: z.number().int().min(1),
}).strict();
export type ProjectBrowserEvidenceDeleteRequest = z.infer<typeof ProjectBrowserEvidenceDeleteRequestSchema>;

/** The largest request body the route reads (a recipe is small: 50 pages of 20 globs is well under it). */
export const PROJECT_BROWSER_EVIDENCE_BODY_MAX = 65_536;

export const PROJECT_BROWSER_EVIDENCE_WORDS = {
  notFound: "Project not found.",
  notAllowed: "Only a company owner or admin can read or change a project's browser evidence recipe.",
  bodyInvalid: "That request is not valid.",
  tooLarge: "That request is too large.",
  repositoryRequired: "This project has more than one repository: say which one the app lives in.",
  unknownRepository: "The repository is not one of this project's repositories.",
  stale: "The recipe changed while you were looking. Read it again, then save.",
  unavailable: "The project's browser evidence recipe could not be reached just now; nothing was changed. Try again in a moment.",
} as const;

export const PROJECT_BROWSER_EVIDENCE_EXAMPLE: ProjectBrowserEvidenceView = {
  version: 1,
  recipe: {
    startCommand: "npm run dev",
    port: 3000,
    readyPath: "/",
    framework: "nextjs",
    repository: "web",
    routes: [{ path: "/pricing", files: ["src/components/pricing/**"] }],
  },
  updatedAt: "2026-12-10T12:00:00.000Z",
};
