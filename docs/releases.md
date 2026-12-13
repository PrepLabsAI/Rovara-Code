# Rovara releases

A release is a tagged, versioned bundle: the CloudFormation templates the installer deploys, the
code packages those templates reference, two container images, and the Rovara Code CLI on npm
(`@preplabsai/rovara-code`, command `rovara`, compatibility alias `agentx`). All of
it is built from the same tagged commit, so a release is always self-consistent.

## What a release contains

A release directory looks like this:

- `release.json`: the manifest: version, git commit, and a checksum for every file below.
- `legal/LICENSE` and `legal/RELICENSED.md`: the Apache 2.0 terms and the immediate grant for
  earlier versions, both listed and checksummed in `release.json`.
- `templates/<region>/<part>.template.json`: one CloudFormation template per stack part
  (`access`, `foundation`, `identity`, `runtime`, `control-plane`, `slack`), for each region the
  release covers. The covered regions are exactly the ones with verified EC2 worker
  availability-zone IDs (`SUPPORTED_REGIONS` in `infra/lib/production-foundation.ts`; today just
  `us-east-1`). Adding a region means adding its verified zone IDs there; nothing else changes.
- `packages/<assetId>.zip`: the Lambda code each template references, one zip per package, named
  by the hash of its contents so the same code always produces the same file. Code packages are
  shared across every region a release covers, because asset hashes don't depend on region.
- Three container images (the worker, the Slack listener and the model gateway, built from
  `environments/model-gateway/Dockerfile`), pushed to ECR Public and referenced
  only by digest (a fixed fingerprint), never by a tag that could later point at something else.
  Every image is built natively for `linux/amd64` on an x86 runner, with no emulation: Rovara runs on one architecture
  (X86 design). Each push is one image manifest, so the release has one digest per image, and the release job fails
  unless the registry shows that digest as `linux/amd64`. A worker boot pulls the worker digest. Until the x86 release
  the images were `arm64`, and the worker's amd64 half was opt-in and built under QEMU (`AGENTX_PUBLISH_WORKER_AMD64`, removed).
  Machine sizes are x86 (the standard size is 2 vCPU / 8 GB, moved up per project from measured runs; there is no switch for it).
- The worker image carries Node 22 (the worker's own, pinned) with Node 20 and 24, Git and Git LFS, the Docker CLI and Compose,
  Python 3 with pip and venv plus Python 3.12, uv, Java 21 with Maven and Gradle, Go, Rust, .NET, Ruby, PHP with Composer, and C and C++ with CMake
  (the default versions are in `environments/base/mise.toml`; CI's `worker-image` job builds the image and runs one program per language). A change to `environments/base/Dockerfile` reaches installs only through a new release's
  worker image: tag a release, and upgrade each environment with `agentx upgrade`. Bookworm's
  system Python is externally managed (PEP 668), so a repository should use `python3 -m venv` or
  uv, not a bare `pip install`. `uv python install` needs network access.
- The CLI, published to npm as a single self-contained package with no separate dependencies to
  install.

## How templates render for your environment

The published templates are not built once per customer environment. They are synthesized a
single time for a reserved, made-up environment name that no real environment is allowed to have
(`qqenv-placeholderqq`). At install time, the CLI replaces every occurrence of that placeholder
(including the underscore-only form some AWS resource names require) with your real environment
name, and refuses to proceed if any trace of the placeholder is still left afterward.

This keeps one code path for naming instead of two (a template-time one and a CloudFormation-time
one), and it lets a release check prove the rendered template is byte-for-byte what synthesizing
directly for that environment name would have produced (FR-012).

## Cutting a release

1. Tag a commit on mainline `vX.Y.Z` (for example `v1.2.3`) and push the tag. Only repository
   admins can push `v*` tags (the `release-tags` ruleset). A tag on a commit that is not on
   mainline stops the workflow before it publishes anything.
2. That triggers the `Release` GitHub Actions workflow (`.github/workflows/release.yml`). It always
   runs its verification gate before any publishing job:
   - **prepare**: checks whether GitHub CI already passed on byte-identical code
     (`scripts/release-ci-proof.ts`), builds the workspace (`npm run build`), and runs
     `npm run infra:synth`. `infra:synth` always runs even when the other checks are skipped: it is
     cheap, CI's affected mode may skip `release-check`, and the publishing jobs depend on it.
   - **CI proof policy**: like the AWS release pipeline (`infra/lib/release-pipeline.ts`), the
     release workflow accepts a passing `local` check run on a commit whose git tree matches the
     tagged commit byte-for-byte, including affected-mode and reuse-mode merge-queue runs (every
     commit on mainline enters through the merge queue after `local` passes). The tests run once,
     in the merge queue: a pull request's ordinary run runs only the fast checks (typecheck, lint of
     its changed files), so a pull request head counts as proof only when its check suite shows a
     passing `test (n/m)` shard (a `full-ci` or "Batch ..." run); the merge-queue commit's own run
     is the normal proof. Because `release.yml`
     does not run `linux-runtime`, it also accepts a full CI run (`ci-mode (full)` succeeded) whose
     `local` failed solely because `linux-runtime` failed or timed out while `plan`, `quick`,
     `typecheck`, `build`, `release-check`, and all eight `test (1/8)`-`test (8/8)` shards
     succeeded in that check suite. Any failure to prove never fails the release; it falls back to
     running the full checks.
   - **Fallback checks** (only when no CI proof is found): `typecheck` (`npm run typecheck` and
     `npm run typecheck:all`), `lint`, and `test-shards` (the full test suite in 8 parallel shards
     using Vitest's duration sequencer and the same pinned `gitleaks` installation as `ci.yml`) run
     in parallel against the build output packed by `prepare`.
   - **test** (gate): verifies that `prepare` succeeded and either a valid CI proof was reused
     (logging the candidate commit) or every fallback check succeeded, blocking `images` on any
     failure.
3. Nothing else happens unless the repository variable `AGENTX_PUBLISH_ENABLED` is exactly `true`.
   It is `true` since v0.1.0; see "Release setup" below.
4. When publishing is enabled, more jobs run in order:
   - **executor-build** (only when `AGENTX_PUBLISH_EXECUTOR_IMAGE` is `true`): installs and builds the repository,
     builds the executor image, smoke-tests it under its production sandbox and hands it to `images` as a file
     with its sha256 and image ID. It has no `id-token`, so the repository's and its dependencies' code runs
     with no way to assume the publish role.
   - **worker-build**: builds the worker image for `linux/amd64`, runs the per-language smoke test
     (`scripts/worker-toolchain-smoke.ts`, the same commands as CI's `worker-image` job) inside it and hands it to
     `images` as a file with its sha256 and image ID. Like `executor-build` it has no `id-token`.
   - **images**: loads the smoke-tested worker image and the executor image (it requires each file's sha256 and
     the loaded image ID the build job reported, before the publish role is assumed), builds the other images,
     pushes them, then reads back the digest and the platform the registry itself reports (not just what the
     build produced) before trusting it. It installs and builds nothing from the repository.
   - **release-build** and **release**: `release-build` holds no write right (`contents: read`): it builds the
     release directory, verifies it, and hands over the tarball of the whole directory, `release.json` and a
     sha256 list. `release` is the only job with `contents: write`, and it runs no
     repository or dependency code: it checks the files against the list the build job reported and against
     the exact file set (regular files only), then creates the GitHub release titled "Rovara X.Y.Z" with the
     tarball and `release.json` attached. The release notes are the tag's message, read through the API.
   - **npm-pack** and **npm**: the CLI is packed in one job and published in another. `npm-pack` holds no
     publish right: it runs `npm ci`, the build and `npm run release:pack-cli`, and hands over the one
     tarball and its sha256. `npm` is the only job that holds the npm OIDC token, and it runs no
     repository or dependency code: no checkout, no install, no build, no cache. It downloads the
     tarball, refuses it unless the file name, the sha256 the pack job reported and the package name and
     version inside it are exactly this tag's, installs one exactly pinned npm (11.21.2; trusted
     publishing needs 11.5.1 or newer, and the pin is the newest 11.x that has been out for two weeks),
     and publishes through npm trusted publishing, which adds provenance. A version already on the
     registry is skipped, not failed. `npm` runs on a GitHub-hosted runner, because npm accepts
     provenance only from those (#1568). The tarball also carries the Code API definitions under
     `api/`, importable as `@preplabsai/rovara-code/api`; there is no separate package or job for them.
   - **installer-pack** and **installer**: `installer-pack` builds the Launch in AWS button's installer
     (`npm run release:installer`) with no AWS credential, and lists every file with its sha256.
     `installer` is the only job that holds the AWS publish role, and it runs no repository code:
     it checks the files against the list the pack job reported and against the installer's layout, then
     only copies them to the installer bucket: `<version>/installer.template.json` and
     `<version>/packages/<assetId>.zip` first, then `latest/installer.template.json`, which the
     README's button opens. It runs only when `AGENTX_INSTALLER_BUCKET` is set, and after npm, so
     the template's pinned CLI version is always published.
   - **What this protects, and what it does not.** A job with `id-token: write` can mint a GitHub OIDC token, for
     any audience, from its first step on, so any code that runs in such a job (a dependency's install script,
     a build step, a smoke test) can take over npm trusted publishing or assume the AWS publish role; the same
     holds for code that runs while a job holds `contents: write`. The build jobs hold neither, so a malicious
     dependency there gets a read-only token and nothing reusable. It does not protect the release itself
     against a compromised build: a compromised build job writes both the files and its own job outputs, so the
     publish job would publish the malicious bytes of that release (with valid provenance). What the second
     channel (sha256 in the job outputs) does catch is another job in the same run replacing the files. The
     publish jobs also pass `--ignore-scripts`, check that the npm tarball is one `package/` tree with one
     `package.json`, restore no cache, and use actions pinned by commit SHA (the tag is named in a comment).
   - The `images` job still holds `id-token: write` and runs repository Dockerfiles. Their `RUN` steps run
     inside the build containers, which get neither the runner's environment nor the registry login, and the
     base images are digest-pinned. The executor image is built, and its repository code runs, in
     `executor-build`, which has no `id-token`; the base image there is pulled anonymously from ECR Public
     (one pinned image, once per release).
5. The version always comes from the tag name. There is no way to type a different version by
   hand, even when re-running the workflow manually. A manual run must still be started from a
   tag, or it fails immediately with a clear error.

## Checking a release on your own machine

- `npm run release:build -- --version <version> --out <dir> [--worker-image <repo@sha256:...>] [--slack-image <repo@sha256:...>]`
  builds the same release directory the workflow builds (the image flags are optional; leave them
  out to build templates and packages only).
- `npm run release:verify -- <dir>` checks every file's checksum against `release.json`, then
  rebuilds the templates and packages from the current checkout and compares them again, to catch
  a release directory that no longer matches what today's source would produce.
- `npm run release:pack-cli -- --version <version> --out <dir> [--name <package-name>]` builds the
  npm package for the CLI and packs it into a tarball, without publishing anything.
- `npm run release:installer -- --version <version> --bucket <installer bucket> --out <dir>` builds
  the installer's quick-create template and code package as the workflow uploads them, and prints
  the Launch in AWS address. `aws cloudformation validate-template --template-body file://<dir>/latest/installer.template.json`
  checks the template without creating anything.

## Release setup

The first release, v0.1.0, shipped on 2026-10-06 from commit `87d28a2d`. Everything below is in
place; this records what it is, so a change to any piece can be made deliberately.

- **ECR Public repositories.** `agentx-worker`, `agentx-slack` and `agentx-gateway` (created 2026-11-26 for v0.5.4, #1572) in the release account (`<release-account-id>`, found in the private release runbook)
  in `us-east-1`, under the registry alias `i7z2k3a8`. A shorter alias, `agentx`, is requested and
  waiting on AWS's approval; switching to it means changing `AGENTX_ECR_PUBLIC_ALIAS`.
- **The publish role.** `arn:aws:iam::<release-account-id>:role/agentx-github-release` can push images
  only to those three repositories (its inline policy `publish-images`), plus the two sign-in permissions ECR Public requires
  (`ecr-public:GetAuthorizationToken` and `sts:GetServiceBearerToken`). Its trust policy accepts
  GitHub's OIDC token only for this repository's version tags, matched by immutable ID rather than
  name:

  ```text
  token.actions.githubusercontent.com:aud = sts.amazonaws.com
  token.actions.githubusercontent.com:sub like repo:*@272978771/*@1307121896:ref:refs/tags/v*
  ```

  `272978771` is the PrepLabsAI organization and `1307121896` this repository. GitHub uses
  immutable subjects for this repository (`gh api repos/PrepLabsAI/Rovara-Code/actions/oidc/customization/sub`),
  so a rename does not break the role; a transfer to another organization would.
- **The browser executor repository (not yet created).** Releases from the web/API runtime on
  also push `agentx-executor` (the browser executor image, built from
  `environments/e2e-executor/Dockerfile`; the worker pulls it at boot as `EXECUTOR_IMAGE`) and record
  its digest in release.json. Before the first such release, an owner creates the ECR Public
  repository `agentx-executor` beside the other three and adds it to the publish role's push
  permissions; until then the `images` job fails at that image. `release-test.yml` does not push it
  yet: the release test installs without an executor image, which the runtime stack allows.
  The release workflow builds and publishes the executor only when the repository variable
  `AGENTX_PUBLISH_EXECUTOR_IMAGE` is `true` (default off), so tagged releases keep working until
  the owner has created the repository and extended the role; release.json then has no executor
  image, which the runtime stack allows. Set the variable once both exist.
  Once the variable is `true`, release.json has an `images.executor` entry, and `ReleaseManifestSchema`
  validates `images` strictly (unknown keys are refused). A CLI built before the executor existed
  rejects such a release, so upgrade the CLI before installing or updating from a release newer than
  the one that first publishes the executor. Strictness is deliberate: an image key a CLI does not
  know must not be skipped silently.
- **The executor image is smoke-tested under its production sandbox before it is published.** The `executor-build` job
  builds the executor for linux/amd64 into the runner's Docker (`--load`), runs `npx --no-install tsx scripts/executor-smoke.ts <image>`,
  and saves that same image; the `images` job loads it, requires the same file hash and image ID, tags it and
  pushes it (`docker push`), so the published bytes are the smoke-tested bytes; a failing smoke test stops the
  release before anything is pushed. `executor-build` installs and builds the repository
  and applies the CI-only `kernel.apparmor_restrict_unprivileged_userns=0` sysctl (Ubuntu 24.04 runners block
  unprivileged user namespaces for AppArmor-confined containers; production hosts on Amazon Linux 2023 do not).
  It runs only when `AGENTX_PUBLISH_EXECUTOR_IMAGE` is `true`, and it has no `id-token`.
  The smoke command has one definition, `scripts/executor-smoke.ts`, shared by that job, the CI `linux-runtime` job and
  `scripts/test-deploy.ts` (through `smokeTestExecutor` in `scripts/release-common.ts`): the image runs with the
  executor container's sandbox and limit flags from `executorContainerArgs` in the verifier (the source the Docker
  host builds its executor command from: pinned seccomp profile, every capability dropped, no-new-privileges, tini,
  read-only root with a `/tmp` tmpfs, shared memory, 2 GiB, 1024 processes, 2 CPUs) plus no network. The profile
  (`packages/verifier/assets/executor-seccomp.json`) is verified against its digest in contracts. The script imports
  the verifier's built output, so run `npm run build` first. Chromium runs with its own sandbox and the check never
  skips it. On a local Docker VM whose kernel restricts unprivileged user namespaces (colima's Ubuntu 24.04 VM) the
  smoke test fails with a message that names the fix:
  `colima ssh -- sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` (temporary; it resets when the VM
  restarts). Never work around it with `--no-sandbox`. The Docker VM also needs at least 2 CPUs for `--cpus 2`.
- **The release pipeline builds the executor for the install that has one.** `npm run release:prod` (the hosted CodeBuild
  release, `releaseExecutorImage` in `scripts/release-production.ts`) builds `environments/e2e-executor/Dockerfile` for
  linux/amd64 through the same path as the worker (native x86 host required, platform asserted before the smoke test
  and the push, immutable tag, digest-pinned) whenever the runtime's `ExecutorImageUri` is not `none` or the release data says the
  environment publishes the executor (`EXECUTOR_IMAGE_RELEASE` in `scripts/release-data/control-plane.ts`: `publish` on beta AND production, so production
  matches beta and its workers boot with `EXECUTOR_IMAGE`), or reuses the
  deployed one when its inputs are unchanged and the registry shows one linux/amd64 image (an arm64-only index is never
  reused). A stack that has no `ExecutorImageUri` parameter at all builds and passes nothing. The image alone does not turn browser checks on: a project's plan uses them only while its `linux-x64-web-api-v1` runtime rows are READY (qualified by `scripts/test-qualify-runtime.ts`, good for seven days and not after the executor or worker image changes; see `docs/e2e-onboarding.md`). The release host's kernel (CodeBuild, Linux before 5.9) does not
  report `Seccomp_filters` in `/proc/<pid>/status`, so the release, and only the release, runs the smoke with
  `--allow-kernel-without-seccomp-filter-count`: Chromium still starts with its own sandbox under the pinned profile, and
  every renderer must be in its own PID namespace and user namespace, distinct from the browser; no seccomp fact is
  verified there (the filter count cannot be read, and the container's own profile gives every process a filter), and the
  release log then carries a `SANDBOX-ATTESTATION-PARTIAL:` line saying so. A
  kernel that reports the count is judged in full even with the flag. The worker checks the full facts before every
  browser run (`executor/run.ts`: `chromium-sandbox-unverifiable` or `chromium-unsandboxed` refuse the run), so nothing a
  worker enforces is weakened. CI and `test-deploy` stay strict.
  The executor step never fails the release: if its build or smoke fails for any reason, nothing is pushed, the runtime
  keeps its deployed `ExecutorImageUri`, and the log carries a loud `EXECUTOR-NOT-UPDATED:` banner with the reason. When
  the deployed executor is the arm64-only image, x86 workers stay without a browser executor until a release builds it.
- **The npm package.** `@preplabsai/rovara-code`, owned by the `preplabsai` npm organization
  (publishing needs an owner or developer role there; GitHub access does not grant it). Version
  0.1.0 was published by hand from the tag's commit, because npm trusted publishing can only be
  configured on a package that exists. Its Trusted Publisher is GitHub Actions, `PrepLabsAI` /
  `Rovara-Code` / `release.yml`, and publishing requires two-factor authentication with tokens
  disallowed. Trusted publishing matches the repository by name, so a rename means updating it on
  npm and the `repository.url` that `scripts/release/pack-cli.ts` writes. See
  [npm-package.md](npm-package.md).
  The Code API definitions ship in this same package, as the `@preplabsai/rovara-code/api` subpath
  ([npm-package.md](npm-package.md#the-code-api-definitions)); they need no setup of their own.
- **Repository variables** (Settings, Secrets and variables, Actions, Variables):
  `AGENTX_PUBLISH_ROLE_ARN` (the role above), `AGENTX_ECR_PUBLIC_ALIAS=i7z2k3a8`,
  `AGENTX_NPM_PACKAGE=@preplabsai/rovara-code` and `AGENTX_PUBLISH_ENABLED=true`. Setting the last
  one to anything else turns publishing off; a tag push then runs only the test job.
- **The `release-tags` ruleset.** Restricts creating, updating and deleting `refs/tags/v*` to the
  repository admin role. The workflow checks a tag's name and that its commit is on mainline, but
  GitHub runs the tagged commit's own copy of the workflow, so whoever can push a `v*` tag can
  publish. The ruleset is what limits that to admins.
- **The license.** New releases declare MIT in `LICENSE` and npm package metadata. `LICENSE-APACHE`
  and `RELICENSED.md` travel beside it to preserve and document the Apache 2.0 grant previously
  issued for PrepLabsAI-owned Rovara work. The v0.3.0 GitHub release remains an Apache 2.0 release;
  its tag and artifacts are not rewritten. Earlier versions can also be used under MIT under the
  new grant. Third-party components keep their own licenses.
- **The installer bucket** (one-time setup, before the first release with the Launch in AWS
  button). `rovara-installer-us-east-1` in the release account (`<release-account-id>`), `us-east-1`: anyone may read its
  objects (the quick-create template, and the setup page's code, which Lambda reads from the
  visitor's own account); only the publish role writes them. The README's button points at it, so
  the name is fixed. From an admin profile in that account:

  ```sh
  B=rovara-installer-us-east-1
  aws s3api create-bucket --bucket "$B" --region us-east-1
  # Only if the account's own Block Public Access blocks public bucket policies:
  #   aws s3control get-public-access-block --account-id <release-account-id>
  aws s3api put-public-access-block --bucket "$B" --public-access-block-configuration \
    BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=false,RestrictPublicBuckets=false
  aws s3api put-bucket-policy --bucket "$B" --policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"PublicRead\",\"Effect\":\"Allow\",\"Principal\":\"*\",\"Action\":\"s3:GetObject\",\"Resource\":\"arn:aws:s3:::$B/*\"}]}"
  aws iam put-role-policy --role-name agentx-github-release --policy-name installer-bucket \
    --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"s3:PutObject\",\"Resource\":\"arn:aws:s3:::$B/*\"}]}"
  gh variable set AGENTX_INSTALLER_BUCKET --body "$B"
  ```

## If a release fails partway

- Use GitHub's "Re-run failed jobs" button on the workflow run, not a fresh tag push. It re-runs
  only the jobs that failed (and the jobs after them); jobs that already succeeded, such as the
  images job, are not run again, and their results are reused.
- If only the npm job failed, "Re-run failed jobs" simply retries the publish from the tarball the
  pack job already made (the artifacts are kept 7 days; after that, re-run the whole workflow from the
  tag). The same holds for the GitHub release, the Code API package and the installer upload. Nothing else runs again.
- The one case that needs cleanup: the release job itself failing after it created the GitHub
  release (`gh release create` is its last step, so this is rare). A re-run then reports that the
  release already exists. `gh release create` publishes a real release, not a draft. To redo that
  version, delete the release and its tag, then push the tag again, or cut a new patch version.

## The release test

The `Release test` workflow (`.github/workflows/release-test.yml`) installs, upgrades and removes
real environments in a throwaway AWS account, with both engines and the platform team path. It
runs by hand, before a release is tagged, and never touches the live deployment.

### One-time owner setup

1. **A throwaway AWS account** that holds nothing else. The Elastic IP limit is 5 per region, and
   each environment's two NAT gateways take 2, so an empty account fits two environments. The
   workflow still runs one environment at a time, as a margin: it installs one after another and
   removes each before the next starts.
2. **A role GitHub can assume** in that account, with admin rights there. Its trust policy allows
   this repository's `workflow_dispatch` runs through GitHub OIDC (no long-lived keys), and its
   maximum session is at least 3 hours, since an install and an upgrade can outlast the 1 hour
   default. The workflow also names it as each environment's operator principal, so it must be
   able to assume `agentx-<env>-operator`. Store its ARN in the repository variable
   `vars.AGENTX_RELEASE_TEST_ROLE_ARN`. `vars.AGENTX_RELEASE_TEST_REGION` is optional (default
   `us-east-1`).
3. **Two private ECR repositories** in that account and region: `agentx-release-test/worker` and
   `agentx-release-test/slack`. The workflow pushes the candidate's images there.
   Each repository needs a lifecycle policy that expires `rt-*` images a few days after they are
   pushed: every run pushes both images tagged `rt-<run id>`, and nothing else removes them.
4. **A test GitHub App**, installed on a test repository: `vars.RT_GITHUB_ACCOUNT`,
   `vars.RT_GITHUB_APP_ID`, `vars.RT_GITHUB_INSTALLATION_ID`, and its private key in
   `secrets.RT_GITHUB_PRIVATE_KEY`.
5. **A test Slack app**, installed in a test workspace: `vars.RT_SLACK_CLIENT_ID`, and
   `secrets.RT_SLACK_BOT_TOKEN`, `secrets.RT_SLACK_SIGNING_SECRET` and
   `secrets.RT_SLACK_CLIENT_SECRET`.
6. **Turn it on:** set `vars.AGENTX_ENABLE_RELEASE_TEST` to `true`. Until then the workflow does
   nothing.

### Running it

In GitHub, open Actions, then Release test, then Run workflow, on the commit you plan to tag. Give
two versions: `previous`, the published release to install first, and `candidate`, the version
this commit will become (newer than `previous`).

For each engine (templates, then cdk), it installs `previous` up to the `developer-signin` step
(`init --stop-after developer-signin`), runs `doctor`, upgrades to the candidate, runs `doctor`,
changes a setting under the operator role alone, and destroys the environment. Then it runs the
platform team path: `init --export`, `deploy-access.sh`, `init --resume --from-bundle` under the
operator role, `doctor`, and `destroy`. A last job destroys anything a failed run left behind.

### The manual release check

Some steps need a person, so do these by hand before tagging, in a throwaway account:

1. One full `agentx init`, all the way to a Slack reply in the thread (docs/install.md).
2. `agentx --env <env> alerts test`, and check the alarm arrives.
3. Remove that environment by hand, following docs/teardown.md's "By hand" section, and check
   nothing is left.
4. Once, SC-001: a person who has never seen Rovara installs it from docs/install.md, on a clean
   computer and a new AWS account, with no help, and gets a Slack reply. Record every place they
   get stuck, and fix it.
