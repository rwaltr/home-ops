# Router-local DNS filtering

Blocky runs as the RB5009's one explicitly approved router-local container. It is a
small DNS proxy, not a new owner for local zones. RouterOS remains the client-facing
DNS service, and its existing static records/FWD entries remain authoritative for
`mouse` and `waltr.tech`.

## Request path

```text
LAN client → RouterOS DNS
              ├─ mouse / other static names → RouterOS
              ├─ waltr.tech → k8s-gateway (10.10.100.53 / v6 VIP)
              └─ public names → Blocky (172.31.53.2)
                                   ├─ A / other types → Quad9 DoH
                                   └─ AAAA → NOERROR, empty answer
```

Blocky config is `infra/routeros/blocky/config.yml`; the RouterOS wiring is
`infra/routeros/blocky/routeros.rsc.tmpl`. Apply both with the reviewed,
confirmation-gated task after its prerequisites are ready:

```sh
mise run routeros:dns-apply -- https://10.10.0.1 /path/to/routeros-ca.pem usb1-part1/containers/blocky
```

Use a URL whose hostname/IP is covered by the RouterOS HTTPS certificate. The
storage argument is the mounted external volume path, not a local workstation path.
The task checks HTTPS trust, the RouterOS user, SSH key access, container mode, and
that the volume is mounted before it uploads or applies anything. It stages the
config and `.rsc` through SCP, then imports the script through REST over HTTPS.
It does not use the plaintext `www` REST endpoint.

## One-time prerequisites

1. Attach a USB SSD, format it with a RouterOS-supported ext3/ext4 filesystem, and
   note its mounted name (for example `usb1-part1`). MikroTik recommends external
   storage for container images and data. The router's built-in NAND is not the
   deployment target.
2. Container mode is already enabled on `mouse-router`; verify it remains enabled.
   Enabling it on another router requires physical confirmation.
3. Install a trusted certificate for `www-ssl`, with a SAN matching the HTTPS URL
   used by the task, enable `www-ssl`, and export the CA certificate to the
   workstation. The CA file is public trust material, not a private key.
4. Create a dedicated RouterOS user and group for this deployment. Its group needs
   `read`, `write`, `api`, `rest-api`, and `ssh` policies: REST applies the config,
   and SCP transfers the two tracked files. Restrict the services/firewall to the
   management network. Do not reuse the read-only MikroTik MCP identity.
5. Store the dedicated user's `username` and an alphanumeric-only `password` in a
   1Password Login item titled `mikrotik-dns`, in vault `home-ops`, then resolve
   them using the `MIKROTIK_DNS_USER` and `MIKROTIK_DNS_PASSWORD` fnox references in
   `fnox.toml`. Authorize the workstation's SSH public key for that RouterOS user;
   the task uses `~/.ssh/id_ed25519` unless `MIKROTIK_DNS_SSH_KEY` is set.
6. Add the router HTTPS CA PEM to the workstation and make sure the router's SSH
   host key is already present in `known_hosts`. The task uses strict host-key
   checking.

The apply task creates the Blocky network bridge, veth, firewall egress allow,
container mount/container, and updates the router's upstream list and the untrusted
DHCP scope. It preserves the existing four plain-DNS fallbacks, in this order:
`9.9.9.9`, `149.112.112.10`, `1.1.1.1`, `1.0.0.1`. Every fallback can return AAAA
records if Blocky is unavailable; this fail-open behavior is deliberate. RouterOS
currently advertises itself to the mgmt, clients, IoT, and camera scopes, but the
untrusted scope advertises public resolvers. The apply changes that one scope to
`10.60.0.1` so DHCP clients across VLANs receive the same DNS path. This is a
cooperative policy: clients or apps using their own DoH can bypass it.

## Policy and limits

- Blocky v0.36.0 filters **AAAA query types globally**. The workstation test proved
  both dual-stack names and AAAA-only names return `NOERROR` with no answer over
  UDP and TCP.
- HTTPS/SVCB queries are not filtered. Their `ipv6hint` values may still let some
  clients attempt IPv6; this design only suppresses AAAA answers.
- Quad9 DoH is the only Blocky upstream. RouterOS retains the existing plain
  upstreams as failover, so those queries are unencrypted and unfiltered if Blocky
  is down.
- `waltr.tech` still depends on k0s/k8s-gateway. If k0s is down, that internal zone
  may not resolve; public DNS filtering remains available while Blocky is healthy.
- Blocky has no native admin UI. Query logging is disabled to avoid storing domain
  history; because RouterOS forwards the public queries, Blocky would see RouterOS
  as the client anyway.
- The container is on a private bridge and may make outbound HTTPS only to Quad9's
  DoH IPs. It is not an alternate client-facing DNS listener. RouterOS filters
  client traffic to its private subnet by the existing default-deny policy.
- Hosting DNS on the router shares DNS availability with that router and adds
  third-party container code to its attack surface. This is the approved exception
  to the project rule that services run in k0s.

## Verify after a later deployment

From a LAN client using RouterOS DNS:

```sh
dig @10.20.0.1 A google.com
dig @10.20.0.1 AAAA google.com       # NOERROR, empty answer
dig @10.20.0.1 AAAA ipv6.google.com  # NOERROR, empty answer despite AAAA-only target
dig @10.20.0.1 A homeassistant.waltr.tech
```

Also inspect `/container/print` and confirm Blocky is running, then stop it briefly
in a planned test window: public DNS should resolve through the plain fallback and
may return AAAA. Start it again and confirm the filter returns. This verifies the
accepted failure behavior rather than assuming it.

## Rollback

The apply task does not automatically undo a partially completed router import.
Before a live rollout, export/save a RouterOS configuration backup. To roll back,
restore the original DNS upstream list and untrusted DHCP DNS (`1.1.1.1,9.9.9.9`),
then remove the `blocky` container, `blocky-config` mount, `blocky: outbound Quad9
DoH` filter rule, `blocky-doh` address-list entries, and the Blocky bridge/address/
veth. Restore the prior `/container/config` registry/temp directory values only
if no other container now uses them. Leave the `mouse` static records and
`waltr.tech` FWD entries untouched.
