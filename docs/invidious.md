# Invidious

Invidious is the self-hosted YouTube frontend, available only on the internal
Envoy Gateway at `https://invidious.waltr.tech`. There is no route through the
external gateway. The deployment is declared in
`infra/k8s/kyz/apps/default/invidious/`.

## Runtime and storage

- Invidious uses a dedicated single-instance CloudNativePG PostgreSQL 18
  cluster, `invidious-postgres`, from the shared `cnpg/pg18` template on
  `openebs-hostpath` (8Gi).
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

## Bootstrap and restore

The cluster comes from the shared `components/cnpg/pg18` template
(`docs/postgres.md`). It was first created empty with `components/cnpg/initdb`,
which has since been removed from `ks.yaml` now that a base backup exists.
WAL archives to `s3://cnpg/invidious-postgres-pg18`.

Disaster recovery needs no edits: delete the Cluster and its PVC, then reconcile
(see "The cluster always restores from backup" in `docs/postgres.md`). No
restore has been rehearsed for this app. Check backups with
`kubectl -n default get backups`.

## Verification after Flux reconciliation

```sh
flux get kustomizations -A | grep invidious
kubectl -n default get helmrelease,pod,service,httproute,cluster invidious invidious-postgres
kubectl -n default get scheduledbackup,objectstore invidious-postgres
curl -sS -o /dev/null -w '%{http_code}\n' https://invidious.waltr.tech/
```

Confirm the route has only the internal Envoy parent; do not add
`envoy-external` without an explicit decision to publish the instance.
