# Floccus bookmark sync

Floccus is a browser extension and mobile app. It syncs native bookmarks. It does not run a server, so this deployment provides a dedicated S3 backend instead of a Floccus workload.

## RustFS backend

- `rustfs-floccus` is a separate RustFS instance for Floccus data. The existing `kopiur-system/rustfs` remains the backup destination.
- The S3 endpoint is `https://s3-floccus.waltr.tech`. The console is `https://rustfs-floccus.waltr.tech`. Both routes attach only to `envoy-internal`.
- RustFS allows cross-origin requests to the S3 API because browser-extension origins are assigned per browser. CORS does not authorize an S3 request. RustFS still requires the bucket-scoped service credentials.
- Kopiur backs up the new RustFS PVC to the existing backup repository. This uses the backup RustFS only for backup data.
- RustFS Console login uses Kanidm OIDC. The `rustfs_floccus_admins` group is limited to `rwaltr`.
- Floccus S3 authentication uses an access key and secret key. It does not use the Kanidm login.

## Credentials and provisioning

Nothing here needs a 1Password item. The RustFS root login and the browser keypair are
generated in the cluster (`generator.yaml`). Nobody uses the root login: console sign-in
is Kanidm, and the provisioner below reads it in-cluster.

`floccus-provisioner` is a CronJob that runs every ten minutes. Each run is idempotent:

1. Create bucket `floccus-bookmarks` if it is missing.
2. Create the `floccus-bookmarks` policy if it is missing. It allows list on the bucket and get, put and delete on its objects, and nothing else.
3. Probe with the browser keypair. If it works, stop.
4. Otherwise remove and recreate the service account with the keypair from the `floccus-s3` Secret.

Step 4 recreates rather than updates on purpose. A service account made under an earlier
root credential still lists but answers `AccessDenied`, and `service-account update` does
not repair it. Only remove-and-create does. This was reproduced against RustFS 1.0.6.

The first account appears on the first tick after RustFS is up.

## Enter the keypair in each browser

Read it once, from the cluster:

```sh
kubectl -n default get secret floccus-s3 -o jsonpath='{.data.S3_ACCESS_KEY}' | base64 -d; echo
kubectl -n default get secret floccus-s3 -o jsonpath='{.data.S3_SECRET_KEY}' | base64 -d; echo
```

Install Floccus in each browser and add an S3 profile with endpoint `https://s3-floccus.waltr.tech`, region `us-east-1`, bucket `floccus-bookmarks`, and that keypair. Leave path-style URLs enabled for RustFS.

Enable Floccus end-to-end encryption and keep its password in 1Password. The keypair
only controls who can reach the bucket. The password protects the bookmarks themselves.
Losing the `floccus-s3` Secret is harmless: the Secret is minted again, the provisioner
recreates the account, and each browser needs the new keypair.

The routes are internal-only. Browsers must reach the LAN or an existing VPN to sync. Off-LAN sync needs a separately approved access path. The S3 keypair is a bearer credential, so its policy stays limited to this bucket.
