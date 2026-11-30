# Digarr (music discovery)

Digarr adds music discovery and recommendations. It does not replace Navidrome or Jellyfin, and this deployment does not enable downloads. `slskd` remains disabled.

## Deployment

- `infra/k8s/kyz/apps/default/digarr/` pins the upstream Helm chart and image at v2.4.0.
- Digarr uses the embedded PGlite database on `openebs-hostpath`. One pod owns the data directory.
- The app is internal-only at `https://digarr.waltr.tech`.
- The chart's NetworkPolicy permits DNS, public HTTP/HTTPS, and internal HTTPS through the `network` namespace. Configure Navidrome and Jellyfin with their internal HTTPS hostnames.
- Kanidm OIDC is configured. The first account is bootstrapped as an admin, then linked to OIDC from **Settings → Account → OIDC / SSO**. Digarr does not link accounts by email.

## Credentials

Nothing here needs a 1Password item. `DIGARR_ENCRYPTION_KEY` and the first admin's
password are generated in the cluster (`generator.yaml`). The first admin is named
`admin`. It exists only to seed an empty database, and Digarr ignores the password
afterwards, so link Kanidm sign-in and treat the local login as recovery.

**Export the encryption key once, off the cluster.** It seals the provider credentials
Digarr stores (Spotify, Last.fm and so on). It lives only in the `digarr-secrets`
Secret, so a rebuilt cluster would mint a different one and those stored credentials
would need re-entering. After the first reconcile, copy it into 1Password by hand:

```sh
kubectl -n default get secret digarr-secrets -o jsonpath='{.data.DIGARR_ENCRYPTION_KEY}' | base64 -d
```

Configure a desired AI provider and the Navidrome/Jellyfin connections from Digarr's UI
after first login. No provider or media-server credentials are committed here.

## Backups

Kopiur snapshots both `digarr-data` and `digarr-backups`. Direct PVC copies are crash-consistent. Keep the matching `DIGARR_ENCRYPTION_KEY` exported as above. Digarr also keeps its own pre-migration JSON backups on `digarr-backups`.
