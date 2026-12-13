# The worker image pin: one writer

The session provisioner launches workers from the AMI named by the setting `/agentx/<env>/worker-qualified-ami-x86` (`QUALIFIED_AMI_SETTING_NAME`), and the reconciler recycles idle workers that run another AMI. Two features can write it (with `agentx:autoRequalifyPin=machine-image` only the second does):

- AUTOREQUALIFY (`packages/broker/src/aws/runtime-requalify-steps.ts`) writes the AMI of the browser and API test machine it just qualified, so workers and that machine share a kernel.
- MACHINE-IMAGE (`scripts/release-machine-image.ts`, run by the production and beta release) writes an AMI that already holds the worker, executor and verifier images, so a new workspace starts in seconds less.

They must never both be writing: each release would flip the pin and the reconciler would recycle idle workers each time. The rule is one writer per installation, and the release step enforces it (the settings lints keep CDK context reads out of the stack, so there is no synth-time check).

The machine image step writes the pin only while it is empty or names an AMI of this account carrying the tag `rovara:purpose=machine-image`. Any other pin (the requalifier's runner AMI, a stock AMI id, a malformed value) is left alone, nothing is baked, and the release logs `MACHINE-IMAGE-NOT-BAKED: the worker image pin ... was not written by this pipeline`. So with AUTOREQUALIFY on, the requalifier overwrites the pin once and the release step stands down: no flip-flopping. To hand the pin to the machine image, delete the setting once. With the CDK context `agentx:autoRequalifyPin=machine-image` (set in the release data of beta and production) the requalifier is not a writer at all: its machine has no `recordAmi` state, its Lambda role has no `ssm:PutParameter` on the pin, and it launches its runner from the AMI the pin names when that is an available machine image of this account, so the runner and the workers still share a kernel. Without the context, decide per installation before enabling AUTOREQUALIFY: it owns the pin (kernel match with the test machine) or the machine image does (faster workspace starts), not both. See `docs/architecture/automatic-requalify-rollout.md`.

## How the pin moves (MACHINE-IMAGE)

A bake takes 20-45 minutes and a production release about 15, so a release never waits for it.

- Release N finds no AMI tagged with its image key: it starts the bake and records `<key> <build ARN>` in `machine-image-pending`.
- Release N+1 reads `machine-image-pending`. A finished build is checked (x86_64, available), tagged with the key it was baked for and pinned (so the pin is one release behind; the boot pulls only the layers that changed). A running build is left alone. An ended build is reported and a new one is started.
- A release whose images already have a tagged AMI (an unchanged release, or a rollback) pins that AMI at once.
- The pinned AMI carries the tag `rovara:pinned=true` (removed from the one it replaces). The Image Builder lifecycle policy selects only images tagged `rovara:purpose=machine-image` and keeps the newest three images per recipe version (the count is per recipe version: a recipe change starts a new group, and older groups keep up to three images each), and it never deletes an AMI with the pinned tag.
