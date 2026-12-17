# Aurral (music discovery)

Aurral covers discovery, playlist flows, and downloads. It replaced Digarr on
2026-12-17. Lidarr + Soularr remain the fallback if Aurral disappoints; slskd's
layout and API key already suit that move.

## Deployment

- `infra/k8s/kyz/apps/default/aurral/` pins `ghcr.io/lklynet/aurral` at v3.4.0
  and deploys it with `app-template` 5.2.1.
- Internal-only at `https://aurral.waltr.tech` on `envoy-internal`.
- No 1Password item is needed for Aurral itself. Its database, settings, users,
  and jobs live in `/config` on the `aurral` PVC. Create the admin account in
  the browser on first visit.
- The slskd API key comes from the 1Password item `Soulseek`, field `api_key`.
  The ExternalSecret `slskd` puts it in `SLSKD_API_KEY`, which gives slskd's
  primary key the Administrator role that 0.26.2 expects.

## Mounts

| Container path | Host path                            | Mode | Why                                                                |
| -------------- | ------------------------------------ | ---- | ------------------------------------------------------------------ |
| `/config`      | PVC `aurral` (2Gi, openebs-hostpath) | rw   | SQLite DB, users, jobs, yt-dlp updates                             |
| `/music`       | `/var/tank/nas/library/music`        | rw   | Aurral Library folder is `/music/aurral`; Navidrome sees same path |
| `/downloads`   | `/var/tank/nas/downloads`            | rw   | Reads slskd's completed files at `/downloads/slskd/complete`       |
| `/tmp`         | emptyDir                             | rw   | `HOME=/tmp`; scratch space                                         |

Navidrome mounts the music dataset at `/music` too, so playlist files written
by Aurral resolve in both servers.

## Downloads do not collide with usenet

- **Usenet (SABnzbd)**: active staging is `/media/downloads/incomplete` and
  `/media/downloads/complete` on the media dataset
  (`/var/tank/nas/library/media/downloads`).
- **slskd**: writes only `/downloads/slskd/complete` and
  `/downloads/slskd/incomplete`, under the legacy downloads dataset. It no
  longer uses `/downloads/incomplete`, the old `complete` tree, or the music
  library as a download target.
- **Aurral**: moves accepted files out of `/downloads/slskd/complete` into
  `/music/aurral`, then removes what it did not import.
- The old `/app/slskd.yml` was removed by an initContainer. slskd merges YAML
  above env vars, so the Git-managed env config is authoritative now.

## First setup

1. Open `https://aurral.waltr.tech` and create the admin account.
2. Confirm the Library folder is `/music/aurral`, then run
   **Settings → Status → Storage → Run checks**.
3. **Settings → Listening**: connect ListenBrainz (username and user token).
   Navidrome must be scrobbling to ListenBrainz first; see
   `docs/navidrome.md` and Navidrome's Personal Settings.
4. **Settings → Downloads → slskd**: Server URL
   `http://slskd.default.svc.cluster.local:5030`, API key from 1Password item
   `Soulseek` field `api_key`, then **Test connection**.
5. **Settings → Downloads → Quality** picks lossless first. yt-dlp is built in
   and needs no service. Expect YouTube bot checks from the cluster IP; a
   cookies file can be set there if it is needed as a fallback.
6. Run a flow such as **Release Radar** from Discover → Discovery Modes. Approve
   or auto-approve from Wanted. Downloads arrive through slskd, get imported to
   `/music/aurral`, and drop into Navidrome.

## Backup

The kopiur component snapshots the `aurral` PVC nightly at `H 11`. The library
itself stays on the tank and is not covered by kopiur.

## Verification

```bash
kubectl -n default get hr,pvc,httproute -n default | grep aurral
kubectl -n default get externalsecret slskd   # SecretSynced True after the api_key field lands
kubectl -n default logs deploy/slskd --tail=20
kubectl -n default exec deploy/slskd -c app -- ls -la /downloads/slskd
```

Storage checks passing in Aurral's UI are the real proof that the mounts,
owner 1000, and the path slskd reports all line up.
