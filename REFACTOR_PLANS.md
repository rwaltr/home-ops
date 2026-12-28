# Refactor Plans: Flatcar + k0s + GitOps

> **Status**: Planning / Phase 0 (Flatcar validation)
> **Reference architecture**: [onedr0p/home-ops](https://github.com/onedr0p/home-ops) (reviewed 2026-08; local clone at `~/src/onedr0p/home-ops`)
> **Owner**: @rwaltr

## Goal

Migrate the homelab from uCore + Quadlets to a GitOps-managed Kubernetes stack:

````text
Flatcar (ZFS sysext) → k0sctl/k0s → Cilium (BGP) → Envoy Gateway → Flux
```text

Single node (`mouse`) serves **both** ZFS storage and primary compute. Nodes live in
the management VLAN but must directly serve a second VLAN.

## Key decisions

| Decision      | Choice                                                                            | Rationale                                                                                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host OS       | **Flatcar** (replacing uCore)                                                     | A/B updates, smaller surface, official ZFS sysext since 3913.0.0 (dm-verity signed, Secure Boot OK, version-locked to release). Caveat: tagged "experimental", not for root partition (data pools only — fine for us) |
| Cluster       | **k0s via k0sctl**                                                                | Already deployed on mouse; k0sctl is SSH-based, distro-agnostic. ⚠️ Do NOT use `--profile flatcar` (stale docs — no such worker profile exists; silently wedges the node)                                             |
| CNI           | **Cilium** (`provider: custom` in k0s config, kube-proxy replacement)             | BGP control plane replaces MetalLB/L2 announcements                                                                                                                                                                   |
| LB/VIPs       | **Cilium BGP** (`CiliumBGPClusterConfig` + `CiliumLoadBalancerIPPool`)            | Router supports BGP peering; VIPs live in dedicated service CIDR announced as /32s                                                                                                                                    |
| Ingress       | **Envoy Gateway** (Gateway API)                                                   | Two Gateways (internal/external) with pinned VIPs via `lbipam.cilium.io/ips`; apps attach via app-template `route:`                                                                                                   |
| GitOps        | **Flux** (flux-operator + flux-instance)                                          | onedr0p layout: single root ks → `kubernetes/apps`, Kustomize components for cross-cutting concerns                                                                                                                   |
| Charts        | **bjw-s app-template via OCIRepository** for all apps                             | One values schema, digest-pinned images                                                                                                                                                                               |
| Storage       | **OpenEBS localpv-provisioner hostpath** on OS NVMe (non-default class)           | ~~ZFS LocalPV~~ rejected: `poolname` must be a zpool (topology match), and tank stays outside the PVC lifecycle by design                                                                                             |
| Backups       | kopiur-style snapshots → **RustFS** (S3)                                          | Our RustFS is the S3 backend, like onedr0p's expanse                                                                                                                                                                  |
| Logs          | **VictoriaLogs single + Fluent Bit** (OCIRepository charts)                       | Slim by design: no Loki cache/compactor/index tiers and no separate index store, so it fits a node with no swap. 64Mi request / 256Mi limit; 14d + 8Gi retention caps. See `docs/logging.md`                        |
| Calendar      | **Radicale 3.8.1 + CalDAV** (shared calendar, Remind as a read-only feed)         | The only protocol iOS Calendar, Android (DAVx⁵) and HA's CalDAV integration all speak natively. mTLS rejected — see `docs/calendar.md`. Collections pre-seeded by an init container, sharing by `map` (a rights file breaks client discovery) |
| VLAN L2 needs | Multus + macvlan NAD **only** for discovery-dependent apps (home-assistant class) | BGP/routed VIPs cover everything else                                                                                                                                                                                 |

### Deferred

- **Istio ambient** — revisit only if workload mTLS/SPIFFE identity becomes a concrete
  need. Requires `socketLB.hostNamespaceOnly: true` + `cni.exclusive: false` with
  kube-proxy replacement, and default-deny policies block kubelet probes. Not worth it day one.
- **Secrets**: currently SOPS+age; onedr0p uses 1Password Connect + ESO. Decide before Phase 3.

### Additional decisions (2026-09-10 ~4am, smarthome stack on the SLZB-Ultima3)

- **Full protocol stack in default ns**: mosquitto (anonymous internal broker),
  zigbee2mqtt 2.14.1 (SLZB tcp serial 7638, adapter zstack — the device's own
  template was right), zwave-js-ui 11.23.0 (SLZB z-wave serial **9638**,
  serverEnabled/serverPort seeded into its store PVC), matter-server
  (python-matter-server, HA container's "Matter Server" add-on equivalent).
- **Z2M 2.x owns configuration.yaml** in its data PVC — a read-only configMap
  mount crashloops EROFS (onboarding/migration writes the file). Seed via a
  one-shot pod; the git copy is documentation.
- **HA integrations wired via REST config flows** (long-lived token): mqtt
  (mosquitto), otbr (k8s `otbr` Service `http://otbr:8081` — the border
  router runs in-cluster since 2026-09-22, the SLZB is just the Thread RCP),
  zwave_js (ws://zwave-js-ui:3000), matter (reconfigured to
  ws://matter-server:5580/ws). Gotcha: the MQTT flow's
  `other_settings.set_ca_cert` must be **"off"** — "auto" sends a TLS
  ClientHello to the plaintext port = mosquitto "protocol error"; empty-string
  username is also protocol-illegal (omit, don't send "").
- **kopiur mover UID/GID must match the app** — default mover (65532) got
  EACCES on HA's mode-0700 .storage/. Fix: per-policy
  mover.{securityContext:1000:1000, podSecurityContext: fsGroup 1000}.
  Verified with a manual Snapshot CR (source.sourceIndex + target.pvc shape).
- **HACS installed** via exec (custom_components/hacs on the config PVC) for
  custom integrations like adaptive-lighting — not a blueprint, a custom
  integration; blueprint ≠ integration (common confusion).

### Additional decisions (2026-09-10 late, full VLAN + macvlan + cilium saga)

- **THE root cause of the night**: Cilium's tcx BPF (`cil_from_netdev`) on the
  native device (enp88s0) firewalls ALL unknown traffic including 802.1q
  tagged frames; the allowlist is built from vlan devices present at
  AGENT STARTUP only. Our subinterfaces were created at runtime → every
  tagged RX (broadcast ARP/mDNS especially) was silently blackholed by the
  BPF. Fix: `bpf.vlanBypass: [20, 30, 40]` (cilium helmrelease). Symptom
  signature: tagged frames visible on the PHYSICAL (tcpdump) but zero on
  the subinterface; unicast could pass (unknown-dst passthrough) while
  broadcasts always died — stale router ARP made early "successes" lies.
  `bpftool net show dev <phys>` reveals the attachment; `tc filter show`
  does NOT (tcx/bpf-link is invisible to tc).
- **HA now has L2 presence on clients/iot/cameras** (10.20.0.10 /
  10.30.0.10 / 10.40.0.10, pinned MACs a6:30:00:10:<vlan>:0a), verified
  reachable from the router on all three; mDNS (router reflector) observed
  flowing on the subinterfaces. Cross-VLAN discovery rides the router's
  mDNS reflector.
- **networkd file-sort discipline** (cost: one host network outage): the
  master .network uses a MAC match — and vlan subifs INHERIT the parent MAC,
  so the master re-configures its own children unless the per-vlan Name
  matchers sort first (15-\_ before 20-\_). Renaming the master to 30-\*
  let 25-primary (DHCP) win on enp88s0 and dropped the host to DHCP —
  recovered via the router's lease table (mouse had picked up 10.10.0.102).
- **macvlan bridge mode needs the parent promiscuous, and networkd re-applies
  .network files on every restart — silently clearing CNI-set promisc**.
  Declarative fix: `[Link] Promiscuous=yes` in each vlan .network.
- **sbr caveat**: pod source-unbound traffic prefers eth0 (cilium) over the
  macvlan attachments; VLAN-IP-bound flows use the right interface. Don't
  trust unbound pings as evidence of macvlan health.
- **ethtool rx-vlan-offload experiments don't bypass the BPF** — the tag is
  checked in metadata form too. Reverted; bypass flag is the fix.

### Additional decisions (2026-09-10, multus/iot VLAN + kopia enrollment)

- **ether4-study is already a trunk** (PVID 10, tagged 10/20/30/40/60) — the
  router side of multus needed zero changes. Host side: `enp88s0.30` via
  systemd-networkd (butane + live hand-delta, router-README pattern).
- **networkd gotcha**: VLAN attachment is `VLAN=` under `[Network]`, NOT a
  `[VLAN]` section (that is .netdev-only). Wrong form parses as "Unknown
  section" and silently does nothing. Also: kernel RA state survives networkd
  restarts (stale `proto ra` routes expire, not disappear) — check
  `accept_ra` before diagnosing.
- **HA on the iot VLAN**: multus + NAD `iot` (macvlan bridge, master
  enp88s0.30) with per-pod static IP (10.30.0.10/23, below DHCP pool
  .100+) and pinned MAC. Pod created before its NAD exists silently skips
  the attach — restart the workload after NAD creation. Cross-VLAN mDNS
  (cast devices on vlan20) still needs a reflector or a second NAD — later.
- **macvlan host isolation**: the node cannot reach its own macvlan children
  (macvlan bridge-mode limitation); the router can. Verify from the router:
  `/tool fetch url="http://10.30.0.10:8123/"`.
- **kopiur enrollment** (first policy in the cluster): ns-scoped
  SnapshotPolicy per app + nightly SnapshotSchedule (`H 3`, runOnCreate
  false); explicit PVC names (app-template persistence has no `labels`
  field for a pvcSelector). Namespace needs the repo tenancy label
  `kopiur.home-operations.com/repo: cluster-kopia`. app-template PVC names
  are `<fullname>-<persistence-name>`.
- **kopiur controller metrics**: ServiceMonitor on
  kopiur-controller-metrics:8081 (chart ships the svc, not the monitor).

### Additional decisions (2026-09-09, home-assistant + apps/default)

- **First homelab app**: HA in the `default` ns (onedr0p convention for
  homelab/media apps), internal-only route `homeassistant.waltr.tech`
  (envoy-internal, k8s-gateway DNS only — no public record). Image:
  ghcr.io/home-operations/home-assistant, digest-pinned.
- **This HA build has no /healthz** (404) — readiness probe uses
  `/manifest.json` (unauthenticated 200). Pod CIDR for proxy trust:
  `10.244.0.0/24` + `fdad:207a:f1ab:244::/117` (Cilium native-routing, /24
  not /16).
- **HA 2026.9 http integration config is store-based, not YAML**: YAML is
  migrated ONCE into `.storage/http` (stable/pending pair with a 5-minute
  trial), then **ignored on every boot**. To change http config after first
  boot: delete `/config/.storage/http` and restart (re-migration), or use the
  UI. YAML http block breaks in HA 2027.2 — after migration remove it from
  configuration.yaml or live with the repair issue.
- Deferred: Multus/macvlan NAD for LAN mDNS/SSDP discovery (the exact
  "discovery-dependent app class" from the original decision).

### Additional decisions (2026-09-09, o11y: grafana + dashboards)

- **Grafana via grafana-operator v5 instance CR** (onedr0p pattern): the
  operator owns Deployment/PVC/HTTPRoute for the CR (spec.httpRoute →
  envoy-internal, `grafana.waltr.tech`); dashboards/datasources are separate
  CRs selected by label `dashboards: grafana`. Admin password from 1P item
  `grafana` (GF_SECURITY_ADMIN_PASSWORD), anonymous viewer enabled.
- **kube-prometheus-stack chart deploys its dashboards as GrafanaDashboard
  CRs already** (`grafana.forceDeployDashboards: true` + `operator.dashboardsConfigMapRefEnabled`).
  Do NOT add a hand-rolled mixin dashboard file — title+folder collisions make
  the operator imports overwrite each other. Chart set wins.
- **CRD shortname collision**: `kubectl get grafana(s)` resolves to the
  External Secrets _Grafana token generator_ CRD
  (`grafanas.generators.external-secrets.io`), not the operator's
  `grafanas.grafana.integreatly.org` — always use the fully-qualified name.
- **Grafana-operator needs the instance Ready before dashboards match**:
  dashboards created before the instance was ready sit in
  `NoMatchingInstances` until the operator resyncs/restarts; a pod restart
  requeues everything. Datasources retry on their own, dashboards do not.
- **1Password Connect sync lag**: items created via the desktop-integrated
  CLI can take a long while (observed: indefinitely) to appear in the Connect
  API — a connect pod restart forces a vault re-sync. Symptom: ExternalSecret
  "could not get secret data from provider" although the item exists.
- **grafana.com dashboard ID traps**: 18040-18060-range listings by organic
  search names can be unrelated dashboards (18060 = FluentBit
  "prometheus-cactus"); ESO's official dashboard is **21640**. Envoy Gateway
  official: 24459/24457/24458; cert-manager 20842; cloudflared 17457.
- **Envoy data-plane metrics**: EG already wires a named container port
  `metrics` (:19001 `/stats/prometheus`) + prometheus.io annotations on the
  proxy pods — only a PodMonitor (`app.kubernetes.io/managed-by: envoy-gateway`)
  was needed. Flux controllers: PodMonitor on port `http-prom` by component
  label; flux-operator itself is scraped by its chart ServiceMonitor.
- **Flux PrometheusRule** (gotk_resource_info based) complements the
  Flux→alertmanager Provider/Alert notifications for HelmRelease/Kustomization
  failures.

### Additional decisions (2026-09-09, cloudflare tunnel + waltr.tech ops zone)

- **Universal SSL depth limit is real**: free Cloudflare edge certs cover only
  `<zone>` + `*.<zone>` — one level. `*.*.rwalt.pro` hostnames fail the edge
  TLS handshake outright (`handshake_failure` on ClientHello). Subdomain
  zones are Enterprise-only; CNAME/partial setup is Business-only; ACM ($10/mo)
  and CF-for-SaaS custom hostnames (free, per-app ceremony) were considered
  and rejected.
- **Decision: `waltr.tech` becomes the ops zone.** App names are one level
  (`prometheus.waltr.tech`), covered by Universal SSL. The `kyz` site label
  retired from DNS names. `rwalt.pro` stays personal/mail only. waltr.tech's
  Migadu mail is unaffected by the full-zone internal FWD (mail lookups
  happen at external receiving servers). One CF zone, zero cost, wildcards
  work.
- **cloudflare-tunnel app** (onedr0p pattern, cloudflared 2026.8.3, 2
  replicas, token auth from 1P `cloudflare` item): wildcard ingress
  `*.waltr.tech` → `envoy-external.network.svc.cluster.local:443` over https
  (SNI `external.waltr.tech`, matches the wildcard LE cert). Token-mode
  cloudflared parses local config ingress (verified in current source —
  `prepareTunnelConfig` runs `ParseIngressFromConfigAndCLI` unconditionally).
- **Public record chain**: HTTPRoute attached to `envoy-external` →
  external-dns (gateway filter `--gateway-name=envoy-external` + crd source
  - `--cloudflare-proxied`) publishes the hostname targeting
    `external.waltr.tech` (Gateway `target` annotation) → DNSEndpoint CNAME
    `<tunnel-id>.cfargotunnel.com` → edge → tunnel. Tunnel ID 146ea318-aadd-4efe-97c1-54feac074f1f
    (not a secret — public in every cfargotunnel CNAME).
- **Rename gotcha**: renaming a cert-manager Certificate while keeping the
  secret name wedges issuance ("Secret was issued for <old>" /
  IncorrectCertificate) — delete the secret to re-trigger. ClusterIssuer DNS-01
  solver needed `waltr.tech` added to `dnsZones`.
- **End-to-end verified through the real edge** (from LAN via `--resolve` to
  a CF edge IP): 200 + `cf-ray: …-DFW` on `e2e-http.waltr.tech`.

### Additional decisions (2026-09-09, DNS split + external-dns)

- **Split DNS both ways**: `kyz.rwalt.pro` served by in-cluster k8s-gateway
  (CoreDNS plugin, chart 3.7.2, VIP 10.10.100.53 + v6 twin) answering from
  Gateway/HTTPRoute/Service resources; MikroTik `type=FWD` conditional forward
  with **`match-subdomain=yes`** (the missing knob — without it, subdomains
  NXDOMAIN while the exact name forwards). external-dns (mirror 1.21.1) also
  publishes the same names + internal VIPs to the public Cloudflare zone
  (user accepts internal-IP visibility; CGNAT makes them unreachable).
- **external-dns domain filter is ZONE-scoped**: `--domain-filter kyz.rwalt.pro`
  silently excluded the `rwalt.pro` zone itself ("no hosted zone matching
  record"); must filter on the zone name. Record scoping comes from sources —
  `gateway-httproute` only, so plain Services (incl. kube-api) stay internal.
- **kube-api stays internal-only**: `coredns.io/hostname` annotation on the
  selectorless Service makes k8s-gateway serve `k8s.kyz.rwalt.pro`; no public
  record.
- Tailscale: tailnet gets clients-tier trust via the tailscale operator
  (future phase); no subnet routes advertised today.
- End-to-end verified: plain `curl https://prometheus.kyz.rwalt.pro/` works
  with zero client config and connects over v6 (curl prefers the ULA AAAA).

### Additional decisions (2026-09-09, TLS)

- **TLS path (working end-to-end)**: 1P `cloudflare` item (CLOUDFLARE_DNS_TOKEN,
  scoped DNS-edit on rwalt.pro) → ESO secret → ClusterIssuer
  `letsencrypt-production` (DNS-01, shortlived profile) → `Certificate/kyz-rwalt-pro`
  (`kyz.rwalt.pro` + `*.kyz.rwalt.pro`, ECDSA P-256, 160h, rotation Always) →
  Secret `tls-wildcard` → `envoy-internal` Gateway. Verified: Prometheus served
  over public LE TLS through the Gateway on BOTH VIP families.
- **Pre-existing `rwaltr.pro` typo** was in the ClusterIssuer zone selector —
  domain is `rwalt.pro`. Certificates with the wrong zone would silently fail
  the DNS-01 solver selector.
- **envoy-gateway dual-stack needs THREE fixes** (all found live): 1) generated
  Service is single-stack → StrategicMerge `patch` in EnvoyProxy
  `envoyService` sets `ipFamilyPolicy: PreferDualStack` (no IPv6 EndpointSlice
  → ETP=Local correctly withholds the v6 VIP announcement); 2) Envoy binds
  `0.0.0.0` by default → `EnvoyProxy.spec.ipFamily: DualStack` binds `::` with
  v4-compat (otherwise v6 traffic DNATs to the pod and gets RST at the last
  hop); 3) template `turbo.ac` hostnames/`ceph-block` storageClass in
  konflate + kube-prometheus-stack values → `kyz.rwalt.pro` + `openebs-hostpath`.
- Test recipe until external-dns lands: `curl --resolve
<host>:443:10.10.100.11 https://<host>/` (v4) and `--resolve
<host>:443:[fdad:207a:f1ab:100::11]` (v6).

### Additional decisions (2026-09-08, dual-stack + BGP VIPs)

- **Dual-stack over ULA** (no ISP delegation; `fdad:207a:f1ab::/48`): pods in
  `fdad:207a:f1ab:244::/108` (in the :244 block mirroring k0s's 10.244 v4 pod
  CIDR), services in `fdad:207a:f1ab:96::/108`, LB VIPs in
  `fdad:207a:f1ab:100::/64`. mouse got a static v6 (`:10::10`) **alongside**
  SLAAC (both coexist; networkd `IPv6AcceptRA=yes`).
- **k0s gotchas found the hard way**:
  - dual-stack node-IP autodetection does a DNS lookup of the bare hostname —
    needs a static `mouse` A/AAAA in the router's DNS or k0s crash-loops
  - k0s hardcodes `--node-cidr-mask-size-ipv6=117`; kube-controller-manager
    rejects pod CIDRs with a prefix smaller than /101 (117-16) — the VLAN-style
    /64 convention cannot be a pod CIDR; a /108 inside the :244 hextet works
  - nodeipam never _appends_ a second family to an existing node — converting
    to dual-stack requires deleting the Node object (pods get garbage-collected
    and recreated by their controllers) so the kubelet re-registers fresh
  - k0s's real pod CIDR is 10.244.0.0/16 (NOT 10.42 — the onedr0p template
    carried k3s values; `ipv4NativeRoutingCIDR` corrected)
- **Cilium BGP needs per-family sessions with this MikroTik**: a v4-transport
  session advertising v6 NLRI gives a `::ffff:` v4-mapped next-hop (6PE
  semantics) that RouterOS won't forward plain-Ethernet v6 via — v6 VIPs
  silently died at the router. Fix: v4 session (10.10.0.1) for v4 /32s,
  v6 session (`fdad:207a:f1ab:10::1`) for v6 /128s, native next-hops.
- **DSR hairpin conntrack trap (same-VLAN clients)**: Cilium LB replies go
  L2-direct to same-VLAN clients, so the router's conntrack sees half a flow
  and v6 `drop invalid` eats client packets until retransmit timeout — every
  fresh same-VLAN v6 connection stalled 6.6s. RouterOS v4 conntrack is loose
  (why v4 was immune); v6 has no loose knob. Fixed with a scoped
  `accept connection-state=invalid` for the mgmt→v6-VIP hairpin (cilium#34972,
  MikroTik t=171177 — the documented "routing triangle" problem). Structural
  fix (dedicated service VLAN) deferred until a second node joins.
- **kube-api via dual VIPs** (10.10.100.10 + `fdad:207a:f1ab:100::10`):
  selectorless Service + manual EndpointSlices (k0s apiserver is host-managed,
  not a pod). ETP=Local needs `nodeName` + `ready: true` on the slices or
  Cilium won't advertise. Router firewall: zone-based default-deny needs the
  VIP blocks in address-lists + mgmt/clients accepts + a shared `k8s-vips`
  chain for iot/cameras (untrusted disabled).

### Additional decisions (2026-09-06)

- **Storage: hostpath only, tank stays out of PVC lifecycle** — ZFS-LocalPV rejected
  after live testing: `poolname` must name a **zpool** (dataset paths like
  `tank/k8s/local` fail topology matching → `no available topology found`), so CSI
  PVs would land as `tank/pvc-*` at the pool root with no way to quarantine them.
  `openebs-hostpath` (NVMe, non-default) is the sole class; durable bulk data is
  hand-managed on tank. Trade-off accepted: hostpath PVs are node-pinned,
  snapshot-less, and on the OS disk — all fine for disposable/scratch-tier data.
- **Backups: kopiur + kopia → in-cluster RustFS on `tank/backup/k8s`** — validated
  end-to-end (seed → Snapshot → wipe PVC → Restore → sha256 match). RustFS runs
  in `kopiur-system`, standalone mode, static hostPath PV to the dataset, pinned to
  mouse until node labels exist (follows the DAS). Plain HTTP in-cluster is safe:
  kopia encrypts client-side (`KOPIA_PASSWORD`) before upload.
- **`copyMethod: Direct` is mandatory on every SnapshotPolicy** — hostpath storage
  has no CSI snapshot stack; kopiur fails closed rather than silently reading live
  volumes. DB workloads get `beforeSnapshot` hooks when they land.
- **Cred fanout pattern** — one 1Password item (`kopia` vault `home-ops`: RUSTFS
  keys + KOPIA_PASSWORD) feeds RustFS itself and, via a ClusterExternalSecret,
  every namespace labeled `kopiur.home-operations.com/repo: cluster-kopia`.
  Onboarding an app = label the ns + SnapshotPolicy/SnapshotSchedule manifests.
  (kopiur's own credentialProjection avoided — no cluster-wide secrets RBAC needed.)
- **RustFS bucket created by hand** (`mc mb`, one-shot) — kopia needs the bucket
  pre-bootstrap; a Git-managed bootstrap Job proved more moving parts than value.
- **Flux lesson: never delete an object mid-health-check** — the kustomize-controller
  assessment goroutine (59m timeout) keeps running against the deleted object and
  overwrites status on the recreated CR; `rollout restart` of kustomize-controller
  is the fix.

### Additional decisions (2026-08-13)

- **k0s over k3s** — k0sctl's declarative YAML + zero bundled components fit this repo;
  k3s's value-adds (Klipper/Traefik/local-path) are all things we replace anyway.
  Revisit if multi-node exposes k0s autopilot issues
- **Sysexts**: adopt **tailscale** (host tailnet access); defer incus/kata/cloud-hypervisor;
  cilium sysext is redundant (CNI runs in-cluster)
- **Bakery sysext delivery**: Flatcar's `systemd-sysupdate` does NOT discover custom
  components (verified 2026-08-13, systemd 257.9 — binary never reads `sysupdate.d`).
  Use pinned, sha256-verified download units instead (see `tailscale-sysext-install.service`
  in test.bu). Revisit sysupdate on newer systemd (`*.transfer` convention)
- **tailscale sysext validated** (2026-08-13): v1.102.2 raw in `/etc/extensions`, hash-checked,
  `tailscaled.service` active, survives reboot **and** cold-boot from Ignition. Auth key via
  SOPS when going real. Caveats found during full-rebuild testing (see lessons below):
  bakery's unit requires `/etc/default/tailscaled` and can't be wired up by Ignition
- **Cilium datapath**: if kata is likely later, set `bpf.datapathMode: veth` from day one
  (netkit is kata-incompatible and the setting is node-wide)
- **Hermes agent** (planned workload): hardened regular pod + Hermes's container terminal
  sandbox backend; kata RuntimeClass as documented upgrade path. Never the default (host)
  terminal backend on the storage node. Needs PVC → lands in backup component

## Phases

- [x] **Phase 0: Validate Flatcar** ✅ 2026-08-12
  - [x] Butane config: ZFS sysext enablement (`/etc/flatcar/enabled-sysext.conf`) — official `flatcar-zfs`, cached in `/etc/extensions`
  - [x] ZFS pool create/import works after boot **and after reboot** (sysext + pool + data all persisted)
  - [x] VLAN subinterface via systemd-networkd units (`vlan40` created, no host IP)
  - [x] k0sctl installs k0s v1.36.3 on Flatcar — ⚠️ **`--profile flatcar` breaks controller+worker**: worker binaries never stage, node never registers, k0s crash-loops every ~5 min with "Lost the controller lease". Dropping the flag fixed it. (Possibly report upstream.)
  - [x] Cilium 1.20 with `provider: custom` + `kubeProxyReplacement: true` — nginx smoke test passed
  - [x] **Full clean→rebuild reproducibility** (2026-08-13): destroyed VM + disks, rebuilt from
        `test.bu` + `infra/k0s/flatcar-test.yaml` alone — same end state (hostname, update.conf,
        tailscale sysext + daemon, ZFS pool, vlan40, k0s Ready, nginx over pod network)
  - Lessons: set `hostname` in Butane (node identity); `k8sServiceHost: 127.0.0.1:7445` in onedr0p's Cilium values is **Talos KubePrism** — k0s needs the direct API address (or `nodeLocalLoadBalancing`)
- [x] **Phase 0.5: mouse via Ignition + generic VM harness** ✅ 2026-08-13
  - [x] `infra/flatcar/butane/base.bu` (rwaltr+keys+sudoers, tailscale sysext units,
        update-strategy-off, resolved mDNS drop-in) + `hosts/mouse.bu` (hostname, hostid
        1e1719e4, ZFS sysext, **import-only** tank unit, DHCP+mDNS on NIC glob)
  - [x] Live-mouse facts baked in: mgmt on 10.10.0.0/16, igc NIC (i226-LM, MAC
        58:47:ca:74:fb:1c), tank = raidz1×2 6×5.5T at /var/tank; VLANs 30/40 NOT on host
  - [x] Bare-metal addressing: **static 10.10.0.10** via MAC-matched networkd unit
        (20-mouse-static.network); unknown NICs (VMs) fall through to DHCP (25-primary).
        Old uCore DHCP lease .105 dies with uCore — no cutover conflict
  - [x] mDNS: systemd-resolved responder (`MulticastDNS=yes`) — no avahi needed;
        mouse.local verified listening on UDP 5353 v4+v6 (end-to-end LAN test needs bare
        metal — qemu user-net blocks multicast)
  - [x] Generic host-arg'd tasks: `flatcar:{bootstrap,vm,seed,verify,k0s,clean,vm-connect} [host]`
        (default mouse; ports/users in `vm_ports`/`vm_user` in .mise/lib/common.sh).
        **`flatcar:bootstrap mouse` = full env from scratch in one command**
  - [x] Naming normalized for host-arg consistency: `.vm/<host>.*`,
        `infra/k0s/<host>.yaml` (flatcar-test.yaml → test.yaml)
  - [x] `flatcar:seed mouse` hand-creates tank (mirrors bare metal), poweroff → next
        boot exercises the real Ignition import path. Verified: tank ONLINE at /var/tank
  - [x] `infra/k0s/mouse.yaml` prod k0sctl config; task renders VM variant (address→
        127.0.0.1:2224) so the prod spec is what gets tested. k0s+Cilium+nginx ✅
  - Lessons: butane `local:` merge inlines as gzipped data: URL (works fine on Flatcar);
    k0sctl kubeconfig hardcodes :6443 → task rewrites to per-host API port; `#MISE confirm`
    aborts non-interactive chains → vm --force calls the clean script directly;
    konnectivity-agent gets stuck in NetworkNotReady backoff when CNI is out-of-band →
    task bounces it post-Cilium; VM serial upgraded to socket+logfile (interactive debug
    via `socat - UNIX-CONNECT:.vm/<host>-serial.sock`); base.bu carries 4 SSH keys —
    the 3 from uCore base.bu + this workstation (zirconium-bisync)
- [ ] **Phase 1: Bare-metal mouse** — provision real hardware
  - [x] uCore decommissioned (2026-08-13): `infra/ucore/`, `ucore:*` tasks, `kyz-0.yml`,
        FCOS ISO, `check_virsh` all removed; `hosts/template.bu` ported to Flatcar
  - [x] Hardware recon (2026-08-13): MS-01 (i9, 20c/31G), boot = nvme0n1 954GB (OS-only,
        nothing to preserve), pool = sda–sdf whole-disk vdevs (never touched by install),
        UEFI, i226-LM = AMT/vPro port (left 2.5G, carries mgmt), X710 SFP+ ×2 unused

  **Runbook** (console session; ~30 min): 0. **AMT first** (one-time, pays off forever): BIOS (Del) → ME enabled; MEBx (Ctrl+P,
  default pw `admin`, forced change) → enable AMT + KVM → network **static 10.10.0.106**
  (AMT-over-DHCP is flaky on i226-LM). Then `https://10.10.0.106:16993` + MeshCommander
  KVM/IDE-R = remote console + virtual-media ISO boot for all future reinstalls
  1. Pre-flight: `mise run flatcar:build`; Flatcar stable ISO → USB (or AMT IDE-R);
     confirm backups (6.7T pool isn't touched, but disk-selection mistakes are final)
  2. Boot live env → DHCP → `scp infra/flatcar/ignition/mouse.ign core@<ip>:`
  3. `lsblk` — target is **nvme0n1 ONLY** (954GB; the six 5.5T are the pool)
  4. `sudo flatcar-install -d /dev/nvme0n1 -i mouse.ign` → reboot, remove media
  5. First boot applies Ignition (hostname, hostid, keys, tailscale, mDNS, update-off,
     zfs sysext) → `zfs-import-tank` imports the existing pool to /var/tank
  6. Verify from workstation: `ssh rwaltr@10.10.0.10` — zpool status (6/6 ONLINE),
     df /var/tank, tailscaled active; `sudo tailscale up` (NEW tailnet identity —
     delete the old mouse node); mouse.local via mDNS
  7. `k0sctl apply --config infra/k0s/mouse.yaml`; Cilium helm with
     `k8sServiceHost=10.10.0.10` (NOT the VM's 10.0.2.15); then Phase 2 owns cluster state
  8. Rollback: reinstall uCore from git history the same way; pool imports identically

  **How the install ACTUALLY went down (2026-08-16)** — none of the designed paths
  survived contact; what worked was disassembly:
  1. kexec into the PXE live env boots fine, but it's hostile unattended: no autologin
     on the generic path (`flatcar.autologin` didn't take), and Ignition's URL fetch
     needs BOTH the right arg (`ignition.config.url`, not `flatcar.ignition.config.url`)
     AND `ip=dhcp` (dracut skips initramfs networking otherwise) — never got a fetch
  2. `flatcar-install` from running uCore (RAM-resident fedora container) **completed
     the full image dd** before failing on `rereadpt`/`wipefs` — kernel won't reload
     the partition table of the disk the OS runs from. KEY INSIGHT: dd happens BEFORE
     those steps; the "failure" left a complete Flatcar disk missing only `config.ign`
  3. Winning move: write `config.ign` into the OEM partition via **loop device at
     absolute sector offset** (`losetup -o $((sector*512)) --sizelimit ... -f /dev/nvme0n1`)
     — bypasses the stale in-memory partition table entirely. Then `sysrq b` reboot
  4. First boot: Ignition read config.ign from the OEM partition (no URL fetch!),
     applied mouse.ign, came up at static 10.10.0.10. ✅

  **Lessons:**
  - **Export the pool BEFORE pulling disks** — a suspended pool wedges any sync()-caller
    (incl. kexec's pre-load sync) in zil_commit forever
  - flatcar-install order of ops: dd image → rereadpt → wipefs → mount OEM → cp config.ign.
    A failure late in that list may still leave a fully-imaged disk — read the script
    before assuming failure
  - `losetup --offset/--sizelimit` edits partitions on busy disks (kernel table be damned)
  - The PXE live env is for PXE. Via kexec it's a login wall with extra steps
  - AMT KVM + IDE-R + stunnel bridge = the insurance that made all risk-taking free
  - Corrupted /etc/containers/policy.json (NUL padding) = interrupted write during a
    power-cycle; only image pulls notice

  **AMT access from Linux** (validated 2026-08-16): AMT = static 10.10.0.9 on the
  i226-LM port (left 2.5G), TLS-only (16992 plain is filtered; 16993/16995 open).
  Gotcha: its TLS stack needs **legacy renegotiation** (pre-RFC5746) which OpenSSL 3
  refuses — and node.js (MeshCommander) ignores OPENSSL_CONF, so it can't be fixed
  client-side. Solution: **stunnel TLS bridge** on localhost, MeshCommander talks plain:

  ```conf
  # /tmp/amt-stunnel.conf — bridges BOTH port pairs (WS-Man + KVM/IDE-R)
  foreground = yes
  pid =
  [amt-wsman]
  client = yes
  accept = 127.0.0.1:16992
  connect = 10.10.0.9:16993
  options = ALLOW_UNSAFE_LEGACY_RENEGOTIATION
  [amt-redir]
  client = yes
  accept = 127.0.0.1:16994
  connect = 10.10.0.9:16995
  options = ALLOW_UNSAFE_LEGACY_RENEGOTIATION
```text

  ```bash
  podman run -d --name amt-bridge --rm --network host \
    -v /tmp/amt-stunnel.conf:/etc/stunnel/stunnel.conf:ro,Z \
    docker.io/library/debian:trixie-slim bash -c \
    "apt-get update -qq && apt-get install -y -qq stunnel4 >/dev/null 2>&1 && stunnel /etc/stunnel/stunnel.conf"

  # MeshCommander web UI (node): host networking so its 127.0.0.1 bind is reachable
  podman run -d --name meshcommander --rm --network host \
    docker.io/library/node:22-slim bash -c \
    "cd /tmp && npm install meshcommander --no-audit --no-fund --loglevel=error && node node_modules/meshcommander"
  # → http://localhost:3000, Add Computer = 127.0.0.1, admin + MEBx pw, TLS OFF
```bash

  Direct curl works with an OPENSSL_CONF allowing UnsafeLegacyRenegotiation (SECLEVEL=1).
  AMT DHCP mode = shared host IP (snoops host's DHCP) — host is static, so AMT must be static.

  **SOL (Serial-over-LAN)** — documented, NOT yet enabled in mouse.bu:
  the ME exposes a virtual UART as ttyS0; AMT side is already live (16995 open).
  To use it later: add to the host .bu (flatcar variant supports kernel_arguments,
  verified 2026-08-16):

  ```yaml
  kernel_arguments:
    should_exist:
      - console=ttyS0,115200n8
```text

  systemd auto-spawns serial-getty on console= ports, so that's the whole OS side.
  Client: `amtterm -h 127.0.0.1 -u admin -p <MEBx pw>` (amtterm pkg) through the
  stunnel bridge's plain 16994 side. Bonus: enable BIOS "Serial Console Redirection"
  for POST/GRUB visibility too. Use case: text-only remote console in tmux,
  loggable/scriptable, no KVM protocol needed.

  **PXE (researched, NOT chosen for n=1)**: Flatcar publishes PXE kernel+initrd
  (`flatcar_production_pxe.vmlinuz` / `_image.cpio.gz`); iPXE script boots it with
  `flatcar.ignition.config.url=http://<server>/mouse.ign` (http/https/tftp). Needs DHCP
  next-server+bootfile (router-dependent) or ProxyDHCP dnsmasq on an always-on device —
  mouse is the only server, so that's the workstation (chicken-egg). Middle ground:
  flash tiny iPXE USB → chainload HTTP script, no DHCP changes. But AMT IDE-R covers
  the same remote-boot need with zero infrastructure → **AMT > PXE for a single node**.
  Revisit PXE if a second node appears.

- [ ] **Phase 2: Bootstrap** — BUILT at `k8s/kyz/bootstrap/helmfile/` (rendered against live cluster, not yet applied). DAG: cilium → coredns → cert-manager → external-secrets → onepassword-connect → flux-operator/instance. Secrets: 1Password Connect + ESO — `op inject` seeds the Connect creds at bootstrap (`OP_SERVICE_ACCOUNT_TOKEN` env, prompted; no SOPS for k8s). Layout decision: `k8s/<site>/` (kyz = this site; future sites sit beside it). Run: `mise run k8s:bootstrap mouse` — needs 1P item `1password` in vault `home-ops` with OP_SESSION_JSON + OP_CONNECT_TOKEN. Model: `~/src/onedr0p/home-ops/bootstrap/helmfile/`
- [ ] **Phase 3: GitOps layout** — `kubernetes/{apps,components,flux}`; root ks with HelmRelease default patches; components: ~~backup~~ (DONE 2026-09-25), alerts (skipped — `flux-instance/app/notifications.yaml` already centralizes Flux→Alertmanager), ~~zeroscale~~ (evaluated + rejected 2026-09-25, see below)
  - `components/kopiur/backup` landed: 17/18 apps converted from hand-written `app/kopia.yaml` (+293/−769 across 56 files). 11 renders byte-identical; the other 7 were bug fixes (below). Component vars: `APP`, `PVC`, `KOPIUR_CRON`, `KOPIUR_RUNAS:=1000`.
- [ ] **Phase 4: Networking** — Cilium BGP resources, Envoy Gateway internal/external, cert-manager, external-dns (Cloudflare)
- [ ] **Phase 5: Workloads** — migrate rustfs/netdata quadlets into cluster; remaining apps
- [ ] **Phase 6: Automation** — Renovate (home-operations presets, tiered automerge), CI (butane validate, image pull check)

## Lessons from onedr0p/home-ops review

1. **Uniformity beats cleverness** — every app: `ks.yaml` + `app/{kustomization,ocirepository,helmrelease}.yaml`
2. **Push defaults to platform layer** — root Flux ks patches HelmRelease defaults (CRD handling, remediation) into every child
3. **Kustomize components** with `${VAR:=default}` for backup/alerts/zeroscale — one line per app

### zeroscale: evaluated and rejected (2026-09-25)

Investigated as a memory lever on the single-node cluster. **Not doing it.** The
reasons are worth keeping so this does not get re-opened from the same surface
impression:

1. **Upstream's zeroscale does not idle anything down.** It is an HPA with
   `minReplicas: 0`/`maxReplicas: 1` driven by the External metric
   `probe_success{job="nfs_probe"}`. That probe is a blackbox `tcp_connect` to
   `expanse.internal:2049` — their NFS server, which is always up. So
   `probe_success == 1` permanently and the HPA holds those 15 apps at 1 replica.
   They scale to 0 only if the storage backend becomes unreachable. Reading the
   component list alone makes it look like an idle-down mechanism; it is not.
2. **The trigger is the entire problem.** An HPA cannot probe the app's own
   HTTPRoute: at 0 replicas Envoy has no endpoints and returns 503, the probe
   fails, and the app never wakes. Upstream avoids this only by probing
   something that is up independently of the app. Real wake-on-request needs
   KEDA's HTTP add-on to intercept and buffer the request at the ingress.
3. **The *arr stack calls itself on a schedule, outside any user request.**
   sonarr/radarr poll prowlarr for RSS/indexer sync every 15-60 min, bazarr and
   seerr query sonarr/radarr, recyclarr syncs on a cron. Idling prowlarr or
   sonarr breaks those callers, and a request-driven trigger never sees the
   calls that would have to bring them back.
4. **The prize is small and the idle memory is in the wrong shape.** Working set
   in `default`: the safely-idle set (bazarr 663Mi, seerr 505Mi, esphome 207Mi —
   nothing consumes their APIs) is only ~1.4Gi and needs the KEDA HTTP add-on to
   wake. The *arr headline figure (~3.3Gi) is the set that breaks its own
   inter-app calls. The largest genuinely-idle chunk is wyoming-whisper at 2.3Gi,
   and HA talks to it over Wyoming's TCP protocol, so neither `probe_success`
   nor an HTTP add-on can trigger it.

If node memory becomes a problem again, the lever is model sizing / explicit
limits (see the 2026-09-24 memory audit), not autoscaling. Revisit only if a
second node appears and something like KEDA is wanted for its own sake.

### What the backup-component refactor exposed (2026-09-25)

1. **Four apps had been failing every night for 11 days** — `sonarr`, `radarr`,
   `prowlarr`, `sabnzbd` had `SnapshotPolicy.spec.sources[].pvc.name: <app>-config`
   but the real PVCs are `<app>`. The operator does not fail fast: it parks the
   snapshot, then flips to `Failed`/`SourcePvcMissing` at the deadline. Nothing
   alerted. `kubectl get snapshotpolicies` showed an empty `LAST-SNAPSHOT`.
2. **`bazarr` and `seerr` had no backups at all** — their `app/kopia.yaml`
   existed on disk but was never listed in `app/kustomization.yaml`, so the
   policies were never applied. `slskd` is the same shape but its ks.yaml is
   commented out, so that one is intentional.
3. **The component is the fix, not just the cleanup** — the PVC name is now one
   greppable line in `ks.yaml` instead of line 17 of a 38-line file, which is
   why the drift survived unnoticed.
4. **Flux `spec.postBuild.substitute` is string-level** — a variable-length
   `sources` list cannot be templated, so `home-assistant` (two PVCs) keeps a
   hand-written `kopia.yaml`. onedr0p has the same exception.
5. **Compensating control:** Flux honours `kustomize.toolkit.fluxcd.io/substitute: disabled`
   on *any* kind, not just ConfigMaps/Secrets. Adding `postBuild` to an app makes
   Flux substitute into every manifest it renders, which silently blanks shell
   `${VAR}` in HelmRelease values (`hermes`'s `${GH}`/`${GO}` init container).
   `otbr` has the same latent hazard and is only safe because it has no `postBuild` yet.
6. **Kopiur's `H` is Jenkins-style but bare-only** — `croner` + `substitute_h`
   replaces a field only when it is exactly `H`, so `H(2-5)` is invalid and hour
   windows cannot be expressed. `H H * * *` would spread all apps across the
   full day automatically (and drop `KOPIUR_CRON` from every ks.yaml) —
   deliberately not done here to keep the refactor behavior-preserving.
7. **Verify rendered policies against the live cluster** — `flux build kustomization <app>
   --path <app> --kustomization-file <ks.yaml> --dry-run` renders locally
   without a round-trip, so a wrong PVC name can be caught before it burns a night.
4. **Bootstrap as explicit DAG** (helmfile `needs:`), CRDs applied out-of-band to kill dependsOn chains
5. **Zero secrets in git** — resolved at render/apply time
6. **Renovate does the heavy lifting** — shared presets, digest automerge, min release age
7. **CI pulls images on PR** to catch dead registries before merge
8. Webhook `Receiver` for push-to-reconcile (seconds, not the 1h interval)

## Lessons from knuckle (`~/src/knuckle`, projectbluefin Flatcar installer)

Knuckle is a TUI/headless Butane generator — everything it produces is Butane, so
hand-written Butane stays our source of truth. Steal these:

1. **update-engine auto-reboots by default** → pin `REBOOT_STRATEGY=off` in
   `/etc/flatcar/update.conf`; reboots become deliberate (kured or manual).
   ⚠️ Exception to "everything is Butane": see Ignition limits below — this file
   can't be Ignition-written, needs a boot unit

## Ignition limits found by full-rebuild bisection (2026-08-13)

Failure mode for all three: `ignition-files` fails silently to serial, VM black-box
reboot-loops every ~5 min. Found by diffing against last-known-good config one change
at a time (console log only shows `res=failed`; detail stays in the journal).

1. **Ignition cannot overwrite `/etc/flatcar/update.conf`** — it exists in the base
   image (empty). `ignition-files` fails on overwrite. Fix: `update-strategy-off.service`
   oneshot writes `REBOOT_STRATEGY=off` post-boot
2. **Ignition cannot enable sysext-provided units** — `enabled: true` on
   `tailscaled.service` fails the same way (unit doesn't exist until merge). Fix: the
   install unit runs `systemctl enable --now tailscaled.service` after `systemd-sysext refresh`
3. **Bakery `tailscaled.service` has a mandatory `EnvironmentFile=/etc/default/tailscaled`**
   (upstream tailscale marks it optional with `-`). Unit crash-loops without it. Fix: ship
   `PORT="41641"`/`FLAGS=""` via Butane. Knuckle's "auto-starts at boot" claim needs this too
4. **systemd unit quoting**: `ExecStartPost=/bin/sh -c "echo '$${VAR}  file' | sha256sum -c"`
   — single quotes block systemd var expansion → bogus hash line, unit fails. Use escaped
   double quotes
5. **k0sctl honors the real `known_hosts`** — recreated VM = new host key = apply fails
   with "host key mismatch". The `flatcar:k0s` task auto-clears the per-host entry now
6. **Flatcar ships no swap** — fine for k8s (kubelet default), deliberate choice
7. **Bakery sysext catalog** (extensions.flatcar.org): `tailscale` (Integrated
   tier — host tailnet access), `bird` (redundant — Cilium BGP in-cluster),
   `nvidia-drivers`. Bakery sysexts update via `systemd-sysupdate` separately
   from OS updates; official sysexts ride the release
8. Knuckle headless mode may be useful later for bare-metal installer media
   for mouse instead of hand-rolling flatcar-install

## Session log

### 2026-12-28 — k8s-gateway health checks track the HelmRelease, not its chart repository

- At 07:45 UTC, `KustomizationReconciliationFailure` was firing while the
  `network/k8s-gateway` Kustomization had `wait: true`, no explicit health
  checks, and `Ready=Unknown`. The live Flux CRD explains that `wait: true`
  checks all reconciled resources and ignores `healthChecks`.
- The HelmRepository was `Ready=False` with an upstream index fetch `502`; its
  last stored artifact was from December 10. The HelmRelease remained Ready on
  chart `3.7.4`, and its deployment was 1/1 available: this was a chart-source
  outage, not a current gateway workload outage. PR #999 was closed unmerged;
  its health-check-only proposal would still have been ignored with `wait: true`.
- **Fix**: set `wait: false` and explicitly health-check only the
  `network/k8s-gateway` HelmRelease. The Kustomization can now reflect the
  deployed release's health without turning an unavailable chart index into a
  gateway outage. The chart-source decision remains tracked in issue #1000;
  this change does not replace or repair the repository.

### 2026-11-09 — litellm proxy memory ceiling raised from its measured peak

- **litellm's `app` container OOMKilled under concurrent chat load** (2026-11-09
  03:02 UTC), restarting twice in 32h. `container_memory_working_set_bytes` over
  30d read p95 **507Mi** and peak **511Mi** against a **512Mi** limit — the
  ceiling sat ~1MiB above the observed peak, so a request burst tripped it. This
  is the same shape as the reloader page (#974/#975): a limit authored as a
  round number, never re-measured against the workload's own demand.
- **Fix**: request 256Mi -> **512Mi** (the p95), limit 512Mi -> **1Gi** (2x the
  peak). `docs/local-llm.md` carries the numbers; the manifest comment records
  them where the next digest bump will read them.
- **The 512Mi cap already had a history**: the 2026-10-12 `main-stable` digest
  (`c169fb3`) OOMKilled at startup against it; the pinned `625981c` survived
  start-up but not steady-state load. A future digest bump must re-measure, not
  assume the old headroom.
- Routine alert review; one pushover send in the window, within the 3/day target.

### 2026-09-11 — Tesla key host, Matter VLAN presence, VIP firewall fix, Frigate

- **Tesla Fleet integration live**: keypair (EC P-256) in 1P `tesla-fleet` +
  `/config/tesla_fleet.key` in HA PVC; public key served by new `tesla-key`
  nginx app at the exact Tesla path (`/.well-known/appspecific/…`, no
  redirects) — `tesla.waltr.tech`, envoy-external ONLY (Tesla's verifier is
  the sole consumer). 2026 Model Y → command signing required; user pairs
  vehicle key at tesla.com/\_ak/tesla.waltr.tech.
- **matter-server got IoT VLAN macvlan** (`10.30.0.11/23`, MAC a6:30:00:10:30:0b,
  annotation lives in `defaultPodOptions.annotations` — app-template 5.x
  schema REJECTS `podAnnotations` under controllers): Matter mDNS is IPv6
  link-local `ff02::fb`, unrouteable — co-VLAN presence is the only fix, no
  router reflection possible. Verified `_matterc` discovery from the pod.
- **Leviton WiFi Matter switch**: BLE provisioning requires phone-side GMS;
  matter-server has no BLE (`commission_with_code: Bluetooth commissioning
is not available`). Commission via My Leviton app + share, or GMS phone.
- **GrapheneOS finding**: Matter/Thread commissioning on Android is mediated
  by sandboxed GMS; Thread credential handoff is unreliable there. mouse
  HAS a MediaTek WiFi/BT combo (0e8d:c616) — server-side BLE via
  matter-server is the future fix; user deferred (old-phone fallback).
  → consolidated in "Matter/Thread commissioning pitfalls" below.
- **k8s-vips / k8s-vips6 chains populated** (TCP 80/443 + UDP 443): they were
  designed empty (fall-through deny) which ZONEDENY'd phones on IoT reaching
  homeassistant.waltr.tech. Keep v4/v6 chains symmetric (routeros README).
- **Router mDNS repeater**: `/ip dns mdns-repeat-ifaces` now covers
  vlan20-clients + vlan30-iot + vlan10-mgmt (IPv4 mDNS only — v6 LL cannot
  be reflected by design).
- **Frigate 0.16.2 (in flight)**: go2rtc embedded (route go2rtc.waltr.tech :1984),
  cameras VLAN macvlan `10.40.0.11/24` MAC a6:30:00:10:40:0b, config PVC
  (kopia @H5, 30m jitter), recordings on `/var/tank/nas/nvr` (NOT backed up),
  CPU detector, anonymous internal mosquitto for HA discovery. RTSP creds
  via 1P `frigate` item (frigate_rtsp_user/frigate_rtsp_pass) →
  `frigate-secret` → go2rtc `{ENV}` substitution.

#### Frigate follow-up (same day)

- **Deployed + running non-root** (1/1): went through the full s6-overlay
  gauntlet — see `frigate/app/helmrelease.yaml` comments. Key learnings:
  - app-template 5.x REJECTS `podAnnotations` under controllers → use
    `defaultPodOptions.annotations`
  - emptyDir persistence uses `sizeLimit` (not `size`)
  - s6 non-root needs the full recipe: `/run` emptyDir (Memory),
    `HOME=/tmp/home`, `S6_CATCHALL_USER`, `S6_YES_I_WANT_A_WORLD_WRITABLE_RUN…`,
    CAP_SETGID (applyuidgid sets supplementary groups), a chown-free
    `log-prepare/run` override (configmap, defaultMode 493), and the nginx
    copy init container via HelmRelease `postRenderers` (NOT values —
    chart applies globalMounts to values-inits, shadowing the image dir)
  - `postRenderers` on HelmRelease v2 is a LIST of maps, not a map
- **RTSP URL gotcha**: the Reolink password contains `@` — secret template
  renders a percent-encoded copy via sprig `urlquery`
  (`FRIGATE_RTSP_PASS_ENC`).
- **reolink camera (10.40.0.199) REMOVED**: its firmware doesn't support
  generic RTSP output (port 554 refused); nursery (10.40.0.198) streams fine.
- **2-way talk wired**: RTSP `#backchannel=1` + `*_talk` opus streams +
  go2rtc WebRTC listener `:8555` with candidate `10.40.0.11:8555` — rides
  the router's existing `clients → cameras: UDP only` accept. HA-side:
  frigate integration (MQTT auto-discovery, URL
  `http://frigate.default.svc.cluster.local:5000`) + frigate-card with
  `live_provider: go2rtc, modes: [webrtc]` + `menu.buttons.microphone`.
- **k8s-gateway upstream migration** (was broken ~2 days unnoticed — chart
  - pod kept running, only the helmrepo refresh 404'd):
  * `k8s-gateway.github.io` index → 404; true new home is the
    `k8s-gateway/k8s_gateway` fork (GitHub read-only mirror + codeberg),
    Helm repo `https://k8s-gateway.kryptonian.kapsi.fi/`, chart 3.7.3,
    image `codeberg.org/k8s-gateway/k8s_gateway:1.8.3` (public).
  * intermediate detour through `ori-edge.github.io` was a dead end:
    chart 2.4.0 defaults to `quay.io/oriedge/k8s_gateway` which went
    **private** (401) — do NOT pin that.
  * debugging notes: a wedged kustomization reconcile survived `--force`;
    clearing required deleting the ks object + restarting
    kustomize-controller. Helm upgrade loops showed "release is in a
    failed state" while waiting on the crashlooping deployment.
  * split-DNS verified restored (v4+v6 records for envoy VIPs).
  * backlog idea (user): replace k8s-gateway with
    `mirceanton/external-dns-provider-mikrotik` (records written into
    RouterOS DNS — survives cluster outages; cost: router-side state).

### 2026-09-11 (evening) — Frigate lag root cause: VLAN routing + s6 caps

- **Symptom**: frigate UI/API lagging badly. Chain of causes, all fixed:
  1. **s6 log services crashloop**: `logutil-service` runs
     `s6-applyuidgid -U` (drop logs to nobody) — the runtime does NOT honor
     `caps.add: [SETGID]` for non-root containers (CapPrm=0 despite add),
     so setgroups always EPERMs. Fix: shim configmap mounted over
     `/package/admin/s6/command/s6-applyuidgid` that strips uid/gid flags
     and execs as container uid (frigate/s6/s6-applyuidgid). Watch the
     quoting: a case pattern `-g')` needs quoting or it's a syntax error.
  2. **ffmpeg lost its camera feed**: go2rtc dials the camera with an
     UNBOUND socket → dst route lookup hits the main table → eth0 →
     firewall timeout. sbr only routes SOURCE-bound traffic. Fix: add the
     on-link subnet route to each VLAN NAD (`{"dst": "10.40.0.0/24"}` etc.)
     so unbound dials ride the macvlan. NO YAML comments inside the CNI
     JSON string — multus fails to parse and EVERY pod with an attachment
     fails its sandbox (caught after all 3 NADs were broken together).
  3. Post-fix: camera_fps 4.2, detect 2.8, detector ~25ms, frames flowing.
- **Restarted frigate/matter-server/home-assistant** to pick up the NAD
  change (attachments apply at pod (re)creation only).
- `kubectl top` unusable on this cluster (no metrics-server) — debug via
  in-pod `/proc` + app /api/stats.

### 2026-09-11 (night) — Frigate REMOVED, go2rtc stands in

- **Frigate torn out entirely** (HR/pods/PVC/routes pruned). Why: the E1 Pro
  is a WiFi camera — Frigate's persistent dual-RTSP pulls (main for record +
  sub for detect, 24/7) choked its radio until it dropped off the network
  and rebooted. User verdict: too much load for WiFi cameras; future is
  either a second node or ethernet cameras. The go2rtc non-root/s6 work
  above remains valid reference material.
- **Standalone go2rtc deployed** (apps/default/go2rtc, alexxit/go2rtc
  1.9.9 pinned): streams are LAZY — producers dial the camera only while a
  consumer is viewing, so the camera gets zero idle load.
  - cameras VLAN macvlan 10.40.0.11 (same IP frigate used) + NAD on-link
    route handles unbound dials; webrtc candidate `10.40.0.11:8555` rides
    the router's clients->cameras UDP accept.
  - streams: `nursery` (main, plain) + `nursery_talk` (backchannel,
    only while talking). Ports 1984 API/UI, 8554 RTSP restream for HA's
    generic camera stream, 8555 WebRTC UDP.
  - creds: same 1P `reolink local admin` item → `go2rtc-secret` (with the
    urlquery-encoded copy). Route: `go2rtc.waltr.tech` (internal).
  - HA viewing: AlexxIT WebRTC card / frigate-card style config pointing
    at `go2rtc.waltr.tech:1984` (webrtc+mse), or generic camera entity on
    `rtsp://go2rtc.default.svc.cluster.local:8554/nursery`.

### Additional decisions (2026-09-17, esphome)

- **ESPHome device-builder dashboard** in `default` (apps/default/esphome),
  `ghcr.io/home-operations/esphome` digest-pinned, route
  `esphome.waltr.tech` (envoy-internal). It is the build/flash control
  plane; HA's `esphome` integration talks devices' native API directly.
- **IoT VLAN macvlan** (`10.30.0.12/23`, MAC a6:30:00:10:30:0c) following the
  home-assistant (.10) / matter-server (.11) pattern — mDNS discovery +
  OTA TCP 3232 to the ESPs. `ESPHOME_DASHBOARD_USE_PING=true` for status.
- **`readOnlyRootFilesystem: true` verified** against 2026.9.0 in-cluster:
  the image sets `HOME=/config` and keeps PlatformIO/build/data under
  `/cache`, so the only writable non-PVC path is `/tmp` (emptyDir). Cache
  PVC (20Gi) is intentionally NOT kopia-backed (regenerable toolchains);
  only `esphome-config` is.
- **Dashboard auth deferred**: runWithoutAuthentication warning is expected;
  envoy-internal only. Wire `ESPHOME_USERNAME`/`ESPHOME_PASSWORD` from 1P if
  it ever gets a public route.
- **HA does NOT connect to this server** — the `esphome` integration talks to
  each ESP device on TCP 6053 (native API, `api.encryption.key`); the pod is
  the build/flash UI on 6052 only. Exposing 6053 on the Service is inert
  (reverted).
- **app-template 5.x probe/route gotcha**: an un-pinned probe (and a
  `route` without explicit `rules`) defaults to the **first service port by
  alphabetical key**. Adding an `api` port made every probe and the HTTPRoute
  target 6053, un-readying the pod and breaking the route. Fix if extra ports
  are ever needed: `probes.*.custom: true` with an integer `port:`, and
  `route.<x>.rules[].backendRefs[].port: http`.

### Additional decisions (2026-09-18, immich — slim)

- **Immich v3.2.2 slim stack** in `default` (apps/default/immich): `server` +
  `valkey` + `postgres`, **no machine-learning yet**. Public bjw-s app-template
  5.1.0 + official upstream images (`immich-app/immich-server`,
  `immich-app/postgres:17-vectorchord1.1.1`, `valkey:9-alpine`). Route
  `immich.waltr.tech` on envoy-internal + envoy-external (public via CF tunnel).
  Verified public HTTPS `/api/server/ping` → `pong`; `vchord 1.1.1` +
  `vector 0.8.5` created by Immich's own superuser migration. DB password from
  1P item `immich` / `db_password` → `immich-secret`.
- **Storage**: library hostPath `/var/tank/nas/library/photos` → `/data`
  (created 1000:1000); PG PVC `immich-postgres` 8Gi openebs-hostpath (ext4 —
  passes the image's NFS/SMB guard). The existing `/var/tank/nas/pictures`
  collection is NOT the upload root — add it later as a read-only external
  library (never point `UPLOAD_LOCATION` at it). Kopia policy on `immich-postgres`
  (mover 999:999); library is not kopia-covered (tank).
- **Gotchas (both cost a debugging cycle)**:
  - app-template names a PVC just `<fullname>` while only ONE PVC exists; adding
    a second PVC (e.g. ML cache) renames the first and orphans the data. Pinned
    with `forceRename: immich-postgres`.
  - the immich/postgres entrypoint needs **root** for first init (chown/chmod
    PGDATA, then `gosu postgres`); as uid 999 `initdb` fails with
    `could not change permissions`. Caps limited to
    CHOWN/DAC_OVERRIDE/FOWNER/SETGID/SETUID; `readOnlyRootFilesystem: false`
    (rewrites `/etc/postgresql/postgresql.conf`).
  - ML omitted → server logs `Machine learning server became unhealthy`; add the
    controller later with no data migration.
- **ML attempt deferred (2026-09-18)**: adding the ML controller stalled —
  containerd wedged mid-ingest on the `immich-machine-learning:v3.2.2` pull
  (~0.34 GB, so not a size problem). The index digest has `unknown/unknown`
  attestation entries; pinning the amd64 manifest digest was tried, then
  reverted back to the slim stack. Revisit later (try a fresh node/containerd
  or `crictl rmi`/GC the stuck ingest).
- **Public exposure relies on Immich's own auth** (no CF Access in front).
- **Video playback hung for external users** (2026-11-10). Two independent
  faults were involved.
  - **The real one — gateway route timeout.** Untimed HTTPRoutes inherit Envoy's
    15 s default route timeout, so any response that streams longer than 15 s is
    silently truncated. Measured: a 1.33 GB video died at exactly 15.0 s through
    `envoy-internal` when throttled (and via CF), while sub-15 s media
    completed — hence "some videos" failing. Fixed by `timeout.http.requestTimeout:
    0s` on the shared `BackendTrafficPolicy/envoy` (`envoy.yaml`); the stream
    idle timeout still reaps dead connections.
  - **QUIC connector stalls.** The cloudflared connector also used the default
    QUIC edge protocol, whose connection-level flow-control credit (`MAX_DATA`)
    intermittently stalls while the edge keeps routing requests to it
    (cloudflared#1767, #1519; signature `stream N canceled by remote with error
    code 0` + repeated QUIC reconnects). Forced `--protocol http2` in the
    cloudflare-tunnel args; verify with `grep protocol=` (expect `protocol=http2`).
  - LAN traffic never touches the tunnel, but it *does* cross the gateway — the
    timeout affected internal playback too.

### 2026-09-22 — OTBR moved in-cluster; HA zeroconf needed per-VLAN enablement

- **The Thread border router now runs in the cluster** (`apps/default/otbr`,
  `bnutzer/otbr-tcp`): the SLZB-Ultima3 is mode "Thread to remote OTBR" — a
  Thread RCP (radio only), Serial-over-IP `tcp/6638`, still on the mgmt VLAN
  (its web UI is unauthenticated). The pod has a multus macvlan on vlan30-iot
  (`10.30.0.13`), so the border agent/mDNS/SRP share L2 with the devices and
  matter-server. This is what fixed Thread-device OTA-provider discovery. Full
  write-up: `infra/routeros/README.md` → "Matter over Thread across VLANs".
- **Sysctl gotchas** (all three bit us): the OTBR pod needs
  `net.ipv6.conf.all.forwarding=1` **and** `net.ipv6.conf.net1.accept_ra=2`
  (forwarding makes the kernel ignore RAs, which strips net1's addresses and
  the routes to the infra prefixes); matter-server needs
  `net.ipv6.conf.net1.accept_ra_rt_info_max_plen=64` to accept the OTBR's
  RFC 4191 Route Information Option. k0s allows no unsafe sysctls, so all three
  are set by **privileged init containers** (`securityContext.sysctls` →
  kubelet `SysctlForbidden`).
- **RouterOS**: OMR route is static to the OTBR pod's net1 link-local
  (`fd85:2657:315b:1::/64 via fe80::a430:ff:fe10:300d%vlan30-iot`) — RouterOS
  ignores RIOs, so it never learns the OMR from RAs. `clients -> OMR`/OTBR
  firewall allows moved from vlan10 to vlan30. The OMR prefix is minted by the
  border routing manager and persists in the OTBR `/var/lib/thread` PVC.
- **HA zeroconf binds only the default interface by default.** HA's `network`
  integration auto-enables only the default-route adapter (`eth0`/Cilium); the
  multus VLAN interfaces are `enabled=false, auto=false`. Result: HA's mDNS
  never left `eth0`, `/config/thread` discovered **no** border router, and
  `thread/discover_routers` returned `{}`. Fix: enable the VLAN adapters
  (Settings → System → Network, or the `network/configure` websocket) and
  restart HA so zeroconf rebinds: `configured_adapters: ["eth0","net1","net2","net3"]`
  in `/config/.storage/core.network`. This is HA **state, not GitOps** —
  re-apply on a rebuild. Side effect: HA then surfaces discovery from every
  VLAN (lots of new "Discovered" entries).
- **HA's preferred Thread border agent is not auto-replaced.** A new OTBR
  (different border agent ID) leaves `thread.datasets` pointing at the old
  one — `_async_maybe_update_preferred_border_agent` only refreshes when the
  agent ID matches. Set it via the `thread/set_preferred_border_agent`
  websocket command (or the Thread panel) after moving a border router.

### 2026-09-23 — degoog replaces searxng (search + AI search)

- **SearXNG → Degoog** (`apps/default/degoog`). The old `searxng`
  HelmRelease/ExternalSecret/OCIRepository are gone; `default` now points at
  `./degoog/ks.yaml`. Degoog is a Bun/TS aggregator (AGPL-3.0, "stable beta"
  v0.26.0). Chosen because AI tooling was never wired to SearXNG and Degoog
  ships a first-class **MCP sidecar**; the SearXNG JSON shape is still
  available for compatibility. Commit `bc99aade`.
- **Engines and settings live on the PVC, not in Git.** A first cut preseeded
  a curated engine set with a `seed` init container (pinned commit `60d2708`
  of `degoog-org/official-extensions` copied into `/app/data/engines/`, plus
  one-shot `default-engines.json` / `server-settings.json`). It was removed
  and the PVC nuked (`374deca7`) — Degoog's store UI is the intended setup
  path and the seed fought it. `/app/data` is the source of truth: add the
  store repo in the UI (`https://github.com/degoog-org/official-extensions.git`),
  install/enable engines there. Do not seed the PVC.
- **Engine recommendations** (from testing, for when installing in the UI):
  web = Brave (HTML), Bing, DuckDuckGo, Google CSE, Wikipedia, Reddit; news =
  Hacker News, Bing News; images = Bing Images, Openverse, Wikimedia Commons.
  Brave/Bing/Google CSE were consistent, DuckDuckGo/Wikipedia good, Reddit
  rate-limits often. **Startpage dropped** — it consistently returned an
  unsolvable Anubis `interstitial` from this network despite the engine's
  self-solving claim. Google HTML (4play transport), a custom-`cx` Google CSE,
  Brave API Search and The Guardian (keys) are opt-in.
- **Google CSE is NOT the paid JSON API.** Degoog's `google-cse` scrapes the
  embeddable "element" XHR endpoint (`cse.google.com/cse/element/v1`) with a
  `cx` — **no Google API key, no billing**. Works over plain `fetch`; returned
  20 real Google-ranked results in testing. The default `cx` is a shared
  AdSense-linked public engine (results are whatever it's configured for); set
  your own "search the entire web" `cx` for control.
- **Hermes compatibility shim**: Hermes' `searxng` provider hardcodes
  `/search?q=…&format=json`, but Degoog serves that shape at `/api/search`. The
  `compat` nginx sidecar rewrites `/search` → `/api/search`; `SEARXNG_URL` now
  points at `degoog.default.svc.cluster.local:8080`. No Hermes code change.
- **MCP sidecar** at `degoog.default.svc.cluster.local:4443/mcp`
  (cluster-only, no route) for LLM clients; `deep_search` left off.
- **Secrets**: settings-gate password from 1P item `degoog`, field `password`
  → `DEGOOG_SETTINGS_PASSWORDS`. It is **env-only** and read at container
  start, so after editing the 1P item the pod must be cycled — handled
  automatically since reloader landed (2026-09-24); an ExternalSecret refresh
  alone still does not update a running container. Keep the
  gate set on anything reachable — an unlocked instance lets anyone install
  extensions, which run code on the server.
- **Reverse proxy**: `DEGOOG_DISTRUST_PROXY` defaults to `1`, so behind Envoy
  every client shares the proxy IP for rate-limit/honeypot decisions and a
  429 shows up in the settings UI as "incorrect password". Set
  `DEGOOG_DISTRUST_PROXY=false` for a proxy we control (route is
  envoy-internal).
- **Gotchas**: app-template `persistence.<x>` has no `readOnly` key — put it
  on the `advancedMounts` entry instead. The app writes to a RWO PVC, so the
  controller uses `strategy: Recreate`. Hacker News is type `news`, not `web`,
  so it never feeds AI/API web searches — only the News tab. `searxApiEnabled`
  defaults off, so enable "Serve the SearXNG API shape" in Settings → Server
  or the compat shim returns Degoog's native shape (still has `content`).

### 2026-09-24 — memory audit + local LLM gateway (LiteLLM/Ollama)

**Memory audit (31Gi, no swap).** `MemAvailable` was 3.8Gi with
`Committed_AS` 37.9Gi while PSI stayed 0.00 — no stalls yet, but no spike
headroom either. Three findings, all fixed (commit `e382efd0`):

- **ZFS ARC was effectively uncapped.** `zfs_arc_max=0` is *not* "default
  50%" on OpenZFS 2.2+ — it means **all RAM minus 1Gi** (`c_max` was 30Gi on
  this box). ARC held 8.1Gi for an 11Gi pool. ARC is *not* page cache: it
  counts as **used**, and the OOM killer fires before ARC shrinks. Capped at
  4Gi via `/etc/modprobe.d/zfs.conf`.
- **`kopiur-webhook` leaked to 1.8Gi** against a 64Mi request with no limit,
  over 14d. The chart's own docs say the webhook "does no kopia work, so it
  stays light" and suggests a 512Mi limit — so this is a bug worth reporting
  upstream. Capped at 512Mi; it recycles instead of eating the node.
- **No swap + 17.7Gi `Inactive(anon)`** — idle anonymous memory the kernel
  cannot reclaim without swap. Added a **4Gi zram** device (`lzo-rle`; **lz4
  is not in the Flatcar kernel's crypto API**, only `lzo-rle`/`lzo`).

Also capped `rustfs` (1536Mi; was uncapped at ~860Mi) and `cilium-agent`
(1Gi; was uncapped at ~430Mi). Result: `MemAvailable` 3.8Gi → **8.8Gi**, plus
a 4Gi swap backstop.

Gotchas from the audit:

- **Identify a container process properly.** `ps` showed a 1.8Gi
  `/usr/local/bin/app` owned by `nobody` that looked like degoog. Map it via
  `/proc/<pid>/cgroup` → `kubepods/…/pod<UID>` → match the UID against
  `kubectl get pods -A -o json`. It was kopiur-webhook; degoog was fine.
- **Ignition only runs on first boot.** Butane changes pin the ARC cap and
  zram for a *future reprovision*, but a plain reboot loses anything applied
  live with `echo > /sys` or `modprobe`. Both were also written to the running
  host (`/etc/modprobe.d/zfs.conf`, `zram-swap.service` + `systemctl enable`).
- Per-pod numbers come from cgroup v2 `memory.current`/`memory.peak` under
  `/sys/fs/cgroup/kubepods/{burstable,besteffort}/pod*/` — peak vs request is
  where the surprises are (radarr peaked 6.6x its request; helm-controller 13x).

**Local LLM gateway.** New `apps/default/litellm` — one OpenAI-compatible
endpoint (`litellm.default.svc.cluster.local:4000`, UI at
`litellm.waltr.tech`) fronting ollama + OpenRouter + speaches. Operationally
documented in [`docs/local-llm.md`](docs/local-llm.md); the lessons:

- **ollama's OpenAI endpoint silently DROPS `think`.** Only the native
  `/api/chat` honours it (verified all three paths). So *any* thinking model
  reached through LiteLLM thinks unconditionally — 500-1500 tokens of preamble
  per reply, i.e. 20-60s of dead air, which reads as "broken". Workaround:
  rebuild the model with the nothink generation prompt baked into its template
  (`sed` on `ollama show --modelfile`), which is how `qwen3-1.7b-nothink`
  exists. Putting `/no_think` in the prompt does **not** work — the template
  injects an empty think block; the model does not read the text token.
- **MiniCPM5-2B was the wrong model for chat, right for decisions.** It's the
  smallest *useful* decision model (SemIf's ladder: 0.686 balanced accuracy vs
  Qwen3.5-4B's 0.813) — but a reasoning model at 2B on CPU. Dropped from chat;
  weights pruned. Keep the distinction in mind before re-adding.
- **`acon96/Home-FunctionGemma-270m` loops forever on ollama** — it repeats the
  same `<start_function_call>` until `num_predict` runs out. The GGUF's
  template emits the end token as *text*, so nothing stops generation, and
  270M is too small to recover from re-prompting. Pruned. The GGUF-download
  init container went with it. Expect the same class of problem with any
  acon96 GGUF until ollama parses FunctionGemma's format.
- **`roryeckel/wyoming_openai` is the opposite direction to its name** — it's
  a *Wyoming server* fronting OpenAI backends, not an OpenAI shim for Wyoming
  services. LiteLLM cannot front the wyoming-* pods (TCP protocol), so audio
  is a **speaches** sidecar: a second copy of whisper/piper, bounded by
  `STT_MODEL_TTL=300`. Consolidation path (bridge + delete wyoming-* pods) is
  noted in the release comments.
- **1Password Connect caches vault contents.** A newly created item is
  invisible to ESO ("key not found in 1Password Vaults") until the connect pod
  is restarted. Force ESO after: `kubectl annotate externalsecret <n>
  force-sync=$(date +%s) --overwrite`.
- **HA 2026.9 ships a native LiteLLM integration** (conversation agent,
  auto-discovers models from `/v1/models`). HA's own OpenAI integration is
  hardcoded to OpenAI with no base-URL option, so this is the supported path.
  It's config-flow only, so it lives in `.storage` on the HA PVC — not in Git.
- **hermes config is re-seeded from a ConfigMap by an init container on every
  pod start.** Editing the ConfigMap does not roll the pod by itself. Fixed
  properly on 2026-09-24 by deploying **`stakater/reloader`** (`8761e796`): the
  repo had carried `reloader.stakater.com/auto` annotations on 13+ manifests
  with nothing watching them. Reloader now rolls hermes (and litellm, degoog,
  home-assistant, ...) when their config or secrets change, so the
  manual-pod-cycle footguns recorded earlier are resolved. Verified with a
  throwaway configmap-change test in a scratch namespace.

**Expectations on this hardware.** Generation speed is memory-bandwidth bound:
`tok/s ≈ bandwidth / model_size`. An i9-13900H gets ~60-70GB/s effective, so a
1.6GB Q4 model lands at ~30 tok/s measured — that's the ceiling, not a tuning
miss. The Iris Xe iGPU shares the same system RAM, so it buys ~1.3-2x at most.
A discrete GPU is the only real fix; smaller models (1.7B) are the free one.

### 2026-09-25 — direct play: TRaSH prevention + Unmanic remediation

The library transcoded on nearly every play. Audit from Jellyfin's own
`MediaStreams` (5,900 items): **27 % used a video codec no client can direct
play** (mpeg4/XviD 1,448, msmpeg4v3 108, theora 161), 1,553 were AVI, and ~700
streams used audio most clients cannot decode (dts 297, truehd 11, opus 362).
Full write-up and reproduce steps: **`docs/jellyfin-direct-play.md`**.

**Prevention (Recyclarr, `72cbb61d`).** The profile the library actually uses,
`HD-1080p` (id 4), was unmanaged — only `WEB-2160p (Combined)` was in the
config, and the Radarr half used **Sonarr's trash_ids**, so Radarr had *zero*
custom formats and logged `Invalid trash_id` every night. Both apps now manage
`HD-1080p` by explicit `name` (343 movie / 80 series assignments survive),
`upgrade: false` so adopting the TRaSH quality set does not trigger a mass
re-download, and the audio custom formats are scored **inverted from TRaSH's
defaults**: TRaSH rewards lossless (TrueHD ATMOS +5000, DTS-HD MA +2500, AAC
then only +1000) because it assumes a receiver doing passthrough, but here
DTS/TrueHD/FLAC/PCM force a server-side audio transcode.

**Remediation (Unmanic, `5ea255f0`).** Standing **CPU-only** worker — the iGPU
is an exclusive DRA device, so a GPU worker would force Jellyfin offline;
x264 veryfast is ~49.6× realtime here. `ghcr.io/unmanic/unmanic` (the app's own
registry, digest-pinned), 2 workers, 4-core cap, 5Gi config + 50Gi cache PVCs,
TV + Movies libraries.

The trap worth remembering: **`unmanic/libs/filetest.py` breaks on the first
plugin that returns a verdict, and plugins execute in
`LibraryPluginFlow.position` order — not the order `POST /plugins/flow`
reports.** The ffprobe gate (`limit_library_search_by_ffprobe_data`) only ever
sets `add_file_to_pending_tasks = False`; put it last and it never runs, so
`video_transcoder` votes first and *every* H.264/HEVC file gets queued. Gate
first, `add_all_matching_values: false`. Caught on a probe file with workers
paused, so nothing was re-encoded.

Also: `number_of_workers` was `null` — the `NUMBER_OF_WORKERS` env alone did
not create workers. Unmanic's own schema examples point at
`Josh5/unmanic-plugins` (the author's *personal* repo, 10 plugins); the official
feed is `Unmanic/unmanic-plugins` (56). Unmanic refuses to delete its
"default" library, so that row was repurposed as TV rather than duplicated.
Output profile: libx264 veryfast CRF 20 + AAC (channels preserved) → MKV, with
`notify_sonarr`/`notify_radarr` (`rename_files: true`) so the *arr apps re-read
MediaInfo. Validated: 216 MB XviD/MP3 → 151 MB H.264/AAC MKV.

Retired alongside this: the nightly TV-bloat CronJobs and their now-dead
`TranscodeQueueEmpty` Alertmanager route (`c354be8e`).

### 2026-09-25 (later) — non-English releases: audit + guard

Making every Recyclarr-managed profile `upgrade.allowed: true` (`8da46195`) —
the library is curated, not an archive — had an unintended side effect worth
watching: Sonarr started re-searching everything, and the downloadathon pulled
**four TRUEFRENCH Bluey episodes**. Full write-up:
**`docs/jellyfin-language-filtering.md`**.

**Audit.** Jellyfin's `MediaStreams` over 6,307 items found exactly **8** with
foreign-only audio: Bluey S01E06/E11/E12/E13 (`fre`), *Dead Space: Downfall*
(`ger`), *The 24 Hour War* (`war` — a bogus tag, audio is English),
*Belle de Jour* (`fra`) and *Malena* (`ita`) — the last two are correct,
they are original-language films. The 275 items tagged `unk` were resolved by
**ASR**, not ffprobe: `unk` is written into the file's stream tag, so ffprobe
just echoes it back. Sampling 30 s from each and transcribing via
`wyoming-whisper` gave min englishness 0.143 / median 0.571 / **zero below
0.10** — all English.

**The mechanism** (Sonarr history, Bluey S01E06): correct English BluRay
*grabbed* 19:42 → *downloadFailed* 19:47 → `Bluey.S01E06.TRUEFRENCH…-FTMVHD`
*grabbed* 19:48 → imported 19:59. Nothing objected to the language.

**Lessons.**
- **Sonarr v4 quality profiles have no `language` field at all** — the API
  returns only `cutoff, cutoffFormatScore, formatItems, id, items,
  minFormatScore, minUpgradeFormatScore, name, upgradeAllowed`. Language is a
  custom-format concern now, not a profile setting.
- Sonarr *does* auto-create a `Language: Not Original` CF (`-10000`, on profile
  4) and it rejects `TRUEFRENCH` correctly **now** — but it did not at grab
  time, so it is not sufficient on its own. Radarr's equivalent
  (`Original Language (English) is wanted, but found German`) worked fine.
- **A release profile is the guard that actually holds.** `Block Non-English
  Releases` in both apps, `tags: []` (empty ⇒ all series/movies), `ignored:
  TRUEFRENCH VFF VFQ VOSTFR SUBFRENCH DEUTSCH CASTELLANO LATINO ITALIAN.DL
  SPANISH.DL PORTUGUESE.DL RUSSIAN.DL DUTCH.DL`. Bare `FRENCH`/`GERMAN`/`ITALIAN`
  are **excluded on purpose** — these are substring matches and would block
  *The French Connection* / *The Italian Job*. So is `MULTI`; most of the
  working Bluey library is `MULTI` **with** English.
- **Release profiles are not Recyclarr-managed**, so they live only in the app
  databases — a config wipe loses them. Recreate recipe is in the doc.
- Filename grepping for language words is worthless here: 25 hits, **all**
  episode titles ("Passengers and Polish", "The French Mistake", "Turning
  Japanese").
- `kubectl exec` **without `-i` forwards no stdin** — a `while read` loop fed
  that way silently produced zero rows and looked like a probe bug.

Also retagged *The 24 Hour War*'s audio stream `war` → `eng` in place
(`-map 0 -c copy -metadata:s:a:0 language=eng`, no re-encode).
*Dead Space: Downfall* is deleted but not yet replaced: every English release
Radarr finds is blocklisted, dead, or under the 3.7 GB profile size floor.
Left monitored so RSS picks it up if one appears.

### 2026-09-26 — resilver complete; audio loudness normalization

**The pool is healthy again.** `tank` is `ONLINE`: the `sde1` replacement
resilvered **2.18 T in 21:01:14 with 0 errors**, finishing 02:14:49. It had been
running at 22.8 MB/s while SAB par2-repair, two Unmanic transcodes and Jellyfin
reads all fought for the same spindles — killing the two transcodes and pausing
Unmanic dropped node load 8.8 → 4.85. (Note the resilver issue rate barely moved
when they stopped, 22.9 → 23.3 MB/s; the scan was already the limit, so the
real win was the CPU/IO headroom for everything else, not a faster resilver.)
Unmanic was resumed once the pool was clean.

**Audio loudness normalization** enabled on `audio_transcoder` for both
libraries (TV id 1, Movies id 3) — `loudnorm=I=-16:TP=-1.5:LRA=11`, riding along
on files the flow already re-encodes to AAC 192k. Details, including why
`normalise_aac` was rejected (I=-24/LRA=7 would squash film dynamics, AAC-only,
and no bitrate setting so ffmpeg falls back to ~128k):
**`docs/jellyfin-direct-play.md`**.

**The lesson:** `normalize_audio_volume` is a hidden `sub_setting` and is
inert on its own — in `plugin_stream_mapper.py` the loudnorm append lives
*inside* `if enable_smart_audio_filters:`. Flipping it alone returned
`{"success": true}` and changed nothing. Both flags must be set. Same failure
signature as the gate-ordering trap from 2026-09-25: a plugin setting that
reports success while doing nothing.

Measured before/after on a quiet rip: `I Love Lucy S05E18 [SDTV][MP3 2.0]` is
**-18.5 LUFS** in, **-15.2 LUFS** out — a gentle correction, not a re-master.

### 2026-09-26 (later) — log system: VictoriaLogs + Fluent Bit

Driven by "review the last 24h of Home Assistant logs" and finding that the only
tool available was `kubectl logs --since=24h`, which returned **five lines**
because HA emits WARNING+ to stdout only — and which cannot see anything before
the current pod (`home-assistant.log` and the recorder DB are on the HA PVC, and
this agent deliberately has no `pods/exec`). Cluster-wide retention was the fix,
not a HA-specific shim.

**Chosen: VictoriaLogs single + Fluent Bit**, both as OCIRepository charts under
`apps/o11y/`. Operating doc: **`docs/logging.md`**.

- **Memory is the whole design constraint.** The node runs 31Gi with no disk
  swap and ~6Gi `MemAvailable` after the 2026-09-24 audit, so the log store had
  to fit in a fraction of what Loki needs. VictoriaLogs keeps its full-text
  index in the same files as the data (no memcached, no boltdb-shipper cache,
  no compactor tier, no separate index store); requests **64Mi**, capped at
  **256Mi**. Fluent Bit replaces Vector Agent as the collector for the same
  reason — ~30-50Mi versus ~150-250Mi for the same tail-and-ship pipeline.
- **The VictoriaLogs chart ships Vector and enables it by default**
  (`vector.enabled: true`, chart dependency, role Agent). Left on, it would tail
  the same container logs Fluent Bit already ships and double both the collector
  memory and every ingested byte. Explicitly disabled.
- **`server.fullnameOverride: victoria-logs`** — without it the generated Service
  is `victoria-logs-victoria-logs-single-server`, and that name has to appear in
  two other files (the Grafana datasource URL, the Fluent Bit output host). One
  pin, two short names.
- **Retention is age *and* disk:** `14d` plus `retentionDiskSpaceUsage: 8Gi`, so
  a log burst cannot fill the node's only OS disk. The chart's `vlogs.args`
  template `fail`s outright if none of the three retention knobs is set.
- **`Keep_Log On`** in the Fluent Bit `kubernetes` filter is load-bearing. The
  chart default (`Off`) drops the `log` key for any record that parses as JSON,
  which would leave `_msg_field=log` pointing at nothing — i.e. empty message
  bodies for exactly the structured logs worth reading.
- **Grafana needs the plugin installed.** VictoriaLogs is not a Loki-protocol
  datasource, so `GF_INSTALL_PLUGINS: victoriametrics-logs-datasource 0.32.0`
  was added to the Grafana CR (`>=10.4.0` per the plugin manifest; Grafana here
  is 13.1.3). It installs into `/var/lib/grafana/plugins`, which is the
  grafana-data PVC, so `readOnlyRootFilesystem: true` stays on. Pinned, not
  `latest` — an unpinned plugin would change on the next Grafana restart with no
  diff in Git.
- **Buffering is memory-only** (`Mem_Buf_Limit 2MB`, `Retry_Limit 5`): the
  trade is that a collector restart can drop the few lines in flight, versus
  another hostPath and unbounded disk on the OS NVMe.

**Not collected, deliberately:** host/kubelet journald (would need
`/var/log/journal` from the host), and HA's own file log + recorder DB. Container
stdout for every pod is.

**Verified before commit:** both charts rendered with `helm template` using the
values extracted verbatim from the committed HelmReleases (VL 0.12.3 → Service +
StatefulSet + ServiceMonitor named `victoria-logs`; Fluent Bit 0.58.2 →
SA/ConfigMap/ClusterRole/Binding/Service/DaemonSet named `fluent-bit`), and
`kustomize build` clean on both app dirs, the o11y group and the Flux root.
Not verified in-cluster — the PR is the review point.

**konflate review on PR #870** raised two cautions; both are handled in the same
branch, and the second is the one worth remembering.

- *New cluster-wide ClusterRoleBinding* — it is the chart's own ServiceAccount
  role: `get`/`list`/`watch` on `pods` and `namespaces` only, no secrets, no
  `nodes`/`nodes/proxy` (`rbac.nodeAccess`/`eventsAccess` stay off). Cluster-wide
  is required — the `kubernetes` filter enriches records from every namespace.
  Now stated in the HelmRelease comment and `docs/logging.md`.
- *`flush`/`logLevel` set as values no chart template consumes* — correct, and
  subtle. Both keys exist in the chart's `values.yaml`, but **no template reads
  them**: only the chart's *default* `config.service` string references them.
  Because we override that string, the override renders correctly (`flush: 7` →
  `Flush 7`, verified) while depending on templating inside an overridden value —
  a shape that would break silently on a chart refactor. Both are now literals in
  the string; `metricsPort` stays a value because the pod template really does
  read it. **Lesson: a value that renders is not proof the chart defines it —
  check the chart's templates, not the rendered output.**

**Bug caught in production on merge (2026-09-28).** The first reconcile of the
merged PR crashlooped: `invalid value "8Gi" for flag
-retention.maxDiskSpaceUsageBytes: strconv.ParseFloat: parsing "8Gi": invalid
syntax`. `retentionDiskSpaceUsage` is passed verbatim to that flag, and
VictoriaMetrics size flags take `GiB`, not Kubernetes' `Gi` — so the pod exited
at flag parse, the StatefulSet went `Failed`, the HelmRelease stalled five
minutes, and Fluent Bit (declared `dependsOn` the store) never installed.
Fixed to `8GiB` in the same files.

**Lesson: `helm template` proves a value reaches a template, never that the
program on the other end accepts it.** Unit strings are the sharp edge — K8s
quantities (`8Gi`) and VictoriaMetrics byte sizes (`8GiB`) look interchangeable
and are not, and a bad one is a crash loop rather than a validation error.

### 2026-09-29 — shared family calendar: Radicale + CalDAV, Remind as a read-only feed

Driver: two phones on two platforms (iPhone + Android), the calendar visible in
Home Assistant, and the `remind` CLI's reminders visible inside it. Operating doc:
**`docs/calendar.md`**.

**Chosen: Radicale 3.8.1 in the cluster**, one shared `Family` calendar, one
personal calendar per person (each mirrored into the other's principal read-only),
and a read-only `Remind` feed. CalDAV is the only protocol all three consumers
speak natively — iOS Calendar needs no app, Android needs one (DAVx⁵), and HA's
core `caldav` integration exposes a calendar entity with `CREATE_EVENT`, so
automations can add events too.

- **mTLS was researched and rejected, not skipped.** Cloudflare *can* do it
  (edge mTLS on any plan with a Cloudflare-managed CA, and `Client-Cert`
  RFC 9440 forwarding to the origin via Transform Rules) and DAVx⁵ supports
  client certificates. iOS Calendar.app does not: Apple's CalDAV payload has
  exactly seven fields and no certificate field, and there is no cert picker in
  the account UI. The only Radicale-side bridge is `http_x_remote_user`, which
  disables Radicale's own auth and trusts a header — with a second (in-cluster)
  route to the same pod, that is unauthenticated calendar for anything on the LAN.
  Public hostname + per-account bcrypt passwords was accepted instead.
- **Sharing is by `map`, not by a rights file.** Upstream's own docs: any rights
  backend other than `owner_only` means collections outside `/USERNAME/` are never
  auto-discovered, and every phone discovers calendars by PROPFIND on its own
  principal. `rwaltr/family` is therefore presented inside `sam`'s and
  `home-assistant`'s principals, and both personal calendars are mirrored
  read-only (`r`) into the other person's principal *and* into HA's — only Family
  is writable by a non-owner. Seed the rows, do not create them through
  `/.sharing/v1/map/create`: the API hard-codes `EnabledByUser=False,
  HiddenByUser=True` for a share to another user, so the recipient has to accept
  it in the WebUI before it appears — seeded rows skip that and a brand-new client
  discovers everything on its first PROPFIND.
- **The init container is what makes it declarative.** Radicale's storage is
  plain files: `bootstrap.sh` writes the four collections' `.Radicale.props` and
  seeds `collection-db/sharing.csv`, fill-gaps-only, so the shares resolve before
  any client has connected and nothing a phone writes is ever clobbered. The
  seeded JSON and CSV are byte-for-byte what `MKCOL` and
  `POST /.sharing/v1/map/create` produce — hand-write either and a wrong byte
  doesn't crash, the share just never appears.
- **One VEVENT per resource.** rem2ics emits a single multi-event `.ics`, and
  Radicale (RFC 4791 §4.1) rejects it: HTTP 400, "Multiple VEVENT components with
  different UIDs in object". Hence `scripts/remind-to-caldav.py` — split per UID,
  VTIMEZONE copied into each resource, stale resources deleted. It also had to
  percent-encode UIDs in paths: rem2ics UIDs are `<hash>@<hostname>`, Radicale
  encodes the `@` in hrefs, and comparing the raw href against the wanted UID made
  every run delete the whole feed.
- **app-template PVC naming, again.** A lone `persistentVolumeClaim` renders as
  plain `<fullname>`; the `<fullname>-<key>` form only appears once a second PVC
  exists. `forceRename: radicale-collections` pins it, because an unpinned name
  would orphan the calendar data on a chart refactor — and the kopiur policy
  references the PVC by name.
- **app-template probes are silently ignored unless `custom: true`.** A
  `spec.httpGet` under liveness rendered as a plain `tcpSocket` probe; ditto
  startup. Set `custom: true` or the spec block is decoration.
- Remind stays the source of truth and the `.reminders` file stays off Git on the
  workstation; only rendered events are uploaded, by an account that can write to
  nothing else. Conversion is lossy by design (evaluated form; `OMIT`/`TRIGGER`/
  `BEFORE`/`SKIP` flattened; the `%"summary%description"` MSG form is passed
  through as literal text).

**Owner step before this works:** one 1Password field per account in item
`radicale-secret` (`rwaltr`, `sam`, `ha` → `home-assistant`, `remind-export`)
holding a long random password. Those are the credentials clients type in; the
init container bcrypts them into the htpasswd file at every start, so there is no
hand-maintained hash blob to drift — the first version of this app kept one in
the item's notes, it disagreed with these fields, and every client got a 401.
The pod does not start without the item. The HA
integration itself is a UI step — HA config entries live in `/config/.storage`, and
the `config/` directory in this repo is a mirror, not a mounted source.

### 2026-10-02 — external-dns v0.22.0 annotation-prefix change: public records vanished

Silent, high impact. Jellyfin, Home Assistant, Immich, Radicale, Tesla key,
konflate and flux-receiver all lost their public Cloudflare records — the
hostnames stopped resolving from outside the LAN. Everything behind the gateway
was healthy the whole time (`curl --resolve <host>:443:10.10.100.12` returned
200/302 on every one).

Cause: the automated chart bump external-dns 1.21.1 → 1.22.0 (PR #825), which
ships external-dns v0.22.0. That release changed the default
`--annotation-prefix` from `external-dns.alpha.kubernetes.io/` to
`external-dns.kubernetes.io/` (upstream #6703). The `envoy-external` Gateway
carried `external-dns.alpha.kubernetes.io/target: external.waltr.tech`; v0.22.0
ignored it, so the `gateway-httproute` source fell back to the Gateway's
`status.addresses` — the private dual-stack LB VIPs (10.10.100.12 /
fdad:207a:f1ab:100::12). Cloudflare rejects a *proxied* record pointing at a
private IP (`9003: Target 10.10.100.12 is not allowed for a proxied record`),
the whole DNS batch fails, and `--policy=sync` had already deleted the
previously correct CNAMEs, so nothing was left to resolve.

Fix: use the new prefix on the Gateway `target` annotation. The
`spec.infrastructure.annotations` hostname annotation is not read by the
`gateway-httproute` source at all (Envoy Gateway copies it onto the generated
envoy Service); `external.waltr.tech` itself is published by the
cloudflare-tunnel DNSEndpoint (crd source). Upstream ships
`--enable-legacy-annotation-prefix` as a migration stopgap, but these two
annotations were the only external-dns annotations in the repo, so re-prefixing
is the durable fix.

Lesson: a chart bump can carry a behavioural breaking change, not just a
version. Anything consuming external-dns annotations is coupled to that default
prefix.

### 2026-10-08 — Hermes: managed scope, so git pins config without receding

The agent's config was re-seeded from the `hermes-config` ConfigMap onto
`/opt/data/config.yaml` on every pod start. Because that file is also Hermes'
own mutable state, each restart discarded runtime accumulation —
`_config_version`, `command_allowlist`, `onboarding.seen` — so approvals had to
be re-taught after every roll.

Fix: use Hermes' built-in **managed scope** instead of a boot-time copy. The
ConfigMap is mounted read-only at `/etc/hermes-policy` and named by
`HERMES_MANAGED_DIR`; Hermes deep-merges it on top of the PVC config per leaf,
so pinned keys are resolved from git on every load while runtime state survives.
This step is additive — the boot-time seed is still in place and comes out
separately, one variable per roll.

Not `/etc/hermes`: that path holds the image-baked `image-provenance.json`, and
mounting over it would flip the runtime out of image-managed mode. Managed scope
is fail-open on a missing or malformed file, which is what makes it safe to roll
onto the live agent; the cutover was additionally A/B-verified as a no-op across
all 933 resolved keys first. Full notes in `docs/hermes-agent.md`.

### 2026-10-08 — FreshRSS deployed (feeds.waltr.tech, public)

New feed aggregator in `apps/default/freshrss/`. Picked over Miniflux and
CommaFeed for one reason that decides it on a single-node cluster: SQLite is the
default backend, so the app is one container plus two PVCs and adds no database
service to keep, back up and reconcile. Miniflux requires PostgreSQL (upstream
refuses a second backend); CommaFeed's Google Reader UI is closer to the original
but its client ecosystem is thinner. All three are actively maintained — FreshRSS
1.30.1 (2026-10-05), Miniflux 2.3.3, CommaFeed 7.3.2.

Two decisions worth recording:

- **Install is a browser step, not a manifest.** The image's headless hooks
  (`FRESHRSS_INSTALL` / `FRESHRSS_USER`) do install the instance but create no
  account, and FreshRSS ships `max_registrations` disabled — so a headless
  install would leave an instance reachable only through an in-pod
  `cli/create-user.php` (and `pods/exec` is deliberately not in this agent's
  RBAC). The first boot instead serves the web installer at `/i/`, which writes
  the SQLite config **and** the first admin account in one pass. Nothing to
  provision in 1Password, nothing secret in git.
- **The API is off after that install.** The web wizard never touches
  `api_enabled`, and `config.default.php` ships it `false`, so mobile clients
  (Reeder, NetNewsWire, FeedMe) will fail until *Allow API access* is ticked in
  the admin UI and a per-user API password is set. Not a bug — just not
  discoverable from the wizard.

Operational shape: root + writable root filesystem, because the entrypoint
rewrites `/etc/localtime`, php.ini and the Apache vhost in place and chowns
`data/`+`extensions/` to www-data before exec'ing Apache on :80 with an
in-container cron (`CRON_MIN: "11,41"`). Same call as degoog. The two PVCs mean
the kopiur component can't be used (string-level substitution over a
variable-length `sources` list) — hand-written policy, as with HA, with the mover
pinned to uid/gid 33 because `data/users/<user>/` is mode 0700 owned by www-data.
Probes hit `/i/`, which is the front controller in both states — installer before,
login form after — and renders inline rather than redirecting, so an anonymous
GET is a 200 either way. Public exposure via `envoy-external`; see
`docs/freshrss.md`.

### 2026-10-11 — Music Assistant disabled (deployed, never adopted)

- The server (`apps/default/music-assistant`, HA's `music_assistant`
  integration's backend) ran for ~3 weeks and was never used. Disabled the
  repo's way: the entry in `apps/default/kustomization.yaml` is commented out,
  exactly as `slskd` and `go2rtc` are. The app directory stays in-tree and
  uncommenting that one line is the whole revert — no manifests were deleted.
- **Pruning takes the config PVC with it.** Removing the `Kustomization` prunes
  the `HelmRelease`/`OCIRepository`, and the 5 Gi `music-assistant` PVC is
  Helm-owned, so it goes too (`slskd`/`go2rtc` PVCs are likewise absent from
  `kubectl get pvc -n default`). Nothing on the tank is touched: the library was
  a plain `hostPath` mount of `/var/tank/nas/library/music`, not a PVC, and the
  dataset is untouched by the prune.
- Its kopiur `SnapshotPolicy`/`SnapshotSchedule` (`H 2 * * *`) are pruned with
  it, so nightly snapshots stop. Snapshots already in the kopia repo are the
  recovery point if this ever comes back.
- **Out-of-band follow-up for rwaltr:** the `music_assistant` HA integration is
  runtime state in HA's own config (not in git) and still points at
  `http://music-assistant.default.svc.cluster.local:8095`, so it will log
  connection failures until it is deleted in the HA UI. The gatus endpoint is
  discovered from the HTTPRoute, so it disappears on its own.

### 2026-10-18 — Seerr published (seerr.waltr.tech, now public)

- Seerr (`apps/default/seerr`, the Jellyfin request portal) shipped on
  `envoy-internal` only, i.e. the same LAN-only group as the `*arr` tooling —
  reachable via k8s-gateway DNS inside the house, invisible from outside. It had
  never been offered a public record: `external-dns` runs
  `--gateway-name=envoy-external`, so a route attached to the internal gateway
  alone never triggers one, and `seerr.waltr.tech` returned NODATA publicly while
  Jellyfin/Immich/Calendar returned Cloudflare edge IPs.
- Fix is the single documented edit: add `envoy-external` to the route's
  `parentRefs` in `apps/default/seerr/app/httproute.yaml`, keeping the internal
  parent so on-LAN access is unchanged. No Certificate work — `tls-wildcard`
  already covers `*.waltr.tech` on both gateways — and no tunnel-side ingress
  rule: cloudflared serves the whole origin through `envoy-external`.
- **Exposure is deliberate, not a default.** The route is the only switch;
  unpublishing is the reverse edit and `external-dns` deletes the record. Seerr
  is public because it is a request portal rwaltr wants reachable off-LAN, not
  because the internal-only convention changed — the arrs (bazarr, sonarr,
  radarr, prowlarr, sabnzbd) and the rest of the internal set stay LAN-only.
- Remote access depends on Seerr's own authentication staying on. Nothing in the
  tunnel restricts who reaches the login page; the app's auth and Jellyfin
  sign-in are the only gate in front of it.
- Post-merge check: `scripts/public-dns-check.sh seerr.waltr.tech
  jellyfin.waltr.tech` should show two edge IPs for both, and
  `kubectl get httproute seerr -n default` should report two accepted parents.

### 2026-10-24 — Navidrome deployed (navidrome.waltr.tech, internal only)

- New music server in `apps/default/navidrome/` over the existing tank library
  (`/var/tank/nas/library/music`, the same host path jellyfin and the disabled
  music-assistant read). Chosen for the **Subsonic/OpenSubsonic API**: mature
  native clients on both phone platforms and for desktop, versus Jellyfin's
  music UX which is the weakest part of an otherwise fine app. No transcoding
  service, no database service — SQLite, one container, one PVC.
- **Library mounted read-only.** Navidrome only reads tags and artwork; write
  access on the host path is jellyfin's requirement (its re-encode plugin), not
  this app's. Host path, not a PVC: nothing on the tank is touched.
- **Config is env-only and the app creates no config file.** Verified against
  the 0.64.2 binary locally (boot + full scan + shutdown, non-root, with
  `ND_ENFORCENONROOTUSER=true`): no `navidrome.toml` is written, nothing lands
  outside `ND_DATAFOLDER`, and `scanner.schedule` defaults to disabled — the
  inotify watcher is what notices new files. Generated JWT secrets live in the
  SQLite DB on the PVC, which is why the root filesystem can stay read-only
  (with an emptyDir on `/tmp` for ffmpeg/scanner scratch) and why the kopiur
  snapshot covers sessions as well as the index.
- **No secret, nothing to provision in 1Password.** Navidrome serves its own
  signup form while it has no users; the first account created becomes the
  admin. Same shape as FreshRSS: the deploy is not complete until that browser
  step is done. `docs/navidrome.md` carries it.
- `/ping` is chi's heartbeat middleware — 200, no auth, answers before any user
  exists — so liveness and readiness both use it rather than the default
  `tcpSocket`, which only proves something is listening.
- **Not published.** The route carries `envoy-internal` alone; adding
  `envoy-external` is the whole publication step. Held back on purpose — a
  public music server puts the login page on the open internet with Navidrome's
  own auth as the only gate — so this is a question for rwaltr, not a default.
- kopiur `SnapshotPolicy`/`SnapshotSchedule` at `H 1 * * *`, the one unused
  night hour, on PVC `navidrome-data`.
- Post-merge check: `kubectl get hr,pvc,httproute -n default | grep navidrome`
  and `kubectl get pvc -n default navidrome-data`; the gatus endpoint appears
  from the HTTPRoute on its own.

### 2026-10-24 (later) — Navidrome published (navidrome.waltr.tech, now public)

- The deploy above shipped internal-only, with publication left as a question
  rather than a default. rwaltr asked for it public after configuring the admin
  account, so the route in `apps/default/navidrome/app/helmrelease.yaml` now
  carries **both** parents: `envoy-internal` (unchanged on-LAN path) and
  `envoy-external`.
- No Certificate and no tunnel work: `external-dns` runs
  `--gateway-name=envoy-external` and writes the record from the route, and the
  `tls-wildcard` Certificate already covers `*.waltr.tech` on both gateways.
  The parentRef **is** the publication step, in both directions.
- **The gate is the app's own auth.** Public traffic terminates TLS at
  Cloudflare's edge, so nothing declared in `infra/k8s` restricts *who* reaches
  the login page — a `ClientTrafficPolicy`/IP allowlist on `envoy-external`
  would cover LAN and tailnet clients only. Navidrome's own login plus the
  Subsonic credentials are the access control, and that is the recorded
  intent of this exposure.
- The first-run step is done: the pod log shows `Creating initial user
  user=rwaltr` and a NavidromeUI player registration, so the admin exists in the
  `navidrome-data` PVC and a rebuild from manifests + a PVC restore does not
  repeat it.
- Still internal-only, deliberately and unaffected: the arrs (bazarr, sonarr,
  radarr, prowlarr), sabnzbd, home-assistant, and the rest of the LAN set.
- Post-merge check: `scripts/public-dns-check.sh navidrome.waltr.tech` must
  return Cloudflare edge IPs (not NODATA), and
  `kubectl get httproute navidrome -n default` must report **two** accepted
  parents. A curl from this pod hits the internal gateway and proves nothing
  about the public path.

### 2026-10-29 — openebs chart moved off the deprecated charts-mirror

- `infra/k8s/kyz/apps/openebs/openebs/app/ocirepository.yaml` pulled
  `oci://ghcr.io/home-operations/charts-mirror/openebs`. That mirror is a
  stop-gap that **deprecates a chart the moment upstream publishes OCI and prunes
  it 6 months later** (`home-operations/charts-mirror#330`, "Official OCI chart
  exists upstream", merged 2025-11-22). The prune landed 2026-10-28: every fetch
  returned `DENIED: requested access to the resource is denied`, the OCIRepository
  went `FetchFailed`, and because the `openebs` Kustomization has `wait: true` it
  never became Ready.
- Blast radius was the whole `dependsOn` graph: 19 Kustomizations reported
  `dependency 'openebs/openebs' is not ready` — all 18 apps in `apps/default`
  (degoog first among them) plus openebs itself. The workloads kept running the
  already-applied revision; only reconciliation was blocked.
- Fix: point at the upstream chart, `oci://ghcr.io/openebs/charts/openebs`, tag
  unchanged (4.4.0). Verified with `helm template` against the upstream artifact
  before committing — it renders the same `openebs-hostpath` StorageClass,
  CRDs and localpv provisioner Deployment the mirror copy did.
- **Lesson**: every `charts-mirror` OCIRepository is on a finite clock. The repo
  keeps one other (`network/external-dns`, still published) and it must move to
  upstream OCI as soon as external-dns ships one.

### 2026-10-29 — kopiur deep-verify scratch PVC had no storage class

- #953 turned on `verification:` for every backed-up PVC. The first scheduled
  deep run created 20 Jobs and 20 scratch PVCs, all of which stuck `Pending`:
  `no persistent volumes available for this claim and no storage class is set`.
- Cause: `capacity` alone on `verification.deep` leaves the scratch volume's
  **generic ephemeral PVC** with an empty `storageClassName`, which means "use
  the cluster default" — and this cluster deliberately has none
  (`localpv-provisioner.hostpathClass.isDefaultClass: false`, so
  `openebs-hostpath` is never the default). The kopiur CRD documents exactly
  this: *"StorageClass for the ephemeral scratch PVC; absent uses the cluster
  default"*.
- Fix: set `storageClassName: ${KOPIUR_VERIFY_SCRATCH_CLASS:=openebs-hostpath}`
  in `components/kopiur/backup/snapshotpolicy.yaml`.
- **Lesson**: on a cluster with no default StorageClass, every PVC-shaped
  object — including a generic ephemeral volume the CRD creates for you —
  needs its class stated explicitly. `hostpathClass.isDefaultClass: false` is
  the right call for safety, but it makes silence a failure mode.
- The 20 already-Pending Jobs keep their unbound PVCs; they do not heal when the
  component changes. They clear on the next deep-verify cycle, or with
  `kubectl delete job -n default -l 'app.kubernetes.io/component=verify'`
  (`hermes-pod-restart` gained `delete` on `jobs` for exactly this).
- **Two of the twenty were not the component at all.** `freshrss` and
  `home-assistant` hand-write their `SnapshotPolicy` (two source PVCs; a
  string-level `postBuild.substitute` cannot express a variable-length `sources`
  list), so they do not inherit component edits and their scratch PVCs stayed
  unbound after the component was fixed — the same one-liner has to be applied on
  both sides. `find infra/k8s/kyz/apps -name 'kopia.yaml'` is the enumeration;
  the two by-hand policies already carry a "keep the two in step" comment and it
  was still missed.
- Verification in full: source-controller's *first* fetch of the upstream openebs
  artifact failed with `failed to extract the first layer from artifact: ... dial
  tcp [2606:50c0:8000::154]:443: i/o timeout` — an IPv6 dial into the ghcr CDN,
  which this cluster can never complete (dual-stack over ULA, no v6 delegation).
  The identical token → manifest → layer fetch succeeds from a pod here, and a
  `delete pod -l app=source-controller` (forcing an immediate re-reconcile) made
  it succeed on the first attempt, so it was a stalled dial and not a broken
  chart source. 53/53 Kustomizations Ready afterwards.

### 2026-10-30 — kopiur quick verification fails for policies whose source never changes

- Four policies — `esphome`, `matter-server`, `wyoming-piper`, `wyoming-whisper` —
  failed quick verification on *every* run from the day `verification:` landed,
  while the other sixteen passed. The four are exactly the policies whose
  snapshot content is byte-identical run after run (one distinct `sizeBytes`
  across all fifteen retained snapshots each; every other policy has several).
- The mover's failure is `successExpr` returning false, not a kopia error. Its
  `quick_coverage` fills `stats.files` from the manifest's `stats.fileCount`
  (`crates/mover/src/main.rs`). In kopia v0.23.1 that counter is incremented only
  on the two paths that read a file *in full*; a file served from the local cache
  because it is unchanged since the previous snapshot bumps `cachedFiles`
  instead (`snapshot/upload/upload.go`). A source that never changes is therefore
  100% cache hits, and `stats.fileCount` is **0** for a snapshot that covers the
  whole tree — so `stats.files > 0` can never be true for it.
- `status.stats.filesNew` on the `Snapshot` CR is unaffected because it is mapped
  from `rootEntry.summ.files` (`crates/mover/src/status.rs`), which is a different
  field. That is why the CRs look healthy and the verification looks broken.
- Fix here: `successExpr` in `components/kopiur/backup/snapshotpolicy.yaml` now
  reads `(tier == 'quick' ? stats.bytes > 0 : restored.files > 0) && stats.errors == 0`.
  `stats.bytes` accumulates on the cache-hit path too, so it stays a real coverage
  guard; the deep tier hardcodes `stats.bytes` to 0 and keeps checking
  `restored.files`. The two hand-written policies (`freshrss`,
  `home-assistant`) carry the same one-liner, because a component edit does not
  reach them.
- **Lesson**: a verification predicate is only as good as the counter it reads.
  `fileCount` in a kopia manifest means "files read this run", not "files in the
  snapshot"; the two diverge exactly when a backup is healthy and unchanging,
  which is the case most likely to be dismissed as harmless.
### 2026-10-29 (later) — degoog enrolled in kopiur backups

- Degoog was the only app **data** PVC in `apps/default` with no
  `SnapshotPolicy`: `degoog-data` (5Gi, openebs-hostpath) had never been
  snapshotted since the app landed — a `kopia.yaml` never existed for it in git,
  and nothing records a reason. (Coverage check across the namespace: the other
  uncovered PVCs are caches — `esphome-cache`, `litellm-models`,
  `unmanic-cache` — or small state stores, `mosquitto` and `otbr`; each is a
  separate judgement and none is touched here.)
- The data is not trivially rebuildable: by design `/app/data` **is** the source
  of truth. The engine seed was deliberately removed (`374deca7`) so the
  installed engine set, the store repo and the server settings live only on that
  PVC. Losing it means re-installing engines and re-entering settings through the
  store UI, with the recommended set and the `cx`/CSE notes as the only record.
- Enrolled via the shared component (`components/kopiur/backup`) — degoog has a
  single PVC, so the `${PVC}` template applies directly. Two things to get right:
  - `PVC: degoog-data`, not `degoog` — the PVC is pinned with `forceRename`, and
    the component hardcodes `pvc.name: ${PVC}`.
  - mover stays at the component default `1000:1000`. The pod starts as root
    (it needs `CHOWN`/`SETUID` in order to drop), but `PUID`/`PGID` are `1000`
    and the app writes `/app/data` as 1000 with `fsGroup: 1000`, so a 1000 mover
    can read it — unlike HA, which needed the same uid but for the opposite
    reason (its `.storage` is mode 0700).
- `KOPIUR_CRON: "H 13 * * *"` — the only free hour left; 1-9, 11 and 12 are taken
  by the other movers.
- The first snapshot at 13:xx is the read-access test: an EACCES would show up as
  a failed `Snapshot`, not as a silent empty backup, because `verification` runs
  with a `successExpr` that requires a non-empty snapshot (as of the 2026-10-30
  fix: `stats.bytes > 0` for the quick tier).

### 2026-10-30 — the alert feed now wakes Teletran directly

- Ask: "hook your soft directly into the alert's feed". The review work was
  arriving through rwaltr relaying it ("resolve the alerts for degoog pls"); the
  feed had no consumer on the agent side.
- A Hermes **webhook route cannot be the receiver**: Alertmanager sends no HMAC
  signature header and cannot be made to (its `webhook_configs` has no header
  templating), while a Hermes route refuses an unauthenticated request on a
  non-loopback bind — `INSECURE_NO_AUTH` is validated against the bind host at
  adapter start, not per request. The working shape is instead a
  bearer-authenticated trigger straight into the gateway API server,
  `POST /api/jobs/<id>/run`.
- That endpoint's only payload field is `prompt`, which Alertmanager likewise
  cannot set, so the job re-derives the state from Prometheus and Alertmanager
  rather than parsing a webhook body. That suits the existing method: a cascade
  reads as one incident from the live state and as N payloads from the feed.
- `webhookConfigs.httpConfig.authorization` (bearer credential from a
  SecretKeySelector) is present in the **installed** AlertmanagerConfig CRD —
  checked against the served OpenAPI v3 schema, because cluster-scoped CRD read is
  not granted to this identity.
- Credential: the existing 1Password field `hermes` / `api_server_key`, pulled into
  `o11y` by a new ExternalSecret (`hermes-alert-trigger`). No new credential is
  minted, so the integration needs no owner step and no value enters git.
- Routing: the `hermes` child matches every non-blackholed alert with
  `continue: true`, so pushover still receives its copy. It needed an explicit
  `pushover` catch-all child beside it: Alertmanager falls back to a route's own
  receiver only when **no child matched**, so the new catch-all-matching child
  would otherwise have silently stopped warning-grade alerts from paging.
- The consumer is the `alert-feed-triage` cron job — event-triggered, with a
  weekly sweep as a fallback. It lives in the Hermes cron store rather than git, so
  its id is a hard coupling into the Alertmanager receiver URL; `docs/alerting.md`
  records that, the verification recipe (config.original, then
  `/api/v2/alerts/groups` for the receiver each group actually dispatches to) and
  the failure modes.
- **Lesson**: "push this alert into the agent" is an auth-mechanism question before
  it is a routing question. Establish what the sender can put on the wire — headers,
  body shape, auth scheme — before designing the integration around what the
  receiver prefers, or the design ends up needing a signing proxy nobody asked for.

### 2026-10-31 — mqtt-probe deleted, not fixed

`o11y/mqtt-probe` is gone: CronJob, ConfigMap, PrometheusRule, Kustomization, and
its line in the o11y group kustomization. The fix for it (branch
`hermes/fix-mqtt-probe-exit-code`, opened 2026-10-30) was closed in favour of
removal — the reasoning below is the whole point of this entry.

- **What it was:** a `mosquitto_sub` subscriber on a 10-minute CronJob, writing
  `mqtt_probe_*` metrics as node-exporter textfile, to detect an **empty retained
  discovery store** — the 2026-10-02 failure mode, where the store empties, HA
  keeps serving entities from memory for weeks, and every zigbee2mqtt entity goes
  `unavailable` at the next HA restart with nothing having alerted in between.
- **Why it was deleted rather than repaired:** it read `mosquitto_sub -W`'s
  designed timeout end-of-run (`MOSQ_ERR_TIMEOUT`, 27) as a failed subscribe, so
  `mqtt_probe_broker_reachable` was permanently 0. That produced a false critical
  `MqttBrokerUnreachable` (13h of pages for a broker answering the probe) while
  `MqttRetainedDiscoveryMissing`, gated on `reachable == 1`, could never fire. The
  one-line fix was correct, but the artifact it fixed is a hand-rolled subscriber
  plus textfile plumbing on a root-owned hostPath, whose entire product was a
  signal nobody had ever received. Removing it costs one detector that has never
  fired legitimately; keeping it costs a rewrite and an ongoing page budget.
- **What survives it:** `Zigbee2MQTTBridgeUnavailable`, the consumer-side half,
  relocated to `default/home-assistant/app/prometheusrule.yaml` —
  `homeassistant_entity_available{entity="binary_sensor.zigbee2mqtt_bridge_connection_state"} == 0`.
  It reads HA's own view, so it fires **after** the restart, not before it. It
  confirms the outage; it does not warn of it.
- **Accepted trade, recorded so it is not rediscovered as a surprise:** the
  retained store is no longer watched. `docs/mosquitto.md` says so where the
  probe used to be documented, and points at the better shape if this is ever
  rebuilt — mosquitto's own `$SYS/broker/messages/retained/count`, exported, with
  no probe process at all.
- **Lesson:** a probe is a liability until it has a consumer. This one ran for
  weeks paging falsely about a healthy broker while silently failing the check it
  existed for, because nobody had verified it had ever returned the *true* answer
  — only that it returned. Before trusting a hand-rolled probe, make it prove its
  known-good state at least once: a healthy system that reads as broken is a
  louder failure than no probe, and it hides the real one behind it.

### 2026-11-07 — efficiency review: memory requests, single-node HA, logging gone

Driver: a full cluster review of `mouse`. Headline number — the node committed
**27.17 GiB of its 30.97 GiB allocatable on memory requests (88%)** while
running ~15.5 GiB, with **no OOM kill and no eviction in 30 days** and
`MemAvailable` never below 4.5 GiB over 7 days. It was not short on memory; it
was short on *paper*, and requests are what the scheduler counts.

Three changes came out of it.

- **Memory requests**: 13 steady-state containers re-sized from the Prometheus
  30d p95 working set × 1.3, **−9476 Mi** — node
  goes 27.17 → 17.9 GiB committed, 88% → 58%. The root cause for most of them:
  a container that declares `limits.memory` and **no** request gets the limit
  copied into the request by Kubernetes, so the scheduler reserved the maximum
  forever and the pod was **Guaranteed by accident** (`oom_score_adj: -997`, no
  burst latitude). Supersedes PR #900 (`hermes/memory-request-audit`, opened
  2026-10-04 with a 30d p99 × 1.25 rule), which had already spotted the
  accidental-Guaranteed pods but redistributed rather than reduced.
  **Deliberately unchanged:** jellyfin's 4 GiB request (load-bearing for DRA
  transcoding) and the workloads whose request sits *below* their real peak —
  unmanic, sabnzbd, wyoming-whisper, immich-server, rustfs, hermes. They borrow
  above their request and borrowing has never evicted anything here; raising
  them would spend the headroom this change just bought.
- **Reloader, missed by the sweep above and fixed the same evening** (#974 → PR
  `hermes/reloader-memory-ceiling`). It was the one manifest the review did not
  reach, and the batch rollout of the review itself is what broke it:
  OOMKilled at 18:24:37Z, ~20 seconds after #973 merged. Measured afterwards,
  `container_memory_working_set_bytes` put its 30d p95 at 62-63Mi and its 30d
  max at **63.9Mi against a 64Mi limit** — the ceiling sat 0.1Mi above the
  observed peak, and its 32Mi request was fiction for a container that had never
  run below ~58Mi. Now 64Mi request / 128Mi limit.
- **Lesson from that one: the sweep has to include the system components.** A
  `watchGlobally: true` reloader is watching 13+ annotated workloads, so a mass
  rollout is its peak load, not its idle. A ceiling drawn from a quiet moment
  holds only until the first batch merge — and the batch merge that reveals it
  is the one doing the right-sizing.
- **Single-node HA**: the cert-manager and external-secrets webhooks drop from
  2 replicas to 1. Both replicas land on
  `mouse`, so there was no failure domain — only churn. Their PDBs go with them:
  `minAvailable: 1` against 1 replica is *0 allowed disruptions*, which would
  block every future node drain. `coredns` and `cloudflare-tunnel` stay at 2.
- **Logging decommissioned**: see the 2026-09-26 entry for the original design
  and `docs/logging.md` for what replaced it.

**Lesson: a limit is not a request, and a pod that sets only `limits.memory` is
silently Guaranteed.** It reads as the conservative choice — "give it room to
grow" — and it is the opposite: it reserves the ceiling permanently and removes
the pod's ability to burst into free memory. The measured p95 belongs in
`requests`, the ceiling in `limits`, and they should equal each other only
because someone decided so.

**Also recorded: `kubectl top` does not work here.**
`--disable-components=coredns,metrics-server` in `infra/k0s/mouse.yaml` turns
metrics-server off; the GitOps `./metrics-server/ks.yaml` line in
`apps/kube-system/kustomization.yaml` is commented out *and its directory does
not exist*. Left as-is deliberately — Prometheus is the better source, and every
number in this entry came from `container_memory_working_set_bytes` via
`kubectl -n o11y port-forward svc/kube-prometheus-stack-prometheus`.

**Measurement gotcha worth keeping:** `quantile_over_time` over `[30d]` on a
per-series query includes *dead* pods, so completed kopia/nightly Job pods
inflate any naive "top memory" list. Filter to live pods (`pod=~"..."` from
`kubectl get pods`) before believing it.

### 2026-11-10 — Paperless-ngx deployed (paperless.waltr.tech, internal only)

New document archive in `apps/default/paperless`: app + valkey broker +
gotenberg + tika, SQLite, `media`/`consume` on tank hostPaths, `data` (SQLite
DB + index) on a kopia-backed PVC. Internal-only on purpose — email and
personal documents have no business being internet-reachable. Full notes in
`docs/paperless.md`.

Decisions worth recording:

- **Paperless does not require Postgres.** SQLite is upstream's default and
  Postgres is only *recommended* for multi-user/high-throughput installs.
  Chose SQLite for the same reason as FreshRSS (2026-10-08): no database
  service to keep, back up and reconcile.
- **It is not a one-way door.** `document_exporter`/`document_importer` switch
  engines; the catches are that versions must match exactly and the import
  target must be empty. Recorded so a future CNPG move doesn't read as a
  rebuild.
- **Tika + Gotenberg are mandatory here, not optional.** They are what ingests
  email (`.eml`), one of the three primary inputs (email, PDF, images). PDFs
  and images alone would not need them. Both endpoints live under the Tika
  namespace — `PAPERLESS_TIKA_GOTENBERG_ENDPOINT`, not
  `PAPERLESS_GOTENBERG_ENDPOINT`; the wrong name fails silently.
- **The CNPG/shared-postgres detour was researched and declined for now.** If a
  second app needs Postgres, CNPG with the 1.29+ extension-image mechanism
  (`tensorchord/vchord-scratch:pg17-v1.1.1` + a standard pg17 image, plus a
  declarative `Database.extensions`) can host immich's vectorchord DB without a
  custom image or superuser. That still means a 153MB pg_dump/restore and
  moving immich's backups off the kopia PVC policy onto CNPG/Barman — not worth
  it for one database.
- **Gotchas:**
  - The admin env (`PAPERLESS_ADMIN_USER`/`PAPERLESS_ADMIN_PASSWORD`) creates
    the superuser **once** — the image skips it if any superuser exists, and it
    does not reset the password on restart. The 1P value is a first-run record,
    not a live credential.
  - `PAPERLESS_URL` is required behind the gateway or the login POST fails CSRF
    verification; it seeds ALLOWED_HOSTS, CORS and CSRF origins in one setting.
  - hostPaths use `DirectoryOrCreate` and the root entrypoint chowns them to
    1000:1000, so there is no manual host `mkdir` step (unlike immich's
    library).

### 2026-11-10 (later) — Paperless AI: Qwen3-32B generation, local embeddings

Turned on Paperless' native AI (3.0+) and recorded the decisions:

- **Generation on `nvidia-llama`** (self-hosted **Qwen3-32B**, 151k ctx) via the
  local LiteLLM → Dan Manners' shared gateway. `deepseek-v4.1-flash` was only
  the path of least resistance; Qwen3-32B is a stronger instruction model and
  costs nothing. Verified it returns valid suggestion JSON with its thinking
  separated into `reasoning_content`.
- **Embeddings local** (`huggingface`, `all-MiniLM-L6-v2`) in-process — the
  image ships torch/sentence-transformers, so no second backend, no key, and
  document text stays in the cluster for the RAG index. Cache on the tank, not
  the kopia-backed data PVC (weights are re-downloadable; ~90MB).
- **Checked the friend's gateway before sending documents.** Content is *not*
  retained (`store_prompts_in_spend_logs` unset → false; rows return
  `messages={}`), but metadata is retained forever
  (`maximum_spend_logs_retention_period` unset). Details in `docs/local-llm.md`.
- **The key is admin-level** on his proxy (global `/spend/logs`, `/config/list`
  both answer). Metadata exposure was accepted; worth scoping to a virtual key
  if that ever changes.

### 2026-11-11 — Paperless: keep everything, no triage, seed the accounting config

Three decisions, and the seed that implements them:

- **Retention = permanent.** No retention field, no expiry, no scheduled deletes.
  The "is this one important?" burden comes from the inbox-triage pattern, not
  from retention, so that pattern is not adopted at all — no `inbox` tag, no
  review pass. Search is the filing system.
- **Paperless config lives in the DB, not Git.** Document types, tags, custom
  fields and workflows survive restarts but not a config wipe. `mise run
  paperless:seed` (`scripts/paperless_seed.py`) re-applies them through the REST
  API, idempotently by name — the same lesson as Sonarr's release profiles, but
  handled instead of written down.
- **Only invoice/receipt marking is automated**, because that is the one thing
  the Beancount bridge needs (issue #988): two `Document Added` workflows match
  the OCR text and assign the document type + `accounting/inbox` tag. Receipt
  runs after invoice so a receipt that also says "invoice" lands as `Receipt`.
  Custom fields are *not* auto-filled — the AI-suggestion action does not cover
  them, so `Total`/`Invoice Number` come from the bridge or by hand.

### 2026-11-11 (later) — Paperless tags: a provenance trail, not decoration

The first pass was too thin (document types plus one `accounting/inbox` tag).
Revised to a provenance trail across two namespaces after grilling the model:

- **`status/*` is processing, `accounting/*` is ledger.** `status/inbox` is a
  real `is_inbox_tag`, stamped on every new document and removed by the
  classification workflow _in the same consume_ — deliberately transient, so it
  is an error signal (a workflow failed), not a to-do list.
  `status/ai-enriched` marks documents the LLM classified.
- **The AI is the primary classifier.** The rules only catch invoices and
  receipts, so everything else goes to the LLM, which types it from a nine-type
  list and creates correspondents as needed. `ai_create_missing` is global (it
  can invent a type too) — accepted, since it is the only way to get
  correspondents at all.
- **Paperless sets `accounting/unlinked`; the bridge owns the match.** Workflow
  mutations do not re-fire `document_updated`, so a follow-up Added/Updated
  workflow cannot catch AI-typed financial documents. The rules tag unlinked
  immediately and a scheduled (hourly) workflow sweeps the rest by type. The
  bridge only removes `unlinked` and adds `beancounted` on a match (issue #988).
- **No OCR tag.** Paperless stores no "was OCRed" flag; it would need a
  post-consume script comparing the original against the OCR'd archive.
  Deferred.
- **Transient inbox, no backstop.** If the LLM is down the document keeps
  `status/inbox`; there is no retry. Accepted for now.
- **The AI action is asynchronous.** It queues `apply_ai_suggestions`, so
  `status/ai-enriched` is assigned when the workflow _dispatches_ the AI, not
  when it finishes. A failed AI task leaves `ai-enriched` with no document type.
  The task deliberately does not fire `document_updated` (`documents/tasks.py:793`,
  "to avoid loop"), so there is no hook to tag on completion — the optimistic
  assignment is the pragmatic choice.

Still permanent retention, still no manual triage. The superseded
`accounting/inbox`/`accounting/attached` tags are deleted by the seed.

### 2026-11-11 (later still) — Paperless receipt metadata: call the AI directly

- **Paperless' AI action cannot write custom fields.** `AISuggestionField` stops
  at `created`, and `documents/workflows/ai.py` never touches
  `document.custom_fields`. So "let the AI extract the total" is not a setting —
  it is our own LLM call. A 5-minute CronJob (`paperless-extract`) asks
  `nvidia-llama` for total/currency/card/reference and PATCHes the document. It
  skips documents that already have a `Total`, so it only fills blanks.
- **Qwen3-32B is a reasoning model.** With the default chat template it spent
  the whole token budget on reasoning and returned `content: null` for a receipt
  whose OCR read `TOTAL: $155. uu`. `chat_template_kwargs.enable_thinking=false`
  fixes it (46 tokens, valid JSON).
- **Fields reworked:** `Invoice Number` → `Reference` (invoice or transaction
  id), `Date Paid` dropped (the document `created` date already holds the
  transaction date), `Payment method` added.
- **No separate `Currency` field.** Paperless monetary fields carry the currency
  in the value (`CAD155.11`) and expose a generated amount, so `Currency` was
  redundant and is deleted by the seed.
- **In-cluster jobs use the service URL** (`paperless-app.default.svc.cluster.local`),
  not the ingress name: the AAAA is unreachable from the LAN and Python has no
  Happy Eyeballs.

### 2026-11-10 (later) — Homebox intake: MCP server, Companion, and which vision model to trust

Homebox had an API-key integration surface and nothing using it. Added both, and
measured the models before picking one.

- **homebox-mcp is not a cluster workload.** pi spawns `dgahagan/homebox-mcp`
  (`uvx`) over stdio from `.pi/mcp.json`, with `HOMEBOX_URL` + `HOMEBOX_TOKEN`
  from fnox (1P `homebox-mcp`/`API_KEY`). 39 tools, verified live against
  0.27.1 — `list_locations`, `list_tags`, `inventory_stats` all answer. It can
  also write (`create_item`, `delete_item`, `import_csv`), which is the point
  and also the risk.
- **A separate 1P item, not a field on `homebox`.** That item holds
  `api_key_pepper` — the HMAC secret every issued key is hashed with. Rotating
  it invalidates every key; adding a client credential next to it invites
  exactly that mistake.
- **homebox-companion runs internal-only with an emptyDir `/app/data`.** Its
  `docs` warn that anyone who can reach the UI acts as its Homebox key's owner,
  and it writes inventory — so no `envoy-external` parentRef, and its own
  `hb_…` key (1P `homebox-companion`, field `credential` — it is an API
  Credential item, and guessing `api_key` cost a `secrets:verify` round trip)
  so revocation is independent of the MCP server's. EmptyDir because its only
  persistent state is UI-saved model/field preferences, and those would
  disagree with git.
- **Measured on a real 49s walkthrough (49 frames @1fps, 720px) plus one native
  video call**, same prompt, `qwen3.8-omni-flash` vs `gpt-5.6-luna`:

  |                              | qwen3.8-omni-flash | gpt-5.6-luna |
  | ---------------------------- | ------------------ | ------------ |
  | frames parsed (fair budget)  | 49/49              | 49/49        |
  | book titles vs the covers    | 3/3 exact          | 2/3 + 0.95   |
  | frame ISBN-13 check digits   | 3/4 valid          | 3/4 valid    |
  | avg / worst frame            | 19.3s / 96.7s      | 9.0s / 18.1s |
  | tokens over 49 frames        | 121,565            | 84,106       |
  | native video (with audio)    | 20 items, 1 call   | HTTP 404     |

  Chose qwen for companion (titles exact, cheaper output, and the only one that
  can take video/audio) despite the latency, and added both aliases to
  `litellm-config` so Settings can switch without a deploy.
- **One native-video call beat 49 image calls**: 26,745 tokens (~$0.004) for the
  whole clip, 20 items, versus 121.5k/84.1k tokens for the frame passes. It also
  read the narration — prices and "tag removed" — which no frame contains. That
  is the shape of the walkthrough-intake route: video → items → `import_csv`.
- **Lessons, in the order they bit:**
  - **An output-token cap looks exactly like a model failure.** Capping at 700
    tokens truncated JSON in 19 frames (luna) and 3 (qwen); with 2500 both are
    49/49. Check the budget before concluding a model can't produce structured
    output.
  - **Low resolution makes anything hallucinate.** Reading a 240px contact
    sheet, I called *Da Freebooterz Code* (Justin Woolley) "Da Freedom Code" by
    "Justin Kojima" — invented author, wrong title. At 720px both models read it
    correctly. Frame size is a correctness setting, not a bandwidth one.
  - **Model priors fill fields the image never showed.** qwen attributed the
    book to "Callisto Publishing"; the imprint on the cover is Rockridge Press
    and the ISBN resolves to Rockridge. Treat `manufacturer`/publisher as
    suspect unless the frame shows it.
  - **Barcodes are readable but not reliable** — and ISBN-13 gives an objective
    test. Both models produced one bad check digit from frames; the video pass
    validated 3/3. Validate, then prefer the video for identifiers.
  - **The audio track is where serials and prices live.** A narrated walkthrough
    is unreadable from stills alone; check for an audio stream
    (`ffprobe`) before deciding a clip is only worth frames.

**Field names are part of the interface.** The companion key lives in 1Password
item `homebox-companion`, field **`credential`** — an API Credential item, so
that is the field the UI gives you. An ExternalSecret pointing at a field the
item does not have fails only as an empty Secret at runtime, but
`mise run secrets:verify` catches it before the cluster does.

### 2026-11-14 — Books and audiobooks: Kavita + Audiobookshelf

The tank already had the collection. #1005 added three workloads over
`/var/tank/nas/library/books` plus the slskd re-enable; by the end of the day two
of the four were gone — Chaptarr and Soulseek — leaving the reader and the
streamer. Acquisition is unsolved on purpose. Runbook: `docs/books.md`.

- **The dataset inventory was readable before the contents were.** The
  node-exporter zfs collector exposes per-dataset I/O
  (`node_zfs_zpool_dataset_reads`), which enumerates the pool without a host
  mount: `tank/nas/library/{archive,books,games,media,music}`, `tank/nas/pictures`,
  `tank/backup/k8s`, `tank/home/rwaltr`. `tank/nas/library/books` is the existing
  collection. There is **no** audiobooks dataset — audiobooks need a subdirectory
  or a new `zfs create`, and that is a host operation.
- **Contents are not readable from in-cluster and were not measured.** No
  `/var/tank` mount in the agent pod, `pods/exec` not granted, pod creation not
  permitted. File counts/formats/layout of `books` are unknown; the host one-liner
  is in the doc.
- **Readarr is retired, so a fork was the only *arr-shaped option — and the fork
  went too.** Upstream Readarr was archived 2025-06 with its metadata servers
  gone, so Chaptarr (eBook + audiobook in one instance; its own README calls it
  beta) was the maintained revival. It was removed the same day, for a supply
  reason rather than a capability one. Kavita is the *reader*; Audiobookshelf is
  the audiobook *streamer* with native apps; both stay.
- **Mount the dataset root, pick the root folder in the UI.** Committing
  `ebooks/` + `audiobooks/` subpaths would have baked in a guess about a layout
  nobody could read; one mount plus in-app root folders is layout-agnostic.
- **Re-enabling a commented-out app is not just uncommenting it.** slskd carried
  two latent faults that never fired because it was off: its music hostPath
  pointed at `/var/tank/nas/library/media/music`, which is not a path on the tank
  (kubelet creates a missing hostPath empty, so it silently shared nothing), and
  its kopiur `PVC:` substitution named `slskd-app-data` when app-template renders
  the claim as plain `slskd`. Read the rendered claim name before trusting the
  app's own naming, especially on an app that has never reconciled.
- **The re-enable had a provisioning precondition, and that is what landed broken.**
  #1005 merged with slskd registered, and the pod sat in
  `CreateContainerConfigError` for its whole life — the 1Password item `slskd`
  did not exist, so there was no Secret for the container's env. Nothing in git
  was malformed and every kustomize render was clean; the missing piece lived
  outside the repo. Before registering a workload that reads a secret, confirm the
  1Password item exists — an unwired ExternalSecret fails as an unschedulable
  container, not as a reconcile error.
- **Then it was dropped for a connectivity reason, not a software one.** The site
  is CGNAT with no port forwards, so slskd's listening port has no inbound route:
  outbound search/download works, but peers cannot connect *to* us, which is the
  whole upload half of a network that expects reciprocity. A permanently
  low-connectivity peer is worse than no client, so the entry goes back to
  commented out. It needs a tailnet path or a port forward first.
- **Usenet was validated against real content and does not carry this class.**
  Prowlarr searches (run by rwaltr — the arr key is in 1Password item `arr` and
  this agent holds no secrets) returned nothing for *Vagabond Squadron* and *Da
  Freebooterz Code* (both Black Library / Games Workshop) and were slim for
  Infected Mushroom. That is one indexer (NZBgeek) speaking, so read it as "usenet
  is the movies/TV engine, not the books engine" rather than a proof of absence.
  Prowlarr's book coverage is thin in general: of 584 indexer definitions only
  EBookBay (public, ebooks), ABtorrents (private, audiobooks) and BookTracker
  (RU) are book-related, and **MyAnonaMouse has no definition at all** — it would
  need Jackett or a hand-written one.
- **Chaptarr was never limited to usenet; it was still the wrong tool here.** Its
  source tree ships `Newznab` *and* `Torznab` indexers, plus `MyAnonaMouse`,
  `IPTorrents`, `FileList`, `Gazelle`, `Nyaa` and `Torrentleech` built in, and
  torrent download clients including `QBittorrent`, `Transmission`, `Deluge` and
  `Blackhole`. MAM in particular is something Prowlarr has no definition for. So
  "it only does Newznab" was wrong — what looked like that was Prowlarr pushing
  its single enabled indexer, NZBgeek. It was removed anyway: no torrent client is
  deployed (SABnzbd is usenet-only), CGNAT degrades seeding while the trackers that
  actually carry books are ratio-gated private ones, and a manager with nothing to
  manage is one more pod, PVC and credential surface. **Read a fork's actual code
  before concluding it lacks a protocol** — the README's one-line "standard *arr
  integrations" was less informative than the tree was, and the tree took one API
  call.
- **Audiobookshelf keeps state in two PVCs, so it gets a hand-written kopiur
  policy** (`config` + `metadata`) — the component templates one `${PVC}` and
  Flux substitution is string-level. Same exception as FreshRSS and HA; its
  verification block is duplicated with the component and has to be kept in step.
- **Hour slots:** movers already occupied 1-17, so 19 (kavita) and 20
  (audiobookshelf) were taken; 18 was chaptarr's and was freed again when it was
  removed.
- **Unverified at merge and stated as such in the doc:** container ports come from
  the images' `ExposedPorts`/READMEs (5000/80) with the chart's default `tcpSocket`
  probes rather than an invented health path — no docker daemon here to run the
  images. Both default to root and are pinned `runAsNonRoot` `1000:1000` with
  fsGroup-owned PVCs; if an entrypoint insists on root the remedy is `runAsUser: 0`
  in that app's `defaultPodOptions`.
- **Out-of-band follow-up for rwaltr:** the `books` dataset is a hostPath, so
  kopiur does **not** cover it, and now that both apps mount it read-only nothing
  in-cluster writes to it at all — ingestion is a manual drop on the host. A
  host-side snapshot of `tank/nas/library` is the only protection.

### 2026-11-14 (later) — Kavita: an emptyDir over /tmp hid the image's seed config

Kavita crashlooped from the moment it was applied (`CrashLoopBackOff`, 7
restarts) and `HelmReleaseReconciliationFailure` (critical) paged on it within
minutes. The container log was the whole diagnosis:

```text
Kavita configuration file does not exist, copying from temp...
cp: cannot stat '/tmp/config/appsettings.json': No such file or directory
```

- **The image seeds its config from `/tmp`.** `jvmilazz0/kavita`'s Dockerfile
  ends with `COPY Kavita.Server/config/appsettings.json /tmp/config/appsettings.json`,
  and Kavita copies that file into `/kavita/config` on first boot. The HelmRelease
  had added a `tmp: emptyDir` mounted at `/tmp` — copied from the pattern other
  apps in this repo use — which **shadowed the baked file with an empty
  directory**. The entrypoint's `cp` had nothing to read and the server exited.
- **Fix**: delete the `tmp` persistence entry. Nothing about Kavita needs `/tmp`
  to be its own volume, and `readOnlyRootFilesystem: false` already leaves the
  container layer writable, so `/tmp` works with no mount at all.
- **Generalise it**: an `emptyDir` over a path an image also *ships files in* is
  a destructive mount, not a scratch volume. `/tmp` is the usual trap because
  images hide initialisation payloads there. Before copying the `/tmp: emptyDir`
  block into a new app, check the image's Dockerfile for a `COPY ... /tmp/...`.
  Other apps in the tree keep that mount legitimately — their images don't bake
  anything under `/tmp` (verified: audiobookshelf, navidrome, matrix,
  beancount-stack, degoog, hermes, immich-paperless, paperless all render their
  own scratch there and none ship `/tmp/config`).
- **`helm template` would never have caught this**: the rendered pod spec matched
  what the manifest asked for. The failure needed the image's own filesystem.
  Same class as the unchecked port guesses in the entry above — nothing here can
  run the image, so the first boot *is* the test.

### 2026-11-14 (later still) — metrics-server: the metrics.k8s.io API, with kubelet TLS verified

First item of the bjw-s parity series (metrics-server → chaski → it-tools →
silence-operator → agentgateway → cliproxyapi → MCP servers; see Open questions
for the kanidm/CloudNativePG call that pauses it). `kubectl top` has never worked
on this cluster — the memory audit recorded "no metrics-server" as the reason
debugging falls back to Prometheus — and the app directory was already sitting in
`kube-system` commented out.

- **Sourced upstream, not from the charts-mirror.** metrics-server publishes a
  classic Helm repo (`https://kubernetes-sigs.github.io/metrics-server`), not OCI
  artifacts, so the HelmRelease uses a `HelmRepository` — same shape as reloader
  and rustfs. The home-operations mirror does carry the chart, but the mirror is
  a stop-gap with a published expiry and a pruned chart fails as
  `DENIED: requested access to the resource is denied`, taking its `dependsOn`
  graph with it. Chart 3.14.0 (appVersion 0.9.0) is the current upstream release.
- **Kubelet TLS is verified instead of skipped.** The usual homelab recipe is
  `--kubelet-insecure-tls`, and the reference repo passes it. It is not needed
  here: the kubelet serving certificate on mouse is issued by the cluster CA
  (`issuer=CN=kubernetes-ca`, `subject=O=system:nodes, CN=system:node:mouse`,
  SANs `DNS:mouse, IP:10.10.0.10, IP:FDAD:207A:F1AB:10:0:0:0:10`), and the
  in-cluster service-account bundle at
  `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` *is* that CA
  (`subject=CN=kubernetes-ca`). So the manifest passes
  `--kubelet-certificate-authority=` at that path and metrics-server verifies
  kubelets for real — the flag exists in v0.9.0 (confirmed by running the pinned
  release binary's `--help`, since nothing here can start the image).
  `--kubelet-insecure-tls` would also hide a genuinely broken kubelet
  certificate later, which is the failure this cluster would want to see.
- **`metrics.enabled` + `serviceMonitor.enabled` are both required** — the
  ServiceMonitor template is gated on both, and `metrics.enabled` is what adds
  `--authorization-always-allow-paths=/metrics` so Prometheus can scrape without
  a bearer token. `serviceMonitorSelectorNilUsesHelmValues: false` on the
  kube-prometheus-stack means the new ServiceMonitor is picked up with no extra
  labels.
- **`dependsOn: kube-prometheus-stack` (namespace `o11y`) for the ServiceMonitor
  CRD**, matching smartctl-exporter; `wait: true` so a rollout that never becomes
  Ready surfaces as a failed Kustomization rather than a silently absent API.
- **Resources are a first estimate, not a measurement** — the app is new, so
  there is no history to size from. 50m/100Mi requests, 256Mi memory limit (no
  CPU limit; it would throttle the 15s scrape loop). Revisit against observed
  usage after a week, the way the memory audit did for every other component.
- **Expected konflate caution**: the chart creates cluster-scoped RBAC
  (`system:metrics-server`, the aggregated reader, the `auth-delegator`
  binding). That is the chart's own minimal set for backing an aggregated API —
  no `cluster-admin`, nothing hand-written.
- **Alert coordination for the series**: while this deployment series is in
  flight, expected alert churn is covered by an Alertmanager silence whose
  comment names the work, because `alert-feed-triage` reads
  `/api/v2/silences` when it triages — a silence is the channel that tells the
  agent-side triage this is in-flight work rather than a new incident.

### 2026-11-14 (later still) — it-tools: static utilities, internal only

Second item of the bjw-s parity series. `corentinth/it-tools` behind nginx at
`https://it-tools.waltr.tech`, attached to `envoy-internal` only — nothing about a
developer-utilities page needs to leave the LAN, and exposure stays rwaltr's call.

- **Pinned to the project's last release, by digest.** Upstream's newest *release*
  tag is `2024.10.22-7ca5933` (its `nightly` tracks main and was refreshed
  2026-02), so a floating tag would drift silently. Index digest
  `sha256:8b812874…a61f`.
- **Runs as root with a writable root filesystem**, like degoog and freshrss, for
  two structural reasons: the image's baked nginx config listens on `:80` (a
  privileged port, and the image has no `USER` directive), and
  `/docker-entrypoint.d/10-listen-on-ipv6-by-default.sh` rewrites
  `/etc/nginx/conf.d/default.conf` at start, so `readOnlyRootFilesystem: true`
  would fail before nginx serves anything.
- **Dropping ALL capabilities crashloops this image** — caught on the first
  deploy, not in review:
  `chown("/var/cache/nginx/client_temp", 101) failed (1: Operation not
  permitted)`, then `[emerg]` and a restart loop. nginx's master runs as root and
  needs two things back: `CHOWN` for its own cache dirs and `SETUID`/`SETGID` to
  drop its workers to the `nginx` user. The manifest adds exactly those three —
  no `DAC_OVERRIDE`, and no `NET_BIND_SERVICE` because root may bind `:80`
  without it. The `drop: ALL` baseline is right for these images only when the
  entrypoint is also non-root; for a root-running daemon, "drop ALL" and "runs
  at all" are in direct conflict.
- **Probe port 80 and path `/` come from the image config** (`ExposedPorts
  80/tcp`; `/` is the static root, a 200 with no redirect), not from intuition.
  The render check caught the app-template probe shape: an `httpGet` written
  directly under `probes.<name>` is rejected by the chart schema
  (`additional properties 'httpGet' not allowed`) — the correct shape is
  `custom: true` plus a `spec:` block. Worth knowing that this one *errors*
  rather than silently rendering a `tcpSocket` probe.
- No PVC and therefore no kopiur policy: the app is stateless.

### 2026-11-14 (later still) — chaski: one relay for webhook notifications

Third item of the bjw-s parity series (metrics-server, it-tools, then this).
`home-operations/chaski` 0.5.4, cluster-internal only, Pushover the only target.

- **No new secret needed.** The target is built from the two 1Password items
  Alertmanager already reads (`alertmanager` → `ALERTMANAGER_PUSHOVER_TOKEN`,
  `pushover` → Login `credential`), merged into one Apprise URL
  `pover://<user>@<token>`. Consequence to remember: chaski's notifications appear
  in Pushover as the Alertmanager application. Per-source applications need
  tokens rwaltr mints, and only the target URL changes.
- **Routes are declared, senders are not.** Four routes (`sonarr`, `radarr` and
  their `-manual` variants) matching the reference repo's media notifications.
  Nothing fires until Sonarr/Radarr are pointed at
  `http://chaski.default.svc.cluster.local:8080/hooks/<route>` — an app-side
  setting in their own config, the same class of step as adding a root folder, so
  it is documented rather than declared.
- **`?dryRun=1` is the verification lever.** It reports matched targets, the
  rendered title/message and whether the CEL gate passed, without sending — that
  is how a route gets checked after an edit, and how "nothing happened" is
  distinguished from a gate that did not match.
- **Inbound token auth is off on purpose** (internal-only relay, and turning it on
  needs a secret). Per-route `verify` remains available for a sender that can
  sign.
- Not exposed: no HTTPRoute, no hostname. Metrics on with a ServiceMonitor.

Operating doc: `docs/chaski.md`.

### 2026-11-14 (later still) — silence-operator: silences as git objects

Fourth item of the bjw-s parity series. Giant Swarm's `silence-operator` 0.22.0 in
`o11y`, plus a `Silence` CR covering the series' own rollout churn.

- **Two Kustomizations, not one.** The CRD ships inside the chart
  (`templates/crds.yml`, with `helm.sh/resource-policy: keep`) rather than in an
  install-only `crds/` directory — good, because a chart bump then updates the
  schema. But it still comes from a HelmRelease, so a `Silence` CR in the same
  apply would race it and fail with `no matches for kind`. `silences/` is its own
  Flux Kustomization with `dependsOn: silence-operator`.
- **API is `observability.giantswarm.io/v1alpha2`**, namespaced, `spec.matchers`
  required with `{name, value, matchType}` where matchType is `=`, `!=`, `=~`,
  `!~` — not the `isRegex`/`isEqual` booleans the older cluster-scoped
  `monitoring.giantswarm.io` CRD used. The operator honours first-match and pushes
  the set to Alertmanager over its v2 API.
- **`networkPolicy.enabled: false`** (chart default is true, flavor kubernetes):
  no default-deny on this cluster, and the chart's policy would need its egress to
  Alertmanager and the API server verified before turning on. Reference repo runs
  it off too.
- **Pointed at `alertmanager-operated.o11y.svc.cluster.local:9093`**, the headless
  peer service, matching the reference; the ClusterIP service is the same single
  pod.
- **The first Silence CR is dated and disposable** (`bjw-s-parity-deploys`,
  ends 2026-11-16) — it covers expected churn for the rest of the series *and* is
  the operator's end-to-end proof, since its comment is what the triage agent
  reads in `/api/v2/silences`. Delete the CR once the window passes instead of
  leaving an expired object in the tree. The equivalent API-created silence used
  while the operator did not exist yet is expired by hand.

Operating section: `docs/alerting.md` → "Silences".

### 2026-11-14 (later still) — the MCP token arrives by Terraform, not by hand

Deploying MikroMCP turned up the case the `bootstrap` workspace exists for. The
server needs an inbound bearer token that nothing upstream issues, and the first
two attempts to get it were both "rwaltr adds a field to the item" — a *generated*
credential being requested as if it were a consumer credential. rwaltr's answer
was to point at `infra/terraform/bootstrap/`, which is right: that workspace is
the one thing in the repo that writes to 1Password, and a value invented in a
vendor console exists in exactly one place with no record of what it is for.

- **A generated value belongs in `bootstrap`**, alongside the Tailscale OAuth
  client and the Cloudflare DNS tokens. `random_password` + `onepassword_item`,
  value in the login's `password` field.
- **Top-level fields only.** The 1Password provider can only write custom fields
  *inside* a section, and External Secrets resolves the two-level `item/field`
  reference every other secret here uses — so `username`/`password` is the shape
  that works, and a field labelled `mcptoken` on a hand-made item cannot be added
  by Terraform anyway.
- **Its own item, not the hand-made one.** `microtik` (router username, password,
  confirmation secret) stays rwaltr's: adopting it would put unreviewed fields —
  his router password among them — under Terraform's control. The MCP's
  ExternalSecret therefore reads two items, which is fine.
- **The apply is still a human command**, because this sandbox has neither fnox
  nor Terraform Cloud credentials (`terraform plan` fails at backend init for want
  of an API token). The declaration is the agent's work; the trust credential is
  not. Documented non-interactive form: `MISE_YES=1
  TF_CLI_ARGS_apply=-auto-approve mise run tf:apply bootstrap`.

### 2026-11-14 (later still) — agentgateway: a second front door

Deployed to `default` ahead of the MCP set, because it was needed for a different
reason: cliproxyapi's OAuth session can only be proven by an authenticated call, and
the client key lives in a Secret Teletran does not read. agentgateway holds that key
in its own environment, so the test moves to the gateway — the pod that has the
credential makes the call.

`cr.agentgateway.dev/charts/agentgateway-standalone` v1.7.0, `mode: readonly`, chart
`config` rendered to a `config.yaml` ConfigMap, `${VAR}` interpolated from the
container env at runtime so no key is in git. Models mirror litellm's list one for
one, minus `whisper` and `piper` (they are litellm-pod sidecar endpoints on
`127.0.0.1:8000`, not reachable from another pod). Not chained to litellm, per the
explicit instruction.

Two chart facts worth keeping: this chart supports `extraEnv` but **not** `envFrom`,
so every secret key has to be named; and `session.secretName` is optional outside
the admin UI, so readonly mode needs no session secret.

### 2026-11-14 (later still) — cliproxyapi: subscriptions behind one endpoint

Sixth item of the bjw-s parity series. `eceasy/cli-proxy-api` v8.0.72 (digest
pinned) in `default`, cluster-internal on 8317, agentgateway as the front door.

- **Three different kinds of secret in one app, kept apart deliberately.** The
  front-door key is generated by `bootstrap` (item `cliproxyapi`); the provider
  sessions are OAuth token pairs on PVC `cliproxyapi-auth` at
  `oauth.auth-dir: /data/.cli-proxy-api`; the config is a Secret rendered from the
  item so it reviews in git while its one value does not.
- **Why the sessions cannot be declared anywhere:** the proxy refreshes and
  rewrites them. A read-only Secret mount fails write-back, and a copy in
  password storage goes stale at the first rotation and breaks the account when
  re-seeded. A human authorises each provider once in a browser; that is the
  irreducible step, not a tooling gap.
- **`HOME=/data`** so anything the process writes relative to home lands on the
  volume and survives a pod roll.
- **The empty state is honest:** the proxy is Ready and serves nothing until a
  login exists. Do not mistake that for a failed deploy — the pod is listening,
  and every request is refused for want of an upstream.
- `management.disable-control-panel: true`, no admin API, no HTTPRoute.
- Image moves fast (v8.0.62 → v8.0.72 in a week), so the digest pin is the only
  thing between a pod roll and an untested release.

Operating doc: `docs/cliproxyapi.md`.

### 2026-11-16 — two read-only cluster API servers, one RBAC boundary each

Seventh item of the series: `kubectl-mcp` (`rohitg00/kubectl-mcp-server` 2.0.0) and
`flux-mcp` (`flux-operator-mcp` v0.62.1), both cluster-internal on 8000, `/mcp`.

- **They are the first workloads that read the cluster API as themselves.** Each has
  its own ServiceAccount and a hand-written ClusterRole; the upstream charts were not
  used for RBAC because both default to more than we want — one binds `cluster-admin`,
  the other ships a `secrets` flag.
- **`secrets` is granted to neither.** The tempting argument is that both mask values
  in output, but masking is formatting applied to a value the process already holds.
  Withholding the verb is the boundary; masking is defence in depth. The cost is that
  `flux-mcp` cannot diff manifests (that needs `secrets` and `patch`), which is an
  accepted trade rather than an oversight.
- **`kubectl-mcp` has no bearer-token auth at all** — only OAuth 2.1 JWT or an explicit
  unauthenticated flag, which the server refuses to start without on a non-loopback
  bind. ClusterIP plus the read-only role are the compensating controls; publishing
  this endpoint needs an OAuth issuer first.
- **`flux-mcp` has no health endpoint**, so its probes are `tcpSocket`. A passing probe
  there means "listening", not "working" — the opposite of the guarantee the HTTP
  probes on cliproxyapi give.
- **`flux-mcp` is AGPL-3.0 and self-described as "in preview"**, the only such
  dependency in the tree. Digest-pinned for that reason.
- `flux-mcp`'s `get_flux_instance` will error here: we run plain Flux, not a
  `FluxInstance` CR. Expected, not a fault.

Operating docs: `docs/kubectl-mcp.md`, `docs/flux-mcp.md`.

### 2026-11-16 (later) — kubesearch and Home Assistant, and what each one holds

Eighth item of the series: `kubesearch-mcp` (perfectra1n/kubesearch-mcp 1.3.0) and
`home-assistant-mcp` (homeassistant-ai/ha-mcp 9.2.0).

- **kubesearch.dev has no API.** The search index ships as daily SQLite release
  assets (~44 MB), so this server is a database downloader plus a query engine, and
  it needs a volume for the same reason: without one, every boot re-downloads.
- **Readiness is the meaningful probe there, not liveness.** The pod is live
  immediately and answerable only once the index lands; `/readyz` encodes that
  distinction and `/healthz` does not.
- **Its clone features are off.** A warm pool of 15 permanently cloned repos and an
  on-request `repo_clone` are egress from a pod that otherwise reads a local file.
  Search does not need either.
- **The Home Assistant server adds no permissions of its own** — it acts with the
  token it is given, which here is the Prometheus long-lived token already in
  `home-assistant-secret`. So it runs read-only and its settings UI is disabled;
  both are one-line reversals and both are deliberate.
- **Its auth is the URL path.** Standard mode has no bearer token; the path is the
  credential. That is tolerable only because nothing routes to it but the gateway.
- Neither app needed a new 1Password *human* entry: one token is Terraform-minted
  (kubesearch), one was reused (HA).

Operating docs: `docs/kubesearch-mcp.md`, `docs/home-assistant-mcp.md`.

## Matter/Thread commissioning pitfalls (Android/GMS + multi-VLAN)

Living list of the non-obvious failure modes we hit wiring Matter + Thread into
a segmented homelab. Not config to apply — context for the next debugging
session. Router-side specifics live in `infra/routeros/README.md`
("Matter over Thread across VLANs").

### The commissioner is a phone, and on Android that means GMS

- **Matter commissioning on Android is mediated by privileged Google Play
  Services modules** (the Matter/Home module and
  `ThreadNetworkControllerService`). Apps — including the Home Assistant
  Companion app — bind to those APIs rather than speaking Matter directly.
- **GrapheneOS sandboxes Play Services without the privileged hooks, so the
  whole commissioning path is effectively unavailable there.** Symptom is not
  a clean error: BLE scan/provision may start and then fail, or Thread
  credential import/export silently does nothing. Controlling an
  *already-commissioned* device from HA on GrapheneOS works fine — it's only
  onboarding (and Thread credential handoff) that breaks.
- **Compounding factor here**: mouse's BT is a MediaTek Wi-Fi/BT combo
  (0e8d:c616) and the OTBR is on a different VLAN than the controlling phone
  (see below), so even with working GMS the phone path is fragile.

### matter-server has no radio, and BLE proxies don't fix it

- Server-side commissioning needs a **real adapter**: BlueZ/D-Bus
  (`/var/run/dbus`) plus `/dev/hci*` visible to the matter-server container.
  Without it every attempt returns
  `commission_with_code: Bluetooth commissioning is not available`
  (confirmed: the pod has no `/sys/class/bluetooth`, no D-Bus socket).
- **ESPHome Bluetooth proxies only extend HA's `bluetooth` integration** —
  they cannot serve matter-server's CHIP BLE layer. Adding a proxy does not
  change that error.
- The host's combo radio is a poor candidate to pass through (Wi-Fi/BT bound
  together); a cheap dedicated USB BT dongle is the sane path if this is ever
  implemented. This is the deferred "server-side BLE" fix.

### Workarounds when the phone can't commission (no code yet, options recorded)

1. **Server-side commissioning** — give matter-server (or a one-shot
   `connectedhomeip` chip-tool container) BLE + the Thread dataset, so HA owns
   the fabric and no GMS is involved.
2. **Dedicated commissioning device** — an old full-Play Android or an
   iPhone/iPad. iOS Matter/Thread does not go through GMS.
3. **Multi-admin** — commission in another ecosystem (Apple Home / Aqara /
   SmartThings) and share the device to HA as a second administrator.
4. **On-network commissioning** — for Wi-Fi Matter devices already on the LAN,
   `commission_with_code` needs no BLE at all.

### Thread over multiple VLANs (recap of the 2026-09-20 fix)

- Thread is its own L2; the border router is the only L3 door. Anything that
  has to reach Thread devices **through the router** needs a static route for
  the OMR prefix — RouterOS ignores RAs while forwarding, and the
  `fc00::/7` blackhole swallows it otherwise.
- The **OMR prefix is chosen at commissioning time** and can change on a new
  dataset — the static route then breaks the phone path silently.
- **mDNS discovery ≠ connectivity**: the router's mDNS repeater reflects IPv4
  only; `_meshcop`/`_matter` over IPv6 link-local cannot cross VLANs.
- **Server path and phone path diverge**: in-cluster pods reach Thread via
  mouse's RA-learned route (bypassing the router) while the phone goes through
  the router. "HA sees the border router" tells you nothing about the phone.
- **The v6 `any -> any` default deny had no logging**, so cross-zone v6
  failures were invisible until `log=yes log-prefix=ZONEDY6` was enabled.
  Turn it on first when debugging Thread/Matter.
- **Structural fix**: keep the border router and the controller (HA /
  matter-server) on the same VLAN. Splitting them is what forces the route +
  firewall allow in the first place.
- **HA's zeroconf is per-interface and defaults to the default route only.**
  A multi-homed HA (multus VLANs) must have each adapter enabled
  (`/config/.storage/core.network` → `configured_adapters`), or its mDNS
  discovery — including Thread border router discovery — silently sees only
  `eth0`. See the 2026-09-22 session entry below.

### 2026-11-18 — the alert feed into Teletran is removed

Ask: "disable hermes' connection to alert manager, entirely." Gone from every
side, not just the noisy half:

- `alertmanagerconfig.yaml` loses the `hermes` route and receiver; the pushover
  paths and every blackhole are untouched, so routing is back to exactly what it
  was before 2026-10-30 (critical child, root `pushover` fallback).
- The `hermes-alert-trigger` ExternalSecret is deleted with its `o11y`
  kustomization line. One less copy of `hermes` / `api_server_key` in the cluster.
- The consumer, the `alert-feed-triage` cron job (id `aa9524f0f633`), is deleted
  from the Hermes cron store via `DELETE /api/jobs/<id>` — the weekly Monday
  sweep was the other way the agent read Prometheus and Alertmanager on its own,
  so leaving it would have kept the connection half-open with no route to report
  through. The `cluster-alert-review` skill stays: it is an on-demand procedure,
  not a feed.
- **Lesson**: the paging-budget note said the feed was additive, but an
  always-firing receiver is drift by construction — it made the routing table
  truthfully describe a consumer that also had to be deleted out-of-band, and the
  compensation route (`pushover` catch-all, added only because the catch-all
  `hermes` child would otherwise swallow warnings) had to be removed with it.
  Removing (`git revert` of #963, essentially) was cheaper than maintaining the
  coupling between a git receiver URL and a job id in agent state.

### 2026-11-18 (later) — litellm is deleted, agentgateway is the only door

Ask: "agentgateway has fully replaced litellm, remove litellm and everything
dependent on it." Deleted whole: the app, `litellm-config`, `litellm-secret`, the
`litellm-models` PVC (20Gi), the `litellm.waltr.tech` route, its Homepage tile and
`docs/local-llm.md`. Four apps and one CronJob pointed at port 4000 and now point at
agentgateway's **8082**, the unauthenticated in-cluster listener:

| Consumer            | Model               | Env                         |
| ------------------- | ------------------- | --------------------------- |
| `hermes`            | local aliases       | `providers.agentgateway`    |
| `homebox-companion` | `qwen3.8-omni-flash`| `HBC_LLM_API_BASE`          |
| `immich-paperless`  | `intel-vl`          | `AIGW_URL`                  |
| `paperless`         | `intel-vl`          | `PAPERLESS_AI_LLM_ENDPOINT` |
| `paperless-extract` | `intel-vl`          | `AIGW_BASE_URL`             |

8082 is the right landing spot rather than a minted per-client key: all of them
already shared litellm's single master key, so a key each would have been new
blast-radius accounting for no actual separation. Their `LITELLM_*` env vars were
renamed to `AIGW_*` and their keys deleted — the listener has no auth, so what is
left is a literal `unused` where an OpenAI-shaped client insists on a bearer.

**Audio did not survive, and should not have.** The speaches sidecar (whisper/piper)
was a second copy of what the `wyoming-*` pods already serve HA, and nothing in the
cluster ever called litellm's port 8000. `parakeet` on 10301 is the OpenAI-compatible
STT door if one is wanted again. `homebox-companion` still imports the litellm
*Python library* — that is the app's own code, not our proxy, and it does not require
the proxy to exist.

**What git could not move.** Home Assistant's native LiteLLM integration is
config-flow only and lives in `.storage` on the HA PVC. It must be repointed by hand
to `http://agentgateway.default.svc.cluster.local:8082`, and the existing
`conversation.deepseek_v4_1_flash` entity kept in the Glados pipeline. This is the
same class of coupling as the alert-feed job id in the entry above: a git-owned
upstream with a UI-owned consumer, which will drift silently.

Lost with litellm, deliberately: `drop_params: true` and `num_retries: 2`. An
unsupported parameter or a dead alias now surfaces instead of being stripped or
retried, which is the behaviour we want from a proxy that is the only door.

**Lessons.**
- **A parallel front door is cheap to run and expensive to remove.** agentgateway ran
  beside litellm from 2026-11-14 with every upstream duplicated, and the cutover
  still touched nine manifests for URL and key plumbing. Front both doors at one
  config where possible; the cost lands on the day you delete one.
- **`docs/local-llm.md` was carrying knowledge with no other home** (the HA
  integration's config-flow-only nature, the Dan Manners spend-log retention, the
  ollama decision-quality measurements). Deleting an app should mean moving its
  operational notes into the surviving app's doc in the same commit, not just
  deleting the file.
- **Verified before cutting over, not after**: `/v1/models` and a real
  `deepseek-v4.1-flash` completion through 8082 from another pod. The vision aliases
  could not be verified because Dan's gateway was returning `503 upstream connection
  failed` through *both* proxies at the time — a pre-existing outage, and the reason
  the cutover looks safe rather than proven for `intel-vl`.

### 2026-12-01 — HomeBox and homebox-companion are removed, Kept is the inventory

Kept replaced HomeBox (see `docs/kept.md`). Deleted whole: `homebox` and
`homebox-companion` (apps, Kustomizations, OAuth2 client, ExternalSecrets),
`docs/homebox.md`, the `homebox` MCP server in `.pi/mcp.json` and the
`HOMEBOX_TOKEN` entry in `fnox.toml`. Earlier entries that mention them stay as
history.

**What git could not remove.** Three 1Password items (`homebox`, `homebox-mcp`,
`homebox-companion`) and the kopia repository data on `tank/backup/k8s`. The
`homebox-data` PVC is owned by the HelmRelease, so prune most likely deletes it.

### 2026-12-17 — Music Assistant redeployed (music-assistant.waltr.tech, internal)

- Re-enabled the app that went off on 2026-10-11 and was never adopted. The
  revert was the one line in `apps/default/kustomization.yaml` that the disable
  entry predicted; no manifest changed shape. Image bumped in the same commit
  from 2.10.8 (`661e88b`) to the current stable 2.11.0 (`2cb55de`), since the
  disabled app stops getting renovate PRs that stick.
- **The config PVC is gone, so this is a first run, not a restore.** Prune took
  the 5 Gi `music-assistant` PVC with the HelmRelease in 2026-10. Providers,
  streaming tokens and the library index all have to be entered again — the
  order is in `docs/music-assistant.md`. The nightly kopiur snapshot is the
  recovery path if an older snapshot is preferred over a rebuild.
- **Route stays `envoy-internal`.** MA's own UI has no authentication, so
  publishing it would expose the setup page. Same call as 2026-10.
- **HA side is still out-of-band.** The `music_assistant` integration in HA's
  `.storage` points at `http://music-assistant.default.svc.cluster.local:8095`.
  It was supposed to be deleted in 2026-10 and may still be there half-broken;
  re-add or repair it in the UI, git cannot reach it.
- **Discovery on the `clients` macvlan works.** First boot logged the Chromecast
  and AirPlay/Sendspin bridges finding `Master Bedroom` and the LG webOS TV, so
  the L2 path survived a year of router and VLAN changes. The IP (`10.20.0.13`)
  and MAC (`a6:30:00:10:20:0d`) were free below the DHCP pool.
- **AudioMuse-AI is reachable from MA.** The provider needs the AudioMuse API
  token, which lives in AudioMuse's database and is read in its UI, not in git.
  `audiomuse` NetworkPolicy gained an ingress rule for the music-assistant pod
  on port 8000 — without it the provider call times out.
- **Stream server IP had to be pinned to the macvlan address.** On `auto` MA
  advertised its Cilium pod IP (`10.244.0.204`) on port 8097, and the RB5009 has
  no route for `10.244.0.0/16` — packets left the WAN default route, so the TV
  stayed on a loading spinner and MA logged `media playback error`. Set
  Settings → System → Network → Published IP address to `10.20.0.13`; the log
  now reads `Started streamserver on 10.20.0.13:8097`. The value sits in
  `/data/settings.json` on the PVC, not in git, so a PVC rebuild needs it
  again — it is now step 2 of the first-run list in `docs/music-assistant.md`.
- **Lessons after the first evening (rwaltr).** Chromecast playback is clunky,
  and MA cannot set the TV volume directly — a Cast-side limit, not the network.
  A native Sendspin speaker exposes volume, mute and group sync at the protocol
  level, so real speakers are the better endpoint. Every player found on first
  boot (two TVs, Master Bedroom, Public space) is a Cast or AirPlay bridge on
  the same native path. Recorded in `docs/music-assistant.md` under Rough edges.

### 2026-12-17 (later) — Music Assistant parked, pod off, config kept

- rwaltr: Chromecast is clunky and cannot be driven for TV volume, so playing
  with MA waits for Sendspin speakers. Disabled with `replicas: 0` on the
  HelmRelease controller — **not** by commenting `apps/default/kustomization.yaml`
  again, which prunes the app and takes the PVC with it.
- What survives: the 5 Gi `music-assistant` PVC (providers, AudioMuse token,
  `publish_ip: 10.20.0.13`), the HTTPRoute and the nightly kopiur snapshot. What
  stops: the pod, the stream server on `10.20.0.13:8097`, player discovery.
- Waking it up is the one value back to `1`. The HTTPRoute stays annotated for
  Homepage, so the dashboard tile is still there and will fail until then.

## Open questions

- [ ] Controlled reboot mechanism for OS updates: kured vs manual?
- [ ] bjw-s parity series is paused after metrics-server/chaski/it-tools/silence-operator/agentgateway/cliproxyapi/MCP servers: **kanidm via kaniop, or CloudNativePG, next?** (2026-11-14)

- [ ] SOPS+age (keep) vs 1Password Connect + ESO (adopt)?
- [ ] Dedicated service CIDR for BGP pool: `192.168.x.0/24` — pick one
- [ ] Router ASN / node ASN assignment
- [x] ~~Which VLAN ID is the "served" VLAN?~~ → **30 (iot) + 40 (cameras), both reached
      via k8s (home-assistant/macvlan or BGP), NOT configured on the host** (2026-08-13)
- [x] ~~`infra/k0s/kyz-0.yml` superseded by `mouse.yaml`~~ → deleted with uCore decom (2026-08-13)
- [x] ~~Do other hosts stay on uCore, or does everything move to Flatcar?~~ → everything moves; uCore decommissioned 2026-08-13
````
