# ntfy

## Paused

ntfy was deployed for Kyllene's encrypted Hermes push path. On 2026-12-27,
rwaltr asked to shut it down pending further reading on the authentication and
OIDC design.

The HelmRelease sets `controllers.ntfy.replicas: 0`, and its HTTPRoute is
removed. No ntfy pod runs and the service is not reachable through either
Envoy gateway. Removing the external route also lets external-dns withdraw the
public hostname. The PVC `ntfy-data` is retained; the Flux Kustomization and
nightly kopiur backup remain enabled. Do not delete the PVC or remove the app
from the group Kustomization, because that would discard its state.

No OIDC policy was added. ntfy v2.39.0 has no native OIDC option, and applying
gateway OIDC to the existing route would also intercept the Kyllene API. Decide
how to handle the web UI, ntfy's native access control, and Kyllene topic access
before resuming service.

## Resume

After the auth and exposure design is settled, restore `replicas: 1` and add an
HTTPRoute with only the intended gateway parents in `app/helmrelease.yaml`. Run
`mise run lint`, then follow the home-ops PR and Flux verification loop. Keep the
existing `ntfy-data` PVC and kopiur backup. After Flux applies the change, verify
the pod, route, and public DNS state against the chosen exposure design.
