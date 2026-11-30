# Shared RustFS for application data

`rustfs-apps` is one RustFS instance for application data that needs an S3 API. Floccus is the first consumer. The existing `kopiur-system/rustfs` stays the backup destination only. Do not store application data there.

## What it is

- Console: `https://rustfs-apps.waltr.tech`. S3 API: `https://s3.waltr.tech`. Both routes attach only to `envoy-internal`.
- Console sign-in uses Kanidm OIDC. The `rustfs_apps_admins` group holds only `rwaltr`. Members get the built-in `consoleAdmin` policy.
- Consumers never use that login. Each gets its own bucket and keypair, and the keypair reaches only that bucket.
- Kopiur backs up the PVC to the backup RustFS, nightly.
- CORS is open on the S3 API because browser-extension origins are assigned per browser. CORS does not authorize a request. RustFS still requires the bucket-scoped keypair.

## Credentials

Nothing here needs a 1Password item. ESO `Password` generators mint everything in the cluster, with `refreshInterval: "0"` so a value never re-mints under a running server.

- `rustfs-apps-credentials` is the root login. Nothing outside the cluster uses it. The provisioner reads it in-cluster.
- `s3-<consumer>` holds one consumer's keypair, bucket name and description.

## How a consumer is provisioned

`rustfs-provisioner` is a CronJob that runs every ten minutes. It finds consumers as directories under `/consumers`. Each is a mounted `s3-<consumer>` Secret. For each one it runs these steps, and each is idempotent:

1. Create the bucket if it is missing.
2. Create a policy named after the bucket if it is missing. It allows list on the bucket and get, put and delete on its objects, and nothing else.
3. Probe with the consumer's own keypair. If it works, stop.
4. Otherwise remove and recreate the service account with the keypair from the Secret.

Step 4 recreates rather than updates on purpose. A service account made under an earlier root credential still lists but answers `AccessDenied`, and `service-account update` does not repair it. Only remove-and-create does. This was reproduced against RustFS 1.0.6.

The script waits once for RustFS, then gives up after three minutes. One consumer failing does not stop the others, and it does not retry. The run still exits non-zero, so the Job shows as failed. The script refuses a bucket name that is not a plain lowercase S3 name, because the name goes into a policy document.

The first account appears on the first tick after RustFS is up.

## Add a consumer

Copy `infra/k8s/kyz/apps/default/rustfs-apps/app/consumer-floccus.yaml` and change:

- every `s3-floccus` to `s3-<consumer>` (the generator, the ExternalSecret, its target Secret and its generator reference),
- `S3_BUCKET` and `S3_DESCRIPTION`.

Then, in `provisioner.yaml`, add a `volumeMounts` entry at `/consumers/<consumer>` and a matching `volumes` entry that mounts the new Secret. List the new file in `app/kustomization.yaml`.

Then read the keypair once and enter it in the client:

```sh
kubectl -n default get secret s3-<consumer> -o jsonpath='{.data.S3_ACCESS_KEY}' | base64 -d; echo
kubectl -n default get secret s3-<consumer> -o jsonpath='{.data.S3_SECRET_KEY}' | base64 -d; echo
```

Losing `s3-<consumer>` is harmless. The Secret is minted again, the provisioner recreates the account, and the client needs the new keypair. The data stays.

## Keep braced variables out of the provisioner script

`rustfs-apps` runs Flux `postBuild` substitution for its Kopiur backup. Flux replaces an unset braced variable with nothing, and fails the build on a comment that names the syntax. The script uses plain `$name` only. The rule is also in the script's header.

## Sign-in needs an outbound allow

RustFS refuses outbound requests that resolve to a private address. `idm.waltr.tech` resolves to one in the cluster, so OIDC discovery failed with `provider not discovered` until `RUSTFS_OUTBOUND_ALLOW_ORIGINS=https://idm.waltr.tech` was set. Origin only, no path.
