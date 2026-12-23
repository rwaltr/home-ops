# Televec

Televec is the in-cluster sysadmin agent that replaced Teletran (formerly on Hermes). It takes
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
  - `schedules.json`: the standing Schedules, including the daily `case-review` at
    07:30 and a 7-day idle close for `case-sweep`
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

- **Default**, ServiceAccount `televec`: the former Teletran (Hermes) RBAC copied unchanged. That is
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
- **kritika**: approves Televec's home-ops PRs when its review leaves nothing
  open at P0/P1. `televec` is in kritika's `bots` and its `trusted-authors`
  expression. Televec's `pr_await_review` then merges once
  `Lint / mise run lint (pull_request)` passes. No human step remains. This
  lifts the hold on televec ADR 0007 (2026-12-06).
  - **Path guard**: `approve.when` cannot read changed paths. So the guard is
    in Televec's tool: it never merges a PR touching
    `infra/k8s/kyz/apps/default/televec/` or `infra/k8s/kyz/apps/kritika/`.
    `@rwaltr` merges those.
  - **Accepted gap**: a shell with the bot token can merge around the tool.
    Forgejo `protected_file_patterns` would close it. It would also block
    Renovate's kritika bumps and Televec's own digest bumps for every account.
    The Owner accepted this gap, as kritika's PR #1204 review flagged it.
  - **televec repo**: PRs to `rwaltr/televec` stay Owner-only. kritika is not
    installed there.

### Forgejo setup (done 2026-12-06)

- `televec` is a write collaborator on `rwaltr/home-ops` and `rwaltr/televec`.
  Branch protection on both `master` branches binds it: only `rwaltr` pushes,
  1 approval, and the repo's required check (`Lint / mise run lint
(pull_request)` or `CI / test, lint, typecheck (pull_request)`).
- Each repo has a Forgejo-type webhook (Televec reads `X-Forgejo-*` headers):
  - URL `http://televec.default.svc.cluster.local:8080/webhook/forgejo`
  - secret: field `webhook_secret` of `televec-forgejo`
  - events: issues, issue assign, issue comments, pull requests, PR comments,
    review approved/rejected/comment, PR sync, and statuses
- Forgejo's hook `last_status` stays null even after a delivery succeeds. Check
  delivery in the Televec log (`Forgejo pull_request delivery was accepted`).

## TUI and rescue

```bash
kubectl -n default exec -it deploy/televec -- televec tui
kubectl -n default exec deploy/televec -- televec status
kubectl -n default exec deploy/televec -- televec rescue on   # quiet Session, TUI only
kubectl -n default exec deploy/televec -- televec rescue off
```

Rescue mode turns off Intake, Schedules, Matrix, the PR loop and break-glass. The
liveness probe hits `/healthz` and startup hits `/readyz` on the status port, so a
wedged daemon gets restarted. `televec status` and `televec tui` go over the TUI
socket instead; its snapshot frame is capped at 64 KiB.

## Outcomes and self-improvement

Every Case closes with a verdict (televec ADR 0009, ADR 0012): succeeded, partial, failed or no_action. "Needs the Owner" is failed, with the step named.

- **Closing:** `case_close` records a verdict. The host closes the Case after the answer. A Matrix or web Case stays open until you have been quiet for 2h, so a reply just continues it. A 👍/👎 closes it at once. The host refuses a close while a follow-up or PR wait is pending, and a success whose summary hedges.
- **Never silence:** an empty or `NO_REPLY` answer to your message goes back to the run once. If it is still empty, you get a notice. A run that fails (a model error, a refused key) posts a notice on the next 15-minute tick and pages through `TelevecRunsFailing` / `TelevecModelAuthFailing`.
- **Alert Cases:** a re-fire of the same alert (alertname, namespace, workload) joins its open Case. A finding posts to the Home room as an `m.notice`, which Element does not notify for by default. Nothing new: no post.
- **Grading:** Televec reports its own verdict with `case_close`. Host evidence lowers a hopeful verdict to failed: a failed PR loop, or the same alert firing again within 24h. React 👍 or 👎 on a Case's final Matrix answer to override both. Televec confirms with 📝.
- **Follow-ups:** `followup_schedule` reopens a Case later with a note, for checks that need time.
- **Daily review (07:30):** reads unreviewed failed, partial and vetoed verdicts. It fixes causes with `memory_update`, or with one PR to `rwaltr/televec` that touches only `skills/**`. Such a PR merges on kritika's approval, because kritika is an admin collaborator on that repo. Merged skills go live from `/data/skills` without a new image. The review posts its report to the Home room.
- **Answers reach their source:** a Forgejo issue Case posts its final answer as an issue comment, unless it already commented there.
- **Idle pokes:** every 15 minutes, an open Case idle for 1h that waits on nothing gets a check-in: continue, schedule a follow-up, or close. When your last message has no answer, the check-in comes after 10 min. After 2 unanswered check-ins, the host closes it as partial.
- **Idle Cases:** `case-sweep` closes Cases idle for 7 days. One without a verdict closes as partial.
- **Grade from the status page:** open a Case at `televec.waltr.tech/case/<id>` and press 👍 Succeeded, 〰️ Partial or 👎 Failed. This works for Cases whose answer never reached Matrix. Grading an open Case closes it.
- **Follow-up from the status page:** on a Case view, write the reason and pick when: now, 1h, 4h, 24h or 3 days. Televec gets your reason verbatim. "Now" reopens the Case, or steers it if it is running. The answer goes to the Case's Matrix thread or issue, else the Home room. Each pending follow-up has a Cancel button.
- **Status page:** Cases with a pending follow-up are listed under "Follow-ups" with when each is due.

## Status page

`https://televec.waltr.tech` (LAN and tailnet) shows what Televec is doing:

- **Web chat (when Matrix is down):** "＋ New" opens a Case from a message, like a Home room mention. Each Case has a reply box, like a thread reply. A working Case gets the status desk's answer at once. Answers appear on the Case page in the Chat view and are not posted to Matrix. Off in rescue mode.
- **Cases:** open Cases with live state (working, waiting, sleeping, idle), what each waits on, and the last line. The list refreshes every 15 seconds. Each Case view has grade buttons (succeeded, partial, failed).
- **A Case:** its transcript with reasoning, each tool call and its arguments, tool output, and check-ins.
- **Approvals and schedules:** recent break-glass approvals, and the next run of each Schedule.
- **Memory and skills:** `MEMORY.md`, `USER.md`, the memory change log, and the skill list.

The page serves no scripts. Its writes are plain form POSTs that accept same-origin requests only: the grade buttons, the follow-up form, the reply box on a Case, and New Case. It has no login of its own, so access control sits in front of it:

- `securitypolicy.yaml`: Envoy Gateway signs you in through Kanidm (OIDC).
- `oauth2client.yaml`: kaniop's client scopes only the Kanidm group `televec_admins`, so nobody else gets a token. The group is in `identity/resources/app/group-televec-admins.yaml`.
- `network-policy.yaml`: port 8081 admits only the `envoy-internal` pods, so nothing in the cluster can reach it around the sign-in.

Sign out at `/logout`.

## Observability

- Dashboard: Grafana, folder o11y, **Televec** (uid `televec`). JSON at
  `infra/k8s/kyz/apps/o11y/dashboards/app/televec.json`.
- Metrics: `/metrics` on port 9464, scraped by the `televec` ServiceMonitor. The
  NetworkPolicy admits only Prometheus on that port. Series: `pi_ai_*` (model
  requests, latency, tokens, cost per real provider), `pi_durable_*` (phases,
  tasks, reports), and `televec_*` (cases opened/resolved, model fallback, tool
  calls, PR loop outcomes, intake deliveries, run failures, model auth failures,
  answer-gate retries, refused closes, review findings by failure class).
- Alerts: `prometheusrule.yaml` pages on `TelevecModelAuthFailing` (a key refused
  at least once in 6h) and `TelevecRunsFailing` (3 runs without an answer in an hour).
- Traces: OTLP/HTTP to `tempo.o11y:4318`, service `televec`. One trace per
  submission, with model calls and tool calls nested under it.
- Content-free by design: the daemon drops provider error text and any attribute
  key outside the pi schemas and `televec.*`. Labels never carry a Case id.
- Unset `OTEL_EXPORTER_OTLP_ENDPOINT` and `TELEVEC_METRICS_PORT` to turn it off.
  Rescue mode never starts it. A down Tempo only logs, at most once a minute.

## Cutover from Teletran

Done 2026-12-23. Hermes no longer runs Teletran. It stays as a general-purpose
agent with no repo, GitHub App or cluster access (`docs/hermes-agent.md`).

## Known limits

- When Forgejo is down, the cluster cannot pull a new Televec image (televec ADR
  0004). A restart on the same node reuses the cached image.
- The `auto-work` chain's first target is the OpenCode Go plan. When the plan is
  exhausted, the gateway moves to OpenRouter.
