// The thread the scan runs in (see `run.ts`). It has no file access and no environment: every file's text is asked for from the starting thread, which answers through the bounded reader. If a hostile file makes
// a pattern run for ever, only this thread is stuck and the starter ends it. Shipped as its own file beside the broker's handler (infra `packagedFunction`) because the broker is bundled.
import { threadStart } from "../guard.js";
import { scanRepository } from "./index.js";

const { reader, data, done, failed } = threadStart<{ repo: string; commit: string }>();
scanRepository(reader, { repo: data.repo, commit: data.commit }).then(done, failed);
