// Design review stage: what the planner's saved answer becomes when the DESIGN phase wrote the Rovara template (template.ts). The answer is read strictly (all eight sections, one `rovara-design-meta` block), stored as
// a Markdown design document under its own digest, and submitted for review by the workflow's ordinary move (`submitWorkflowArtifact`, which sends a design of a task with a design review to its review). A design that does not read
// is not stored: the caller asks the planner again with what was wrong, or blocks. Only reached when the task has a `designReview`; with it off the claims format is stored as before.



/** The key a design document is stored under: next to the structured documents, with its own extension. */
export const designDocumentKey = (ownerKey: string, workspaceId: string, artifactId: string): string => `private/${ownerKey}/${workspaceId}/plan-documents/${artifactId}.md`;

