# Kept (home inventory)

Kept is staged beside HomeBox for a data import. Keep HomeBox and its backups until the owner verifies the import. The chart is pinned to Kept 1.14.8.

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

## Import HomeBox

Kept imports the HomeBox v0.26.1+ backup ZIP. HomeBox 0.27.1 is already deployed here.

1. Test the importer with a fresh HomeBox export. In HomeBox, use **Collection → Tools → Backup & Restore → Create Backup → Download**.
2. Upload the ZIP in Kept under **Settings → Import**. Review the import check before confirming. The ZIP carries attachments and nested locations.
3. Verify the import report, item counts, locations, photos, documents, custom fields, purchases, and maintenance records.
4. Before the final import, pause `homebox-companion` and stop manual edits in HomeBox. Create a fresh export and import that copy.
5. Keep the HomeBox PVC and backup history until Kept passes the user's checks. Then retire `homebox` and `homebox-companion` in a separate GitOps change.

The importer does not move HomeBox users, roles, or notification settings. It imports one collection as a Kept location. The old HomeBox MCP client also needs to be replaced with Kept's MCP endpoint after the cutover. Neither companion nor MCP is redirected automatically.

Do not remove the old manifests or PVC in this deployment change. The import itself requires the running HomeBox data and a human review of the imported records.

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

This touches no HomeBox data.
