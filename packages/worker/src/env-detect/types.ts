// Environment detectors (E2, design proof-test-env section 4.1): CODE reads the repository first and says what it found, with where (file and line) or which detector. The read-only setup agent then fills only the gaps.
// Detectors are pure over a bounded reader: they never run a command and never read outside the file list they are given.
import type { ProjectCommand, SageMakerDetectionSignal, TestEnvDependencyKind } from "@agentx/contracts";

export type { DetectedSource, Located, DetectedCheck, RepositoryReader } from "@agentx/environment";
export { blocksBetween, findLine, lineOf } from "@agentx/environment";
import type { DetectedCheck, Located, RepositoryReader } from "@agentx/environment";

export type DetectedServiceKind = "sagemaker_runtime" | "http";
export interface DetectedService {
  kind: DetectedServiceKind;
  /** The endpoint name (SageMaker) or the host (http). A SageMaker client with no literal endpoint name is reported as a question instead. */
  target: string;
}

export interface DetectedIac { provider: "cdk" | "cloudformation" | "terraform"; path: string }

/** A file and line a dependency was seen at (test services D1-D7). Never a detector name: a candidate's evidence is always something a person can open. */
export interface DependencyEvidence { path: string; line: number }

/** How sure a detector is: `declared` (a compose, CI or IaC file says it runs), `used` (code or settings reach for it), `mentioned` (a manifest lists a driver). */
export type DependencyStrength = "declared" | "used" | "mentioned";

/** A flag on something Rovara will not do as written. Closed list: a flag is fixed words, never repository text. */
export const DEPENDENCY_REFUSED_FIELDS = ["privileged", "host_network", "host_pid", "host_ipc", "host_volume", "docker_socket", "cap_add", "devices", "build"] as const;
export type DependencyRefusedField = (typeof DEPENDENCY_REFUSED_FIELDS)[number];

export interface DependencyKeyAttribute { name: string; type: "S" | "N" | "B" }
export interface DependencyResource {
  kind: "table" | "bucket" | "queue" | "topic" | "secret" | "parameter" | "key" | "bus" | "rule";
  /** The physical name when the code writes one as a plain identifier, else the template's own id for it. */
  name: string;
  keySchema?: { partitionKey: DependencyKeyAttribute; sortKey?: DependencyKeyAttribute };
  /** A topic: the names of the declared queues that subscribe to it. */
  queues?: string[];
  /** A `String` parameter: the template's literal default when it writes one (a secret's value is never read at all). */
  value?: string;
  /** A key: its alias (`alias/name`). */
  alias?: string;
  /** A rule: its bus (absent: the default bus), and its event pattern (JSON text) or schedule. */
  bus?: string;
  pattern?: string;
  schedule?: string;
}

/**
 * What a detector learned beyond the family. Every value here is a name, a number or a fixed word: a value from a file (a password, a token, a host) is never copied. `url` keeps a connection setting's scheme and
 * host FAMILY (`local`, `private`, `cloud`, `unknown`), never the host.
 */
export interface DependencyHints {
  /** The major version an image tag or manifest named (`16` for `postgres:16.4-alpine`). */
  version?: string;
  /** The names (not values) of the settings that point the code at it. */
  envNames?: string[];
  ports?: number[];
  hasHealthcheck?: boolean;
  /** Repository-relative files that seed it (an init script mounted into the image). */
  initFiles?: string[];
  /** Compose service names this one waits for. Names only. */
  dependsOn?: string[];
  /** Things Rovara would refuse to run as written (compose / CI / dev container). */
  refused?: DependencyRefusedField[];
  /** Code hard-codes an endpoint, bypassing the endpoint variables (owner Q1: settings only in v1). */
  explicitEndpoint?: boolean;
  /** The project's own tests already fake it in their process (`faked_by_tests`). */
  fakedByTests?: boolean;
  /** Testcontainers starts it in the tests (cannot run inside Rovara). */
  testcontainers?: boolean;
  /** The settings that name it parsed down to scheme and host family. */
  url?: { scheme: string; hostFamily: "local" | "private" | "cloud" | "unknown" };
  /** Resources infrastructure code declares (tables with their key schema, buckets, queues, topics), at most 24: what Rovara local AWS creates when it starts. */
  resources?: DependencyResource[];
  /** An AWS service of the emulator's table that no seed handler creates resources for: it starts empty and the tests create their resources. */
  startsEmpty?: boolean;
  /** SM4: the SageMaker endpoint names the code, its settings or its infrastructure code write as literals (at most 16), and fixed words for the signs of SageMaker use a detector saw. */
  endpointNames?: string[];
  sagemakerSignals?: SageMakerDetectionSignal[];
  /** Which detector families saw it (`compose`, `ci`, `env`, `driver`, `sdk`, `test`, `iac`). */
  seenBy?: string[];
}

/** What every dependency detector (D1-D7) reports. Candidates with the same family merge into one (`mergeCandidates`). A person or the chooser still decides the backing; nothing here is a `TestEnvDependency`. */
export interface DependencyCandidate {
  /** A `FamilyId`: `postgres`, `redis`, `aws:s3`, `http:<host>`, ... */
  family: string;
  kind: TestEnvDependencyKind;
  /** Where it was seen: files and lines, at most 8 once merged. */
  evidence: DependencyEvidence[];
  strength: DependencyStrength;
  hints: DependencyHints;
}

export interface Detection {
  setupCommands: Array<Located<ProjectCommand>>;
  /** Commands that fill a database (a `seed` script in package.json). Never setup: the draft routes them to the database dependency's seed when one is found (TS-UX-1). Absent when none. */
  seedCommands?: Array<Located<ProjectCommand>>;
  /**
   * TS-UX-1 item 7: the package.json scripts whose program file reads a database setting (`plant` -> `node tools/plant.js`, which reads `process.env.DATABASE_URL`), cited at that read. A command that runs one needs the
   * database, so it is routed like a seed even when its words say nothing of seeding. Absent when none.
   */
  databaseScripts?: Array<Located<string>>;
  /** SQL files of test data (seed-files.ts), repository-relative. Offered as the database dependency's file seed, preferred over a command (TS-UX-1 item 9). Absent when none. */
  seedFiles?: Array<Located<string>>;
  checks: Array<Located<DetectedCheck>>;
  services: Array<Located<DetectedService>>;
  iac: Array<Located<DetectedIac>>;
  /** Dependency candidates (test services D1-D7). Absent unless a detector found one, so a repository with none gives today's detection byte for byte. */
  dependencies?: DependencyCandidate[];
  /** Globs that change the meaning of every test (lockfiles, conftest, build and CI config). */
  fullSuiteOn: Array<Located<string>>;
  /** Plain statements for the maintainer: what was found that the proposal cannot use, and what is not known. Fixed words, never repository text. */
  notes: string[];
  /** Things only a person can answer. */
  questions: string[];
}

export const emptyDetection = (): Detection => ({ setupCommands: [], checks: [], services: [], iac: [], fullSuiteOn: [], notes: [], questions: [] });

export interface DetectorContext {
  repo: RepositoryReader;
  /** The repository's directory in the workspace (the `cwd` of its commands). */
  cwd: string;
}

export type Detector = (context: DetectorContext) => Promise<Partial<Detection>>;

