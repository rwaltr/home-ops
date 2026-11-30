# Digarr (music discovery)

Digarr adds music discovery and recommendations. It does not replace Navidrome or Jellyfin, and this deployment does not enable downloads. `slskd` remains disabled.

## Deployment

- `infra/k8s/kyz/apps/default/digarr/` pins the upstream Helm chart and image at v2.4.0.
- Digarr uses the embedded PGlite database on `openebs-hostpath`. One pod owns the data directory.
- The app is internal-only at `https://digarr.waltr.tech`.
- The chart's NetworkPolicy permits DNS, public HTTP/HTTPS, and internal HTTPS through the `network` namespace. Configure Navidrome and Jellyfin with their internal HTTPS hostnames.
- Kanidm OIDC is configured. The first account is bootstrapped as an admin, then linked to OIDC from **Settings → Account → OIDC / SSO**. Digarr does not link accounts by email.

## 1Password item

Create item `digarr` with these fields before reconciliation:

- `DIGARR_ENCRYPTION_KEY` — generate with `openssl rand -hex 32`. Keep it for recovery. Digarr uses it to encrypt stored provider credentials.
- `DIGARR_INITIAL_USERNAME` — the initial local admin username.
- `DIGARR_INITIAL_PASSWORD` — the initial local admin password. Use at least 12 characters.

Run `mise run secrets:verify` after creating the item. The check reports labels only.

Configure a desired AI provider and the Navidrome/Jellyfin connections from Digarr's UI after first login. No provider or media-server credentials are committed here.

## Backups

Kopiur snapshots both `digarr-data` and `digarr-backups`. Direct PVC copies are crash-consistent. Keep the matching `DIGARR_ENCRYPTION_KEY` in 1Password with the database backups. Digarr also keeps its own pre-migration JSON backups on `digarr-backups`.
