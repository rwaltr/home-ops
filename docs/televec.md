# Televec

Televec is the in-cluster sysadmin agent that replaces Teletran (Hermes). It takes
work from Forgejo issues, Alertmanager, Matrix, and its own Schedules. The design
lives in the `televec` repo on Forgejo (`rwaltr/televec`: `SPEC.md`, `GLOSSARY.md`,
`docs/adr/`). This repo holds only the deployment.

## What runs

- `infra/k8s/kyz/apps/default/televec/`: one pod, one container, built on app-template.
- Image `git.waltr.tech/rwaltr/televec`, pinned by digest. It comes from the
  televec CI on the repo-scoped buildah runner (`docs/forgejo.md`).
- PVC `televec-data` (`/data`), backed up by kopiur. It holds:
  - the SQLite Session with every Case
  - the Matrix crypto store, `/data/matrix`, which has no passphrase
  - runtime mise installs and repo checkouts
- ConfigMap `televec-config`, holding:
  - `schedules.json`: the five standing Schedules
  - `runbooks.json`: the pre-approved break-glass commands
  - `breakglass-kubeconfig`

Treat the PVC as a secret store. It holds the bot's Matrix device keys. Losing it
loses the Case history and the Matrix device. Element then shows a new, unverified
device.

## Models

The daemon calls agentgateway's unauthenticated in-cluster listener (8082) with
`auto-work`. When the gateway itself is down, it falls back to OpenRouter directly
(`openai/gpt-6-luna`), using the key from `OpenRouter API Key`. This failover is
host code in the daemon (televec ADR 0006). It sits in front of the gateway's own
priority chain.

## Credentials

The televec ExternalSecrets read these `home-ops` vault items:

| Item                    | Fields                                       | Use                                     |
| ----------------------- | -------------------------------------------- | --------------------------------------- |
| `televec-matrix`        | `user_id`, `access_token`, `home_room_id`    | `@televec:matrix.waltr.tech`, Home room |
| `televec-forgejo`       | `username`, `token`, `webhook_secret`        | Forgejo bot `televec`, webhook HMAC     |
| `televec-registry-pull` | `username`, `credential`, `dockerconfigjson` | image pull secret `televec-pull`        |
| `OpenRouter API Key`    | `credential`                                 | direct fallback                         |

The televec repo CI uses a separate item, `televec-registry`, a `write:package`
token held in repo secret `REGISTRY_TOKEN`. The cluster never sees it.

How each one was made, to repeat if needed:

- **Matrix**: `./scripts/provision-matrix-bot.py televec` (`docs/comms-demos.md`).
  The Home room is an encrypted private room. The bot created it and invited
  `@rwaltr`.
- **Forgejo bot**: `forgejo admin user create --username televec` with an access
  token. The token scopes are `write:repository`, `write:issue`, `read:user`,
  `read:organization` and `write:package`.
- **Registry tokens**: `forgejo admin user generate-access-token -u rwaltr`, one
  `read:package` (cluster) and one `write:package` (CI).

## Authority

Two RBAC tiers (televec SPEC §7):

- **Default**, ServiceAccount `televec`: the Hermes RBAC copied unchanged. That is
  read access, `pods/log`, CRD reads, and `delete` on pods and Jobs.
- **Break-glass**, ServiceAccount `televec-breakglass`: `patch` on Flux
  Kustomizations and HelmReleases, and on Deployments, StatefulSets and
  DaemonSets. The pod never runs as this account. Its static token reaches the
  pod only at `/breakglass`, and the `breakglass` tool uses it after the Runbook
  gate.

The Runbook gate and the tool's command allowlist are policy, not isolation
(televec ADR 0003). The ClusterRole is the real ceiling. `runbooks.json` lists
namespaces explicitly. A namespace glob that could match `kube-system` or
`flux-system` is rejected unless the entry sets `allowProtectedNamespaces`.
Anything that no Runbook covers asks the Owner on Matrix or in the TUI.

## Intake

- **Matrix**: the Home room. Only `@rwaltr` can steer a Case or approve. Answer
  with a reply of `yes`/`no`, or react with ✅/❌.
- **Alertmanager**: a webhook receiver at `televec:8080/webhook/alertmanager`.
  It is the first route and sets `continue: true`, so Pushover paging is
  unchanged. There is no request auth. The `televec` NetworkPolicy admits only
  Alertmanager and Forgejo on 8080.
- **Forgejo**: a signed webhook at `televec:8080/webhook/forgejo`, plus the
  15-minute `forgejo-reconcile` Schedule. Its host is in Forgejo's
  `webhook.ALLOWED_HOST_LIST`.
- **kritika**: reviews Televec's PRs but does not approve them. `televec` is not
  in kritika's `bots` or its `trusted-authors` expression, so every Televec PR
  needs `@rwaltr`'s approval, and the PR loop merges after it. This is a
  deliberate hold on televec ADR 0007 (autonomous merge). kritika's PR #1204
  review flagged it: an approval rule keyed on the author has no path guard.
  `approve.when` cannot read changed paths, and Forgejo protected-file patterns
  would also block Renovate. Revisit with a guard that holds outside the agent
  before adding `televec` to `bots`.

### One-time Forgejo setup (after the pod is up)

1. Add `televec` as a write collaborator on `rwaltr/home-ops`.
2. Add a Gitea-type webhook on `rwaltr/home-ops`:
   - URL `http://televec.default.svc.cluster.local:8080/webhook/forgejo`
   - secret: field `webhook_secret` of `televec-forgejo`
   - events: issues, issue comments, pull requests, pull request reviews and
     comments, and statuses

## TUI and rescue

```bash
kubectl -n default exec -it deploy/televec -- televec tui
kubectl -n default exec deploy/televec -- televec status
kubectl -n default exec deploy/televec -- televec rescue on   # quiet Session, TUI only
kubectl -n default exec deploy/televec -- televec rescue off
```

Rescue mode turns off Intake, Schedules, Matrix, the PR loop and break-glass. The
liveness probe runs `televec status`, so a wedged daemon gets restarted.

## Cutover from Hermes

Televec and Hermes run side by side until validation passes (televec SPEC §13).
Then:

1. Scale `hermes` to 0. Keep `hermes-data` for 30 days.
2. Mark `docs/hermes-agent.md` as superseded.

## Known limits

- When Forgejo is down, the cluster cannot pull a new Televec image (televec ADR
  0004). A restart on the same node reuses the cached image.
- The `auto-work` chain's first target is the OpenCode Go plan. When the plan is
  exhausted, the gateway moves to OpenRouter.
