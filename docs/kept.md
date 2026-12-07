# Kept (home inventory)

Kept replaced HomeBox as the home inventory. HomeBox and `homebox-companion` were removed from GitOps. The chart is pinned to Kept 1.14.8.

## Deployment

- `infra/k8s/kyz/apps/default/kept/` deploys Kept at `https://kept.waltr.tech` on `envoy-internal` only.
- The chart uses an external per-app CNPG PostgreSQL 18 cluster. Barman sends database backups to the backup RustFS.
- Kept stores attachments on the `kept-data` PVC. Kopiur snapshots that PVC to the backup repository.
- Backups are Kopiur snapshots of the files PVC plus CNPG's Barman backups of Postgres. Kept's own restic scheduler is off, so there is one backup path per kind of data.
- Kanidm OIDC is available for sign-in. Create the first owner with Kept's setup code, then link the account to Kanidm in **Settings → Sign-in and security**.

The upstream chart README says it has not yet been installed on a real cluster. It renders and validates upstream, but the first cluster install remains an explicit verification step.

## Credentials

Nothing here needs a 1Password item. The database passwords, the Postgres superuser
and Kept's master key are generated in the cluster (`generators.yaml`), as described
in `docs/secrets.md`.

**Export the master key once, off the cluster.** `KEPT_SECRET_KEY` unlocks everything
Kept encrypted, including secret fields and the data in any backup it made. It lives
only in the `kept-keys` Secret, so a rebuilt cluster would mint a different one and
could not read the old data. After the first reconcile, copy `KEPT_SECRET_KEY` and
`KEPT_AUTH_SECRET` into a 1Password item by hand:

```sh
kubectl -n default get secret kept-keys -o jsonpath='{.data.KEPT_SECRET_KEY}' | base64 -d
```

The four database passwords are safe to lose: a deleted Secret mints new ones, which
CNPG and the chart's roles Job apply.

## First install

1. Run `mise run kept:seed` before the cluster exists. It applies the generators and the database-role and superuser ExternalSecrets, waits for them, then seeds the empty Barman prefix. It refuses to run once the `kept-postgres` Cluster exists; see "Resetting a failed first bootstrap" below.
2. Merge and let Flux create the CNPG cluster and Kept release.
3. Read the one-time setup code from the Kept pod logs. Enter it at `https://kept.waltr.tech` and create the owner account.
4. Link that account to Kanidm under **Settings → Sign-in and security**. Keep the local password as the recovery path.

The chart's first install and database roles hook have not been tested against this live cluster yet. Verify the HelmRelease, CNPG cluster, `/readyz`, and the first login before importing inventory data.

## HomeBox retirement

HomeBox and `homebox-companion` were removed from GitOps after the import. Flux pruned both Kustomizations.

- The `homebox-data` PVC belongs to the HelmRelease and has no retain policy. Flux prune and Helm uninstall most likely delete it, and the `openebs-hostpath` reclaim policy is not verified. Treat the data as gone from the cluster.
- The Kopiur snapshot objects are pruned too. The kopia repository data on `tank/backup/k8s` is not touched. Delete it by hand when the old data is no longer needed.
- The HomeBox MCP server is gone from `.pi/mcp.json`. Kept's MCP endpoint will be exposed through agentgateway, not `.pi/mcp.json`.
- Delete the 1Password items `homebox`, `homebox-mcp`, and `homebox-companion` by hand. Nothing in Git owns them.

## Resetting a failed first bootstrap

The `kept-postgres` Cluster recovers from a Barman prefix, so on first creation it
needs one `kept:seed` wrote. If Flux created the Cluster before the seed, it retries
forever and `kept:seed` refuses to run because the Cluster exists. Reset only the
unready Cluster and its new PVC, then seed:

```sh
kubectl -n default delete cluster kept-postgres
kubectl -n default delete pvc kept-postgres-1   # a leftover PVC is reused, not restored
mise run kept:seed
flux reconcile ks kept -n default
```
