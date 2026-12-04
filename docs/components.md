# Reusable Flux components

Components live under `infra/k8s/kyz/components/` and are included by a Flux
`Kustomization`'s `spec.components`. Paths in `ks.yaml` are repo-root-relative
from the repository source. `postBuild.substitute` is one shared variable map
for the Kustomization's resources and components: there is no separate map per
component. A missing variable renders as an empty string, so supply required
variables or use a component's documented default. Quote string values in
`postBuild.substitute` (especially values containing `:`, `*`, or spaces).

The snippets below show the component entry and the corresponding substitutions
inside a Flux Kustomization's `spec`.

## `httproute`

Adds an HTTPRoute through the Envoy Gateway in `network`. It deliberately does
not add dashboard-specific annotations.

| Variable        | Requirement/default | Meaning                                                  |
| --------------- | ------------------- | -------------------------------------------------------- |
| `APP`           | required            | Route and backend Service name; also the hostname prefix |
| `ROUTE_PORT`    | required            | Backend Service port                                     |
| `ROUTE_GATEWAY` | `envoy-internal`    | Gateway name in namespace `network`                      |
| `ROUTE_DOMAIN`  | `waltr.tech`        | Hostname suffix                                          |

```yaml
spec:
  components:
    - ../../../../components/httproute
  postBuild:
    substitute:
      APP: sonarr
      ROUTE_PORT: "8989"
      ROUTE_GATEWAY: "envoy-internal"
      ROUTE_DOMAIN: "waltr.tech"
```

## `externalsecret`

Adds an ExternalSecret from the shared `onepassword-connect` ClusterSecretStore.
The 1Password item name is `APP`; each item field label must equal the environment
variable name the app consumes. This is a generic extract and has no target
`template` block. The resulting Secret is `${APP}-secret`.

| Variable      | Requirement/default   | Meaning                                                            |
| ------------- | --------------------- | ------------------------------------------------------------------ |
| `APP`         | required              | ExternalSecret name, 1Password item name, and target Secret prefix |
| `ESO_STORE`   | `onepassword-connect` | ClusterSecretStore name                                            |
| `ESO_REFRESH` | `1h`                  | ExternalSecret refresh interval                                    |

```yaml
spec:
  components:
    - ../../../../components/externalsecret
  postBuild:
    substitute:
      APP: sonarr
      ESO_STORE: "onepassword-connect"
      ESO_REFRESH: "1h"
```

## `monitor`

Adds a PodMonitor selecting pods with `app.kubernetes.io/name: ${APP}`.

| Variable       | Requirement/default | Meaning                                      |
| -------------- | ------------------- | -------------------------------------------- |
| `APP`          | required            | PodMonitor name and pod label selector value |
| `MONITOR_PORT` | `http`              | Named metrics port on the selected pods      |

```yaml
spec:
  components:
    - ../../../../components/monitor
  postBuild:
    substitute:
      APP: sonarr
      MONITOR_PORT: "http"
```

## `kopiur/restore`

Adds a deploy-or-restore `Restore` using the `${APP}` SnapshotPolicy made by
`kopiur/backup`. It uses the policy's latest snapshot and `target.populator`, so
a PVC must claim the Restore through kopiur's populator mechanism. With
`onMissingSnapshot: Continue`, the restore proceeds without a snapshot when none
exists. The mover identity uses `KOPIUR_RUNAS`, the same variable as
`kopiur/backup`, so the two cannot disagree when an app sets it once.

| Variable       | Requirement/default | Meaning                                           |
| -------------- | ------------------- | ------------------------------------------------- |
| `APP`          | required            | Restore and SnapshotPolicy name                   |
| `KOPIUR_RUNAS` | `1000`              | Mover user, group and pod `fsGroup` (as `backup`) |

```yaml
spec:
  components:
    - ../../../../components/kopiur/backup
    - ../../../../components/kopiur/restore
  postBuild:
    substitute:
      APP: sonarr
      PVC: sonarr
      KOPIUR_CRON: "H 7 * * *"
      KOPIUR_RUNAS: "1000"
```

The `Restore` resource schema was checked against kopiur's published
`restore_v1alpha1` schema. The backup component uses the `cluster-kopia`
ClusterRepository and `copyMethod: Direct` for openebs-hostpath; the Restore
resolves that policy rather than naming a separate repository.

## `alerts`

Adds a Provider and an error-severity Alert forwarding Flux events to
Alertmanager. Alert event sources are namespace-scoped. The existing namespace
aggregation kustomizations include this component in `cert-manager`,
`external-secrets`, `flux-system`, and `kube-system`; the `flux-system` Alert
therefore retains the same sources as the former `notifications.yaml`, and the
other three alerts add coverage in their own namespaces. There are no variables.

```yaml
# In the namespace's kustomization.yaml (the aggregation root):
components:
  - ../../components/alerts
```

For a component included directly by a Flux `ks.yaml`, the usual form is:

```yaml
spec:
  components:
    - ../../../../components/alerts
```
