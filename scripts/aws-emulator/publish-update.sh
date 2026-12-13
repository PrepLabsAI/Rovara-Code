#!/usr/bin/env bash
# The controller's publish step of the weekly AWS Emulator engine update, run on the Mac with the controller's own `gh` login (no personal access token exists anywhere).
#
#   scripts/aws-emulator/publish-update.sh <workflow run id> [--dry-run]
#
# The workflow (.github/workflows/aws-emulator-update.yml) only PREPARES an update: it uploads the artifact `emulator-update` (the Code commit and the fork commit as `git format-patch` files, the state file, the table
# diff) and opens an issue; the pull request body is written here from what this script verified. This script trusts none of that. In order, and stopping at the first failure:
#   1. checks the workflow run itself (this workflow's file, on this repository, from mainline, by schedule or by hand, succeeded) and downloads its artifact (gh >= 2.63.1: an older gh could write a crafted
#      artifact's files outside the download directory); the artifact must hold exactly the four expected files, as plain files, and the state file must parse STRICTLY
#      (update-engine.ts state-get: every key, in order, each value of its exact shape, nothing else);
#   2. makes a fresh worktree of the current mainline, and requires the pins it holds (engine release, fork commit) to be the ones the update started from (when mainline moved on, wait for the next run);
#   3. RE-VERIFIES the package itself: verify-engine-package.sh (sha256, the publishing key's fingerprint, gpgv VALIDSIG by the pinned signer) must give the sha256 the artifact states, and `update-engine.ts resolve
#      --only <release>` re-resolves the release from AWS (scores digest, tag commit) for the source the checks below run against;
#   4. re-applies the Code commit as m2, only if it changes nothing but the files the update owns; requires gen-service-table.ts to equal the pins derived here byte for byte BEFORE running it, then re-runs
#      `gen-service-table.ts --check` on the table; checks the Foundation pin edits change only hashes and the one Starter tag value (update-engine.ts foundation-check: with those masked, every removed line
#      pairs with an added line);
#   5. DERIVES the fork commit's tree itself: on the fork commit Code pins, mainline's update-engine.ts moves the generator's pins and the pinned fork's OWN generator regenerates the front from the checked
#      table and the re-resolved release; the artifact's fork patch must give exactly that tree (paths, contents, modes), so no code from the artifact runs here and none is pushed unchecked. It is then
#      re-applied as m2, `gen -check` and `go vet` run on it, and forkCommit moves to the id made here (hosted-aws-emulator.ts must otherwise equal the pins derived here);
#   6. runs gitleaks and the port guard (with the private-name list) on the Code range and on the fork range;
#   7. pushes the fork branches `rovara/engine-<release>` and `snapshot/<12>` (never main, never forced, refusing a branch that exists at another commit) and the Code branch `emulator-update/engine-<release>`,
#      opens the Code pull request (labels emulator-update, full-ci) and closes the issue with a link to it. It never merges and enables no auto-merge.
#
# --dry-run does steps 1 to 6 (everything but the pushes, the pull request and closing the issue) and keeps the work directory for you to read.
# What runs on this Mac before the package is re-verified (step 3) is gh, git and mainline's own scripts (the strict state parser): the artifact is data until then. The only fork Go code that runs (step 5)
# is the pinned fork commit's generator with mainline's pin edits; the artifact's fork patch is compared with its output, never run (gen -check and go vet run after the trees are equal).
# Needs: gh >= 2.63.1 (logged in), git, node >= 22.18 (NODE=<path> names it), go 1.26 (a real publish refuses to run without it; EMULATOR_UPDATE_NO_GO=1 is for --dry-run only, and then the fork patch is
# NOT checked beyond the paths it touches), gpg, gpgv, gitleaks, and the private-name
# list (PORT_GUARD_PRIVATE_NAMES, default ~/web/rovara-research-2026-10-26/port-guard-private-names.txt). For tests: EMULATOR_UPDATE_ARTIFACT_DIR=<an already downloaded artifact> skips step 1's run check and download.
set -euo pipefail

usage() { echo "usage: $0 <workflow run id> [--dry-run]" >&2; exit 2; }
[ "$#" -ge 1 ] && [ "$#" -le 2 ] || usage
RUN_ID="$1"; DRY=0
[[ "$RUN_ID" =~ ^[0-9]{1,20}$ ]] || usage
if [ "${2:-}" = "--dry-run" ]; then DRY=1; elif [ -n "${2:-}" ]; then usage; fi

SELF_REPO="$(cd "$(dirname "$0")/../.." && pwd)"
CODE_REPO="PrepLabsAI/Rovara-Code"
CODE_URL="https://github.com/$CODE_REPO.git"
FORK_URL="https://github.com/rovaracli/rovara-local-aws.git"
WORKFLOW_NAME="AWS Emulator engine update"
WORKFLOW_PATH=".github/workflows/aws-emulator-update.yml"
LABEL="emulator-update"
BASE_BRANCH="mainline"
TABLE="packages/contracts/src/generated/aws-emulator-services.json"
NODE="${NODE:-node}"
PRIVATE_NAMES="${PORT_GUARD_PRIVATE_NAMES:-$HOME/web/rovara-research-2026-10-26/port-guard-private-names.txt}"
export PORT_GUARD_PRIVATE_NAMES="$PRIVATE_NAMES"

say() { printf 'publish-update: %s\n' "$*" >&2; }
die() { printf 'publish-update: STOPPED: %s\n' "$*" >&2; exit 1; }
# every commit this script makes is made as m2 (author and committer), hooks off
m2git() { GIT_COMMITTER_NAME=m2 GIT_COMMITTER_EMAIL=m2@users.noreply.github.com git -c user.name=m2 -c user.email=m2@users.noreply.github.com -c core.hooksPath=/dev/null "$@"; }

# ---- 0. what must exist before anything is touched
for tool in gh git gpg gpgv gitleaks "$NODE"; do command -v "$tool" > /dev/null || die "$tool is not installed or not on PATH"; done
NO_GO="${EMULATOR_UPDATE_NO_GO:-0}"
if [ "$NO_GO" != 1 ]; then command -v go > /dev/null || die "go is not on PATH (the fork tree is derived with the pinned fork's own generator; install Go 1.26)"
elif [ "$DRY" != 1 ]; then die "EMULATOR_UPDATE_NO_GO=1 is for --dry-run only: without Go the fork patch cannot be compared with the tree the pinned generator makes, and an unchecked fork commit is never pushed"; fi
gh_version="$(gh --version | sed -n 's/^gh version \([0-9][0-9.]*\).*/\1/p' | head -1)"
[ -n "$gh_version" ] && [ "$(printf '%s\n%s\n' 2.63.1 "$gh_version" | sort -t. -k1,1n -k2,2n -k3,3n | head -1)" = 2.63.1 ] \
  || die "gh ${gh_version:-?} is older than 2.63.1, whose 'gh run download' could write a crafted artifact's files outside the download directory"
[ -s "$PRIVATE_NAMES" ] || die "the private-name list is missing or empty: $PRIVATE_NAMES"
cd "$SELF_REPO"
origin_url="$(git config --get remote.origin.url)"
# PrepLabsAI/AgentX and PrepLabsAI/Rovara are earlier names of PrepLabsAI/Rovara-Code (GitHub redirects them)
[[ "$origin_url" =~ ^(https://github\.com/|git@github\.com:)PrepLabsAI/(Rovara|Rovara-Code|AgentX)(\.git)?$ ]] || die "origin of $SELF_REPO is not the Rovara Code repository: $origin_url"
[ -n "${EMULATOR_UPDATE_ARTIFACT_DIR:-}" ] || gh auth status > /dev/null 2>&1 || die "gh is not logged in"

WORK="$(mktemp -d)"
CODE="$WORK/code"; FORK="$WORK/fork"; ART="$WORK/artifact"
cleanup() {
  local rc=$?
  if [ "$DRY" = 1 ] && [ "$rc" = 0 ]; then return 0; fi  # a dry run that passed keeps its work directory
  git -C "$SELF_REPO" worktree remove --force "$CODE" > /dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# ---- 1. the artifact
mkdir -p "$ART"
if [ -n "${EMULATOR_UPDATE_ARTIFACT_DIR:-}" ]; then
  cp -R "$EMULATOR_UPDATE_ARTIFACT_DIR"/. "$ART"/
else
  run="$(gh api "repos/$CODE_REPO/actions/runs/$RUN_ID" --jq '[.path, .name, .conclusion, .head_branch, .event, .head_repository.full_name] | @tsv')"
  IFS=$'\t' read -r run_path run_workflow run_conclusion run_branch run_event run_repo <<< "$run"
  [ "$run_path" = "$WORKFLOW_PATH" ] && [ "$run_workflow" = "$WORKFLOW_NAME" ] || die "run $RUN_ID is the workflow '$run_workflow' ($run_path), not '$WORKFLOW_NAME' ($WORKFLOW_PATH)"
  [ "$run_repo" = "$CODE_REPO" ] || die "run $RUN_ID ran on '$run_repo', not $CODE_REPO"
  [ "$run_conclusion" = success ] || die "run $RUN_ID did not succeed (conclusion: $run_conclusion)"
  [ "$run_branch" = "$BASE_BRANCH" ] || die "run $RUN_ID ran on '$run_branch', not $BASE_BRANCH"
  case "$run_event" in schedule|workflow_dispatch) ;; *) die "run $RUN_ID was started by '$run_event'";; esac
  gh run download "$RUN_ID" --repo "$CODE_REPO" --name emulator-update --dir "$ART"
fi
expected="code.patch fork.patch publish.state table-diff.md"
found="$(cd "$ART" && find . -mindepth 1 | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//')"
[ "$found" = "$expected" ] || die "the artifact must hold exactly: $expected (it holds: $found)"
for f in $expected; do
  [ -f "$ART/$f" ] && [ ! -L "$ART/$f" ] || die "$f is not a plain file"
  [ "$(wc -c < "$ART/$f")" -le 100000000 ] || die "$f is larger than 100 MB"
done

# ---- 2. a fresh worktree of the current mainline (the trusted scripts below are mainline's own)
git fetch --quiet origin "$BASE_BRANCH"
BASE="$(git rev-parse --verify "refs/remotes/origin/$BASE_BRANCH^{commit}")"
git worktree add --quiet --detach "$CODE" "$BASE"
cd "$CODE"
UPDATE="$NODE scripts/aws-emulator/update-engine.ts"
st() { $UPDATE state-get --file "$ART/publish.state" "$1"; }
NEW="$(st NEW)"; OLD="$(st OLD)"; OLD_FORK="$(st OLD_FORK)"; STATE_FORK="$(st FORK_SHA)"; STATE_DEB="$(st DEB_SHA256)"; STATE_BASE="$(st CODE_BASE)"
say "update $OLD -> $NEW, prepared on mainline ${STATE_BASE:0:12}; mainline is now ${BASE:0:12}"
pins_version="$(sed -n 's/^export const ENGINE_VERSION = "\(1\.0\.[0-9]*\)";$/\1/p' scripts/aws-emulator/gen-service-table.ts)"
pins_fork="$(sed -n 's/^ *forkCommit: "\([0-9a-f]\{40\}\)",$/\1/p' packages/contracts/src/hosted-aws-emulator.ts)"
[ "$pins_version" = "$OLD" ] || die "mainline pins engine $pins_version, but the update starts from $OLD: mainline moved on; wait for the next weekly run"
[ "$pins_fork" = "$OLD_FORK" ] || die "mainline pins fork commit $pins_fork, but the update starts from $OLD_FORK: mainline moved on; wait for the next weekly run"
if [ -z "${EMULATOR_UPDATE_ARTIFACT_DIR:-}" ]; then
  open_pr="$(gh pr list --repo "$CODE_REPO" --label "$LABEL" --state open --json number,url --jq '.[] | "#\(.number) \(.url)"')"
  [ -z "$open_pr" ] || die "an update pull request is already open (one at a time): $open_pr"
fi
SIGNER="$(sed -n 's/.*engineSignerFingerprint: "\([0-9A-F]\{40\}\)".*/\1/p' packages/contracts/src/hosted-aws-emulator.ts)"
BASE_URL="$(sed -n 's/.*engineBaseUrl: "\(https:\/\/[^"]*\)".*/\1/p' packages/contracts/src/hosted-aws-emulator.ts)"
[ "${#SIGNER}" = 40 ] && [ -n "$BASE_URL" ] || die "could not read the pinned signer and package address from mainline"

# ---- 3. re-verify the package ourselves
LOCAL_DEB="$(scripts/aws-emulator/verify-engine-package.sh "$NEW" "$WORK/package" "$SIGNER" "$BASE_URL")" || die "the package of $NEW does NOT verify (sha256, publishing key or signature)"
[ "$LOCAL_DEB" = "$STATE_DEB" ] || die "the package's sha256 here ($LOCAL_DEB) is not the one the artifact states ($STATE_DEB)"
say "package $NEW verified here: sha256 $LOCAL_DEB, signature VALIDSIG by $SIGNER"
$UPDATE resolve --out "$WORK/engine" --only "$NEW" > "$WORK/resolve.out"
field() { "$NODE" -p "JSON.parse(require('fs').readFileSync('$WORK/engine/resolved.json','utf8')).$1"; }
[ "$(field version)" = "$NEW" ] && [ "$(field previousVersion)" = "$OLD" ] && [ "$(field debSha256)" = "$LOCAL_DEB" ] || die "the re-resolved release does not match the artifact"
SRC="$(field sourceDir)"; SCORES="$(field scoresPath)"
# the pins the patched files must hold, derived here from the re-resolved release (never read from the artifact)
mkdir -p "$WORK/expected"
$UPDATE apply --resolved "$WORK/engine/resolved.json"
cp scripts/aws-emulator/gen-service-table.ts "$WORK/expected/gen-service-table.ts"
cp packages/contracts/src/hosted-aws-emulator.ts "$WORK/expected/hosted-aws-emulator.ts"
git checkout --quiet -- .
[ -z "$(git status --porcelain)" ] || die "the worktree is not clean after deriving the pins"

only_files() { # <kind> <repo dir> <from> <to>: every changed path must be one the update owns
  local bad; bad="$(git -C "$2" diff --name-only "$3" "$4" | grep -vxF -f <($UPDATE files "$1") || true)"
  [ -z "$bad" ] || die "the $1 commit changes files the update does not own: $(echo "$bad" | tr '\n' ' ')"
}
# an applied commit is made again as m2 with the patch's own date for author and committer, so the same patch always gives the same commit id
as_m2() { # <repo dir>
  local d; d="$(git -C "$1" log -1 --format=%aI)"
  GIT_AUTHOR_DATE="$d" GIT_COMMITTER_DATE="$d" m2git -C "$1" commit --quiet --amend --no-edit --reset-author
}

# ---- 4. the Code commit, re-applied as m2 on current mainline; nothing it changed runs before it is compared with what is derived here
m2git am --quiet --3way "$ART/code.patch" || die "the Code patch does not apply on mainline ${BASE:0:12}"
only_files code "$CODE" "$BASE" HEAD
[ "$(git rev-list --count "$BASE"..HEAD)" = 1 ] || die "the Code patch is not exactly one commit"
# the table generator must be exactly mainline's with the pins derived above, before it is run
cmp -s scripts/aws-emulator/gen-service-table.ts "$WORK/expected/gen-service-table.ts" || die "gen-service-table.ts differs from the pins derived from the re-resolved release"
# the generated table must be what that generator makes from the re-resolved release (the fork tree below is derived from it)
$NODE scripts/aws-emulator/gen-service-table.ts --engine-src "$SRC" --scores "$SCORES" --check
# the Foundation pin edits: only 64-hex pins and the one Starter tag value may change in the two snapshots and the template test (with those masked, every removed line pairs with an added line)
git diff -U0 "$BASE" HEAD -- tests/contract/legacy-templates.test.ts tests/contract/__snapshots__/legacy-templates.test.ts.snap tests/contract/__snapshots__/named-templates.test.ts.snap > "$WORK/foundation.diff"
$UPDATE foundation-check --diff "$WORK/foundation.diff" || die "the Foundation pin edits change more than hashes and the Starter tag value"

# ---- 5. the fork commit: its tree is DERIVED here (mainline's pin edits + the pinned fork's own generator, from the checked table and the re-resolved release), and the artifact's patch must give exactly it
git clone --quiet "$FORK_URL" "$FORK"
git -C "$FORK" cat-file -e "${OLD_FORK}^{commit}" || die "the fork has no commit $OLD_FORK"
git -C "$FORK" switch --quiet --detach "$OLD_FORK"
$UPDATE files fork > "$WORK/fork-files"
if [ "$NO_GO" != 1 ]; then
  $UPDATE fork-pins --fork "$FORK" --table "$CODE/$TABLE" > /dev/null
  # the first run names the models' sha256 (fork-pins emptied that pin); it is set from that, and the second run writes the front (as the prepare phase does)
  ( cd "$FORK/front" && go run ./tools/gen -table "$CODE/$TABLE" -models "$SRC/services" 2> "$WORK/gen-first.err" ) || true
  models="$(sed -n 's/^models sha256 (set pinModelsSHA to this): //p' "$WORK/gen-first.err" | tr -d '[:space:]')"
  [ "${#models}" = 64 ] || die "the pinned fork's generator did not name the models sha256: $(tail -5 "$WORK/gen-first.err")"
  $UPDATE set-models-sha --fork "$FORK" --sha "$models"
  ( cd "$FORK/front" && go run ./tools/gen -table "$CODE/$TABLE" -models "$SRC/services" ) || die "the pinned fork's generator failed"
  xargs git -C "$FORK" add -- < "$WORK/fork-files"
  DERIVED_TREE="$(git -C "$FORK" write-tree)"
  git -C "$FORK" reset --quiet --hard "$OLD_FORK"
  git -C "$FORK" clean --quiet -fdx
fi
m2git -C "$FORK" am --quiet --3way "$ART/fork.patch" || die "the fork patch does not apply on $OLD_FORK"
only_files fork "$FORK" "$OLD_FORK" HEAD
[ "$(git -C "$FORK" rev-list --count "$OLD_FORK"..HEAD)" = 1 ] || die "the fork patch is not exactly one commit"
if [ "$NO_GO" != 1 ]; then
  [ "$(git -C "$FORK" rev-parse "HEAD^{tree}")" = "$DERIVED_TREE" ] \
    || die "the fork patch is not exactly the tree the pinned fork's generator makes here (paths, contents and modes): $(git -C "$FORK" diff --stat "$DERIVED_TREE" "HEAD^{tree}" | tail -1)"
fi
as_m2 "$FORK"
FORK_SHA="$(git -C "$FORK" rev-parse HEAD)"
say "fork commit ${FORK_SHA:0:12} (the job's was ${STATE_FORK:0:12})"
if [ "$NO_GO" != 1 ]; then
  # the tree is the derived one, so this is the pinned generator's code with mainline's pin edits, not the artifact's
  ( cd "$FORK/front"
    go run ./tools/gen -table "$CODE/$TABLE" -models "$SRC/services" -check
    go vet ./...
  )
  FORK_CHECK_LINE="The fork commit's tree is exactly the one the pinned fork's own generator makes here (mainline's pin edits, the checked table, the re-resolved release); \`gen -check\` and \`go vet\` pass on it."
else
  FORK_CHECK_LINE="**DRY RUN WITHOUT GO: the fork patch was checked only for the paths it touches.**"
  say "WARNING: the fork tree was NOT derived (EMULATOR_UPDATE_NO_GO=1, dry run only)"
fi

# ---- 5b. forkCommit moves to the id made here; hosted-aws-emulator.ts must otherwise be exactly the pins derived above
$UPDATE set-fork-commit --commit "$FORK_SHA"
cp packages/contracts/src/hosted-aws-emulator.ts "$WORK/patched-build.ts"
cp "$WORK/expected/hosted-aws-emulator.ts" packages/contracts/src/hosted-aws-emulator.ts
$UPDATE set-fork-commit --commit "$FORK_SHA"
cmp -s packages/contracts/src/hosted-aws-emulator.ts "$WORK/patched-build.ts" || die "hosted-aws-emulator.ts differs from the pins derived from the re-resolved release"
git add -- packages/contracts/src/hosted-aws-emulator.ts
as_m2 "$CODE"
CODE_SHA="$(git rev-parse HEAD)"
[ -z "$(git status --porcelain)" ] || die "the worktree is not clean after the Code commit"
say "Code commit ${CODE_SHA:0:12} (the job's was $(st CODE_SHA | cut -c1-12))"

# ---- 6. gitleaks and the port guard with the private-name list, on both ranges (each its own command; the exit code decides)
say "gitleaks and the port guard on the Code range ${BASE:0:12}..${CODE_SHA:0:12}"
gitleaks git --log-opts="$BASE..$CODE_SHA" --no-banner --exit-code 1 || die "gitleaks found something (or failed) in the Code range"
$NODE scripts/port-guard.ts --range "$BASE..$CODE_SHA" --require-private-names || die "the port guard did not pass on the Code range"
say "gitleaks and the port guard on the fork range ${OLD_FORK:0:12}..${FORK_SHA:0:12}"
( cd "$FORK" && gitleaks git --log-opts="$OLD_FORK..$FORK_SHA" --no-banner --exit-code 1 ) || die "gitleaks found something (or failed) in the fork range"
( cd "$FORK" && $NODE "$CODE/scripts/port-guard.ts" --range "$OLD_FORK..$FORK_SHA" --require-private-names ) || die "the port guard did not pass on the fork range"

# ---- the pull request body: written HERE from what was verified (the artifact carries no pull request text, so none of its text reaches the pull request or its after-merge commands)
BRANCH="emulator-update/engine-$NEW"
git show "$BASE:$TABLE" > "$WORK/old-table.json"
$UPDATE diff --old "$WORK/old-table.json" --new "$TABLE" > "$WORK/table-diff.md"
count() { "$NODE" -p "JSON.parse(require('fs').readFileSync('$1','utf8')).services.length"; }
{
  echo "Moves the AWS Emulator engine from \`$OLD\` to \`$NEW\`, AWS's newest signed release. Prepared by the weekly engine updater (a GitHub Actions job with no write token) and published by the controller with \`scripts/aws-emulator/publish-update.sh\`, which re-verified the package, derived the pins and the fork tree itself, and re-applied the commits as m2. **A person reviews it, nothing here merges it**."
  echo
  echo "## What differs ($OLD -> $NEW)"
  echo
  cat "$WORK/table-diff.md"
  echo
  echo "## Pins moved"
  echo
  echo "- \`scripts/aws-emulator/gen-service-table.ts\`: version \`$NEW\`, commit \`$(field commit)\`, scores sha256 \`$(field scoresGzSha256)\` (gzip) / \`$(field scoresJsonSha256)\` (unzipped; the release's scores asset, equal to the digest GitHub publishes for it)."
  echo "- \`HOSTED_AWS_EMULATOR_BUILD.engineDebSha256\`: \`$LOCAL_DEB\` (sha256 of \`aws-emulator_${NEW}-1_amd64.deb\`, gpgv VALIDSIG by the pinned signer \`$SIGNER\`; the Containerfile checks both again at build time)."
  echo "- \`HOSTED_AWS_EMULATOR_BUILD.forkCommit\`: \`$FORK_SHA\` (fork branch \`rovara/engine-$NEW\`, pin branch \`snapshot/${FORK_SHA:0:12}\`; the front regenerated from the same table; services $(count "$WORK/old-table.json") -> $(count "$TABLE"))."
  echo "- The three Foundation template pins and the two stored snapshots (\`repin-foundation.ts\` in the job; checked here to change only hashes and the Starter tag value \`rovara-local-aws-$NEW\`)."
  echo
  echo "## Re-verified by publish-update.sh (the controller's Mac, before anything was pushed)"
  echo
  echo "- The package: sha256, the publishing key's fingerprint and the signature, checked again here by \`verify-engine-package.sh\` (the artifact was not trusted for it); the release re-resolved from AWS (scores digest, the tag's commit)."
  echo "- The pins of \`gen-service-table.ts\` and \`hosted-aws-emulator.ts\` equal the ones derived here byte for byte (the fork commit aside, which is the id made here); \`gen-service-table.ts --check\` passes."
  echo "- $FORK_CHECK_LINE"
  echo "- Both commits re-applied as m2, each changing only the files the update owns; the Foundation pin edits change only hashes and the one Starter tag value."
  echo "- gitleaks and the port guard (with the private-name list) are clean on the Code range \`${BASE:0:12}..${CODE_SHA:0:12}\` and the fork range \`${OLD_FORK:0:12}..${FORK_SHA:0:12}\`."
  echo "- The job (Linux, no token) also ran the fork's \`go test ./...\` and the touched Vitest files; this pull request's \`full-ci\` runs the rest."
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

if [ "$DRY" = 1 ]; then
  say "DRY RUN: all checks passed; nothing was pushed or opened. Code commit $CODE_SHA, fork commit $FORK_SHA. Work directory (kept): $WORK (pull request body: $WORK/pr-body.md)"
  exit 0
fi

# ---- 7. publish: the fork first (the Code pin names its commit), then Code, then the pull request; creations only, never main, never forced
push_new() { # <repo dir> <url> <sha> <ref>
  local ref="$4" remote
  [[ "$ref" =~ ^refs/heads/(rovara/engine-1\.0\.[0-9]{1,5}|snapshot/[0-9a-f]{12}|emulator-update/engine-1\.0\.[0-9]{1,5})$ ]] || die "refusing to push to $ref"
  remote="$(git -C "$1" ls-remote "$2" "$ref" | cut -f1)"
  if [ "$remote" = "$3" ]; then say "$ref is already at ${3:0:12}"; return 0; fi
  [ -z "$remote" ] || die "$ref already exists at ${remote:0:12}, not ${3:0:12}: not overwriting it"
  git -C "$1" push "$2" "$3:$ref"
}
push_new "$FORK" "$FORK_URL" "$FORK_SHA" "refs/heads/rovara/engine-$NEW"
push_new "$FORK" "$FORK_URL" "$FORK_SHA" "refs/heads/snapshot/${FORK_SHA:0:12}"
push_new "$CODE" "$CODE_URL" "$CODE_SHA" "refs/heads/$BRANCH"
PR_URL="$(gh pr create --repo "$CODE_REPO" --base "$BASE_BRANCH" --head "$BRANCH" --title "AWS Emulator engine $OLD -> $NEW (weekly update)" --body-file "$WORK/pr-body.md" --label "$LABEL" --label full-ci)"
say "opened $PR_URL"
issue="$(gh issue list --repo "$CODE_REPO" --label "$LABEL" --state open --json number --jq '[.[].number] | min // empty')"
if [ -n "$issue" ]; then
  gh issue close "$issue" --repo "$CODE_REPO" --comment "Published: $PR_URL (fork branches rovara/engine-$NEW and snapshot/${FORK_SHA:0:12}). Review the pull request; nothing merges it automatically."
  say "closed issue #$issue"
else
  say "no open $LABEL issue to close"
fi
say "done: $PR_URL"
