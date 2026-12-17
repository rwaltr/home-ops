# Music Assistant (player bridges + library hub)

> **Parked 2026-12-17.** The pod is scaled to `replicas: 0` in the HelmRelease.
> The PVC, providers, publish IP and kopiur snapshots stay. Flip it back to 1
> (or delete the line) to wake it up. Do not comment the app out of
> `apps/default/kustomization.yaml` — prune deletes the config PVC.

Music Assistant server is the backend for HA's `music_assistant` integration.
It indexes the tank music library and bridges it to speakers: Chromecast, Sonos,
AirPlay and DLNA players are discovered on the media VLAN.

```
HA integration ──→ http://music-assistant.default.svc.cluster.local:8095
Browser (LAN)  ──→ https://music-assistant.waltr.tech → envoy-internal → music-assistant:8095
Players (mDNS/SSDP) ──→ macvlan `clients` 10.20.0.13 (multus, no Service)
/var/tank/nas/library/music ──(hostPath)──→ /media/music
music-assistant PVC (5Gi, openebs-hostpath) ──→ /data
```

## Manifests

`infra/k8s/kyz/apps/default/music-assistant/` — `ks.yaml` plus `app/`
(HelmRelease, OCIRepository). Registered in `apps/default/kustomization.yaml`.

| Piece    | Value                                                                 |
| -------- | --------------------------------------------------------------------- |
| Image    | `ghcr.io/music-assistant/server:stable` (digest pinned, 2.11.0)       |
| Chart    | shared `app-template` `5.2.1` (MA ships no Helm chart)                |
| Port     | 8095 (readiness and liveness probe `/`)                               |
| Network  | multus macvlan `clients`, `10.20.0.13/24`, MAC `a6:30:00:10:20:0d`    |
| Config   | PVC `music-assistant` (5Gi) → `/data` (entrypoint `--data-dir /data`) |
| Music    | `hostPath` `/var/tank/nas/library/music` → `/media/music`             |
| Cache    | emptyDir → `/data/.cache` (kept out of kopia)                         |
| Backup   | kopiur component, `H 2 * * *`                                         |
| Exposure | `envoy-internal` only — not published                                 |

## Why the macvlan attachment

Player providers (Chromecast, Sonos, AirPlay, DLNA) rely on mDNS/SSDP, which is
L2-only. A routed ClusterIP or VIP hop would hide every speaker. This is the
same app class as `home-assistant`. The IP sits below the router DHCP pool
(`.100+`) and the MAC follows the `a6:30:00:10:<vlan>:<n>` scheme
(home-assistant `.0a`, matter-server `.0b`, esphome `.0c`, music-assistant `.0d`).

Providers that open their own listener ports (Snapcast 1704/1705, AirPlay) bind
on the macvlan address directly, so no Service entry is needed for them.

## Published IP address (app config, not in git)

MA's stream server tells each player which address to fetch audio from, on
port 8097. Left on `auto` it picks the Cilium pod IP (for example
`10.244.0.204`). The router has no route for `10.244.0.0/16`, so the packet goes
out the WAN default route and dies. Players log `media playback error` and the
TV sits on a loading spinner.

Set **Settings → System → Network → Published IP address** to `10.20.0.13`, the
macvlan address. Players on the clients VLAN reach that one directly. The value
lives in `/data/settings.json` on the PVC, so it is not in git and must be set
again after a PVC rebuild.

Check it in the pod log after a restart:

```bash
kubectl logs -n default deploy/music-assistant | grep 'Started streamserver'
# correct: Started streamserver on 10.20.0.13:8097
```

## Exposure

Internal only. A route attached to `envoy-internal` alone is reachable through
k8s-gateway DNS on the LAN. MA serves its own UI without authentication, so
adding `envoy-external` would put the setup page on the open internet. Do not
add the second parent without an auth proxy in front.

## First run (fresh PVC)

The config PVC is Helm-owned, so pruning the Kustomization deletes it. A disable
and re-enable therefore starts empty. It has been in that state since the
2026-12-17 redeploy.

1. Open `http://music-assistant.waltr.tech` from a LAN client.
2. Set **Settings → System → Network → Published IP address** to `10.20.0.13`.
   Without it players get an unroutable pod IP. See the section above.
3. Add the **Filesystem** provider and point it at `/media/music`.
4. Add the streaming providers and re-authorize them. Their tokens lived on the
   pruned PVC.
5. Add the player providers if mDNS discovery does not pick the speakers up.
6. In Home Assistant, add the `Music Assistant` integration with server URL
   `http://music-assistant.default.svc.cluster.local:8095`. This is runtime
   state in HA's `.storage`, not in git.

## AudioMuse-AI provider

2.11.0 ships an **AudioMuse-AI** provider, so MA can consume our analysis
without a separate bridge. The AudioMuse NetworkPolicy allows the
music-assistant pod on port 8000 for this.

**The provider matches ids through another MA music provider.** AudioMuse-AI
stores the item ids of the media server it analyzed, which for us is Navidrome.
MA's Filesystem provider (`/media/music`) uses its own ids, so picking it
resolves nothing. Add an OpenSubsonic provider for Navidrome first, then map
AudioMuse against that one.

1. Settings → Providers → Add provider → **OpenSubsonic Media Server Library**.
   URL `http://navidrome.default.svc.cluster.local:4533`, with the Navidrome
   username and API key.
2. Settings → Providers → Add provider → **AudioMuse-AI**.
   - Server URL: `http://audiomuse-flask-service.default.svc.cluster.local:8000`.
   - API token: the one AudioMuse's setup wizard generated. Read it from the
     AudioMuse UI. It is optional in the form but AudioMuse has auth on here.
   - Media provider: the OpenSubsonic instance from step 1, not Filesystem.
3. Turn on free-text search and the 'Inspired by recently played' row as wanted.

OpenSubsonic and Filesystem serve the same files, so MA now has two providers
for one library. Whether MA folds them into one library item is not verified
yet. Check the artist list for duplicates after the scan.

This replaces nothing: the Navidrome plugin stays as-is. See
`docs/audiomuse.md`.

## Rough edges (first day, 2026-12-17)

- **Chromecast playback is clunky.** The Living Room TV is a Google TV Streamer
  and MA drives it out of the Cast receiver, with the native protocol selected
  as the active output. It plays (once the publish IP is fixed), but the control
  feels slow and **MA cannot set the TV volume directly**. That is a Cast-side
  limit, not a network fault: discovery, cast and the audio fetch all work.
- **Sendspin speakers would be the better endpoint.** A native Sendspin speaker
  exposes volume, mute and group sync at the protocol level, so the volume
  slider and the sync group would behave. Every player found on the first boot
  (both TVs, Master Bedroom, Public space) is a Cast or AirPlay bridge, and all
  of them land on the same native-protocol path. Treat a Sendspin speaker as
  the next hardware step rather than adding more Cast endpoints.

## History

- Deployed, then disabled 2026-10-11 in `apps/default/kustomization.yaml`
  because it was never adopted. The app directory stayed in-tree, so the revert
  was one comment.
- Re-enabled 2026-12-17 with the image bumped to 2.11.0. See `REFACTOR_PLANS.md`
  for both entries.
- Parked 2026-12-17 (later) with `replicas: 0` until there are Sendspin speakers
  to play to. Pod off, config kept.
- Nightly snapshots go to the kopia repo on RustFS. A restore of the
  `music-assistant` PVC brings the providers and tokens back if a snapshot
  exists.

## Checks after a redeploy

```bash
kubectl get hr,ocirepository,pvc,httproute -n default | grep music-assistant
kubectl get kustomization -n flux-system music-assistant
kubectl get pod -n default -l app.kubernetes.io/name=music-assistant -o \
  jsonpath='{.items[0].metadata.annotations.k8s\.v1\.cni\.cncf\.io/network-status}'
```

The gatus endpoint and the Homepage entry are discovered from the HTTPRoute, so
they appear on their own.
