#!/bin/sh
# Provisions every consumer of the shared RustFS. A consumer is a Secret mounted under
# /consumers/<name>/ with S3_ACCESS_KEY, S3_SECRET_KEY, S3_BUCKET and S3_DESCRIPTION.
# For each one this makes the bucket, a policy limited to that bucket, and a service
# account holding the Secret's keypair. Safe to run any number of times.
#
# Keep braced variable syntax out of this file, comments included. The Kustomization
# runs Flux postBuild substitution for its Kopiur backup, and Flux treats a braced
# dollar-name as one of its own variables, replacing an unset one with nothing. A
# mention of the syntax in a comment fails the build outright. Plain `$name` is left
# alone.
#
# Run with no argument it loops over the consumers, one process each, so a broken
# consumer cannot stop the others. Run with a directory it provisions that one.
set -eu

if [ "$#" -eq 0 ]; then
  # RustFS may still be starting, or restarting after a root-credential change. Wait
  # here once for all consumers, and give up well inside the job's deadline.
  tries=0
  until command rc --no-color ls root/ >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 60 ]; then
      echo "RustFS did not come up" >&2
      exit 1
    fi
    echo "waiting for RustFS"
    sleep 3
  done
  failed=0
  for dir in /consumers/*/; do
    [ -d "$dir" ] || continue
    echo "== $(basename "$dir")"
    sh "$0" "$dir" || failed=1
  done
  exit "$failed"
fi

dir=$1
ak=$(cat "$dir/S3_ACCESS_KEY")
sk=$(cat "$dir/S3_SECRET_KEY")
bucket=$(cat "$dir/S3_BUCKET")
description=$(cat "$dir/S3_DESCRIPTION")

# The bucket name goes into a policy document, so refuse anything that is not a plain
# S3 bucket name. Two characters or fewer is also refused, since S3 needs three.
case "$bucket" in
  *[!a-z0-9.-]* | "" | -* | .* | ? | ??)
    echo "invalid bucket name: $bucket" >&2
    exit 1
    ;;
esac

# The credentials reach rc as RC_HOST_<alias> variables, so it writes nothing to disk.
# Hex keys need no URL-encoding.
export RC_HOST_sa="http://$ak:$sk@$RUSTFS_ENDPOINT"
rc() { command rc --no-color --no-progress "$@"; }

# RustFS is up by now, so a failure here is this consumer's. Fail it and move on
# instead of retrying until the job's deadline, which would starve the others.
rc bucket create "root/$bucket" --ignore-existing --quiet

policy=/tmp/$bucket.json
cat >"$policy" <<JSON
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
      "Resource": ["arn:aws:s3:::$bucket"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": ["arn:aws:s3:::$bucket/*"]
    }
  ]
}
JSON

# The policy depends only on the bucket name, so an existing one is already correct.
if rc admin policy info root "$bucket" >/dev/null 2>&1; then
  echo "policy exists"
else
  rc admin policy create root "$bucket" "$policy" --quiet
  echo "policy created"
fi

# Existence is not enough. A service account created under an earlier root credential
# is still listed but answers AccessDenied, and `service-account update` does not
# repair it; only remove-and-create does. So probe with the account's own keys.
if rc ls "sa/$bucket/" >/dev/null 2>&1; then
  echo "service account works"
  exit 0
fi

rc admin service-account rm root "$ak" --quiet >/dev/null 2>&1 || true
rc admin service-account create root "$ak" "$sk" \
  --policy "$policy" --name "$bucket" --description "$description" --quiet
echo "service account created"

rc ls "sa/$bucket/" >/dev/null
echo "service account verified"
