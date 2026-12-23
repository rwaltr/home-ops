# Hermes Agent

Hermes is a general-purpose agent with a web dashboard and a Matrix channel. It
runs the stock `nousresearch/hermes-agent` image with no custom persona.
Sysadmin work belongs to [Televec](televec.md).

Hermes has no repo checkout, no GitHub App, and no cluster access. The pod
mounts no ServiceAccount token, and the app ships no RBAC.

## Retired: Teletran (2026-12-23)

Hermes used to run Teletran, the in-cluster sysadmin agent. Televec replaced it.
The retirement removed:

- the SOUL persona, the home-ops skill, and the toolchain init container
- the `teletraan-x` GitHub App broker (`gitcreds` sidecar, `hermes-gitcreds`
  ExternalSecret) and the repo checkout
- the in-cluster kubeconfig and every `hermes-*` ClusterRole and binding

Renovate still uses the `teletraan-x` GitHub App (`docs/renovate.md`). The PVC
`hermes-data` is kept. Its Teletran state is cleared in place after this change
deploys (scale to 0, empty `/opt/data`, scale up). Earlier kopiur snapshots of
the PVC still hold it.

## Image

The deployment uses `nousresearch/hermes-agent:v0.23.3`, pinned to digest
`sha256:3e9fe4c6ef36490f43aa0d0d80f9df64e9c92a576eee3042f1a97c8813c05355`.

## Models

Hermes calls agentgateway's internal listener (8082) as the `agentgateway`
provider. The default model is `deepseek-v4.1-flash`. The managed config lists
every client-visible chat alias with its `context_length`. The embeddings-only
`voyage-code-4` alias is excluded. The `claude-*` and `auto-*` aliases consume
the paid subscription, so pick them deliberately.

## Configuration layout

The `hermes-config` ConfigMap mounts read-only at `/etc/hermes-policy`.
`HERMES_MANAGED_DIR` points there. Hermes deep-merges that file over the
writable `/opt/data/config.yaml` on every load. The keys it pins win, and
everything else stays agent-controlled.

The managed layer pins only the model routing and the search backend. Toolsets,
memory, skills and cron use Hermes defaults.

## Dashboard OIDC

The dashboard requires Kanidm OIDC with no basic-auth fallback. Kaniop creates a
confidential OIDC client with PKCE enabled:

| Dashboard | URL                         | Kanidm client | Who can log in  |
| --------- | --------------------------- | ------------- | --------------- |
| Hermes    | <https://hermes.waltr.tech> | `hermes`      | `hermes_admins` |

The `hermes_admins` group lives in `infra/k8s/kyz/apps/identity/resources/app/`.
Do not scope `idm_admins`. It holds only the operator account, so Kanidm logs
`Identity does not have access to the requested scopes` and the browser never
reaches `/auth/callback`.

The callback URL is `/auth/callback` on the hostname. The HTTPRoute attaches only
to `envoy-internal`, so the hostname is not published externally.

## Matrix

The bot is `@hermes:matrix.waltr.tech`. The pod mounts `hermes-matrix-secret` as
optional, so Hermes starts without Matrix until the 1Password item exists.

Set up the bot once:

1. Run `./scripts/provision-matrix-bot.py hermes` (see
   [`docs/comms-demos.md`](comms-demos.md#bot-accounts-one-time-per-bot)).
2. Create the 1Password item `hermes-matrix` in the `home-ops` vault.
3. Add the fields from the table below.
4. Run `mise run secrets:verify`.
5. Restart the pod: `kubectl -n default rollout restart deploy/hermes`.

| Item            | Fields                                                        | Consumer                        |
| --------------- | ------------------------------------------------------------- | ------------------------------- |
| `hermes-matrix` | `access_token`, `allowed_users`, `allowed_rooms`, `home_room` | `hermes-matrix`, ExternalSecret |

Set `allowed_users` to the full Matrix user ID of rwaltr. Set `allowed_rooms` to
an exact room ID. Use `!disabled:matrix.waltr.tech` to allow direct messages
only. Hermes exempts direct-message rooms from the room allowlist. Hermes
requires a mention in group rooms. Matrix requires E2EE.

The registration shared secret in `matrix-secret` can create administrator
accounts. Use it only for bot registration. Never put it in a Hermes Secret.

## Secrets

No secret values belong in Git.

- `hermes-secret`: `OPENROUTER_API_KEY` (1P `OpenRouter API Key`) and
  `HASS_TOKEN` (1P `home-assistant-secret`). agentgateway also reads
  `OPENROUTER_API_KEY` from this Secret.
- `hermes-matrix-secret`: the Matrix bot token and allowlists (optional).
- `hermes-kanidm-oauth2-credentials`: created by the `hermes` KanidmOAuth2Client.

## Verification

```bash
kubectl -n default get helmrelease,pod,pvc,externalsecret | grep hermes
kubectl -n default exec deploy/hermes -c app -- hermes status
kubectl -n default exec deploy/hermes -c app -- hermes -z "Reply with the single word: OK"
curl -sS -o /dev/null -w 'dashboard %{http_code}\n' https://hermes.waltr.tech/
```

The dashboard should redirect unauthenticated requests to Kanidm. After the
Matrix item exists, message the bot from the allowlisted account. Confirm an
unlisted sender or room gets no response.
