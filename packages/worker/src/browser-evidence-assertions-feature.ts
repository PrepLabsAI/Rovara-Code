import { BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL, BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL_VALUE } from "@agentx/contracts";
import { createProcessDockerCli, type DockerCli } from "@agentx/verifier";

const INSPECT_TIMEOUT_MS = 10_000;

/**
 * Whether the executor image on this host evaluates page assertions (rung 2): the image carries the label its build stamps. The worker lists `task.browserEvidenceAssertions.v1` only while this is true, so the broker never sends a
 * plan with assertions to an executor that would refuse it whole (its strict plan parse) and take no pictures either. It never throws: an image that cannot be inspected does not have the label.
 */
export async function executorImageRunsPageAssertions(image: string, docker: DockerCli = createProcessDockerCli()): Promise<boolean> {
  try {
    const format = `{{index .Config.Labels "${BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL}"}}`;
    const inspected = await docker.run(["image", "inspect", "--format", format, image], { signal: AbortSignal.timeout(INSPECT_TIMEOUT_MS), timeoutMs: INSPECT_TIMEOUT_MS });
    return inspected.code === 0 && inspected.stdout.trim() === BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL_VALUE;
  } catch {
    return false;
  }
}
