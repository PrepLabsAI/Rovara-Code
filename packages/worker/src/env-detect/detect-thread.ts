// The thread that runs the detectors (see `guarded.ts`). It has no file access of its own: every file's text is asked for from the thread that started it (which reads through the bounded reader, with its path
// list, size cap and byte budget), and the detection comes back as a plain object. If a hostile file makes a pattern run for ever, only this thread is stuck, and the starter ends it.
import { detectWorkspacePackagesInThread } from "./packages.js";
import { threadStart } from "@agentx/environment";
import { BUILT_IN_DETECTOR_NAMES, runDetectors } from "./index.js";
import { loadPluginDetectors } from "./plugin-detectors.js";

interface Start { workspace?: boolean; cwd: string; legacyOnly: boolean; only?: string[]; /** Vetted detector modules a build-system profile names (port lane P6, item B1). */ detectorModules?: string[] }

const { reader, data: start, done, failed } = threadStart<Start>();

(start.workspace === true
  ? detectWorkspacePackagesInThread(reader, start.cwd, start.only === undefined ? {} : { only: start.only })
  : loadPluginDetectors(start.detectorModules ?? [], BUILT_IN_DETECTOR_NAMES).then((plugin) => runDetectors(reader, start.cwd, {
  legacyOnly: start.legacyOnly,
  ...(start.only === undefined ? {} : { only: start.only }),
  extraDetectors: plugin.detectors,
  extraNotes: plugin.notes,
}))).then(done, failed);
