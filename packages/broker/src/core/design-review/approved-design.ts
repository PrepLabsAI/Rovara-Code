// Design review stage: the approved design in the spec write-back. Which design is approved, when the spec must wait for it, and the design's text laid out for the
// spec renderers (all four put `SpecDraft.design` under their own design heading: Kiro `design.md`, Spec Kit `plan.md`, the team template's design slot, Rovara `spec.md`).
// Only the APPROVED design's text goes in, and only text that hashes to the digest a person approved. Reviewer findings, questions, paraphrases and manifests are never an input here, so they cannot be written to the meta repo.
// PURE: no store, no network, no env var, no IAM. The write itself is the existing spec write-back (SPEC_WRITE result -> `acceptSpecWrite` -> `publishSpec`).
import { type WorkflowSnapshot } from "@agentx/contracts";





/** The digest of the task's latest design document, when a person's approval names it (the broker's own automatic decisions are never an approval). Undefined otherwise. */
export function approvedDesignDigestOf(workflow: Pick<WorkflowSnapshot, "artifacts" | "decisions"> | undefined): string | undefined {
  if (workflow === undefined) return undefined;
  const design = workflow.artifacts.filter((artifact) => artifact.type === "design").at(-1);
  if (design === undefined) return undefined;
  const decided = workflow.decisions.some((decision) => decision.decision === "APPROVE" && decision.artifactDigest === design.sha256 && decision.actorRole !== "AGENTX");
  return decided ? design.sha256 : undefined;
}


