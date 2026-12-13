// Test services on Code's AWS deployment: Rovara local AWS (AWS Emulator behind the Rovara front) as a STARTER image, so a project that uses S3, DynamoDB or SQS gets it with no setup, the same as a database.
//
// Cloud gets this entry from its signed catalog. Code has no signed catalog: its hosted workers run the owner starter list (owner-starter-images.ts), a list of digest-pinned images the install keeps its own copies of
// (test-service-mirror.ts). This file is the emulator's part of that list, and it is pure data and two small checks; nothing here reads a file, the environment or the network.
//
//   - WHICH IMAGE. The Rovara front and one pinned AWS Emulator release in one x86_64 image, published at `HOSTED_AWS_EMULATOR_SOURCE` and copied into the install's ECR by digest like the five database images. AWS publishes no
//     image of its own, only an x86_64 and an aarch64 package of each release, so Rovara builds this one (the engine image of the public CI copy of the fork, `image/Containerfile.engine`, built for linux/amd64).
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

/** Where the image is published, for the copy into the install's registry. Public: the copy needs no sign-in. */
export const HOSTED_AWS_EMULATOR_SOURCE = { registry: "ghcr.io", repository: `rovaracli/${HOSTED_AWS_EMULATOR_IMAGE_NAME}` } as const;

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
