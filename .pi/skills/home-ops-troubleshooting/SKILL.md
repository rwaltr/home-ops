---
name: home-ops-troubleshooting
description: "Troubleshoot common home-ops failures: mise task errors, Flatcar/Butane build and boot failures, fnox/1Password secret resolution, and Terraform state. Use when a mise task, build, or apply fails in the home-ops repo."
---

# home-ops troubleshooting

## mise task failures

- `mise doctor` to check the environment
- Check task logs for specific errors
- View task definitions in `.mise/tasks/`
- `mise tasks deps <task>` to see dependencies

## Flatcar build failures

- Check Butane syntax: `butane --strict < file.bu`
- Review build outputs in `infra/flatcar/ignition/`
- Boot loops: check `.vm/<host>-console.log` for `ignition-files ... res=failed`
  (see the Ignition limits section in `REFACTOR_PLANS.md`)

## fnox / 1Password secret resolution errors

- `fnox check` resolves every secret in the active profile without printing values
- `fnox doctor` reports config, providers and environment
- Providers and secrets live in `~/.config/fnox/config.toml` (chezmoi) and `fnox.toml`
  (this repo); the 1Password bootstrap token is in the OS keychain under service `fnox`
- `1Password: item ... does not have a field ...` means the item/field path is wrong
  (`op://<vault>/<item>/<field>`), not an auth failure
- The `tf:*` tasks run `cdktn` (which runs `terraform`) with only `CLOUDFLARE_API_TOKEN`,
  `PORKBUN_API_KEY` and `PORKBUN_SECRET_KEY` exported — they deliberately do not
  inherit the whole fnox environment (provider plugins are third-party binaries)

## Terraform state issues

- Check the stack is correct (`mise run tf:plan <stack>`)
- Ensure the Terraform Cloud connection is up
- Provider versions are pinned in `infra/cdktn/cdktf.json`. Re-run `mise run tf:init` if the generated bindings in `.gen` are stale
- A workspace lock in HCP Terraform blocks every plan/apply; unlock it in the
  TFC UI or `POST /api/v2/workspaces/<id>/actions/unlock`
- Providers: `cloudflare/cloudflare` (v5), `icco/porkbun`, `tailscale/tailscale`,
  `1password/onepassword`, `hashicorp/tfe`, `hashicorp/random`, all pinned in `cdktf.json`
- The cloudflare v5 migration is done: `cloudflare_record` is now
  `cloudflare_dns_record` and the old `cloudflare_zone_settings_override` was
  replaced by one `cloudflare_zone_setting` per setting (`for_each` over
  `zoneSettings` in `stacks/cloudflare.ts`). If a plan reports "no schema
  available for cloudflare_zone_settings_override", the v4 resource is still in
  state — remove it with `terraform state rm` while the v4 provider is installed
- Use the mise `tf:*` tasks rather than raw `terraform` where a task exists
