#!/usr/bin/env bash
# The weekly AWS Emulator engine update: the PREPARE half, run by .github/workflows/aws-emulator-update.yml (it can be run on a Mac or any checkout: it pushes and opens nothing). The publish half is
# scripts/aws-emulator/publish-update.sh, which the controller runs on the Mac with its own `gh` login: no personal access token exists, and the workflow holds no write token (its token reads the repository
# and writes issues, nothing else).
#
# Three phases, three workflow steps:
#   fetch    (the job token: gh only)  reads the release list of aws/aws-emulator and whether an update pull request (label `emulator-update`) is already open, into files;
#   prepare  (NO token of any kind)    1. stops when an update pull request is already open: one at a time, a person merges or closes it first;
#                                      2. finds AWS's NEWEST SIGNED release newer than the pin (update-engine.ts resolve; the signature and sha256 check of verify-engine-package.sh is mandatory and a published
#                                         package that does not verify FAILS the run: it is never skipped, never walked past to an older release);
#                                      3. regenerates Code's service table from that release's source and scores (gen-service-table.ts, then `--check`);
#                                      4. regenerates the fork's front (a commit on the fork commit Code pins; vet + tests) and moves forkCommit to it;
#                                      5. re-pins the Foundation template pins that move with the Starter tag (repin-foundation.ts, which refuses anything wider) and runs the touched tests;
#                                      6. writes the two commits as `git format-patch` files plus a state file into $WORK/artifact (the workflow uploads that directory as an artifact). Nothing is pushed.
#   notify   (the job token: gh only)  opens (or updates) ONE issue labelled `emulator-update` that names the release, the differences, the checks and the controller's commands. A quiet week does nothing.
#
# What it never does: push, open a pull request, merge, build or push the image, pin a digest, or touch AWS (no credential is available to it). Every step runs under `set -e`, and a failure stops the run
# with the step's own message.
set -euo pipefail

PHASE="${1:-prepare}"
case "$PHASE" in fetch|prepare|notify) ;; *) echo "usage: $0 [fetch|prepare|notify]" >&2; exit 2;; esac
if [ "$PHASE" = prepare ]; then
  # the prepare phase runs npm, the build, the tests and the fork's Go code: no token of any kind may sit in its environment
  [ -z "${GITHUB_TOKEN:-}${GH_TOKEN:-}${GITHUB_ENTERPRISE_TOKEN:-}${GH_ENTERPRISE_TOKEN:-}" ] || { echo "the prepare phase must not be given a token (it runs the build, the tests and the fork's Go code)" >&2; exit 2; }
fi

cd "$(dirname "$0")/../.."
REPO_DIR="$PWD"
WORK="${UPDATE_WORKDIR:-$(mktemp -d)}"
OUT="$WORK/artifact"
STATE="$OUT/publish.state"
mkdir -p "$WORK"
CODE_REPO="${GITHUB_REPOSITORY:-PrepLabsAI/Rovara-Code}"
FORK_REPO="rovaracli/rovara-local-aws"
LABEL="emulator-update"
BOT_NAME="rovara-engine-updater"
BOT_EMAIL="rovara-engine-updater@users.noreply.github.com"
TABLE="packages/contracts/src/generated/aws-emulator-services.json"
UPDATE="node scripts/aws-emulator/update-engine.ts"

say() { printf 'weekly-update: %s\n' "$*" >&2; }

if [ "$PHASE" = fetch ]; then
  # reads only: the public release list and the open update pull requests (GH_TOKEN is the job token, which can do nothing here but read)
  GH_TOKEN="${GITHUB_TOKEN:?the fetch phase needs the job token (GITHUB_TOKEN)}"; export GH_TOKEN
  gh api "repos/aws/aws-emulator/releases?per_page=100" > "$WORK/releases.json"
  gh pr list --repo "$CODE_REPO" --label "$LABEL" --state open --json number,url --jq '.[] | "#\(.number) \(.url)"' > "$WORK/open-update-pr.txt"
  say "fetched the release list; open update pull requests: $(wc -l < "$WORK/open-update-pr.txt" | tr -d ' ')"
  exit 0
fi

if [ "$PHASE" = notify ]; then
  [ -f "$STATE" ] || { say "nothing to announce (the prepare phase found nothing to do)"; exit 0; }
  GH_TOKEN="${GITHUB_TOKEN:?the notify phase needs the job token (GITHUB_TOKEN)}"; export GH_TOKEN
  RUN_ID="${RUN_ID:?RUN_ID (the workflow run id) is required}"
  [[ "$RUN_ID" =~ ^[0-9]{1,20}$ ]] || { say "RUN_ID is not a number"; exit 1; }
  NEW="$($UPDATE state-get --file "$STATE" NEW)"; OLD="$($UPDATE state-get --file "$STATE" OLD)"
  OLD_FORK="$($UPDATE state-get --file "$STATE" OLD_FORK)"; FORK_SHA="$($UPDATE state-get --file "$STATE" FORK_SHA)"
  DEB="$($UPDATE state-get --file "$STATE" DEB_SHA256)"
  RUN_URL="https://github.com/$CODE_REPO/actions/runs/$RUN_ID"
  {
    echo "AWS's newest signed AWS Emulator release is \`$NEW\` (pinned: \`$OLD\`). The weekly updater prepared the update and pushed nothing: it holds no write token. **The controller publishes it.**"
    echo
    echo "- Workflow run: $RUN_URL (run id \`$RUN_ID\`; the artifact \`emulator-update\` holds the two commits as patches and the checked state file)."
    echo "- Package sha256 (checked in the job against AWS's publishing key by \`verify-engine-package.sh\`): \`$DEB\`."
    echo "- Fork commit prepared on \`${OLD_FORK:0:12}\`: \`${FORK_SHA:0:12}\` (the controller's re-application makes its own commit as m2; its id differs)."
    echo
    echo "## What differs ($OLD -> $NEW)"
    echo
    cat "$OUT/table-diff.md"
    echo
    echo "## Verified in the job"
    echo
    echo "- The newest signed release was chosen: the package's sha256, the publishing key's fingerprint and the gpgv signature (VALIDSIG by the pinned signer) all verified; the scores file equals the digest GitHub publishes for it; the checkout is the commit the tag names."
    echo "- The generated service table is reproducible (\`gen-service-table.ts --check\`); the fork's \`gen -check\`, \`go vet ./...\` and \`go test ./...\` pass (Linux); the touched Vitest files pass."
    echo "- Not run in the job: gitleaks and the port guard with the private-name list (\`publish-update.sh\` runs both on the Code range and on the fork range)."
    echo
    echo "## Controller: publish (on the Mac, with your own \`gh\` login; no token is created or stored)"
    echo
    echo '```'
    echo "git fetch origin mainline"
    echo "scripts/aws-emulator/publish-update.sh $RUN_ID --dry-run   # everything but the pushes, the pull request and closing this issue"
    echo "scripts/aws-emulator/publish-update.sh $RUN_ID"
    echo '```'
    echo
    echo "The script downloads the artifact, re-verifies the package's sha256 and signature itself (never trusting the artifact alone), re-applies the two commits as m2, re-runs \`--check\` on the table and the fork's \`gen -check\`, runs gitleaks and the port guard on both ranges, pushes the fork branches \`rovara/engine-$NEW\` and \`snapshot/<12>\` (never main, never forced) and a Code branch, opens the Code pull request (labels \`$LABEL\`, \`full-ci\`) and closes this issue. It never merges."
    echo
    echo "🤖 Generated with [Claude Code](https://claude.com/claude-code)"
  } > "$WORK/issue-body.md"
  TITLE="AWS Emulator engine $OLD -> $NEW is ready to publish"
  existing="$(gh issue list --repo "$CODE_REPO" --label "$LABEL" --state open --json number --jq '[.[].number] | min // empty')"
  if [ -n "$existing" ]; then
    gh issue edit "$existing" --repo "$CODE_REPO" --title "$TITLE" --body-file "$WORK/issue-body.md"
    say "updated issue #$existing"
  else
    gh issue create --repo "$CODE_REPO" --label "$LABEL" --title "$TITLE" --body-file "$WORK/issue-body.md"
    say "opened the issue"
  fi
  exit 0
fi

# ---- 1. one update pull request at a time (the fetch phase wrote the list; a local run has none)
rm -rf "$OUT"
mkdir -p "$OUT"
if [ -s "$WORK/open-update-pr.txt" ]; then say "an update pull request is already open, so nothing new is prepared: $(cat "$WORK/open-update-pr.txt")"; exit 0; fi
RELEASES_ARGS=(); if [ -f "$WORK/releases.json" ]; then RELEASES_ARGS=(--releases-file "$WORK/releases.json"); fi

# ---- 2. the newest signed release
set +e
$UPDATE resolve --out "$WORK/engine" ${RELEASES_ARGS[@]+"${RELEASES_ARGS[@]}"} > "$WORK/resolve.out"
rc=$?
set -e
if [ "$rc" = 10 ]; then say "up to date: $(cat "$WORK/resolve.out")"; exit 0; fi
[ "$rc" = 0 ] || { say "resolving the newest signed release FAILED (exit $rc)"; exit "$rc"; }
field() { node -p "JSON.parse(require('fs').readFileSync('$WORK/engine/resolved.json','utf8')).$1"; }
NEW="$(field version)"; OLD="$(field previousVersion)"; SRC="$(field sourceDir)"; SCORES="$(field scoresPath)"
say "moving the engine $OLD -> $NEW"

git switch -q -c "emulator-update/engine-$NEW"
cp "$TABLE" "$WORK/old-table.json"
OLD_FORK="$(sed -n 's/^ *forkCommit: "\([0-9a-f]\{40\}\)",$/\1/p' packages/contracts/src/hosted-aws-emulator.ts)"
[ "${#OLD_FORK}" = 40 ] || { say "could not read the pinned fork commit"; exit 1; }

# ---- 3. Code's table
$UPDATE apply --resolved "$WORK/engine/resolved.json"
node scripts/aws-emulator/gen-service-table.ts --engine-src "$SRC" --scores "$SCORES"
node scripts/aws-emulator/gen-service-table.ts --engine-src "$SRC" --scores "$SCORES" --check
$UPDATE diff --old "$WORK/old-table.json" --new "$TABLE" > "$OUT/table-diff.md"
OLD_COUNT="$(node -p "JSON.parse(require('fs').readFileSync('$WORK/old-table.json','utf8')).services.length")"

# ---- 4. the fork's front
FORK="$WORK/fork"
git clone -q "https://github.com/$FORK_REPO.git" "$FORK"  # the fork is public: read without a token
git -C "$FORK" switch -q -c "rovara/engine-$NEW" "$OLD_FORK"
$UPDATE fork-pins --fork "$FORK" --table "$TABLE" > "$WORK/service-count"
( cd "$FORK/front"
  # the first run names the models' sha256 (the pin is empty); it is set from that and checked again, and the output must be byte-identical
  go run ./tools/gen -table "$REPO_DIR/$TABLE" -models "$SRC/services" 2> "$WORK/gen-first.err" || true
  models="$(sed -n 's/^models sha256 (set pinModelsSHA to this): //p' "$WORK/gen-first.err" | tr -d '[:space:]')"
  [ "${#models}" = 64 ] || { cat "$WORK/gen-first.err" >&2; echo "the fork generator did not name the models sha256" >&2; exit 1; }
  ( cd "$REPO_DIR" && $UPDATE set-models-sha --fork "$FORK" --sha "$models" )
  go run ./tools/gen -table "$REPO_DIR/$TABLE" -models "$SRC/services"
  go run ./tools/gen -table "$REPO_DIR/$TABLE" -models "$SRC/services" -check
  go vet ./...
  # The one test that binds 127.0.0.2 cannot run on macOS (a local dry run); on Linux (the workflow) every test runs.
  skip=()
  if [ "$(uname)" = Darwin ]; then skip=(-skip '^TestSubscribeURLAndSigningCertURLOverTheTLSListener$'); fi
  go test -count=1 ${skip[@]+"${skip[@]}"} ./...
)
( cd "$FORK" && ( cd "$REPO_DIR" && $UPDATE files fork ) | xargs git add -- )
git -C "$FORK" -c user.name="$BOT_NAME" -c user.email="$BOT_EMAIL" commit -q -m "Regenerate the front's service table for AWS Emulator engine $NEW

services_gen.go and services_gen_report.txt are regenerated by front/tools/gen from the $NEW service table
(aws/aws-emulator v$NEW, commit $(field commit)) and that release's Smithy models. Opened by the weekly engine
updater (Rovara Code, .github/workflows/aws-emulator-update.yml); go vet and go test pass."
FORK_SHA="$(git -C "$FORK" rev-parse HEAD)"
[ "${#FORK_SHA}" = 40 ] || exit 1
$UPDATE set-fork-commit --commit "$FORK_SHA"

# ---- 5. the Foundation pins and the touched tests
# the templates are made from the built packages, so build the regenerated table in before the pins are read
npx tsc -b
node scripts/aws-emulator/repin-foundation.ts "$OLD" "$NEW"
npx vitest run --maxWorkers=2 \
  tests/contract/aws-emulator-service-table.test.ts tests/unit/aws-emulator-gen-service-table.test.ts tests/unit/hosted-aws-emulator.test.ts tests/unit/worker-wide-aws-plan.test.ts \
  tests/unit/aws-emulator-update-engine.test.ts tests/contract/local-aws-image-build-infrastructure.test.ts tests/contract/legacy-templates.test.ts tests/contract/named-templates.test.ts
node scripts/aws-emulator/gen-service-table.ts --engine-src "$SRC" --scores "$SCORES" --check

# ---- the pull request body
{
  echo "Moves the AWS Emulator engine from \`$OLD\` to \`$NEW\`, AWS's newest signed release. Prepared by the weekly engine updater (a GitHub Actions job with no write token) and published by the controller with \`scripts/aws-emulator/publish-update.sh\`, which re-verified the package and re-applied the commits. **A person reviews it, nothing here merges it**."
  echo
  echo "## What differs ($OLD -> $NEW)"
  echo
  cat "$OUT/table-diff.md"
  echo
  echo "## Pins moved"
  echo
  echo "- \`scripts/aws-emulator/gen-service-table.ts\`: version \`$NEW\`, commit \`$(field commit)\`, scores sha256 \`$(field scoresGzSha256)\` (gzip) / \`$(field scoresJsonSha256)\` (unzipped; the release's scores asset, equal to the digest GitHub publishes for it)."
  echo "- \`HOSTED_AWS_EMULATOR_BUILD.engineDebSha256\`: \`$(field debSha256)\`. **Verified by \`scripts/aws-emulator/verify-engine-package.sh\`**: sha256 of \`aws-emulator_${NEW}-1_amd64.deb\` and gpgv VALIDSIG by the pinned signer \`98BCF336...F624\` (the publishing key's fingerprint is checked first). The Containerfile checks both again at build time."
  echo "- \`HOSTED_AWS_EMULATOR_BUILD.forkCommit\`: \`$FORK_SHA\` (fork branch \`rovara/engine-$NEW\`, pin branch \`snapshot/${FORK_SHA:0:12}\`, both pushed by \`publish-update.sh\` with its own commit id; the front regenerated from the same table; services $OLD_COUNT -> $(cat "$WORK/service-count"))."
  echo "- The three Foundation template pins and the two stored snapshots, moved by \`scripts/aws-emulator/repin-foundation.ts\`, which refuses anything but the emulator repository's one Starter tag value (\`rovara-local-aws-$NEW\`)."
  echo
  echo "## Checks"
  echo
  echo "- The job (Linux, no token): the generated table is reproducible (\`gen-service-table.ts --check\`); the fork's \`gen -check\`, \`go vet ./...\` and \`go test ./...\` pass."
  echo "- The job's Vitest files: the service table, the generator, the hosted emulator, the wide AWS plan, the updater, the image-build infrastructure and the legacy and named template tests."
  echo "- The controller's \`publish-update.sh\` (on the Mac, before it pushed anything): see the section it appends below."
  echo
  echo "## After this merges (the controller's steps; no AWS credential exists in GitHub)"
  echo
  echo "1. **Foundation deploy** (beta, then prod at the owner's go): the emulator repository's \`Starter\` tag moves to \`rovara-local-aws-$NEW\`, so the Foundation stack changes by that one tag value. \`cdk diff\` first; expect only that tag."
  echo "2. **Build the image** with CodeBuild at the merged commit: \`aws codebuild start-build --project-name rovara-beta-local-aws-image --environment-variables-override name=CODE_COMMIT,value=<merged commit>,type=PLAINTEXT\` (see EMULATOR-IMAGE-BETA-1213.md step 3); read \`LOCAL_AWS_IMAGE_DIGEST\`."
  echo "3. **Pin the digest**: \`npx tsx scripts/local-aws-image.ts pin <digest>\` in a fresh branch (a guard file: the diff must be ONE line), PR with \`full-ci\`."
  echo "4. **Copy to prod** by digest (\`scripts/test-services-mirror.ts --from-registry\`) and prove with a real task: its proof shows \`Emulated by AWS Emulator $NEW\`."
  echo
  echo "Until step 3 merges, the image of the previous release stays pinned and \`checkEmulatorEngine\` refuses a mismatch, so merge this PR only when the controller is ready to run steps 1 to 3 (the service table and the image must move together)."
  echo
  echo "🤖 Generated with [Claude Code](https://claude.com/claude-code)"
} > "$OUT/pr-body.md"

# exactly the files the update owns (update-engine.ts files code): publish-update.sh refuses a commit that changes anything else
$UPDATE files code | xargs git add --
git -c user.name="$BOT_NAME" -c user.email="$BOT_EMAIL" commit -q -m "AWS Emulator engine $OLD -> $NEW (weekly update)

Service table regenerated from aws/aws-emulator v$NEW and its scores; package sha256 and fork commit pinned; Foundation pins re-recorded.
The package's signature and sha256 were verified (scripts/aws-emulator/verify-engine-package.sh)."
CODE_SHA="$(git rev-parse HEAD)"
left="$(git status --porcelain)"
[ -z "$left" ] || { say "files changed that the update does not own, stopping:"; echo "$left" >&2; exit 1; }
CODE_BASE="$(git rev-parse HEAD^)"

# ---- 6. the artifact: the two commits as patches and the state file (nothing is pushed; the controller's publish-update.sh re-verifies and publishes)
git format-patch -1 --binary --full-index --stdout "$CODE_SHA" > "$OUT/code.patch"
git -C "$FORK" format-patch -1 --binary --full-index --stdout "$FORK_SHA" > "$OUT/fork.patch"
printf 'NEW=%s\nOLD=%s\nOLD_FORK=%s\nFORK_SHA=%s\nCODE_SHA=%s\nCODE_BASE=%s\nDEB_SHA256=%s\n' "$NEW" "$OLD" "$OLD_FORK" "$FORK_SHA" "$CODE_SHA" "$CODE_BASE" "$(field debSha256)" > "$STATE"
$UPDATE state-get --file "$STATE" NEW > /dev/null   # the file just written must parse strictly
say "prepared: code commit $CODE_SHA, fork commit $FORK_SHA; the artifact is $OUT"
[ -z "${GITHUB_OUTPUT:-}" ] || echo "updated=true" >> "$GITHUB_OUTPUT"
