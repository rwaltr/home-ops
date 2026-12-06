# Invidious

Invidious is the self-hosted YouTube frontend, available only on the internal
Envoy Gateway at `https://invidious.waltr.tech`. There is no route through the
external gateway. The deployment is declared in
`infra/k8s/kyz/apps/default/invidious/`.

## Runtime and storage

- Invidious uses a dedicated single-instance CloudNativePG PostgreSQL 18
  cluster, `invidious-postgres`, on `openebs-hostpath` (8Gi).
- CNPG's generated `invidious-postgres-app` Secret supplies the database
  username/password to the container. The database is initialized as
  `invidious` owned by that role.
- CNPG Barman backups use the shared RustFS object store; this app has no
  additional PVC.
- External Secrets generates the Invidious `hmac_key` in-cluster. It is
  persisted (`refreshInterval: "0"`) because changing it invalidates signed
  session data. No credential needs to be added to 1Password.
- The app runs unprivileged, without a service-account token, and the only
  configured HTTPRoute parent is `envoy-internal`.

The pod builds `INVIDIOUS_CONFIG` at startup from the database credentials and
HMAC key injected from Secrets; secret values are not checked into git.

## Restore

The cluster bootstraps with `initdb` and archives WAL to
`s3://cnpg/invidious-postgres-pg18`. The
`cnpg.io/skipEmptyWalArchiveCheck` annotation is deliberately absent, so a
rebuilt initdb cluster refuses to archive over an existing prefix instead of
overwriting the old base backups.

To restore from Barman, first change `bootstrap.initdb` in `app/postgres.yaml`
to:

```yaml
bootstrap:
  recovery:
    source: invidious-postgres
    database: invidious
    owner: invidious
```

Keep the existing `externalClusters` stanza. Suspend the `invidious`
Kustomization, delete the Cluster and its PVC, resume it, and let CNPG recover
from the prefix above.

The recovered cluster still archives to `invidious-postgres-pg18`, a prefix that
is no longer empty, so CNPG's empty-archive check may block WAL archiving. If it
does, either set a new `serverName` in the `plugins` parameters (the old one
stays in `externalClusters` for the restore), or temporarily add the
`cnpg.io/skipEmptyWalArchiveCheck: "enabled"` annotation. This behaviour is
unverified here; no restore has been rehearsed for this app.

## Verification after Flux reconciliation

```sh
flux get kustomizations -A | grep invidious
kubectl -n default get helmrelease,pod,service,httproute,cluster invidious invidious-postgres
kubectl -n default get scheduledbackup,objectstore invidious-postgres
curl -sS -o /dev/null -w '%{http_code}\n' https://invidious.waltr.tech/
```

Confirm the route has only the internal Envoy parent; do not add
`envoy-external` without an explicit decision to publish the instance.
