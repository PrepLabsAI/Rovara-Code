// Imported by the shared setup (module-state.ts), the faux model and the task-flow harness: the stand-in models the tests' hand-made review reports name. A review by a model that is not rated "full" gives notes only (packages/contracts/src/review-gate.ts), and the
// ratings list holds real models only, so a test that builds a review report by hand with a stand-in model ("scripted", "test", "p"...) and expects it to block would read as notes without this. Rows are keyed by
// canonical name, so the version a report names is what matters. A test of the gate itself uses a model that is not here (or a real one from the list).
import { registerStandInGateRatings, rememberOfferedRatings } from "@agentx/contracts";
import { registerStandInGateRatings as registerInSource } from "../../packages/contracts/src/review-gate.js";
import { rememberOfferedRatings as rememberInSource } from "../../packages/contracts/src/rating-book.js";
import { mergedRatings, strengthPositions } from "../../packages/model-gateway/src/model-rating-view.js";

const STAND_IN_VERSIONS = ["1", "v", "second-a", "review-v1", "model-a", "first-v1", "scripted", "unknown"] as const;

// Two copies of the contracts are loaded: the built package (the broker and the worker read it) and the source (the contract tests import it); each has its own ratings list.
const models = STAND_IN_VERSIONS.map((modelId) => ({ provider: "stand-in", modelId }));
registerStandInGateRatings(models);
registerInSource(models);

// The ratings a gateway sends today: the stop-gap rows of the gateway's seed (the ratings table of the model policy, packages/contracts/src/release-model-register.ts) with their strength order, told to the book the way the broker's offered-models reader tells it.
// A test of a model that is not in the seed (or of no rating at all) uses a model the seed does not hold.
const seeded = mergedRatings([]);
const positions = strengthPositions(seeded);
const wire = [...seeded.values()].map((rated) => ({ model: rated.model, ratings: rated.jobs, strengthOrder: positions.get(rated.model)! }));
rememberOfferedRatings(wire);
rememberInSource(wire);
