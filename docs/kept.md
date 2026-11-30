# Kept (home inventory)

Kept is staged beside HomeBox for a data import. Keep HomeBox and its backups until the owner verifies the import. The chart is pinned to Kept 1.14.8.

## Deployment

- `infra/k8s/kyz/apps/default/kept/` deploys Kept at `https://kept.waltr.tech` on `envoy-internal` only.
- The chart uses an external per-app CNPG PostgreSQL 18 cluster. Barman sends database backups to the backup RustFS.
- Kept stores attachments on the `kept-data` PVC. Kopiur snapshots that PVC to the backup repository.
- Kept's encrypted restic backups use a dedicated bucket on the backup-only RustFS. Kopiur also snapshots the files PVC, and CNPG backs up Postgres.
- Kanidm OIDC is available for sign-in. Create the first owner with Kept's setup code, then link the account to Kanidm in **Settings → Sign-in and security**.

The upstream chart README says it has not yet been installed on a real cluster. It renders and validates upstream, but the first cluster install remains an explicit verification step.

## 1Password items

Create these items before reconciling the app. Store values only in 1Password.

| Item                      | Fields                                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `kept-keys`               | `KEPT_SECRET_KEY`, `KEPT_AUTH_SECRET`                                                                |
| `kept-db`                 | `KEPT_DB_OWNER_PASSWORD`, `KEPT_DB_APP_PASSWORD`, `KEPT_DB_AUTH_PASSWORD`, `KEPT_DB_SYSTEM_PASSWORD` |
| `kept-postgres-superuser` | Login `username` and `password`                                                                      |
| `kept-backup`             | `KEPT_BACKUP_PASSWORD`, `KEPT_BACKUP_S3_ACCESS_KEY_ID`, `KEPT_BACKUP_S3_SECRET_ACCESS_KEY`           |

Set the `kept-postgres-superuser` Login username to `postgres`. Use hex-encoded random values for the four database passwords. Kept places them in PostgreSQL connection URLs. The chart's roles hook reads the superuser credential from the same Secret that CNPG uses.

Before deployment, create bucket `kept-backups` on the existing backup RustFS. Its console has no HTTPRoute. Open it with `kubectl -n kopiur-system port-forward svc/rustfs-svc 9001:9001` and log in with the root credentials in 1Password item `kopia`. Create a separate service account with `s3:*` limited to `arn:aws:s3:::kept-backups` and its objects. Store its credentials and a restic password of at least 12 characters in `kept-backup`.

Run `mise run secrets:verify` after creating the items. The check reports labels only.

## First install

1. Run `mise run kept:seed` from this branch before merging. It applies and waits for the Kept backup, database-role, and superuser ExternalSecrets, then seeds the empty Barman prefix.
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
