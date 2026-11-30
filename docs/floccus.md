# Floccus bookmark sync

Floccus is a browser extension and mobile app. It syncs native bookmarks. It does not run a server, so this deployment provides a dedicated S3 backend instead of a Floccus workload.

## RustFS backend

- `rustfs-floccus` is a separate RustFS instance for Floccus data. The existing `kopiur-system/rustfs` remains the backup destination.
- The S3 endpoint is `https://s3-floccus.waltr.tech`. The console is `https://rustfs-floccus.waltr.tech`. Both routes attach only to `envoy-internal`.
- RustFS allows cross-origin requests to the S3 API because browser-extension origins are assigned per browser. CORS does not authorize an S3 request. RustFS still requires the bucket-scoped service credentials.
- Kopiur backs up the new RustFS PVC to the existing backup repository. This uses the backup RustFS only for backup data.
- RustFS Console login uses Kanidm OIDC. The `rustfs_floccus_admins` group is limited to `rwaltr`.
- Floccus S3 authentication uses an access key and secret key. It does not use the Kanidm login. Create a service account that can access only the Floccus bucket.

Create item `rustfs-floccus` in 1Password with `RUSTFS_ACCESS_KEY` and `RUSTFS_SECRET_KEY` before reconciliation. These are RustFS root credentials. Use them only to bootstrap the console and IAM policy.

## Create the Floccus bucket and credentials

After RustFS is ready:

1. Sign in to the console with Kanidm.
2. Create bucket `floccus-bookmarks`.
3. Create a policy limited to `s3:*` on `arn:aws:s3:::floccus-bookmarks` and `arn:aws:s3:::floccus-bookmarks/*`.
4. Create a service account with that policy. Store its access key and secret key in a `floccus-s3` item in 1Password.
5. Install Floccus in each browser. Add an S3 profile with endpoint `https://s3-floccus.waltr.tech`, region `us-east-1`, bucket `floccus-bookmarks`, and the service account credentials. Leave path-style URLs enabled for RustFS.
6. Enable Floccus end-to-end encryption. Store its encryption password in 1Password, separate from the S3 credentials.

The routes are internal-only. Browsers must reach the LAN or an existing VPN to sync. Off-LAN sync needs a separately approved access path. The S3 service account is a bearer credential, so keep its policy limited to this bucket.
