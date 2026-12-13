// The thread the scan runs in (see `run.ts`). It has no file access and no environment: every file's text is asked for from the starting thread, which answers through the bounded reader. If a hostile file makes
// a pattern run for ever, only this thread is stuck and the starter ends it. Shipped as its own file beside the broker's handler (infra `packagedFunction`) because the broker is bundled.
// One entry, two jobs: the scan, and (`job: "dependencies"`) the dependency detectors of a project's test services (`env-detect/guarded.ts`), so the broker's package has the one thread file it already ships.
import { threadStart } from "../guard.js";
import { DEPENDENCY_DETECTOR_NAMES, runDetectors } from "../env-detect/index.js";
import { scanRepository } from "./index.js";

const { reader, data, done, failed } = threadStart<{ repo?: string; commit?: string; job?: "dependencies" }>();
(data.job === "dependencies"
  ? runDetectors(reader, ".", { only: [...DEPENDENCY_DETECTOR_NAMES] })
  : scanRepository(reader, { repo: data.repo ?? "", commit: data.commit ?? "" })).then(done, failed);
