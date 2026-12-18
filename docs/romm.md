# RomM (ROM library)

RomM scans, identifies and serves the retro game library. It runs over the
existing `tank/nas/library/games` dataset, the same host path the other media
apps read, and is internal-only.

```
browser ── HTTPS → k8s-gateway DNS → envoy-internal → romm:8080
/var/tank/nas/library/games ──(hostPath, rw)──→ /romm/library
romm-config / romm-assets / romm-resources PVCs ──→ state, saves, artwork
romm-postgres (CNPG PG18) ── Barman WAL + base backups → RustFS s3://cnpg/
```

## Manifests

`infra/k8s/kyz/apps/default/romm/` — `ks.yaml` plus `app/` (HelmRelease,
OCIRepository, ConfigMap seed, generated credentials, hand-written kopia
policy). Registered in `apps/default/kustomization.yaml`.

| Piece    | Value                                                                                       |
| -------- | ------------------------------------------------------------------------------------------- |
| Image    | `docker.io/rommapp/romm:5.5.2` (index digest pinned)                                        |
| Chart    | shared `app-template` `5.2.1` (no RomM-specific chart)                                      |
| Port     | 8080 (`/api/heartbeat` is the probe; nginx starts after migrations finish)                  |
| Database | CNPG `romm-postgres` from `components/cnpg/pg18`, driver `postgresql`                       |
| Config   | PVC `romm-config` (1Gi) → `/romm/config`, seeded once from the `romm-config-seed` ConfigMap |
| State    | PVC `romm-assets` (10Gi), `romm-resources` (20Gi), `romm-redis` (1Gi)                       |
| Library  | `hostPath` `/var/tank/nas/library/games` → `/romm/library` (read-write)                     |
| Backup   | hand-written kopiur policy for config + assets + resources, `H 23`                          |
| Exposure | `envoy-internal` only — LAN and tailnet, **not published**                                  |

## The games dataset

Measured on 2026-12-18 from a read-only busybox pod mounting the host path:

- `/games` is owned by `1000:users`; `/games/roms` is 350 GB and 15,930 files.
- Platform folders: `GB`, `GBA`, `Gamecube`, `N64`, `NDS`, `PS2`, `SNES`.
- There is no `bios/` directory yet. RomM creates the structure it needs from
  `config.yml`; the firmware tree is optional until a platform needs BIOS files.
- The mount is read-write because uid 1000 owns the dataset, so uploads, renames
  and deletes through the UI reach the files directly. Tracks/saves/states go to
  the `romm-assets` PVC, not the library.

`config.yml` declares Structure A (`roms/{platform}/{game}` and
`bios/{platform}`). The platform folder names match RomM's platform slugs or
case-insensitive aliases (`Gamecube` → `ngc`, `SNES` → `snes`, and the rest), so
no `system.platforms` mapping is committed. The first scan is the place to
confirm that mapping.

Three SNES folders are not plain files: `super mario world`,
`SNES Gems - The Ultimate ROM Collection` and `Donkey Kong Country`. Under the
default template each folder is one multi-file game. If they are collections of
separate ROMs, add a `snes` override to `filesystem.structure` in
`config.yml`:

```yaml
filesystem:
  structure:
    default: "roms/{platform}/{game}"
    firmware: "bios/{platform}"
    snes:
      - "roms/{platform}/{game}"
      - "roms/{platform}/{category}/{game}"
```

`NDS/.zips` is dot-prefixed and ignored. A stray 630-byte `GBA/.zip` and a
zero-byte hidden Gamecube temp file are present; they may appear as scan noise.

## Database and credentials

- The CNPG cluster is `romm-postgres` (template in `components/cnpg/pg18`):
  database and owner `romm`, the standard `${APP}-postgres-app` Secret, and
  Barman archiving to `s3://cnpg/romm-postgres-pg18`.
- The template bootstraps by recovering from that prefix. Seed it once before
  the first merge, from this working tree:

  ```sh
  mise run cnpg:seed default romm --yes
  ```

  After the merge, recover a lost cluster by deleting the `Cluster` and its PVC
  and letting Flux recreate it. See [postgres.md](postgres.md).

- `ROMM_AUTH_SECRET_KEY` is generated in the cluster by a `Password` generator
  (`romm-auth`) with `refreshInterval: "0"`; no 1Password item or Terraform apply
  is needed. Deleting that Secret re-mints the key and signs out sessions/API
  tokens, but does not touch the admin account or database.
- Hasheous is enabled (`HASHEOUS_API_ENABLED=true`) because it needs no API key.
  Add ScreenScraper, SteamGridDB, RetroAchievements or IGDB credentials later
  through a 1Password item and ExternalSecret; do not commit them.

## Config seeding

RomM 5.3+ refuses to start without `filesystem.structure` declared in
`config.yml`. The initContainer copies `config.yml` from the
`romm-config-seed` ConfigMap onto the `romm-config` PVC only when the file is
missing. The PVC is writable afterwards because RomM's UI can update
`config.yml` itself. Editing the ConfigMap in git does not overwrite an existing
`config.yml`; change it in the UI or remove the file on the PVC to re-seed.

## First run

The first boot runs Alembic migrations in one transaction. Upstream warns that
this takes 15-20 minutes on a large library. The startup probe allows ~30
minutes (`180 × 10s`) and `HelmRelease`/`Flux Kustomization` timeouts are 35
minutes, so liveness cannot kill and roll back the migration batch.

1. Open `https://romm.waltr.tech` from the LAN or tailnet.
2. Complete the Setup Wizard. The first user created gets the Admin role.
3. Run a library scan from the UI; the default mount is `/romm/library`.
4. Confirm the platforms are detected as expected (`gb`, `gba`, `ngc`, `n64`,
   `nds`, `ps2`, `snes`).

No secret is committed for the admin account.

## Backup and recovery

- CNPG Barman covers the database (WAL continuously plus the daily
  `ScheduledBackup` from `components/cnpg/base`).
- The hand-written `SnapshotPolicy` covers `romm-config`, `romm-assets` and
  `romm-resources` nightly at `H 23`, with kopiur quick and deep verification.
  It is hand-written because the shared `components/kopiur/backup` component
  templates one PVC; `romm-redis` is disposable cache/task state and is left
  out.
- The library is the tank hostPath and stays outside kopiur. A host-side
  snapshot of `tank/nas/library` is the protection for the ROM files.

## Verification

```bash
kubectl -n default get hr,pvc,svc,httproute,cluster,snapshotpolicy | grep romm
kubectl -n default get cluster romm-postgres
kubectl -n default logs deploy/romm -c app --tail=100
kubectl -n default port-forward svc/romm 8080:8080 &
curl -sS http://127.0.0.1:8080/api/heartbeat | head -c 300
```

A zero-item scan usually means the mount depth or platform folder names do not
match `config.yml`; the app logs the platform folders it enumerated.

Local smoke test (2026-12-18): `rommapp/romm:5.5.2` ran under a read-only root
filesystem against PostgreSQL 18, using `/run`, `/tmp` and `/etc/nginx/conf.d` as
tmpfs mounts. The seed command copied `config.yml` onto an empty config dir and
the second run left it alone. Migrations completed, `/api/heartbeat` returned 200
with Hasheous enabled, and the setup wizard flag was true. The cluster run was
not yet verified when this doc was written.

The first live rollout exposed one difference from that local test. s6-overlay's
preinit runs as uid 1000 and rejects a `/run` owned by root unless it is sticky
world-writable. Kubelet's emptyDir is root:1000 with setgid permissions only.
The `fix-run` initContainer runs as root with `CHOWN`/`FOWNER`, chowns `/run` to
1000:1000 and sets mode 0755 before s6 starts. Every persistence item uses
`advancedMounts` so that root container mounts only `/run`.

## Unverified at merge time

- First-start migration duration and scan time on the 15,930-file library. The
  3Gi memory limit is a starting point; raise it if a scan is OOM-killed.
- Hasheous metadata match quality on this collection.
- The SNES subfolder handling described above; verify the first scan and add the
  `snes` structure override only if those folders are collections, not single
  multi-file games.
