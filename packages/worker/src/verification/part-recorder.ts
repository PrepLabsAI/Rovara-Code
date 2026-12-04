// Never quietly unverified: a part of a split run (Rovara Code v2) works in a working copy of its own, so the run's recorder never saw the commands its session ran, and a task whose parts ran the tests ended
// "Not verified". Each part now records its own commands (in its own copy, so the "before" is the part's), and the run's recorder adopts them when the part ends (`CommandRecorder.adopt`), so Rovara's final
// rerun of the tests the builder found and ran covers the parts too.
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";

/** The named form of an inline extension (its factory is what the tests read). */
type NamedExtension = Extract<InlineExtension, { factory: unknown }>;
import { recorderFingerprint } from "../artifacts.js";
import { CommandRecorder } from "./recorder.js";

export interface PartRecorderInput {
  /** The part's own working copy of the repository. */
  partDirectory: string;
  /** The repository in the run's workspace, and the workspace's root: a `cd` inside the copy is read as the same folder of the repository. */
  repositoryDirectory: string;
  rootPath: string;
  repositoryId: string;
  onDiagnostic: (message: string) => void;
}

/** A recorder for one part's session, fingerprinting the part's copy. */
export function partRecorder(input: PartRecorderInput): CommandRecorder {
  const repositoryRelative = relative(input.rootPath, input.repositoryDirectory).split(sep).filter((part) => part !== "");
  return new CommandRecorder({
    fingerprint: (signal) => recorderFingerprint([{ name: input.repositoryId, directory: input.partDirectory }], signal),
    onDiagnostic: input.onDiagnostic,
    // A `cd` into a folder of the part's copy is the same folder of the repository, where the final rerun runs it; a path outside the copy is left as it is.
    cdTarget: (target) => {
      const inside = relative(input.partDirectory, resolve(input.partDirectory, target));
      return inside.startsWith("..") || isAbsolute(inside) ? undefined : [...repositoryRelative, ...inside.split(sep).filter((part) => part !== "")].join("/");
    },
  });
}

/** Feeds a part session's tool events to its recorder, as the verification extension does for the run's own session. */
export function partRecordingExtension(recorder: CommandRecorder): NamedExtension {
  return {
    name: "rovara-part-recorder",
    factory: (pi) => {
      pi.on("tool_call", async (event, context) => { await recorder.observeCall(event, context.signal); });
      pi.on("tool_result", (event) => { recorder.observe(event); });
      pi.on("tool_execution_end", (event) => { recorder.observeExecutionEnd(event.toolCallId); });
      pi.on("turn_end", () => { recorder.observeTurnEnd(); });
    },
  };
}

/**
 * A part's session runs in its copy of the repository, but the final rerun runs a replay from the workspace root: a replay with no `cd` of its own (`npm test`, run in the copy) is the same command in the repository's
 * folder, so it is given that `cd`. A replay that already has a `cd` (mapped by `cdTarget`) is left as it is, and so is every replay when the repository is the workspace root.
 */
export function rootedReplay(input: Pick<PartRecorderInput, "repositoryDirectory" | "rootPath">, replay: string): string {
  const folder = relative(input.rootPath, input.repositoryDirectory).split(sep).filter((part) => part !== "").join("/");
  return folder === "" || /^cd /u.test(replay) ? replay : `cd ${folder} && ${replay}`;
}

/** What a part's session needs to record: the extension for its session, and `finish` for when the part ends (win or lose), which hands its commands to the run's recorder. Never throws. */
export function recordPart(input: PartRecorderInput, run: CommandRecorder): { extension: NamedExtension; finish: () => Promise<void> } {
  const part = partRecorder(input);
  return {
    extension: partRecordingExtension(part),
    finish: async () => { await part.settled().then(() => run.adopt(part.firstRuns().map((entry) => ({ ...entry, replay: rootedReplay(input, entry.replay) })))).catch(() => undefined); },
  };
}
