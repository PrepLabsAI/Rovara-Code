// What a build detector (the install and check commands a repository's own files support) reports, before the scan turns it into lines with sources. Pure over the reader; nothing here runs a command.
import type { ProjectCommand } from "@agentx/contracts";
import type { DetectedCheck, Located, RepositoryReader } from "../reader.js";

export interface BuildDetection {
  setupCommands: Array<Located<ProjectCommand>>;
  checks: Array<Located<DetectedCheck>>;
  /** Globs that change the meaning of every test (kept for the moved detectors; the scan does not use them). */
  fullSuiteOn: Array<Located<string>>;
  /** Plain statements for the maintainer: fixed words, never repository text. */
  notes: string[];
  /** Things only a person can answer. */
  questions: string[];
}
export interface BuildContext {
  repo: RepositoryReader;
  /** The folder the commands run in, relative to the repository ("." for its root). */
  cwd: string;
}
export type BuildDetector = (context: BuildContext) => Promise<Partial<BuildDetection>>;
