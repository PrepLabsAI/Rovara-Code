#!/usr/bin/env bash
# The weekly AWS Emulator engine update, end to end (run by .github/workflows/aws-emulator-update.yml; DRY_RUN=1 runs it on a Mac or any checkout and publishes nothing).
#
# What it does, in order:
#   1. stops when an update pull request is already open (label `emulator-update`): one at a time, a person merges or closes it first;
#   2. finds AWS's NEWEST SIGNED release newer than the pin (update-engine.ts resolve; the signature and sha256 check of verify-engine-package.sh is mandatory and a published
#      package that does not verify FAILS the run: it is never skipped, never walked past to an older release);
#   3. regenerates Code's service table from that release's source and scores (gen-service-table.ts, then `--check`);
#   4. regenerates the fork's front (fork branch rovara/engine-<release> from the fork commit Code pins, vet + tests, pin branch snapshot/<12>) and moves forkCommit to it;
#   5. re-pins the Foundation template pins that move with the Starter tag (repin-foundation.ts, which refuses anything wider) and runs the touched tests;
#   6. pushes a Code branch and opens a pull request labelled `emulator-update` and `full-ci`, NEVER merged here (the script has no merge command and enables no auto-merge).
#
# What it never does: build or push the image, pin a digest, or touch AWS (no credential is available to it; the image build and `scripts/local-aws-image.ts pin` are the controller's steps,
# written into the pull request). It never weakens a check: every step runs under `set -e`, and a failure stops the run with the step's own message.
#
# Tokens (the workflow gives them to the publish step only; never printed): ROVARA_CODE_PR_TOKEN (a fine-grained token on this repository only: Contents and Pull requests, write) and
# ROVARA_LOCAL_AWS_FORK_TOKEN (a fine-grained token on rovaracli/rovara-local-aws only: Contents and Pull requests, write). The prepare phase refuses to start when either is in its environment.
set -euo pipefail

# Two phases, two workflow steps, so the write tokens never sit in a process that runs the build, the tests or the fork's Go code:
#   prepare (the default; what DRY_RUN=1 or a local run does): steps 1-5 and both commits, with NO write token; it writes $WORK/publish.state for the next phase.
#   publish: step 6 only, given the two tokens; it reads the validated state and runs only git push (hooks off) and gh.
PHASE="${1:-prepare}"
case "$PHASE" in prepare|publish) ;; *) echo "usage: $0 [prepare|publish]" >&2; exit 2;; esac
if [ "$PHASE" = prepare ]; then
  [ -z "${ROVARA_CODE_PR_TOKEN:-}${ROVARA_LOCAL_AWS_FORK_TOKEN:-}" ] || { echo "the prepare phase must not be given a write token (it runs the build, the tests and the fork's Go code)" >&2; exit 2; }
fi

cd "$(dirname "$0")/../.."
REPO_DIR="$PWD"
DRY_RUN="${DRY_RUN:-0}"
WORK="${UPDATE_WORKDIR:-$(mktemp -d)}"
STATE="$WORK/publish.state"
mkdir -p "$WORK"
CODE_REPO="${GITHUB_REPOSITORY:-PrepLabsAI/Rovara-Code}"
FORK_REPO="rovaracli/rovara-local-aws"
BASE_BRANCH="mainline"
LABEL="emulator-update"
BOT_NAME="rovara-engine-updater"
BOT_EMAIL="rovara-engine-updater@users.noreply.github.com"
TABLE="packages/contracts/src/generated/aws-emulator-services.json"
UPDATE="node scripts/aws-emulator/update-engine.ts"

say() { printf 'weekly-update: %s\n' "$*" >&2; }
# Authenticates ONE git command with a token without writing it to a config file, a URL or the command line (git reads GIT_CONFIG_* from that one process's environment), with hooks off.
git_as() {
  local token="$1"; shift
  GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" \
    GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$token" | base64 | tr -d '\n')" \
    GIT_CONFIG_KEY_1="core.hooksPath" GIT_CONFIG_VALUE_1="/dev/null" git "$@"
}

if [ "$PHASE" = publish ]; then
  # ---- 6. publish: the fork first (the Code pin names its commit), then Code, then the pull requests
  [ -f "$STATE" ] || { say "nothing to publish (the prepare phase found nothing to do)"; exit 0; }
  CODE_TOKEN="${ROVARA_CODE_PR_TOKEN:-}"; FORK_TOKEN="${ROVARA_LOCAL_AWS_FORK_TOKEN:-}"
  unset ROVARA_CODE_PR_TOKEN ROVARA_LOCAL_AWS_FORK_TOKEN
  [ -n "$CODE_TOKEN" ] || { echo "::error::the secret ROVARA_CODE_PR_TOKEN is not set; the owner adds it (a fine-grained token, see the pull request that added this workflow). Nothing was published." >&2; exit 1; }
  [ -n "$FORK_TOKEN" ] || { echo "::error::the secret ROVARA_LOCAL_AWS_FORK_TOKEN is not set; the owner adds it (a fine-grained token, see the pull request that added this workflow). Nothing was published." >&2; exit 1; }
  # the state is read as data, never sourced: each value must match its exact shape
  state() { local v; v="$(sed -n "s/^$1=//p" "$STATE")"; [[ "$v" =~ ^$2$ ]] || { say "the state file's $1 is not well formed"; exit 1; }; printf '%s' "$v"; }
  NEW="$(state NEW '1\.0\.[0-9]{1,5}')"; OLD="$(state OLD '1\.0\.[0-9]{1,5}')"
  OLD_FORK="$(state OLD_FORK '[0-9a-f]{40}')"; FORK_SHA="$(state FORK_SHA '[0-9a-f]{40}')"; CODE_SHA="$(state CODE_SHA '[0-9a-f]{40}')"
  FORK="$WORK/fork"
  open="$(GH_TOKEN="$CODE_TOKEN" gh pr list --repo "$CODE_REPO" --label "$LABEL" --state open --json number,url --jq '.[] | "#\(.number) \(.url)"')"
  if [ -n "$open" ]; then say "an update pull request is already open, so nothing new is opened: $open"; exit 0; fi
  git_as "$FORK_TOKEN" -C "$FORK" push origin "${FORK_SHA}:refs/heads/rovara/engine-$NEW" "${FORK_SHA}:refs/heads/snapshot/${FORK_SHA:0:12}"
  git_as "$CODE_TOKEN" push origin "${CODE_SHA}:refs/heads/emulator-update/engine-$NEW"
  GH_TOKEN="$CODE_TOKEN" gh label create "$LABEL" --repo "$CODE_REPO" --color 0E8A16 --description "Weekly AWS Emulator engine update: review, never auto-merged" 2>/dev/null || true
  GH_TOKEN="$CODE_TOKEN" gh pr create --repo "$CODE_REPO" --base "$BASE_BRANCH" --head "emulator-update/engine-$NEW" \
    --title "AWS Emulator engine $OLD -> $NEW (weekly update)" --body-file "$WORK/pr-body.md" --label "$LABEL" --label full-ci
  cat > "$WORK/fork-pr-body.md" <<EOF
Regenerates the front's service table for AWS Emulator engine $NEW (the newest signed release), opened by Rovara Code's weekly engine updater. Code's \`HOSTED_AWS_EMULATOR_BUILD.forkCommit\` names commit $FORK_SHA (pin branch \`snapshot/${FORK_SHA:0:12}\`).

\`gen -check\`, \`go vet ./...\` and \`go test ./...\` pass on Linux. Not run by the job: gitleaks and the port guard with the private-name list (the controller runs both before merging).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
  GH_TOKEN="$FORK_TOKEN" gh pr create --repo "$FORK_REPO" --base "snapshot/${OLD_FORK:0:12}" --head "rovara/engine-$NEW" \
    --title "Regenerate the front's service table for AWS Emulator engine $NEW" --body-file "$WORK/fork-pr-body.md" \
    || say "the fork pull request could not be opened (the branches are pushed; open it by hand)"
  say "done"
  exit 0
fi

# ---- 1. one update pull request at a time (read with the job's read-only GITHUB_TOKEN; the publish phase checks again)
rm -f "$STATE"
if [ "$DRY_RUN" != 1 ] && [ -n "${GITHUB_TOKEN:-}" ]; then
  open="$(GH_TOKEN="$GITHUB_TOKEN" gh pr list --repo "$CODE_REPO" --label "$LABEL" --state open --json number,url --jq '.[] | "#\(.number) \(.url)"')"
  if [ -n "$open" ]; then say "an update pull request is already open, so nothing new is opened: $open"; exit 0; fi
fi

# ---- 2. the newest signed release
set +e
$UPDATE resolve --out "$WORK/engine" > "$WORK/resolve.out"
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
$UPDATE diff --old "$WORK/old-table.json" --new "$TABLE" > "$WORK/table-diff.md"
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
git -C "$FORK" add front/tools/gen/main.go front/services_gen.go front/services_gen_report.txt README.md front/planned_test.go front/tools/all_services_differential.py front/tools/route_differential.py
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
  echo "Moves the AWS Emulator engine from \`$OLD\` to \`$NEW\`, AWS's newest signed release. Opened by the weekly engine updater; **a person reviews it, nothing here merges it**."
  echo
  echo "## What differs ($OLD -> $NEW)"
  echo
  cat "$WORK/table-diff.md"
  echo
  echo "## Pins moved"
  echo
  echo "- \`scripts/aws-emulator/gen-service-table.ts\`: version \`$NEW\`, commit \`$(field commit)\`, scores sha256 \`$(field scoresGzSha256)\` (gzip) / \`$(field scoresJsonSha256)\` (unzipped; the release's scores asset, equal to the digest GitHub publishes for it)."
  echo "- \`HOSTED_AWS_EMULATOR_BUILD.engineDebSha256\`: \`$(field debSha256)\`. **Verified by \`scripts/aws-emulator/verify-engine-package.sh\`**: sha256 of \`aws-emulator_${NEW}-1_amd64.deb\` and gpgv VALIDSIG by the pinned signer \`98BCF336...F624\` (the publishing key's fingerprint is checked first). The Containerfile checks both again at build time."
  echo "- \`HOSTED_AWS_EMULATOR_BUILD.forkCommit\`: \`$FORK_SHA\` (fork branch \`rovara/engine-$NEW\`, pin branch \`snapshot/${FORK_SHA:0:12}\`; the front regenerated from the same table; services $OLD_COUNT -> $(cat "$WORK/service-count"))."
  echo "- The three Foundation template pins and the two stored snapshots, moved by \`scripts/aws-emulator/repin-foundation.ts\`, which refuses anything but the emulator repository's one Starter tag value (\`rovara-local-aws-$NEW\`)."
  echo
  echo "## Checks the job ran"
  echo
  echo "- The generated table is reproducible (\`gen-service-table.ts --check\`); the fork's \`gen -check\` passes, \`go vet ./...\` and \`go test ./...\` pass (Linux)."
  echo "- Vitest: the service table, the generator, the hosted emulator, the wide AWS plan, the updater, the image-build infrastructure and the legacy and named template tests."
  echo "- Not run here: gitleaks and the port guard on the fork's commit (the private-name list is not available to Actions). **Controller: run both on the fork range \`$OLD_FORK..$FORK_SHA\` before merging** (see the fork pull request)."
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
} > "$WORK/pr-body.md"

git add "$TABLE" packages/contracts/src/generated/aws-emulator-services.ts packages/contracts/src/generated/aws-emulator-not-implemented.json \
  scripts/aws-emulator/gen-service-table.ts packages/contracts/src/hosted-aws-emulator.ts \
  tests/contract/legacy-templates.test.ts tests/contract/__snapshots__/legacy-templates.test.ts.snap tests/contract/__snapshots__/named-templates.test.ts.snap
git -c user.name="$BOT_NAME" -c user.email="$BOT_EMAIL" commit -q -m "AWS Emulator engine $OLD -> $NEW (weekly update)

Service table regenerated from aws/aws-emulator v$NEW and its scores; package sha256 and fork commit pinned; Foundation pins re-recorded.
The package's signature and sha256 were verified (scripts/aws-emulator/verify-engine-package.sh)."
CODE_SHA="$(git rev-parse HEAD)"
left="$(git status --porcelain)"
[ -z "$left" ] || { say "files changed that the update does not own, stopping:"; echo "$left" >&2; exit 1; }
say "code commit $CODE_SHA, fork commit $FORK_SHA; the pull request body is $WORK/pr-body.md"

if [ "$DRY_RUN" = 1 ]; then say "DRY_RUN: nothing was pushed or opened"; exit 0; fi
printf 'NEW=%s\nOLD=%s\nOLD_FORK=%s\nFORK_SHA=%s\nCODE_SHA=%s\n' "$NEW" "$OLD" "$OLD_FORK" "$FORK_SHA" "$CODE_SHA" > "$STATE"
say "prepared; the publish phase pushes and opens the pull requests"
