// Imported by the shared setup (module-state.ts), the faux model and the task-flow harness: the stand-in models the tests' hand-made review reports name. A review by a model that is not rated "full" gives notes only (packages/contracts/src/review-gate.ts), and the
// ratings list holds real models only, so a test that builds a review report by hand with a stand-in model ("scripted", "test", "p"...) and expects it to block would read as notes without this. Rows are keyed by
// canonical name, so the version a report names is what matters. A test of the gate itself uses a model that is not here (or a real one from the list).
import { registerStandInGateRatings } from "@agentx/contracts";
import { registerStandInGateRatings as registerInSource } from "../../packages/contracts/src/review-gate.js";

const STAND_IN_VERSIONS = ["1", "v", "second-a", "review-v1", "model-a", "first-v1", "scripted", "unknown"] as const;

// Two copies of the contracts are loaded: the built package (the broker and the worker read it) and the source (the contract tests import it); each has its own ratings list.
const models = STAND_IN_VERSIONS.map((modelId) => ({ provider: "stand-in", modelId }));
registerStandInGateRatings(models);
registerInSource(models);
