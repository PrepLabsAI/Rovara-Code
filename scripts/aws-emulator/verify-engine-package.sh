#!/usr/bin/env bash
# Downloads AWS Emulator's signed amd64 package for ONE release into a new empty directory and verifies it the way environments/local-aws/Containerfile does:
# the publishing key's fingerprint must be the pinned one, the signature must verify (gpgv) against a keyring holding ONLY that key, and the status line must be VALIDSIG
# by that fingerprint. On success it prints the package's sha256 (one line, 64 hex) on stdout; on any failure it exits non-zero and prints why on stderr. There is no skip.
# Exit 0: verified. Exit 20: the release has no package or no signature at that address yet (HTTP 403 or 404; a caller may try an older release). Every other non-zero exit is a failure to stop on, never to skip.
#
#   scripts/aws-emulator/verify-engine-package.sh <version, e.g. 1.0.1222> <empty or new directory> <signer fingerprint (40 hex)> <base url>
#
# The package is untrusted until this passes: it is never unpacked, installed or run here.
set -euo pipefail

if [ "$#" -ne 4 ]; then echo "usage: $0 <version> <new directory> <signer fingerprint> <base url>" >&2; exit 2; fi
version="$1"; dir="$2"; fingerprint="$3"; base="$4"
[[ "$version" =~ ^1\.0\.[0-9]{1,5}$ ]] || { echo "not an engine release number: $version" >&2; exit 2; }
[[ "$fingerprint" =~ ^[0-9A-F]{40}$ ]] || { echo "the signer fingerprint must be 40 upper-case hex" >&2; exit 2; }

mkdir -p "$dir"
[ -z "$(ls -A "$dir")" ] || { echo "the directory is not empty: $dir" >&2; exit 2; }
deb="aws-emulator_${version}-1_amd64.deb"
cd "$dir"

# The package store answers 403 (not 404) for a key that does not exist, so a 403 or a 404 on the package or its signature means "not published (yet)"; any other status or a network failure is a failure.
fetch() {
  local code
  code="$(curl -sSL --retry 3 -o "$2" -w '%{http_code}' "$1")" || { echo "download failed: $1" >&2; exit 1; }
  if [ "$code" = "404" ] || [ "$code" = "403" ]; then rm -f "$2"; echo "not published: $1 (HTTP $code)" >&2; exit 20; fi
  [ "$code" = "200" ] || { echo "download failed: $1 (HTTP $code)" >&2; exit 1; }
}
fetch "${base}/${deb}" "$deb"
fetch "${base}/${deb}.sig" "${deb}.sig"
curl -fsSL --retry 3 -o aws-publishing.asc https://downloads.aws.com/keys/gpg/current.asc

export GNUPGHOME="$(mktemp -d)"
trap 'rm -rf "$GNUPGHOME"' EXIT
gpg --batch --quiet --import aws-publishing.asc 2>/dev/null
found="$(gpg --batch --with-colons --fingerprint ssm-publishing@amazon.com | awk -F: '/^fpr:/ { print $10; exit }')"
[ "$found" = "$fingerprint" ] || { echo "the publishing key's fingerprint ($found) is not the pinned one ($fingerprint)" >&2; exit 1; }
gpg --batch --export "$fingerprint" > pinned-key.gpg
gpgv --status-fd 3 --keyring ./pinned-key.gpg "${deb}.sig" "${deb}" 3> verify.status 2>/dev/null \
  || { echo "the signature of ${deb} does not verify against the pinned key" >&2; exit 1; }
awk -v f="$fingerprint" '$2 == "VALIDSIG" && ($3 == f || $NF == f) { ok = 1 } END { exit !ok }' verify.status \
  || { echo "no VALIDSIG by the pinned fingerprint for ${deb}" >&2; exit 1; }

if command -v sha256sum >/dev/null 2>&1; then sum="$(sha256sum "$deb" | awk '{print $1}')"; else sum="$(shasum -a 256 "$deb" | awk '{print $1}')"; fi
[[ "$sum" =~ ^[0-9a-f]{64}$ ]] || { echo "could not read the package's sha256" >&2; exit 1; }
echo "$sum"
