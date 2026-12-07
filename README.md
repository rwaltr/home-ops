<div align="center">

<img src="https://raw.githubusercontent.com/rwaltr/branding/master/vector/logo.svg" width="144px" height="144px"/>

# home-ops

### _Flatcar · k0s · Cilium — GitOps homelab, cloud-managed with Terraform_

[![Discord](https://img.shields.io/discord/673534664354430999?style=for-the-badge&label=discord&logo=discord&logoColor=white)](https://discord.gg/k8s-at-home)
[![hk](https://img.shields.io/badge/hk-enabled-brightgreen?style=for-the-badge)](https://github.com/jdx/hk)
[![last-commit](https://img.shields.io/github/last-commit/rwaltr/home-ops?style=for-the-badge&logo=git&logoColor=white)](https://github.com/rwaltr/home-ops/commits/master)
[![stars](https://img.shields.io/github/stars/rwaltr/home-ops?style=for-the-badge&logo=github)](https://github.com/rwaltr/home-ops/stargazers)
[![k0s](https://img.shields.io/badge/k0s-v1.36-326CE5?style=for-the-badge&logo=kubernetes&logoColor=white)](https://k0sproject.io/)

</div>

## 📖 Overview

Monorepo for my personal homelab. The main host (**mouse**) runs Flatcar Container Linux (immutable OS) with a single-node k0s + Cilium cluster managed by Flux GitOps (`infra/k8s/kyz`); cloud resources are managed with Terraform through CDK Terrain. In-cluster: OpenEBS hostpath storage, kopiur + kopia backups to RustFS on the tank pool, 1Password Connect secrets, monitoring (o11y group).

> 🗺️ Migration plan, decisions log, and lessons: **[REFACTOR_PLANS.md](REFACTOR_PLANS.md)**

```
Flatcar (ZFS sysext) → k0sctl/k0s → Cilium (BGP) → Envoy Gateway → Flux
```

## 🗂️ Repository Structure

| Path             | Purpose                                                   |
| ---------------- | --------------------------------------------------------- |
| `infra/flatcar/` | Butane → Ignition host configs (`base.bu` + per-host)     |
| `infra/k0s/`     | k0sctl cluster definitions                                |
| `infra/k8s/`     | Flux GitOps cluster config (`kyz` site: apps, groups, ks) |
| `infra/cdktn/`   | Terraform as TypeScript: Cloudflare, Tailscale, 1Password |
| `fnox.toml`      | Project secret references (1Password via fnox)            |
| `.mise/tasks/`   | Task automation (flatcar VM lifecycle, terraform)         |

## 🔧 Infrastructure

### 🚗 Flatcar

Immutable, container-first host OS configured in `infra/flatcar/` via Butane → Ignition. A shared `base.bu` (users, Tailscale, mDNS, update policy) merges into per-host configs. ZFS comes from the official systemd-sysext; the tank pool is created by hand and **imported** by Ignition.

Raw qemu test VMs (no libvirt) validate every config end-to-end. Tasks take a host argument (`test` = scratch VM, `mouse` = mirrors production):

```bash
mise run flatcar:bootstrap mouse  # full env: boot → seed tank → verify → k0s + Cilium + nginx
mise run flatcar:vm test          # build ignition, download image, boot VM
mise run flatcar:verify test      # verify ZFS sysext, pool, VLAN over SSH
mise run flatcar:k0s test         # install k0s + Cilium, nginx smoke test
mise run flatcar:seed mouse       # hand-create tank like bare metal, then reboot
mise run flatcar:clean test       # destroy VM and disks
```

### ☸️ Kubernetes (k0s)

Single-node k0s cluster on mouse (v1.36, Cilium as kube-proxy replacement), managed via k0sctl configs in `infra/k0s/`. The cluster is **Flux GitOps** (flux-operator + flux-instance) rooted at `infra/k8s/kyz` — app groups under `apps/` with per-app Kustomizations.

Key platform apps:

- **Storage** — OpenEBS localpv-provisioner, `openebs-hostpath` class (non-default, NVMe) — the tank pool deliberately stays outside the PVC lifecycle
- **Backups** — [kopiur](https://github.com/home-operations/kopiur) + kopia → in-cluster RustFS (S3) on `tank/backup/k8s` (see [apps/kopiur-system](infra/k8s/kyz/apps/kopiur-system/README.md))
- **Logging** — none; VictoriaLogs + Fluent Bit were decommissioned 2026-11-07 to relieve memory pressure (see [docs/logging.md](docs/logging.md))
- **Secrets** — 1Password Connect + External Secrets (`kopia`, `pushover`, … items in vault `home-ops`)

### 🌐 Terraform

Cloud resources, managed with Terraform written in TypeScript (CDK Terrain):

- **Cloudflare** — DNS, zones and zone settings (`infra/cdktn/stacks/cloudflare.ts`)
- **Porkbun** — registrar nameserver delegation, in the same stack
- **Terraform Cloud** — workspace management (`infra/cdktn/stacks/tf-cloud.ts`)

### 🔐 Secrets

[1Password](https://1password.com) is the source of truth. Local and CI tooling reads it through
[fnox](https://fnox.jdx.dev) (references in `fnox.toml`); in-cluster workloads get secrets via
1Password Connect + External Secrets. No secrets are encrypted into this repository.

## 🖥️ Current Host

**mouse** (Flatcar) — primary infrastructure host:

| Role           | Details                               |
| -------------- | ------------------------------------- |
| Storage        | ZFS tank pool (raidz1×2, `/var/tank`) |
| Kubernetes     | single-node k0s + Cilium              |
| Object Storage | RustFS (S3-compatible, in-cluster)    |
| Backups        | kopiur + kopia → RustFS on tank       |
| Monitoring     | Netdata (moving in-cluster)           |
| Access         | Tailscale + mDNS (`mouse.local`)      |

Config: `infra/flatcar/butane/hosts/mouse.bu`

## 🌐 Networking

<details>
  <summary>Click here to see the high-level network diagram</summary>

```mermaid
flowchart TD
    isp(["🌍 ISP · CGNAT, IPv4 only"]) --> ont["ONT / modem<br/>172.16.1.0/24 (RFC1918 WAN)"]
    ont --> wan

    subgraph gw["gateway-132l · MikroTik RB5009UG+S+"]
        wan["ether1-wan"]
        br["br-lan · VLAN filtering · NAT44"]
        wan --- br
    end

    br -- "VLAN 20 access" --> tv1["📺 Living Room"]
    br -- "VLAN 20 access" --> tv2["📺 Bedroom"]
    br == "trunk · VLANs 10–60" ==> sw["Study switch<br/>10.10.0.100"]

    sw --> ap["📶 ap1-132l · CAPsMAN<br/>10.10.0.104"]
    sw --> mouse["🖥️ mouse · Flatcar + k0s"]

    ap -- "IoT SSID" --> iot["🏠 IoT · VLAN 30"]
    ap -- "primary SSID (WPA3)" --> wificlients["📱 WiFi clients · VLAN 20"]
    ap -. "access-list MAC override" .-> cams["🎥 cams · VLAN 40"]

    mouse -. "planned: Cilium BGP<br/>LB VIPs as /32s" .-> br
```

</details>

The network is segmented into six VLANs on a single bridge (`br-lan`, vlan-filtering).
The ISP is behind **CGNAT** — the WAN is a private 172.16.1.0/24 with no inbound
v4, so external access is via Tailscale. IPv6 is **ULA-only**
(`fdad:207a:f1ab::/48`, one /64 per VLAN matching its ID, SLAAC) — the ISP
delegates no prefix, so v6 stays internal. The router is `.1` / `::1` on every
segment.

| VLAN | Name      | IPv4         | IPv6 (ULA)             | DHCP/RA | Purpose                     |
| ---- | --------- | ------------ | ---------------------- | ------- | --------------------------- |
| 10   | mgmt      | 10.10.0.0/24 | fdad:207a:f1ab:10::/64 | ✔       | Network gear + `mouse` host |
| 20   | clients   | 10.20.0.0/24 | fdad:207a:f1ab:20::/64 | ✔       | TVs, phones, laptops        |
| 30   | iot       | 10.30.0.0/23 | fdad:207a:f1ab:30::/64 | ✔       | Appliances and robots       |
| 40   | cameras   | 10.40.0.0/24 | fdad:207a:f1ab:40::/64 | ✔       | Reolink cameras             |
| 60   | untrusted | 10.60.0.0/24 | fdad:207a:f1ab:60::/64 | ✔       | Guest — upstream DNS only   |

The router recurses DNS to Quad9/Cloudflare and repeats mDNS between clients
and IoT. A link-local rescue port lives on `ether8-oob` (`fe80::1`).

WiFi is served by a CAPsMAN-managed AP with two SSIDs — a primary WPA3 SSID
that lands in clients, and an IoT SSID that lands in IoT. The neat part: a
per-MAC access-list overrides the SSID's default VLAN at association time, so
devices join whichever SSID they can handle but still get sorted into the right
segment — the WiFi cameras associate normally yet land in the cameras VLAN, and
the LG TV on the IoT SSID gets upgraded to clients.

## 💾 Storage

<details>
  <summary>Click here to see the storage layout</summary>

```mermaid
flowchart TD
    nvme["🚀 Kingston 1TB NVMe<br/>Flatcar OS · xfs"]

    subgraph das["🗄️ TerraMaster DAS · USB 3.0 · 6× 6TB"]
        subgraph rz0["raidz1-0"]
            sdc["sdc"]
            sdd["sdd"]
            sde["sde"]
        end
        subgraph rz1["raidz1-1"]
            sda["sda"]
            sdb["sdb"]
            sdf["sdf"]
        end
    end

    rz0 & rz1 --- tank[("tank · 32.7T raw<br/>10.0T used · 30%")]

    tank --> nas["tank/nas · 6.64T<br/>media library + pictures"]
    tank --> home["tank/home/rwaltr · 36.8G"]
    tank --> backup["tank/backup/k8s · kopia repo<br/>via in-cluster RustFS"]
    tank --> svc["tank/services · empty<br/>reserved → in-cluster services"]
```

</details>

All data lives on `tank` — two 3-wide raidz1 vdevs across six 6TB drives in a
USB-attached TerraMaster DAS (each disk on its own ASMedia SATA bridge). The
Flatcar OS runs on a separate 1TB NVMe. Every dataset uses lz4 compression with
`atime=off` and `xattr=sa`.

| Dataset           | Mountpoint             | Used  | Purpose                          |
| ----------------- | ---------------------- | ----- | -------------------------------- |
| tank              | /var/tank              | 6.69T | Pool root                        |
| tank/nas/library  | /var/tank/nas/library  | 6.63T | Media, games, books, music       |
| tank/nas/pictures | /var/tank/nas/pictures | 14.4G | Photo library                    |
| tank/home/rwaltr  | /var/tank/home/rwaltr  | 36.8G | Home directory                   |
| tank/backup/k8s   | /var/tank/backup/k8s   | —     | kopia repository (via RustFS)    |
| tank/services     | /var/tank/services     | —     | Reserved for in-cluster services |

Pool health is automated with a monthly scrub timer and `zfs-zed` for events.
Workload PVCs use OpenEBS hostpath on the OS NVMe (non-default class) — tank
stays out of the PVC lifecycle by design. PVC backups run via **kopiur +
kopia** into the in-cluster RustFS backed by `tank/backup/k8s`, validated
end-to-end (backup → wipe → restore → checksum match) — see
[apps/kopiur-system](infra/k8s/kyz/apps/kopiur-system/README.md). The 3-2-1
offsite leg (mirror to Backblaze B2) is planned via kopiur's
`RepositoryReplication`.

## ☁️ Cloud Integrations

- **Cloudflare** — DNS and domain management (familylegacy, legacy, prof, public zones)
- **Backblaze B2** — S3-compatible backup storage for long-term retention

## 🧰 Tools

| Tool      | Use                           | Status     |
| --------- | ----------------------------- | ---------- |
| Flatcar   | Operating System              | ✅         |
| k0s       | Kubernetes (single-node)      | ✅         |
| Cilium    | CNI (kube-proxy replacement)  | ✅         |
| Flux      | GitOps                        | ✅         |
| OpenEBS   | Hostpath local storage        | ✅         |
| kopiur    | PVC backups (kopia-native)    | ✅         |
| RustFS    | S3-compatible Storage         | ✅         |
| 1Password | Secrets (Connect + ESO)       | ✅         |
| ZFS       | Storage & Snapshots           | ✅         |
| fnox      | Secret Resolution (1Password) | ✅         |
| Terraform | Cloud Resource Management     | ✅         |
| Netdata   | System Monitoring             | 🚧 planned |
| mise      | Task Runner & Tool Mgmt       | ✅         |
| hk        | Git Hooks & Linting           | ✅         |

## 🛠️ Development

Linting and formatting are defined once in `hk.pkl` and run through mise:

```sh
mise install
hk install --global --mise   # once per machine; no-ops in repos without hk.pkl
# or, for a single clone / container:
mise run setup

mise run lint   # hk check --all
mise run fmt    # hk fix --all
```

## 🖊️ TODOs

In-code TODOs use the `TODO:` format — [search the repo](https://github.com/rwaltr/home-ops/search?q=TODO%3A).

---

<div align="center">

**🤟 Thanks** — [onedr0p](https://github.com/onedr0p) · [anthr76](https://github.com/anthr76) · [danmanners](https://github.com/danmanners) for inspiration
**🌐 Community** — [k8s-at-home Discord](https://discord.gg/k8s-at-home)
**📬 Contact** — GitHub Issues · Email
**📜 Changelog** — [commit history](https://github.com/rwaltr/home-ops/commits/master)

</div>
