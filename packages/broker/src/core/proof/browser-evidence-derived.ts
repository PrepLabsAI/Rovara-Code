// ONE-PLAN 1210, N3 (zero-setup browser proof): the browser recipe comes from the project's VERIFIED profile, so no person saves one.
//   - The start, the port and the ready path are the ones Get ready PROVED: it ran the start command on a clean copy, the port answered, and the ready path returned 2xx (profile `app` capability `verified`, with its run as evidence).
//   - The pages come from the task's approved plan, each as `{ path, files: ["**"] }` (a plan-named page is shown whenever the change touches anything), in this order (`recipePagesOf`): the routes of the plan's own page checks, then
//     the routes of its measure checks (`pageMeasures`, the root `/` too), then the pages its requirements (claims) name, then, only for a plan that has browser checks or pictures to judge, the pages Get ready PROVED in the app
//     (`appPagesOf`). The caps are TE-H1's own: the recipe
//     holds at most `BROWSER_EVIDENCE_RECIPE_ROUTES_MAX` routes and a run shows at most `BROWSER_EVIDENCE_ROUTES_MAX` (`pickChangedRoutes`), the rest listed as "not shown".
//   - A recipe a person saved still wins (`effectiveRecipe`, browser-evidence-recipe.ts): this file is asked only when none is saved.
//   - No proven start: nothing runs. When the plan names pages, the proof says "Couldn't check: Rovara could not start the app" (`app_not_started`). There is no setup ask, here or anywhere on this path.
//   - Masks, caps and "no credentials" are TE-H1's: a derived recipe never carries a sign-in, a video or its own mask list (the default masks always apply).
// Pure: the caller reads the profile and the plan.
import {
  BROWSER_EVIDENCE_RECIPE_ROUTES_MAX, BrowserEvidenceRecipeSchema, isBrowserEvidenceRoute,
  type BrowserEvidenceRecipe, type PlanClaim, type PlanDocument, type ProjectProfile, type UnitProfile,
} from "@agentx/contracts";

/** The first path segments that are never a page of the app: an API, and the folders a plan names files by. */
const NOT_A_PAGE = new Set(["api", "src", "packages", "tests", "test", "node_modules", "mnt", "usr", "etc", "var", "tmp", "home", "opt"]);
/** A `/path` the text names: not part of a word, a URL, a file path or a fraction; ends before a file extension. Sentence punctuation after it is allowed. */
const PATH_IN_TEXT = /(?<![A-Za-z0-9_.:/\\~[\]-])\/[A-Za-z0-9_~[\]-]+(?:\/[A-Za-z0-9_~[\]-]+)*(?![A-Za-z0-9_~[\]/-]|\.[A-Za-z0-9])/gu;
const CLAIMS_READ_MAX = 500;

function claimTexts(claims: readonly PlanClaim[], out: string[] = []): string[] {
  for (const claim of claims) {
    if (out.length >= CLAIMS_READ_MAX) break;
    out.push(claim.text);
    if (claim.children !== undefined) claimTexts(claim.children, out);
  }
  return out;
}

// Issue 4 (owner 12-14): a path a requirement names as an HTTP call is not a page to take pictures of ("GET /health answers 200", "POST /orders returns 201", "/orders/1001 returns JSON"). Real HTTP-level checks are a later feature.
/** An HTTP method right before the path ("GET /health"), or "a GET request to /health". */
const METHOD_BEFORE = /(?:\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+|\b(?:GET|POST|PUT|PATCH|DELETE|get|post|put|patch|delete)\s+requests?\s+(?:to|on|for)\s+)$/u;
/** A requirement about an HTTP answer: an endpoint, an API, JSON, a status code. */
const API_WORDS = /\b(?:APIs?|JSON|REST|HTTP)\b|\bstatus(?:\s+code)?\s+[1-5]\d\d\b|\b(?:returns?|answers?|responds?|replies?)(?:\s+with)?(?:\s+(?:an?|the|status|HTTP|code))*\s+[1-5]\d\d\b/u;
const API_WORDS_ANY_CASE = /\bend-?points?\b/iu;
/** Words that make the path a page a person opens: "visit /settings", "open /settings", "the /settings page". They win over the claim's API words ("the /settings page shows the API key"). */
const PAGE_BEFORE = /\b(?:visits?|visiting|opens?|opening|navigat(?:e|es|ing)\s+to|go(?:es)?\s+to|page|screen)\s+(?:the\s+)?$/iu;
const PAGE_AFTER = /^\s+(?:page|screen|view|tab)\b/iu;

/** Whether one named path is an HTTP call, not a page: a method before it, or (with no page word beside it) a clause of the requirement that talks about an endpoint, an API, JSON or a status code. */
function namesAnApiCall(text: string, at: number, path: string): boolean {
  const before = text.slice(Math.max(0, at - 60), at);
  if (METHOD_BEFORE.test(before)) return true;
  if (PAGE_BEFORE.test(before) || PAGE_AFTER.test(text.slice(at + path.length, at + path.length + 20))) return false;
  // Only the clause the path is in: "the API at /api/export stays as it is" beside "the home page links to /pricing" never makes /pricing an API call.
  const start = Math.max(...[";", ". ", "!", "?"].map((mark) => text.lastIndexOf(mark, at)));
  const ends = [";", ". ", "!", "?"].map((mark) => text.indexOf(mark, at + path.length)).filter((index) => index >= 0);
  const clause = text.slice(start < 0 ? 0 : start + 1, ends.length === 0 ? text.length : Math.min(...ends));
  return API_WORDS.test(clause) || API_WORDS_ANY_CASE.test(clause);
}

/** The pages the texts name, in the order they are named, each once: only a path a recipe may hold (`isBrowserEvidenceRoute`), never an API path or a folder a plan names files by, never a path named as an HTTP call (`namesAnApiCall`), and at most the recipe's own cap. */
export function pagePathsIn(texts: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(PATH_IN_TEXT)) {
      const path = match[0];
      const first = path.split("/")[1] ?? "";
      if (!isBrowserEvidenceRoute(path) || NOT_A_PAGE.has(first.toLowerCase()) || namesAnApiCall(text, match.index, path)) continue;
      seen.add(path);
      if (seen.size >= BROWSER_EVIDENCE_RECIPE_ROUTES_MAX) return [...seen];
    }
  }
  return [...seen];
}

/**
 * The pages the plan's requirements name, in the order they are named, each once (`pagePathsIn`). A plan that names none (or no plan) gives none.
 */
export function planPages(plan: Pick<PlanDocument, "claims"> | undefined): string[] {
  return plan === undefined ? [] : pagePathsIn(claimTexts(plan.claims));
}

/** The routes a list of the plan's checks names, each once, as paths a recipe may hold (never an API path or a folder a plan names files by). */
const checkRoutesOf = (checks: ReadonlyArray<{ route: string }> | undefined): string[] =>
  [...new Set((checks ?? []).map((check) => check.route).filter((path) => isBrowserEvidenceRoute(path) && !NOT_A_PAGE.has((path.split("/")[1] ?? "").toLowerCase())))];

/** The routes of the plan's own page checks, each once, as paths a recipe may hold (never an API path or a folder a plan names files by). */
export function pageCheckRoutesOf(plan: Pick<PlanDocument, "pageChecks"> | undefined): string[] {
  return checkRoutesOf(plan?.pageChecks);
}

/**
 * Deep check 12-20, issue 1: the routes of the plan's measure checks (`pageMeasures`, signed-out browser checks), each once, filtered as `pageCheckRoutesOf`. A measure-only plan at `/` (the common styling and layout request, whose claims
 * name no `/path`) used to derive no recipe at all, so its measures were never sent and it took no pictures.
 */
export function pageMeasureRoutesOf(plan: Pick<PlanDocument, "pageMeasures"> | undefined): string[] {
  return checkRoutesOf(plan?.pageMeasures);
}

/**
 * Whether the plan itself asks for a page to be opened: it has browser checks (page checks, measure checks, signed-in checks or signed-in measure checks), or a requirement it says is judged from pictures (`noCheck` kind
 * `appearance`). Only the plan's explicit intent counts, never a word match on the claims (`isVisualRequirement` matches "text", "column", "link", "page" and the like, so a backend task in a project with no web app would otherwise
 * start a browser run or read "Couldn't check: no page to open"). A plan that is neither is a task with no page to check, and nothing is run or said for it.
 * The signed-in kinds count (issue 1, the analogous case): their runner starts the app from the same recipe, so a plan with only signed-in checks would otherwise never run them. Their own routes are NOT added to the recipe's
 * pages: the recipe's pictures are taken signed out, and a signed-in route opened signed out shows a page neither role sees (the owner's 12-20 picture rule, `proof-pictures.ts`). The proven pages of the app open instead.
 */
export function planNeedsAPage(plan: Pick<PlanDocument, "claims" | "pageChecks" | "pageMeasures" | "signedInChecks" | "signedInMeasures" | "noCheck"> | undefined): boolean {
  if (plan === undefined) return false;
  if ([plan.pageChecks, plan.pageMeasures, plan.signedInChecks, plan.signedInMeasures].some((checks) => (checks ?? []).length > 0)) return true;
  const stack = [...plan.claims];
  for (let claim = stack.pop(); claim !== undefined; claim = stack.pop()) {
    if (plan.noCheck?.[claim.id]?.kind === "appearance") return true;
    stack.push(...(claim.children ?? []));
  }
  return false;
}

/**
 * The pages the browser run opens, in the order of trust: the routes of the plan's page checks, then the routes of its measure checks (`pageMeasureRoutesOf`, the root `/` too), then the pages its requirements name (`planPages`),
 * then, only when the plan needs a page (`planNeedsAPage`) and named none, the pages Get ready proved in the app (`appPagesOf`; none without a proven app). Each once, at most the recipe's own cap. Safety is unchanged: only a path
 * on the app's own origin (`isBrowserEvidenceRoute`), never an API path.
 */
export function recipePagesOf(plan: Pick<PlanDocument, "claims" | "pageChecks" | "pageMeasures" | "signedInChecks" | "signedInMeasures" | "noCheck"> | undefined, profile: ProjectProfile | undefined): string[] {
  if (plan === undefined) return [];
  const named = [...new Set([...pageCheckRoutesOf(plan), ...pageMeasureRoutesOf(plan), ...planPages(plan)])].slice(0, BROWSER_EVIDENCE_RECIPE_ROUTES_MAX);
  return named.length > 0 || !planNeedsAPage(plan) ? named : appPagesOf(profile);
}

/** The units of a profile that run an app: a unit whose Run-the-app capability is not "not needed" (a library, a docs-only folder). A unit deeper than a repository's top folder is not one a recipe can start from. */
const appUnitsOf = (profile: ProjectProfile): UnitProfile[] => profile.units.filter((unit) => unit.app !== undefined && unit.app.state !== "not_needed" && !unit.path.includes("/"));

/**
 * Whether the profile says the project's app starts: exactly one app unit whose start Get ready PROVED (verified, not stale, with its run as evidence). The same test `deriveBrowserRecipe` applies before it derives a recipe, so a planner is asked
 * for page checks exactly when the browser run can start the app for them. No profile, no app or more than one proven app (nothing is guessed) is "no".
 */
export function appStartsInProfile(profile: ProjectProfile | undefined): boolean {
  return provenAppUnitOf(profile) !== undefined;
}

/** The pages Get ready found in the proven app (`app.pages`), as paths a recipe may hold (the root `/` too), at most the recipe's own cap. None without a proven app. */
export function appPagesOf(profile: ProjectProfile | undefined): string[] {
  const pages = (provenAppUnitOf(profile)?.app?.value?.pages ?? []).filter((path) => isBrowserEvidenceRoute(path) && !NOT_A_PAGE.has((path.split("/")[1] ?? "").toLowerCase()));
  return [...new Set(pages)].slice(0, BROWSER_EVIDENCE_RECIPE_ROUTES_MAX);
}

/** The one unit whose start Get ready proved (verified, fresh, with its run as evidence), or undefined (none, or several: nothing is guessed). */
export function provenAppUnitOf(profile: ProjectProfile | undefined): UnitProfile | undefined {
  if (profile === undefined) return undefined;
  const proven = appUnitsOf(profile).filter((unit) => unit.app?.state === "verified" && unit.app.stale !== true && unit.app.evidence !== undefined && unit.app.value !== undefined);
  return proven.length === 1 ? proven[0] : undefined;
}

export type DerivedBrowserRecipe =
  | { status: "derived"; recipe: BrowserEvidenceRecipe }
  /** The project has an app and nothing proved it starts: nothing runs, and the proof says so. */
  | { status: "not_started" }
  /** Nothing to say (no profile, no app, no pages named, or more than one proven app and no way to tell which a plan page belongs to). */
  | { status: "none" };

/**
 * The recipe a task's browser run uses when a person saved none. `pages` are the plan's (`planPages`). A recipe is derived only from a start Get ready PROVED (verified, not flagged stale by a later drift, with its run as
 * evidence); with several proven apps nothing is guessed. An unproven app with pages named is `not_started`.
 */
export function deriveBrowserRecipe(input: { profile: ProjectProfile | undefined; pages: readonly string[] }): DerivedBrowserRecipe {
  if (input.profile === undefined || input.pages.length === 0) return { status: "none" };
  const units = appUnitsOf(input.profile);
  if (units.length === 0) return { status: "none" };
  const proven = units.filter((unit) => unit.app?.state === "verified" && unit.app.stale !== true && unit.app.evidence !== undefined && unit.app.value !== undefined);
  if (proven.length === 0) return { status: "not_started" };
  if (proven.length > 1) return { status: "none" };
  const unit = proven[0]!;
  const app = unit.app!.value!;
  const repository = unit.path === "." ? undefined : unit.path;
  const framework = app.framework === "nextjs" ? "nextjs" as const : undefined;
  const base = {
    startCommand: app.start, port: app.port,
    routes: input.pages.slice(0, BROWSER_EVIDENCE_RECIPE_ROUTES_MAX).map((path) => ({ path, files: ["**"] })),
    ...(framework === undefined ? {} : { framework }), ...(repository === undefined ? {} : { repository }),
  };
  // The ready path is the page that answered 2xx; a path a recipe cannot hold is left out (the capture then waits on the port alone), never a reason to drop the proven start.
  const withReady = BrowserEvidenceRecipeSchema.safeParse({ ...base, readyPath: app.health });
  const parsed = withReady.success ? withReady : BrowserEvidenceRecipeSchema.safeParse(base);
  return parsed.success ? { status: "derived", recipe: parsed.data } : { status: "none" };
}
