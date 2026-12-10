// TE-H1 browser evidence, what a step's dispatch carries for it: ONE function for the rerun of the checks (CHECKS) and the coding run (IMPLEMENT), so the two never drift.
//   - CHECKS: as it always was. `evidenceCapture` whenever this install keeps evidence, and the recipe when the project has one. The step REQUIRES the worker features (an older worker is refused the step, never sent a field it cannot read).
//   - IMPLEMENT: only a project with a recipe, and only an install that keeps evidence. The step requires NOTHING: a worker without the feature still runs the task, and is simply not sent the recipe (`withoutUnsupportedBrowserEvidence`),
//     so it takes no pictures. A project with no recipe is sent exactly what it was.
// Either way the capability names the `browser-evidence` upload (and the saved sign-in for a recipe with one) for THIS operation only.
import { BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_VIDEO_FEATURE, EVIDENCE_CAPTURE_FEATURE, type BrowserEvidenceRecipe } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";

export interface BrowserEvidencePart {
  /** Spread into the step's payload. */
  payload: { evidenceCapture?: true; browserEvidence?: BrowserEvidenceRecipe };
  /** The worker features the step requires (none for a coding run). */
  requires: string[];
  /** The callback actions the step's capability names for the recipe. */
  extraActions: string[];
  /** Whether the install keeps evidence at all. */
  capture: boolean;
}

/** What a worker must be able to do for the recipe: take the pictures, and the video when the recipe asks for one. */
const recipeFeatures = (recipe: { video?: unknown } | undefined): string[] => recipe === undefined ? [] : [BROWSER_EVIDENCE_FEATURE, ...(recipe.video === undefined ? [] : [BROWSER_EVIDENCE_VIDEO_FEATURE])];

export async function browserEvidencePart(deps: Pick<TaskFlowDeps, "keepEvidence" | "browserEvidence">, task: TaskRecord, mode: "CHECKS" | "IMPLEMENT"): Promise<BrowserEvidencePart> {
  const capture = deps.keepEvidence !== undefined;
  // Read fail-closed by the seam; a fault is no recipe.
  const recipe = capture ? await deps.browserEvidence?.recipe(task).catch(() => undefined) : undefined;
  if (mode === "IMPLEMENT" && recipe === undefined) return { payload: {}, requires: [], extraActions: [], capture };
  return {
    capture,
    payload: { ...(capture ? { evidenceCapture: true as const } : {}), ...(recipe === undefined ? {} : { browserEvidence: recipe }) },
    requires: mode === "IMPLEMENT" ? [] : [...(capture ? [EVIDENCE_CAPTURE_FEATURE] : []), ...recipeFeatures(recipe)],
    extraActions: recipe === undefined ? [] : recipe.signIn === undefined ? ["browser-evidence"] : ["browser-evidence", "browser-evidence-sign-in"],
  };
}

/** Whether a coding run's dispatch carries the recipe to a worker that cannot take it (an image older than the broker, or one whose executor image is not ready). A verification run is refused such a worker instead (`requires`). */
export function browserEvidenceUnsupportedBy(spec: { kind: string; payload: Record<string, unknown> }, features: readonly string[]): boolean {
  if (spec.kind !== "task" || spec.payload["workflowMode"] !== "IMPLEMENT") return false;
  const recipe = spec.payload["browserEvidence"];
  if (typeof recipe !== "object" || recipe === null) return false;
  return !features.includes(BROWSER_EVIDENCE_FEATURE) || !features.includes(EVIDENCE_CAPTURE_FEATURE) || ((recipe as { video?: unknown }).video !== undefined && !features.includes(BROWSER_EVIDENCE_VIDEO_FEATURE));
}

/** A coding run sent to a worker that cannot take the recipe runs as it always did: the recipe and `evidenceCapture` (which only goes with it there) are dropped, and the drop is logged. */
export function withoutUnsupportedBrowserEvidence(unsupported: boolean, payload: Record<string, unknown>, log: (entry: { event: string }) => void): void {
  if (!unsupported) return;
  delete payload["browserEvidence"];
  delete payload["evidenceCapture"];
  log({ event: "browser_evidence_dropped_unsupported_worker" });
}
