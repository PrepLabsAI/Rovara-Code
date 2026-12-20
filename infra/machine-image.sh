#!/bin/bash
# MACHINE-IMAGE: the two scripts EC2 Image Builder runs when it bakes the worker machine image (infra/lib/machine-image.ts embeds this file in its component).
#   bake   <region> <settings prefix> <verifier image>   on the build instance: Docker and the three images into /opt/rovara/docker-seed
#   verify <region> <settings prefix> <verifier image>   on a second instance booted from the new image, before the image is published
#   seed   <data root> <worker> <executor|""> <verifier>  at every boot (boot.sh, ensure_docker): a workspace volume with no Docker store yet starts as a copy of the seed
# A failed copy leaves the data root as it was (absent), so the pulls that follow fetch everything as before. Nothing here is secret: the images are Rovara's own and the verifier's public image.
set -euo pipefail

readonly SEED=${ROVARA_SEED_DIR:-/opt/rovara/docker-seed}
log() { printf 'machine-image: %s\n' "$*" >&2; }
die() { log "FAILED: $*"; exit 1; }

setting() { aws ssm get-parameter --region "$REGION" --name "$PREFIX$1" --query Parameter.Value --output text; }

# The refs this image holds: the worker image, the executor image when the release has one, the verifier image.
image_refs() {
  local worker executor
  worker=$(setting worker-image) || die "cannot read the worker image setting"
  executor=$(setting worker-executor-image 2>/dev/null || echo none)
  printf '%s\n' "$worker"
  [[ -z $executor || $executor == none ]] || printf '%s\n' "$executor"
  printf '%s\n' "$VERIFIER"
}

# REFS is read once, up front: a setting that cannot be read stops the script before anything is pulled.
quoted_refs() { printf '%s\n' "$REFS" | sed 's/.*/"&"/' | paste -sd, -; }

docker_up() {
  local i
  systemctl restart docker.service
  for i in $(seq 1 30); do docker info >/dev/null 2>&1 && return 0; sleep 2; done
  die "Docker did not answer"
}

# The kernel stays the one the machine runs on (boot.sh pins the same line).
pin_kernel() { [ -f /etc/dnf/dnf.conf ] && { grep -q '^exclude=' /etc/dnf/dnf.conf || echo 'exclude=kernel*' >>/etc/dnf/dnf.conf; } || true; }

use_seed_as_data_root() { install -d -m 0755 /etc/docker; printf '{"data-root": "%s"}\n' "$SEED" >/etc/docker/daemon.json; }

leave_docker_stopped() {
  systemctl stop docker.service docker.socket || true
  rm -f /etc/docker/daemon.json
  systemctl disable docker.service || true   # boot.sh enables it again, after the workspace is mounted
}

# What counts as credential material in a home directory's .docker and .aws, listed by path only (never a file's contents): a Docker config.json holding an auth entry; ~/.aws/credentials; any
# file under ~/.aws that holds a key, a session token or an SSO / OIDC token; every SSO cache file; every CLI cache .json (assume-role and SSO credentials). Not credential material: an empty
# ~/.aws, a config with a region only, and the aws CLI's own cache with no key in it (it creates ~/.aws/cli/cache/session.db on every run).
readonly CREDENTIAL_MARKERS='(AKIA|ASIA)[A-Z0-9]{16}|aws_(access_key_id|secret_access_key|session_token)|secretaccesskey|sessiontoken|accesstoken|refreshtoken|clientsecret'
leftover_credentials() {
  local dir f
  {
    for dir in /root/.docker /home/*/.docker; do
      f=$dir/config.json
      if [[ -f $f ]] && grep -Eqi '"(auth|identitytoken|registrytoken)"[[:space:]]*:' "$f"; then printf '%s\n' "$f"; fi
    done
    for dir in /root/.aws /home/*/.aws; do
      [[ -d $dir ]] || continue
      if [[ -e $dir/credentials || -L $dir/credentials ]]; then printf '%s\n' "$dir/credentials"; fi
      find "$dir/sso/cache" "$dir/cli/cache" -type f \( -path '*/sso/cache/*' -o -name '*.json' \) 2>/dev/null || true
      grep -rlaEi "$CREDENTIAL_MARKERS" "$dir" 2>/dev/null || true
    done
  } | sort -u
  return 0
}

# No registry login and no key of any kind stays in the image.
scrub_credentials() { rm -rf /root/.docker /home/*/.docker /root/.aws /home/*/.aws /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; }

bake() {
  local ref registry token logged=""
  REFS=$(image_refs)
  pin_kernel
  command -v docker >/dev/null || dnf install -y docker
  rm -rf "$SEED"; install -d -m 0755 "$SEED"
  use_seed_as_data_root
  docker_up
  while read -r ref; do
    registry=${ref%%/*}
    if [[ $ref == *.dkr.ecr.*.amazonaws.com/* && $logged != *"|$registry|"* ]]; then
      # Not `aws ... | docker login`: under pipefail a login that stops reading early (or fails) turns the writer's SIGPIPE into a bare 141. Read the token first, then hand it over on stdin.
      token=$(aws ecr get-login-password --region "$REGION") || die "cannot get an ECR login for $registry"
      docker login --username AWS --password-stdin "$registry" >/dev/null <<<"$token" || die "docker login to $registry failed"
      logged="$logged|$registry|"
    fi
    log "pulling $ref"
    docker pull "$ref" >/dev/null
  done <<<"$REFS"
  printf '{"schema":1,"images":[%s]}\n' "$(quoted_refs)" >"$SEED/manifest.json"
  leave_docker_stopped
  scrub_credentials
  touch "$SEED/.complete"
  log "baked $(printf '%s\n' "$REFS" | wc -l | tr -d ' ') images, $(du -sm "$SEED" | cut -f1) MiB"
}

verify() {
  local ref
  [[ $(uname -m) == x86_64 ]] || die "not an x86_64 machine"
  [[ -f $SEED/.complete ]] || die "the seed is not complete"
  grep -q '^exclude=kernel' /etc/dnf/dnf.conf || die "the kernel is not excluded from dnf"
  # Judge the image as it booted: the aws CLI makes ~/.aws/cli/cache/session.db itself, so this runs before the first aws call. It fails on credential material only, and names the paths.
  local leftovers
  leftovers=$(leftover_credentials | paste -sd' ' -)
  [[ -z $leftovers ]] || die "a registry login or AWS credential is left in the image: $leftovers"
  # After the leftover check, never before it: the aws CLI itself creates /root/.aws/cli/cache/session.db on every run, so an aws call here would make a clean image look dirty.
  REFS=$(image_refs)
  # The seed was baked from the settings as they are now: a release that landed during the bake makes this image the wrong one.
  local baked wanted
  baked=$(sed -n 's/.*"images":\[\(.*\)\].*/\1/p' "$SEED/manifest.json")
  wanted=$(quoted_refs)
  [[ $baked == "$wanted" ]] || die "the settings changed during the bake (seed: $baked; settings: $wanted)"
  use_seed_as_data_root
  docker_up
  while read -r ref; do docker image inspect "$ref" >/dev/null || die "$ref is not in the seed"; done <<<"$REFS"
  leave_docker_stopped
  log "verified"
}

# Runs a command for at most two minutes where `timeout` exists (a root volume restored from a snapshot loads lazily, so a copy has no other upper bound).
bounded() { if command -v timeout >/dev/null 2>&1; then timeout 120 "$@"; else "$@"; fi; }
# CS-1219: copy only if the seed holds exactly the launch's images and a 5 s timed read says the copy ends within 90 s.
fits() {
  local kb n
  grep -qF "\"images\":[$(printf '%s\n' "$@" | sed '/^$/d; s/.*/"&"/' | paste -sd, -)]" "$SEED/manifest.json" || { log "seed skipped: other images"; return 1; }
  kb=$(timeout 10 du -sk "$SEED" | cut -f1) && n=$({ timeout 5 tar -C "$SEED" -cf - . 2>/dev/null || :; } | wc -c) && ((kb * 1024 / (n / 5 + 1) <= 90)) || { log "seed skipped: too slow"; return 1; }
}

# The copy goes into a temporary directory beside the data root and is renamed into place only when it is whole. The root itself is touched only when it does not exist (a volume that already
# has anything in it, even without an image/ directory, is never copied into, replaced or removed); a failure removes the temporary directory and nothing else. Temporary directories an earlier,
# killed boot left beside the root are removed before a new copy starts.
seed() {
  local root=$1 t=$SECONDS tmp=""
  [[ -f $SEED/.complete && ! -e $root ]] || return 0
  # A boot killed in the middle of a copy leaves its temporary directory (several GB) on the persistent volume: clear those first, so each such boot does not add another.
  for tmp in "$root".seed.*; do if [[ -d $tmp && ! -L $tmp ]]; then rm -rf "${tmp:?}"; fi; done
  tmp=""
  fits "${@:2}" || { log "pulling instead"; return 0; }
  if mkdir -p "$(dirname "$root")" && tmp=$(mktemp -d "$root.seed.XXXXXX") && chmod 0755 "$tmp" \
    && bounded cp -a "$SEED/." "$tmp/" && [[ ! -e $root ]] && mv "$tmp" "$root"; then
    log "seeded Docker from the machine image in $((SECONDS - t))s"
  else
    [[ -z $tmp ]] || rm -rf "${tmp:?}"
    log "could not seed Docker from the machine image; pulling instead"
  fi
}

main() {
  # No images to match (a boot.sh older than CS-1219): skipped.
  [[ ${1:-} != seed ]] || { if (($# == 5)); then seed "${@:2}"; else log "seed skipped: no images"; fi; return 0; }
  [[ $# -eq 4 ]] || die "usage: machine-image.sh bake|verify <region> <settings prefix> <verifier image>"
  REGION=$2 PREFIX=$3 VERIFIER=$4
  case $1 in bake) bake ;; verify) verify ;; *) die "unknown command $1" ;; esac
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
