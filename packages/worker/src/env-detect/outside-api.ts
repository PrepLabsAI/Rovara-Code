// The outside API detector (fakes drafted from public API docs, owner decision 12-13): which third-party HTTP APIs the project's code and tests call (Stripe, Twilio, a plain REST call), as `http:<host>` dependency candidates
// that carry only files and lines and the NAMES of base-address variables the code reads. The reading is `@agentx/environment`'s `detectOutsideOperations` (pure over the reader); this only reports its candidates.
// Rovara starts nothing for one: the broker backs it only with a fixture set a person approved (core/test-env/dependency-proposal.ts).
import { detectOutsideOperations, outsideCandidatesOf } from "@agentx/environment";
import type { DependencyCandidate, Detector } from "./types.js";

export const detectOutsideApi: Detector = async ({ repo }) => {
  const candidates = outsideCandidatesOf(await detectOutsideOperations(repo));
  // The same candidate, with only the hints the detector sets (the contract's own type allows `undefined` where the worker's does not).
  const dependencies: DependencyCandidate[] = candidates.map((candidate) => ({ family: candidate.family, kind: candidate.kind, evidence: candidate.evidence, strength: candidate.strength, hints: { seenBy: ["outside-api"], ...(candidate.hints.envNames === undefined ? {} : { envNames: candidate.hints.envNames }) } }));
  return dependencies.length === 0 ? {} : { dependencies };
};
