// Test services on Code's AWS deployment: Rovara local AWS (AWS Emulator behind the Rovara front) as a STARTER image, so a project that uses S3, DynamoDB or SQS gets it with no setup, the same as a database.
//
// Cloud gets this entry from its signed catalog. Code has no signed catalog: its hosted workers run the owner starter list (owner-starter-images.ts), a list of digest-pinned images the install keeps its own copies of
// (test-service-mirror.ts). This file is the emulator's part of that list, and it is pure data and two small checks; nothing here reads a file, the environment or the network.
//
//   - WHICH IMAGE. The Rovara front and one pinned AWS Emulator release in one x86_64 image. AWS publishes no image of its own, only an x86_64 and an aarch64 package of each release, so Rovara builds this one
//     (`environments/local-aws/Containerfile`, from the public snapshot of the fork at `HOSTED_AWS_EMULATOR_BUILD.forkCommit`, by the CodeBuild project of infra/lib/local-aws-image-build.ts) and stores it ONLY in a private
//     ECR repository of the install's own account (owner decision 2026-12-13: never a public registry). The same build is run once; the other account gets the same bytes, by digest, from the copy script
//     (scripts/test-services-mirror.ts `--from-registry`), so the digest pinned in owner-starter-images.ts is the one in every account.
//   - WHICH ENGINE. The release the generated service table was made from (`AWS_EMULATOR_ENGINE_VERSION`): code refuses an entry that names another (`checkEmulatorEngine`), because the table's operations and fidelity scores
//     describe that release and no other.
//   - HOW IT RUNS. The same fixed profile the signed catalog gives the entry (user 10001, read-only root, a 64 MiB tmpfs on /tmp, port 4566, health GET /_rovara/health, reset over HTTP), and the same service tiers.
//     The profile is in CODE, reviewed once, never read from the image, the repository or a list.
import { AWS_EMULATOR_ENGINE_VERSION } from "./generated/aws-emulator-services.js";
import type { CatalogEntry, Emulator } from "./service-catalog.js";

/** The catalog family (and the name of the id) of Rovara local AWS. */
export const HOSTED_AWS_EMULATOR_FAMILY = "local-aws" as const;

/** The last name of the image's repository, in the source registry and in the install's copy: what says that an entry of this family is the emulator image (the family is read from it, as a database's is from `postgres`). */
export const HOSTED_AWS_EMULATOR_IMAGE_NAME = "rovara-local-aws";

/**
 * The NAME the image has in the starter list (the broker's catalog keys an image by its repository and digest, never by where it is pulled from). Nothing is published there and nothing ever pulls from it: `.invalid` is a host
 * that can never resolve, so no copy can be made from it by mistake. The image lives only in each install's own private ECR repository (`testServiceMirrorRepositoryNames`).
 */
export const HOSTED_AWS_EMULATOR_SOURCE = { registry: "private.rovara.invalid", repository: `svc/${HOSTED_AWS_EMULATOR_IMAGE_NAME}` } as const;

/**
 * What the build pins, and where it comes from: the ONE home of these values (the build gives them to the Containerfile as build arguments and to the build script as variables; a test reads the Containerfile and the
 * stack against them). To move to another engine release: change the release (regenerate the service table, `AWS_EMULATOR_ENGINE_VERSION`), the package's sha256 for linux/amd64 and, if the fork changed, its snapshot commit.
 */
export const HOSTED_AWS_EMULATOR_BUILD = {
  /** The public snapshot of the fork (the Go front, its licence files and README), cloned anonymously. Only source is public; the image never is. */
  forkRepository: "https://github.com/rovaracli/rovara-local-aws",
  /**
   * The snapshot commit (`snapshot/<first 12 of it>` on the fork): the fork's rovara/engine-<release> branch for CI. The build refuses a checkout that is not exactly this commit. The front at this commit is
   * engine-agnostic at run time (it starts whatever engine binary the image holds), but its service identification tables (front/services_gen.go) are generated from the service table of ONE release, so this commit
   * must be the front regenerated for `AWS_EMULATOR_ENGINE_VERSION` (the fork's `gen -check` proves it against Code's table; the weekly updater, scripts/aws-emulator/weekly-update.sh, moves both together).
   */
  forkCommit: "49f9e2f59e1ef4d1f26681d83999bc7659ed7f46",
  /** The image's one platform: every Rovara machine is x86_64. */
  platform: "linux/amd64",
  /** The sha256 of AWS's signed x86_64 package of the table's engine release (`aws-emulator_<AWS_EMULATOR_ENGINE_VERSION>-1_amd64.deb`), read by scripts/aws-emulator/verify-engine-package.sh after the gpgv VALIDSIG by the signer below (the Containerfile checks both again). */
  engineDebSha256: "5f04ca25922d1f43a499e1ac643e7f0821db1cf01b999638ded8359bffa9cba8",
  /** The fingerprint of AWS's publishing key: the only key the package's signature may be by. */
  engineSignerFingerprint: "98BCF336A3BE53B734E967C52E5BF49BD940F624",
  engineBaseUrl: "https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS",
  /** The Containerfile, in this repository. */
  containerfile: "environments/local-aws/Containerfile",
} as const;

/** Whether an image repository is the emulator's: only its last name counts (the same rule as for a database), so the install's copy and the source both pass. */
export const isHostedAwsEmulatorRepository = (repository: string): boolean => repository.split("/").at(-1) === HOSTED_AWS_EMULATOR_IMAGE_NAME;

/** The services Rovara local AWS lists in each tier on purpose; every other service of the generated table is `available` (the chooser never picks it by default). The same lists as the signed catalog's entry. */
export const HOSTED_AWS_EMULATOR_SERVICES: Emulator["services"] = {
  supported: ["s3", "dynamodb", "sqs", "sns", "sts", "secretsmanager", "ssm", "kms", "events"],
  functions: ["lambda"],
  model_endpoint_front: ["sagemaker-runtime"],
  available: ["dynamodbstreams", "kinesis", "stepfunctions", "apigateway", "cognito-idp", "logs"],
};

/** What Rovara starts the emulator with, fixed here and read from nowhere else. 512 MiB: private memory is held to 256 MiB at peak and the 64 MiB /tmp counts against the container. */
export const HOSTED_AWS_EMULATOR_PROFILE: Pick<CatalogEntry, "run" | "health" | "resources" | "connect" | "reset"> & { licence: string; emulator: Emulator } = {
  run: { user: "10001:10001", readOnlyRoot: true, tmpfs: [{ path: "/tmp", sizeMiB: 64 }], ports: [4566], extraArgs: [] },
  health: { kind: "http", port: 4566, path: "/_rovara/health", startTimeoutS: 30 },
  resources: { memMiB: 512, cpus: 1, pids: 512 },
  // The region variables are Rovara's to set from the plan's `aws` block, so the entry carries the same two the signed catalog's does.
  connect: { templates: { AWS_REGION: "{region}", AWS_DEFAULT_REGION: "{region}" }, defaultAliases: ["aws"] },
  reset: { kind: "http_reset" },
  licence: "LicenseRef-Rovara AND CC0-1.0 AND Apache-2.0 AND BSD-3-Clause",
  emulator: { services: HOSTED_AWS_EMULATOR_SERVICES, engineVersion: AWS_EMULATOR_ENGINE_VERSION, iamEnforced: false, storage: "memory" },
};
