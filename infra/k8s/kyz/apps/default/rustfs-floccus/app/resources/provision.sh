#!/bin/sh
# Makes the Floccus bucket, its policy, and a service account holding the keypair in
# the `floccus-s3` Secret. Safe to run any number of times.
#
# The credentials arrive as RC_HOST_<alias> environment variables, so rc never writes
# them to disk. The root credential is not kept anywhere else.
set -eu

# Keep braced variable syntax out of this file, comments included. The Kustomization
# runs Flux postBuild substitution for its Kopiur backup, and Flux treats a braced
# dollar-name as one of its own variables, replacing an unset one with nothing. A
# braced bucket reference in the script rendered as an empty string, so the bucket was
# never created, and a mention of the syntax in a comment fails the build outright.
# Plain `$name` is left alone.
bucket=floccus-bookmarks
root_path=root/$bucket
sa_path=sa/$bucket/
rc() { command rc --no-color --no-progress "$@"; }

# RustFS may still be starting, or restarting after a root-credential change.
until rc bucket create "$root_path" --ignore-existing --quiet 2>/dev/null; do
  echo "waiting for RustFS"
  sleep 3
done

if rc admin policy info root "$bucket" >/dev/null 2>&1; then
  echo "policy exists"
else
  rc admin policy create root "$bucket" /config/policy.json --quiet
  echo "policy created"
fi

# Existence is not enough. A service account created under an earlier root credential
# is still listed but answers AccessDenied, and `service-account update` does not
# repair it; only remove-and-create does. So probe with the account's own keys.
if rc ls "$sa_path" >/dev/null 2>&1; then
  echo "service account works"
  exit 0
fi

rc admin service-account rm root "$S3_ACCESS_KEY" --quiet >/dev/null 2>&1 || true
rc admin service-account create root "$S3_ACCESS_KEY" "$S3_SECRET_KEY" \
  --policy /config/policy.json --name floccus-bookmarks \
  --description "Floccus browser sync" --quiet
echo "service account created"

rc ls "$sa_path" >/dev/null
echo "service account verified"
