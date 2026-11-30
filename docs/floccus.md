# Floccus bookmark sync

Floccus is a browser extension and mobile app. It syncs native bookmarks. It does not run a server, so it uses the shared RustFS S3 backend in [rustfs-apps.md](rustfs-apps.md).

## Backend

- Endpoint: `https://s3.waltr.tech`. Region: `us-east-1`. Bucket: `floccus-bookmarks`.
- Floccus authenticates with an access key and secret key. It does not use the Kanidm login.
- The consumer is `consumer-floccus.yaml`. Its keypair lives in the `s3-floccus` Secret.

## Enter the keypair in each browser

Read it once, from the cluster:

```sh
kubectl -n default get secret s3-floccus -o jsonpath='{.data.S3_ACCESS_KEY}' | base64 -d; echo
kubectl -n default get secret s3-floccus -o jsonpath='{.data.S3_SECRET_KEY}' | base64 -d; echo
```

Install Floccus in each browser and add an S3 profile with that endpoint, region and bucket, and that keypair. Leave path-style URLs enabled for RustFS.

Enable Floccus end-to-end encryption and keep its password in 1Password. The keypair only controls who can reach the bucket. The password protects the bookmarks themselves.

The routes are internal-only. Browsers must reach the LAN or an existing VPN to sync. Off-LAN sync needs a separately approved access path. The keypair is a bearer credential, so its policy stays limited to this bucket.
