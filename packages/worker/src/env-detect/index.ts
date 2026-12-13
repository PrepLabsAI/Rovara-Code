// Moved to @agentx/environment (the broker reads the same dependency detectors); kept here so the worker and its tests import from the same path.
export * from "@agentx/environment/env-detect/index";
export { buildEnvironmentDraft, proposalFromDraft, type EnvironmentDraft, type PendingService } from "./propose.js";
