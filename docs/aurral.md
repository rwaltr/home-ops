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

| Container path | Host path                            | Mode | Why                                                              |
| -------------- | ------------------------------------ | ---- | ---------------------------------------------------------------- |
| `/config`      | PVC `aurral` (2Gi, openebs-hostpath) | rw   | SQLite DB, users, jobs, yt-dlp updates                           |
| `/music`       | `/var/tank/nas/library/music`        | ro   | Existing collection; add as a read-only folder in Aurral         |
| `/aurral`      | `/var/tank/nas/library/aurral`       | rw   | Aurral's managed Library folder; Navidrome mounts this same path |
| `/downloads`   | `/var/tank/nas/downloads`            | rw   | Reads slskd's completed files at `/downloads/slskd/complete`     |
| `/tmp`         | emptyDir                             | rw   | `HOME=/tmp`; scratch space                                       |

**The existing collection and the Library folder must be separate.** Aurral
rejects a read-only folder that contains, or sits inside, its Library folder
(`assertNoFolderOverlap` in `backend/services/libraryFiles/readOnlyFolders.ts`).
The error is `The Library folder is inside this folder. Choose a folder that
does not contain it.` Keeping `/music` read-only and `/aurral` as the Library
folder avoids the overlap and keeps the hand-curated collection off Aurral's
rename, upgrade, and delete paths.

The `tank/nas/library/aurral` dataset is a host operation, like the other
library datasets:

```bash
zfs create tank/nas/library/aurral
chown 1000:100 /var/tank/nas/library/aurral
```

Navidrome mounts `/var/tank/nas/library/aurral` at `/aurral` too (read-only).
Its Settings → Music folders needs `/aurral` added once. Read-only track paths
(`/music/...`) match in both containers, and tracks in Aurral's Library folder
use relative M3U paths, so `_playlists` import into Navidrome without path
rewrites.

## Downloads do not collide with usenet

- **Usenet (SABnzbd)**: active staging is `/media/downloads/incomplete` and
  `/media/downloads/complete` on the media dataset
  (`/var/tank/nas/library/media/downloads`).
- **slskd**: writes only `/downloads/slskd/complete` and
  `/downloads/slskd/incomplete`, under the legacy downloads dataset. It no
  longer uses `/downloads/incomplete`, the old `complete` tree, or the music
  library as a download target.
- **Aurral**: moves accepted files out of `/downloads/slskd/complete` into
  `/aurral`, then removes what it did not import.
- The old `/app/slskd.yml` was removed by an initContainer. slskd merges YAML
  above env vars, so the Git-managed env config is authoritative now.

## First setup

1. Open `https://aurral.waltr.tech` and create the admin account.
2. Onboarding, **Music you already have**: enter `/music` and choose
   **Read in place**. If onboarding is already done, add `/music` under
   **Settings → Library → Read-only folders**.
3. Confirm the Library folder is `/aurral`, then run
   **Settings → Status → Storage → Run checks**.
4. In Navidrome, open **Settings → Music folders** and add `/aurral` as a
   second folder, then let it scan.
5. **Settings → Listening**: connect ListenBrainz (username and user token).
   Navidrome must be scrobbling to ListenBrainz first; see
   `docs/navidrome.md` and Navidrome's Personal Settings.
6. **Settings → Downloads → slskd**: Server URL
   `http://slskd.default.svc.cluster.local:5030`, API key from 1Password item
   `Soulseek` field `api_key`, then **Test connection**.
7. **Settings → Downloads → Quality** picks lossless first. yt-dlp is built in
   and needs no service. Expect YouTube bot checks from the cluster IP; a
   cookies file can be set there if it is needed as a fallback.
8. Run a flow such as **Release Radar** from Discover → Discovery Modes. Approve
   or auto-approve from Wanted. Downloads arrive through slskd, get imported to
   `/aurral`, and drop into Navidrome.

## Backup

The kopiur component snapshots the `aurral` PVC nightly at `H 11`. The library
itself stays on the tank and is not covered by kopiur.

## Verification

```bash
kubectl -n default get hr,pvc,httproute -n default | grep aurral
kubectl -n default get externalsecret slskd   # SecretSynced True after the api_key field lands
kubectl -n default exec deploy/aurral -c app -- ls -ld /music /aurral /downloads/slskd/complete
kubectl -n default exec deploy/navidrome -c app -- ls -ld /music /aurral
kubectl -n default logs deploy/slskd --tail=20
```

Storage checks passing in Aurral's UI are the real proof that the mounts,
owner 1000, and the path slskd reports all line up.
