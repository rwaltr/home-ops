# Digarr (music discovery)

Digarr adds music discovery and recommendations. It does not replace Navidrome or Jellyfin, and this deployment does not enable downloads. `slskd` remains disabled.

## Deployment

- `infra/k8s/kyz/apps/default/digarr/` pins the upstream Helm chart and image at v2.4.0.
- Digarr uses the embedded PGlite database on `openebs-hostpath`. One pod owns the data directory.
- The app is internal-only at `https://digarr.waltr.tech`.
- The chart's NetworkPolicy permits DNS, public HTTP/HTTPS, and internal HTTPS through the `network` namespace. Configure Navidrome and Jellyfin with their internal HTTPS hostnames.
- Kanidm OIDC is configured. The first account is bootstrapped as an admin, then linked to OIDC from **Settings → Account → OIDC / SSO**. Digarr does not link accounts by email.

## Why OIDC needs a host alias

Digarr refuses an OIDC issuer that resolves to a private address. There is no setting to relax it: `src/core/auth/oidc.ts` calls the SSRF guard with its default `public` policy. Only notification channels (`allowPrivateTarget`) and AI base URLs have a relaxation, and OIDC has neither. Its docs say to use a publicly resolving issuer.

Our split DNS sends `idm.waltr.tech` to the internal Gateway, so Digarr reported `oidcEnabled: false` and the sign-in check failed.

The HelmRelease sets `hostAliases` on the Digarr pod through a `postRenderers` patch. A pod's `/etc/hosts` is consulted by Node's `dns.lookup`, so this pod sees the Cloudflare edge for that one name. The issuer string stays exactly what Kanidm advertises, `https://idm.waltr.tech/oauth2/openid/digarr`, and nothing else in the cluster changes. The browser still reaches Kanidm on the LAN.

The trade-off is that the edge addresses are pinned. If Cloudflare rotates the record, Kanidm discovery fails and OIDC sign-in returns 500.

To refresh them, print the current public answer:

```sh
dig +short A idm.waltr.tech @1.1.1.1
```

Then edit the `hostAliases` list in the `postRenderers` patch in
`infra/k8s/kyz/apps/default/digarr/app/helmrelease.yaml`, one `ip:` entry per address.
Commit it, and let Flux roll the deployment. Do not restart the pod by hand: the patch
only reaches the pod when the HelmRelease reconciles.

Password login keeps working throughout, so this never locks you out.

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
