// TE-H1 browser evidence on a hosted company (DEC 241): the flow's `browserEvidence` seam (core/task-flow/deps.ts) over the company's own store, as the laptop wires it.
//   - `recipe`: the project's saved recipe (core/proof/browser-evidence-recipe.ts, one company-scoped row per project, read fail-closed). A saved recipe IS the switch: none saved means nothing is requested and the run, the pack and the pull
//     request are exactly what they were. A recipe for another company's task is never read.
//   - A recipe with a sign-in or a video is treated as NO recipe on a hosted company for now: the saved sign-in callback (`browser-evidence-sign-in`) and the video feature are not wired here, so a worker asked for them would fail the step.
//     Such a recipe is simply not sent (logged by name only); a plain recipe (start command, port, pages) is.
//   - `linesOf`: the pull request's text lines for exactly this code (the keeper's pack read back, never an image, an address of one or a digest), with the web app's page of the task's session as the link.
// N3 (zero setup): with NO saved recipe, the recipe is derived from the project's VERIFIED profile (core/proof/browser-evidence-derived.ts): the start Get ready proved, and the pages the task's plan names. A recipe a person saved still wins.
//   A project whose app was never proved to start sends nothing, and its proof says "Couldn't check: Rovara could not start the app" (`couldntCheck`); there is no setup ask. A plan with page checks or pictures to judge that has no page to open
//   (no page check route, no page in its requirements, no proven page of the app) says "Couldn't check: Rovara had no page to open for this check", never nothing.
// The upload callback itself is the core's (`services/callbacks.ts`, action `browser-evidence`): it needs the operation's own capability, and judges the operation (live CHECKS operation that was sent the recipe) in the company's own store.
import { effectiveRecipe } from "../core/proof/browser-evidence-recipe.js";
import { deriveBrowserRecipe, planNeedsAPage, recipePagesOf, type DerivedBrowserRecipe } from "../core/proof/browser-evidence-derived.js";
import { readProjectProfile } from "../core/environment/profile-store.js";
import { signedInAppOf } from "../core/proof/signed-in-app.js";
import type { BrowserEvidenceNotRunReason, PlanDocument } from "@agentx/contracts";
import { taskPageUrl } from "../core/decisions/open-path.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { createHostedEvidence, hostedEvidenceBlobs, type HostedEvidenceOptions } from "./hosted-evidence.js";
import { readEvidenceArtifact } from "../core/proof/evidence-artifacts.js";
import { loadEvidenceRead } from "../core/proof/evidence-keep.js";
import { packWithBrowserPairs, packWithStatePairs } from "../core/proof/browser-evidence-view.js";
import { evidenceViewOf } from "../core/proof/evidence-pack.js";

export interface HostedBrowserEvidenceOptions extends HostedEvidenceOptions {
  /** The web app's own https origin for a link outside the app (WEB_APP_ORIGIN), or none: the lines then say "on the task page, behind sign-in". */
  webAppOrigin: () => string | undefined;
}

/** The flow's `browserEvidence` seam for one company. */
export function hostedBrowserEvidence(options: HostedBrowserEvidenceOptions): NonNullable<TaskFlowDeps["browserEvidence"]> {
  const evidence = createHostedEvidence(options);
  /** What the project's verified profile and the plan's pages say, when no recipe is saved. Fail-closed: a profile that does not read is no profile. */
  const derivedFor = async (task: { project: string }, context: { plan?: PlanDocument | undefined } | undefined): Promise<DerivedBrowserRecipe> => {
    const profile = await readProjectProfile(options.store, options.companyId, task.project);
    return deriveBrowserRecipe({ profile, pages: recipePagesOf(context?.plan, profile) });
  };
  /** The fixed reason there is nothing to run for a plan that needs a page (its page checks or pictures to judge): the app was never proved to start, else there was no page to open. Never silent. */
  const reasonFor = async (task: { project: string }, context: { plan?: PlanDocument | undefined } | undefined): Promise<BrowserEvidenceNotRunReason | undefined> => {
    const profile = await readProjectProfile(options.store, options.companyId, task.project);
    const status = deriveBrowserRecipe({ profile, pages: recipePagesOf(context?.plan, profile) }).status;
    if (status === "not_started") return "app_not_started";
    if (status !== "none" || !planNeedsAPage(context?.plan)) return undefined;
    // No page to open: an app that was never proved to start is said as that; any other cause is that no page could be named.
    return deriveBrowserRecipe({ profile, pages: ["/"] }).status === "not_started" ? "app_not_started" : "no_page_to_open";
  };
  return {
    async recipe(task, context) {
      // The company's own store only; a task of another company is never answered with this company's recipe.
      if (task.companyId !== options.companyId) return undefined;
      const effective = await effectiveRecipe({ store: options.store, orgId: options.companyId, project: task.project, fromConfig: undefined });
      if (effective === undefined) {
        // N3: nothing saved by a person: the recipe Get ready's proven start and the plan's pages make (never a sign-in, a video or a mask of its own).
        const derived = await derivedFor(task, context);
        return derived.status === "derived" ? derived.recipe : undefined;
      }
      if (effective.recipe.signIn !== undefined || effective.recipe.video !== undefined) {
        options.log({ companyId: options.companyId, component: "evidence", event: "evidence.browser_recipe_not_supported_on_hosted" });
        return undefined;
      }
      return effective.recipe;
    },
    async couldntCheck(task, context): Promise<BrowserEvidenceNotRunReason | undefined> {
      if (task.companyId !== options.companyId) return undefined;
      // A person's saved recipe (even one this hosted company cannot run yet) is theirs: it is never second-guessed here.
      if (await effectiveRecipe({ store: options.store, orgId: options.companyId, project: task.project, fromConfig: undefined }) !== undefined) return undefined;
      return reasonFor(task, context);
    },
    async linesOf(task, candidateDigest) {
      if (task.companyId !== options.companyId) return [];
      return evidence.browserEvidenceLinesOf(task, candidateDigest, { taskLink: taskPageUrl(options.webAppOrigin(), task.taskId) });
    },
    async pageAssertionsOf(task, candidateDigest, pageChecksDigest) {
      if (task.companyId !== options.companyId) return undefined;
      return evidence.pageAssertionsOf(task, candidateDigest, pageChecksDigest);
    },
    async picturesOf(task, candidateDigest) {
      if (task.companyId !== options.companyId) return [];
      return evidence.browserPicturesOf(task, candidateDigest);
    },
    async statePicturesOf(task, candidateDigest) {
      if (task.companyId !== options.companyId) return [];
      return evidence.browserStatePicturesOf(task, candidateDigest);
    },
    async pictureBytesOf(task, candidateDigest, sha256) {
      // BV9: one picture of exactly this code's pack, read as the evidence file route reads it (the pack must name it; size, digest and kind re-checked), never another company's or another code's.
      // PCV: the pack's state pictures (taken after each measure visit's steps) are named for this read too, and only for it: the task page's view is unchanged.
      if (task.companyId !== options.companyId) return undefined;
      const blobs = hostedEvidenceBlobs(options);
      const owner = { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId };
      const packRead = await loadEvidenceRead(blobs, owner, candidateDigest);
      const pack = packWithStatePairs(packWithBrowserPairs(packRead, candidateDigest), packRead, candidateDigest);
      const view = pack === undefined ? undefined : evidenceViewOf(pack, task.taskId, () => "available");
      const read = await readEvidenceArtifact({ store: { blobs }, authorize: async () => ({ ...owner, candidateDigest, view }) }, sha256);
      return read.status === 200 && read.kind === "jpeg" ? read.bytes : undefined;
    },
    async notRunOf(task, candidateDigest) {
      if (task.companyId !== options.companyId) return undefined;
      return evidence.browserNotRunOf(task, candidateDigest);
    },
    async ledgerOf(task, candidateDigest) {
      if (task.companyId !== options.companyId) return undefined;
      return evidence.proofLedgerOf(task, candidateDigest);
    },
    async pageMeasureRunOf(task, candidateDigest, pageMeasuresDigest) {
      if (task.companyId !== options.companyId) return undefined;
      return evidence.pageMeasureRunOf(task, candidateDigest, pageMeasuresDigest);
    },
    async signedInRowsOf(task, candidateDigest, signedInChecksDigest) {
      if (task.companyId !== options.companyId) return undefined;
      return evidence.signedInRowsOf(task, candidateDigest, signedInChecksDigest);
    },
    async signedInMeasureRowsOf(task, candidateDigest, measuresDigest) {
      if (task.companyId !== options.companyId) return undefined;
      return evidence.signedInMeasureRowsOf(task, candidateDigest, measuresDigest);
    },
    async signedInApp(task) {
      if (task.companyId !== options.companyId) return undefined;
      return signedInAppOf(await readProjectProfile(options.store, options.companyId, task.project));
    },
  };
}
