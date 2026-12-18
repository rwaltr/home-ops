# AudioMuse-AI

AudioMuse-AI analyzes the sound of the music library, then builds similar-song, radio and discovery features. It connects to Navidrome through OpenSubsonic. Its Navidrome plugin exposes Instant Mix and sonic similarity in Navidrome clients.

## Deployment

`infra/k8s/kyz/apps/default/audiomuse/` deploys the official Helm chart with the pinned CPU image `v3.7.5`, one Flask frontend, one RQ worker and Redis. PostgreSQL runs as a per-app CloudNativePG cluster. The setup wizard and server credentials live in its database, backed up through CNPG Barman Cloud to RustFS.

The web UI is internal-only at `https://audiomuse.waltr.tech`. Do not add the external Gateway parent without a separate exposure decision. The Navidrome plugin and Music Assistant's AudioMuse-AI provider call the in-cluster service at `http://audiomuse-flask-service.default.svc.cluster.local:8000`. The NetworkPolicy allows both pods on port 8000.

The upstream image runs as root. The HelmRelease drops Linux capabilities and disables privilege escalation. Its root filesystem stays writable because the app and plugin installer write under `/app`.

## First setup

After the HelmRelease is ready:

1. Open `https://audiomuse.waltr.tech` from the LAN.
2. Complete the setup wizard. Set the Navidrome URL to `http://navidrome.default.svc.cluster.local:4533`.
3. Enter your Navidrome username and password or API key in the wizard. These credentials stay in AudioMuse's database and never enter Git.
4. Configure AudioMuse's own login and API token in the wizard. Keep the token for the Navidrome plugin step below.
5. The AI provider is set to `OPENAI` with the model `auto-quick` on `http://agentgateway.default.svc.cluster.local:8082/v1/chat/completions`. The key is the placeholder `unused` because agentgateway's internal listener wants none. These four values live in the `app_config` table, not in Git. The worker's NetworkPolicy permits `agentgateway` on its in-cluster listener and public HTTPS providers.

`auto-quick` is not local. Its chain starts on `go/deepseek-v4.1-flash` (opencode.ai), then `claude-haiku-5-5` (cliproxyapi), then `deepseek-v4.1-flash` (OpenRouter). The self-hosted aliases on Dan's gateway are `nvidia-llama`, `gptoss-llama` and `intel-vl`. No LLM pod runs in this cluster.

The worker is CPU-only. Upstream documents 8Gi free memory. Mouse runs at about 74%, so the worker has a 4Gi limit as a bet that it needs less. If the worker is OOM-killed during the first analysis, raise `worker.resources.limits.memory` in the HelmRelease. The API and setup wizard do not run the analysis by themselves.

## Enable AudioMuse in Navidrome

Navidrome installs the AudioMuse-AI plugin `v12` as a checksum-verified init-container download. It supports Navidrome `0.64.0` and AudioMuse-AI `3.7.0+`; this cluster runs Navidrome `0.64.2` and AudioMuse-AI `3.7.5`.

After the wizard has created the AudioMuse API token:

1. Open Navidrome's **Settings → Plugins**.
2. Open **AudioMuse-AI** and set its API URL to `http://audiomuse-flask-service.default.svc.cluster.local:8000`.
3. Paste the API token from AudioMuse's setup wizard.
4. Save the settings. `ND_AGENTS` puts `audiomuseai` first, so it handles Instant Mix before the other agents.

The plugin lives in Navidrome's existing `navidrome-data` PVC. AudioMuse requests and plugin calls stay inside the cluster. `https://audiomuse.waltr.tech` remains LAN-only.

## Data and recovery

- PostgreSQL stores the wizard configuration, credentials, catalogue, generated tokens and queue. `components/cnpg/base` archives WAL and schedules Barman backups in the `cnpg` bucket.
- Optional AudioMuse plugin code has separate `audiomuse-flask-plugins` and `audiomuse-worker-plugins` PVCs. Those directories are not in the database backup. Reinstall optional plugins if those PVCs are lost.
- Redis is a single unauthenticated ClusterIP service. It has no persistent volume; CNPG stores the durable application task state.
- The Navidrome `.ndp` file is re-downloaded and checksum-verified on every Navidrome pod start.

The new CNPG cluster bootstraps with `initdb`. To restore it from Barman, first change `bootstrap.initdb` in `app/postgres.yaml` to:

```yaml
bootstrap:
  recovery:
    source: audiomuse-postgres
    database: audiomuse
    owner: audiomuse
```

Keep the existing `externalClusters` stanza. Suspend the `audiomuse` Kustomization, delete the failed Cluster and its PVC, resume it, then let CNPG recover from `s3://cnpg/audiomuse-postgres-pg15`. The live Flux Kustomization normally should not need suspension unless it is already reconciling during the restore.

## Verification

```sh
kubectl -n default get hr audiomuse
kubectl -n default get cluster audiomuse-postgres
kubectl -n default get pods -l app.kubernetes.io/instance=audiomuse
kubectl -n default exec deploy/audiomuse-flask -- curl -fsS http://127.0.0.1:8000/
```

Start with a small test playlist after setup. Watch the worker with `kubectl -n default top pod -l app.kubernetes.io/component=worker`.
