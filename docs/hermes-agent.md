# Hermes Agent

**Status:** GitOps manifests are prepared. The Matrix bot items in 1Password must exist before Flux can start the new configuration.

Hermes provides one agent, the Teletran sysadmin (`hermes`,
`@teletran:matrix.waltr.tech`), with an existing GitHub App broker and narrow
cluster RBAC. The former personal `hermes-personal` deployment has been removed.

## Upstream deployment guidance

The deployment follows Hermes' upstream guidance:

- [Dashboard authentication](https://hermes-agent.nousresearch.com/docs/user-guide/features/web-dashboard)
  supports self-hosted OIDC. A non-loopback dashboard fails closed without an
  auth provider.
- [Matrix](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/matrix)
  recommends sender and room allowlists for private deployments.

The deployment uses the official `nousresearch/hermes-agent:v0.23.3` image,
pinned to digest
`sha256:3e9fe4c6ef36490f43aa0d0d80f9df64e9c92a576eee3042f1a97c8813c05355`.
This matches upstream's stable v0.23.3 release from 2026-11-20.

## Matrix

Tuwunel is the primary communication channel. The Matrix adapter is native to
Hermes. The bot account and access token are created through Tuwunel's
shared-secret registration API, documented in
[`docs/comms-demos.md`](comms-demos.md#bot-accounts-one-time-per-bot). Use
localparts `teletran`. The Matrix display name can differ from the account ID.
The agent chooses its conversational name from its SOUL instructions.

Create this 1Password item in the `home-ops` vault before merging:

| Item                     | Fields                                                        | Consumer                |
| ------------------------ | ------------------------------------------------------------- | ----------------------- |
| `hermes-matrix-teletran` | `access_token`, `allowed_users`, `allowed_rooms`, `home_room` | Sysadmin ExternalSecret |

Set the sender allowlist to the full Matrix user ID of rwaltr. Set
`allowed_rooms` to an exact room ID. Use `!disabled:matrix.waltr.tech` to allow
direct messages only. Hermes' adapter exempts direct-message rooms from the room
allowlist. Replace the sentinel with explicit room IDs if the agent should answer
in a group room. Require a mention in rooms.

Use the existing private admin room as the agent room if it is a regular Matrix
room. Set its exact room ID in `allowed_rooms`, invite the bot, and set the same
room ID as Teletran's `home_room` for cron delivery. Teletran accepts only rwaltr
and requires mentions in group rooms. Do not use Tuwunel's internal server-admin
room for agent conversation.

Existing cron jobs stored on `hermes-data` may still target Discord. Change
their delivery target to Matrix after the new pod starts.

Matrix requires E2EE. Do not use the bot token in a shared shell environment.

## Dashboard OIDC

The dashboard requires Kanidm OIDC with no basic-auth fallback. Kaniop creates a
confidential OIDC client with PKCE enabled:

| Dashboard | URL                         | Kanidm client | Who can log in  |
| --------- | --------------------------- | ------------- | --------------- |
| Teletran  | <https://hermes.waltr.tech> | `hermes`      | `hermes_admins` |

The `hermes_admins` group lives in `infra/k8s/kyz/apps/identity/resources/app/`. Do not scope `idm_admins`. It holds only the operator account, so Kanidm logs `Identity does not have access to the requested scopes` and the browser never reaches `/auth/callback`.

The callback URL is `/auth/callback` on the hostname. The HTTPRoute attaches only
to `envoy-internal`, so the hostname is not published externally. Kanidm provides
the authorization and token endpoints at `https://idm.waltr.tech`.

## Models

Teletran calls agentgateway's internal listener (8082) as the `agentgateway`
provider. The managed config lists every client-visible chat alias with its
`context_length`, and the default is `deepseek-v4.1-flash`. The
embeddings-only `voyage-code-4` alias is excluded. The `claude-*` and `auto-*`
aliases consume the paid subscription; pick them deliberately.

## Deployment layout

### Sysadmin agent

`infra/k8s/kyz/apps/default/hermes/` continues to deploy Teletran. It keeps the
existing `hermes-data` PVC, GitHub App broker, repo checkout, toolchain, and
cluster access. The OpenAI-compatible API server is disabled because no
in-cluster consumer uses it.

Cluster permissions remain narrow. The `view` binding and custom roles grant
`get`, `list`, and `watch`. The only write verbs are `delete` on `pods` and
`batch/jobs` for controller-managed restart and stuck-job cleanup. Desired-state
changes still go through a branch, lint, and pull request. Flux deploys after
merge.

The sysadmin agent does not decrypt or handle SOPS or 1Password data. It never
commits secrets. It does not touch the live Flatcar host. It follows the existing
home-ops PR workflow and validates host changes in a VM.

## Secrets and prerequisites

No secret values belong in Git. Add the Matrix bot token and allowlists to the
1Password item above. Existing ExternalSecrets supply the other sysadmin
credentials:

- `OpenRouter API Key` supplies the sysadmin agent's model key.
- `home-assistant-secret` supplies the Home Assistant token.
- `teletraan-x github app` supplies the GitHub App client ID and private key.
- The `hermes` KanidmOAuth2Client creates its own OIDC credential Secret in `default`.

The generated Matrix registration shared secret lives in `matrix-secret`. It can
create administrator accounts. Use it only for the bot account registration
procedure. Never put it in a Hermes Secret or commit it.

## Verification

After Flux applies the change and the required 1Password items exist:

```bash
kubectl -n default get helmrelease,pod,pvc,externalsecret | grep hermes
kubectl -n default get httproute | grep hermes
curl -fsS https://matrix.waltr.tech/_matrix/client/versions
curl -sS -o /dev/null -w 'sysadmin dashboard %{http_code}\n' https://hermes.waltr.tech/
```

The dashboard should redirect unauthenticated requests to Kanidm. After login,
verify it accepts only the admin group. Message the Matrix bot from the
allowlisted account and confirm an unlisted sender or room gets no response.
