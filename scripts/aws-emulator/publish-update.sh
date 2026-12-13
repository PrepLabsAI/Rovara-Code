#!/usr/bin/env bash
# The controller's publish step of the weekly AWS Emulator engine update, run on the Mac with the controller's own `gh` login (no personal access token exists anywhere).
#
#   scripts/aws-emulator/publish-update.sh <workflow run id> [--dry-run]
#
# The workflow (.github/workflows/aws-emulator-update.yml) only PREPARES an update: it uploads the artifact `emulator-update` (the Code commit and the fork commit as `git format-patch` files, the state file, the
# pull request body) and opens an issue. This script trusts none of that. In order, and stopping at the first failure:
#   1. checks the workflow run itself (this workflow, from mainline, succeeded) and downloads its artifact; the artifact must hold exactly the five expected files, as plain files, and the state file must parse STRICTLY
#      (update-engine.ts state-get: every key, in order, each value of its exact shape, nothing else);
#   2. makes a fresh worktree of the current mainline, and requires the pins it holds (engine release, fork commit) to be the ones the update started from (when mainline moved on, wait for the next run);
#   3. RE-VERIFIES the package itself: verify-engine-package.sh (sha256, the publishing key's fingerprint, gpgv VALIDSIG by the pinned signer) must give the sha256 the artifact states, and `update-engine.ts resolve
#      --only <release>` re-resolves the release from AWS (scores digest, tag commit) for the source the checks below run against;
#   4. re-applies the fork commit and the Code commit as m2, each only if it changes nothing but the files the update owns; re-derives the pins of gen-service-table.ts and hosted-aws-emulator.ts itself and requires
#      them to equal the patched files; moves forkCommit to the id of the fork commit made here; checks the Foundation pin edits touch only hashes and the one Starter tag value;
#   5. re-runs `gen-service-table.ts --check` on the table and the fork generator's `gen -check` (and `go vet`) against the re-resolved source;
#   6. runs gitleaks and the port guard (with the private-name list) on the Code range and on the fork range;
#   7. pushes the fork branches `rovara/engine-<release>` and `snapshot/<12>` (never main, never forced, refusing a branch that exists at another commit) and the Code branch `emulator-update/engine-<release>`,
#      opens the Code pull request (labels emulator-update, full-ci) and closes the issue with a link to it. It never merges and enables no auto-merge.
#
# --dry-run does steps 1 to 6 (everything but the pushes, the pull request and closing the issue) and keeps the work directory for you to read.
# Needs: gh (logged in), git, node >= 22.18 (NODE=<path> names it), go 1.26 (or EMULATOR_UPDATE_NO_GO=1, which skips the fork's generator check and says so in the pull request), gpg, gpgv, gitleaks, and the private-name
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
if [ "$NO_GO" != 1 ]; then command -v go > /dev/null || die "go is not on PATH (the fork's generator check needs it; install Go 1.26, or set EMULATOR_UPDATE_NO_GO=1 to skip that one check, which the pull request will then say)"; fi
[ -s "$PRIVATE_NAMES" ] || die "the private-name list is missing or empty: $PRIVATE_NAMES"
cd "$SELF_REPO"
origin_url="$(git config --get remote.origin.url)"
[[ "$origin_url" =~ ^(https://github\.com/|git@github\.com:)PrepLabsAI/Rovara(-Code)?(\.git)?$ ]] || die "origin of $SELF_REPO is not the Rovara Code repository: $origin_url"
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
  run="$(gh run view "$RUN_ID" --repo "$CODE_REPO" --json workflowName,conclusion,headBranch,event --jq '[.workflowName, .conclusion, .headBranch, .event] | @tsv')"
  IFS=$'\t' read -r run_workflow run_conclusion run_branch run_event <<< "$run"
  [ "$run_workflow" = "$WORKFLOW_NAME" ] || die "run $RUN_ID is the workflow '$run_workflow', not '$WORKFLOW_NAME'"
  [ "$run_conclusion" = success ] || die "run $RUN_ID did not succeed (conclusion: $run_conclusion)"
  [ "$run_branch" = "$BASE_BRANCH" ] || die "run $RUN_ID ran on '$run_branch', not $BASE_BRANCH"
  case "$run_event" in schedule|workflow_dispatch) ;; *) die "run $RUN_ID was started by '$run_event'";; esac
  gh run download "$RUN_ID" --repo "$CODE_REPO" --name emulator-update --dir "$ART"
fi
expected="code.patch fork.patch pr-body.md publish.state table-diff.md"
found="$(cd "$ART" && find . -mindepth 1 | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//')"
[ "$found" = "$expected" ] || die "the artifact must hold exactly: $expected (it holds: $found)"
for f in $expected; do
  [ -f "$ART/$f" ] && [ ! -L "$ART/$f" ] || die "$f is not a plain file"
  [ "$(wc -c < "$ART/$f")" -le 100000000 ] || die "$f is larger than 100 MB"
done
[ "$(wc -c < "$ART/pr-body.md")" -le 60000 ] || die "pr-body.md is too large for a pull request body"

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

# ---- 4a. the fork commit, re-applied as m2 on the fork commit Code pins
git clone --quiet "$FORK_URL" "$FORK"
git -C "$FORK" cat-file -e "${OLD_FORK}^{commit}" || die "the fork has no commit $OLD_FORK"
git -C "$FORK" switch --quiet --detach "$OLD_FORK"
only_files() { # <kind> <repo dir> <from> <to>: every changed path must be one the update owns
  local bad; bad="$(git -C "$2" diff --name-only "$3" "$4" | grep -vxF -f <($UPDATE files "$1") || true)"
  [ -z "$bad" ] || die "the $1 commit changes files the update does not own: $(echo "$bad" | tr '\n' ' ')"
}
# an applied commit is made again as m2 with the patch's own date for author and committer, so the same patch always gives the same commit id
as_m2() { # <repo dir>
  local d; d="$(git -C "$1" log -1 --format=%aI)"
  GIT_AUTHOR_DATE="$d" GIT_COMMITTER_DATE="$d" m2git -C "$1" commit --quiet --amend --no-edit --reset-author
}
m2git -C "$FORK" am --quiet --3way "$ART/fork.patch" || die "the fork patch does not apply on $OLD_FORK"
only_files fork "$FORK" "$OLD_FORK" HEAD
[ "$(git -C "$FORK" rev-list --count "$OLD_FORK"..HEAD)" = 1 ] || die "the fork patch is not exactly one commit"
as_m2 "$FORK"
FORK_SHA="$(git -C "$FORK" rev-parse HEAD)"
say "fork commit ${FORK_SHA:0:12} (the job's was ${STATE_FORK:0:12})"

# ---- 4b. the Code commit, re-applied as m2 on current mainline, with forkCommit moved to the id made here
m2git am --quiet --3way "$ART/code.patch" || die "the Code patch does not apply on mainline ${BASE:0:12}"
only_files code "$CODE" "$BASE" HEAD
[ "$(git rev-list --count "$BASE"..HEAD)" = 1 ] || die "the Code patch is not exactly one commit"
$UPDATE set-fork-commit --commit "$FORK_SHA"
# the pins of the two files must be exactly the ones derived above (plus the fork commit made here)
cmp -s scripts/aws-emulator/gen-service-table.ts "$WORK/expected/gen-service-table.ts" || die "gen-service-table.ts differs from the pins derived from the re-resolved release"
cp packages/contracts/src/hosted-aws-emulator.ts "$WORK/patched-build.ts"
cp "$WORK/expected/hosted-aws-emulator.ts" packages/contracts/src/hosted-aws-emulator.ts
$UPDATE set-fork-commit --commit "$FORK_SHA"
cmp -s packages/contracts/src/hosted-aws-emulator.ts "$WORK/patched-build.ts" || die "hosted-aws-emulator.ts differs from the pins derived from the re-resolved release"
# the Foundation pin edits: only 64-hex pins and the one Starter tag value may change in the two snapshots and the template test
foundation_bad="$(git diff -U0 "$BASE" HEAD -- tests/contract/legacy-templates.test.ts tests/contract/__snapshots__/legacy-templates.test.ts.snap tests/contract/__snapshots__/named-templates.test.ts.snap \
  | grep -E '^[+-]' | grep -vE '^(\+\+\+|---) ' | grep -vE '[0-9a-f]{64}|rovara-local-aws-1\.0\.[0-9]+' || true)"
[ -z "$foundation_bad" ] || die "the Foundation pin edits change more than hashes and the Starter tag value"
git add -- packages/contracts/src/hosted-aws-emulator.ts
as_m2 "$CODE"
CODE_SHA="$(git rev-parse HEAD)"
[ -z "$(git status --porcelain)" ] || die "the worktree is not clean after the Code commit"
say "Code commit ${CODE_SHA:0:12} (the job's was $(st CODE_SHA | cut -c1-12))"

# ---- 5. the checks, re-run here
$NODE scripts/aws-emulator/gen-service-table.ts --engine-src "$SRC" --scores "$SCORES" --check
if [ "$NO_GO" != 1 ]; then
  ( cd "$FORK/front"
    go run ./tools/gen -table "$CODE/$TABLE" -models "$SRC/services" -check
    go vet ./...
  )
  FORK_CHECK_LINE="The fork generator's \`gen -check\` and \`go vet\` were re-run on this Mac against the re-resolved release."
else
  FORK_CHECK_LINE="**The fork generator's \`gen -check\` was NOT re-run on the controller's Mac (no Go; EMULATOR_UPDATE_NO_GO=1); only the job's Linux run covers it.**"
  say "WARNING: the fork generator check was skipped (EMULATOR_UPDATE_NO_GO=1)"
fi

# ---- 6. gitleaks and the port guard with the private-name list, on both ranges (each its own command; the exit code decides)
say "gitleaks and the port guard on the Code range ${BASE:0:12}..${CODE_SHA:0:12}"
gitleaks git --log-opts="$BASE..$CODE_SHA" --no-banner --exit-code 1 || die "gitleaks found something (or failed) in the Code range"
$NODE scripts/port-guard.ts --range "$BASE..$CODE_SHA" --require-private-names || die "the port guard did not pass on the Code range"
say "gitleaks and the port guard on the fork range ${OLD_FORK:0:12}..${FORK_SHA:0:12}"
( cd "$FORK" && gitleaks git --log-opts="$OLD_FORK..$FORK_SHA" --no-banner --exit-code 1 ) || die "gitleaks found something (or failed) in the fork range"
( cd "$FORK" && $NODE "$CODE/scripts/port-guard.ts" --range "$OLD_FORK..$FORK_SHA" --require-private-names ) || die "the port guard did not pass on the fork range"

# ---- the pull request body: the job's body (its fork commit id replaced by the one made here) and what this script re-verified
BRANCH="emulator-update/engine-$NEW"
{
  grep -v '^🤖 Generated with' "$ART/pr-body.md" | sed -e "s/$STATE_FORK/$FORK_SHA/g" -e "s/${STATE_FORK:0:12}/${FORK_SHA:0:12}/g"
  echo "## Re-verified by publish-update.sh (the controller's Mac, before anything was pushed)"
  echo
  echo "- The package \`aws-emulator_${NEW}-1_amd64.deb\`: sha256 \`$LOCAL_DEB\`, the publishing key's fingerprint and gpgv VALIDSIG by \`$SIGNER\`, checked again here by \`verify-engine-package.sh\` (the artifact was not trusted for it)."
  echo "- The release re-resolved from AWS: scores digest and the tag's commit (\`$(field commit)\`); the pins of \`gen-service-table.ts\` and \`hosted-aws-emulator.ts\` equal the ones derived here byte for byte (the fork commit aside, which is the id made here)."
  echo "- Both commits re-applied as m2, each changing only the files the update owns; the Foundation pin edits change only hashes and the one Starter tag value."
  echo "- \`gen-service-table.ts --check\` passes. $FORK_CHECK_LINE"
  echo "- gitleaks and the port guard (with the private-name list) are clean on the Code range \`${BASE:0:12}..${CODE_SHA:0:12}\` and the fork range \`${OLD_FORK:0:12}..${FORK_SHA:0:12}\`."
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
