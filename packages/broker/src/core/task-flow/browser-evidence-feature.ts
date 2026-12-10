// TE-H1 browser evidence (DEC 241): the request to photograph the changed pages goes only to a worker that lists the feature. Its own file, as `detected-checks-feature.ts` is, so the dispatcher stays small.
import { BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_VIDEO_FEATURE } from "@agentx/contracts";

/** The callbacks the browser-evidence request is the only reason for: a capability that names them goes only with the request. */
export const BROWSER_EVIDENCE_ACTIONS: readonly string[] = ["browser-evidence", "browser-evidence-sign-in"];

/** Whether this run asked for the pictures and its worker cannot take them (its strict parse would refuse the field): the checks run without them, and the step is never refused for it. */
export function browserEvidenceUnsupported(kind: string, payload: Record<string, unknown>, features: readonly string[]): boolean {
  return kind === "task" && payload["browserEvidence"] !== undefined && !features.includes(BROWSER_EVIDENCE_FEATURE);
}

/**
 * Drops the request from the payload of a run whose worker cannot take it; a worker that takes the pictures but not the video is sent the request without its video part (the pictures are still taken).
 */
export function withoutUnsupportedBrowserEvidence(unsupported: boolean, payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  const request = payload["browserEvidence"];
  if (unsupported) {
    delete payload["browserEvidence"];
    log({ event: "browser_evidence_dropped_unsupported_worker" });
  } else if (typeof request === "object" && request !== null && !Array.isArray(request) && "video" in request && !features.includes(BROWSER_EVIDENCE_VIDEO_FEATURE)) {
    const { video: _video, ...withoutVideo } = request as Record<string, unknown>;
    void _video;
    payload["browserEvidence"] = withoutVideo;
    log({ event: "browser_evidence_video_dropped_unsupported_worker" });
  }
}
