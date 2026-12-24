import { BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL, BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL_VALUE, BROWSER_EVIDENCE_MEASURES_IMAGE_LABEL, BROWSER_EVIDENCE_MEASURES_IMAGE_LABEL_VALUE, BROWSER_EVIDENCE_STATES_IMAGE_LABEL, BROWSER_EVIDENCE_STATES_IMAGE_LABEL_VALUE, BROWSER_EVIDENCE_CONTAINERS_IMAGE_LABEL, BROWSER_EVIDENCE_CONTAINERS_IMAGE_LABEL_VALUE, BROWSER_EVIDENCE_GAPS_IMAGE_LABEL, BROWSER_EVIDENCE_GAPS_IMAGE_LABEL_VALUE } from "@agentx/contracts";
import { createProcessDockerCli, type DockerCli } from "@agentx/verifier";

const INSPECT_TIMEOUT_MS = 10_000;

/** Whether the image carries `label` with exactly `value`. It never throws: an image that cannot be inspected does not have the label. */
async function executorImageHasLabel(image: string, label: string, value: string, docker: DockerCli): Promise<boolean> {
  try {
    const format = `{{index .Config.Labels "${label}"}}`;
    const inspected = await docker.run(["image", "inspect", "--format", format, image], { signal: AbortSignal.timeout(INSPECT_TIMEOUT_MS), timeoutMs: INSPECT_TIMEOUT_MS });
    return inspected.code === 0 && inspected.stdout.trim() === value;
  } catch {
    return false;
  }
}

/**
 * Whether the executor image on this host evaluates page assertions (rung 2): the image carries the label its build stamps. The worker lists `task.browserEvidenceAssertions.v1` only while this is true, so the broker never sends a
 * plan with assertions to an executor that would refuse it whole (its strict plan parse) and take no pictures either. It never throws: an image that cannot be inspected does not have the label.
 */
export function executorImageRunsPageAssertions(image: string, docker: DockerCli = createProcessDockerCli()): Promise<boolean> {
  return executorImageHasLabel(image, BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL, BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL_VALUE, docker);
}

/**
 * Whether the executor image on this host reads measure checks (BV2's measure code and the pinned axe-core): the image carries `io.rovara.browser-evidence.measures`. The worker lists `task.browserEvidenceMeasures.v1` only while
 * this is true (BV5-4): an older image refuses a plan with `measures` whole, which would cost the run its pictures and page verdicts too.
 */
export function executorImageRunsPageMeasures(image: string, docker: DockerCli = createProcessDockerCli()): Promise<boolean> {
  return executorImageHasLabel(image, BROWSER_EVIDENCE_MEASURES_IMAGE_LABEL, BROWSER_EVIDENCE_MEASURES_IMAGE_LABEL_VALUE, docker);
}

/**
 * PCV: whether the executor image on this host takes the state pictures (one per measure visit, after its steps): the image carries `io.rovara.browser-evidence.states`. The worker lists `task.browserEvidenceStates.v1` only while this
 * is true: an older image refuses a plan with `statePictures` whole, which would cost the run its pictures and measures too.
 */
export function executorImageTakesStatePictures(image: string, docker: DockerCli = createProcessDockerCli()): Promise<boolean> {
  return executorImageHasLabel(image, BROWSER_EVIDENCE_STATES_IMAGE_LABEL, BROWSER_EVIDENCE_STATES_IMAGE_LABEL_VALUE, docker);
}

/**
 * LOC: whether the executor image on this host resolves container locators (`{ containerOf }`): the image carries `io.rovara.browser-evidence.measure-containers`. The worker lists `task.browserEvidenceMeasureContainers.v1` only while
 * this is true (and the image reads measures at all): an older image refuses a plan with such a locator whole, which would cost the run its pictures and every other measure too.
 */
export function executorImageResolvesContainers(image: string, docker: DockerCli = createProcessDockerCli()): Promise<boolean> {
  return executorImageHasLabel(image, BROWSER_EVIDENCE_CONTAINERS_IMAGE_LABEL, BROWSER_EVIDENCE_CONTAINERS_IMAGE_LABEL_VALUE, docker);
}

/**
 * GAP: whether the executor image on this host judges a distance (`gapAtLeast`, `gapAtMost`): the image carries `io.rovara.browser-evidence.measure-gaps`. The worker lists `task.browserEvidenceMeasureGaps.v1` only while this is true
 * (and the image reads measures at all): an older image refuses a plan with such a test whole, which would cost the run its pictures and every other measure too.
 */
export function executorImageJudgesGaps(image: string, docker: DockerCli = createProcessDockerCli()): Promise<boolean> {
  return executorImageHasLabel(image, BROWSER_EVIDENCE_GAPS_IMAGE_LABEL, BROWSER_EVIDENCE_GAPS_IMAGE_LABEL_VALUE, docker);
}
