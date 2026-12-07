# Terraform as CDK Terrain (cdktn)

`infra/terraform/` HCL became TypeScript stacks in `infra/cdktn/` using
[CDK Terrain](https://cdktn.io/docs). State did not move. Every stack reuses its
existing HCP Terraform workspace, so the same state, locking and history carry over.

Tracking issue for what comes next (Flux reconciling these stacks): #1203.

## Layout

```text
infra/cdktn/
  cdktf.json          # provider pins (the only place versions live), telemetry off
  package.json        # cdktn, constructs, typescript, tsx
  main.ts             # the app: one stack per HCP Terraform workspace
  policy.hujson       # tailnet policy, staged into the tailscale stack as an asset
  stacks/
    tailscale.ts      # tailscale-provisioner
    cloudflare.ts     # cloudflare-provisioner
    tf-cloud.ts       # tfcloud-provision (creates the other three workspaces)
    bootstrap.ts      # bootstrap-provisioner (credentials into 1Password)
  constructs/
    migadu-email.ts   # the shared Migadu DNS records, applied to each zone
    minted-login.ts   # a generated credential written to a 1Password login
```

`.gen/`, `cdktf.out/` and `node_modules/` are gitignored. `mise run tf:init` rebuilds them.

## Running it

The task names did not change. They call `cdktn` now.

| Task                        | Runs                               |
| --------------------------- | ---------------------------------- |
| `mise run tf:init`          | `npm ci`, then `cdktn get`         |
| `mise run tf:validate`      | `tsc --noEmit`, then `cdktn synth` |
| `mise run tf:check`         | init and validate                  |
| `mise run tf:plan <stack>`  | `cdktn diff <stack>`               |
| `mise run tf:apply <stack>` | `cdktn deploy <stack>`             |

`<stack>` is `bootstrap`, `cloudflare`, `tailscale` or `tf-cloud`. Extra arguments go
after `--`. Credentials still come from per-stack `fnox get` calls in
`.mise/tasks/tf/{plan,apply}`. Nothing reads a secret at synth time, so `cdktf.out` holds
none.

Tools come from `.mise.toml`: `node` 24 and `npm:cdktn-cli`. CDKTN needs node 22.23.4 or
newer. `terraform` stays, because `cdktn` shells out to it.

## What carried over, and how

- **Addresses.** Every resource sets `overrideLogicalId` to its HCL name. Constructs
  change the construct path but not the Terraform address, so state still matches. A drift
  here would recreate live resources, so check it first on any refactor:
  `terraform state list` against the keys in `cdktf.out/stacks/<stack>/cdk.tf.json`.
- **Backend.** One `CloudBackend` per stack, named after the workspace. Without it a stack
  defaults to local state and plans to create everything.
- **`policy.hujson`.** `TerraformAsset` copies it into the stack's `assets/` folder and
  `Fn.file` reads it from there.
- **`moved` blocks.** Dropped. They belonged to the Cloudflare provider v4 to v5 migration
  and the state already holds the new addresses.

## Traps found while porting

These hit the converter and hand-written code alike.

1. **`for_each` on a map.** `TerraformIterator.fromList(map)` synthesizes `toset(map)`, so
   the instance keys become the values and every instance is recreated. Use
   `TerraformIterator.fromMap`. It applies to `zoneSettings` in `stacks/cloudflare.ts`.
2. **`for_each` on a data source.** `fromList(dataSource)` aborts synth with a circular
   reference error. Use `TerraformIterator.fromDataSources`.
3. **A raw `${...}` inside a function.** Wrapping a raw interpolation in `Fn.one` or
   `Fn.jsonencode` nests it and synth warns it is not supported. Build the expression with
   `forExpressionForList` instead.
4. **A missing provider block.** Synth fails with "Found resources without a matching
   provider construct". `random` needs `new RandomProvider(...)` even with no settings.
5. **`cdktn deploy` has no `-replace`.** To replace one resource, run `terraform apply
-replace=...` in `cdktf.out/stacks/<stack>` with the stack's credentials exported.
   `docs/secrets.md` has the case for the Cloudflare tokens.

## Verification

Each stack was gated on `cdktn diff` reporting no changes against its live workspace
before the HCL was deleted:

| Stack        | Resource addresses | Instances refreshed |
| ------------ | ------------------ | ------------------- |
| `tailscale`  | 4                  | 4                   |
| `cloudflare` | 48                 | 120                 |
| `tf-cloud`   | 7                  | 6                   |
| `bootstrap`  | 26                 | 22                  |

`tailscale` also ran a no-op `cdktn deploy`. No stack has had a deploy that changed
anything. The first real change goes through the normal plan first.

Moving `policy.hujson` changed one value, `acls_external_link`, from the old
`infra/terraform/...` path to `infra/cdktn/policy.hujson`. That is the only planned change.
The plan also lists `regional_routing_on` and `route_selection` as `(known after apply)`.
The provider recomputes those on any in-place update, so they are not edits.

## Rollback

`git revert` the removal of `infra/terraform/` and run `mise run tf:plan` with the old
tasks. Both configurations target the same HCP workspaces, so only one may apply at a time.

## Not done

- `tflint` was removed. It had nothing left to read. `trivy config` no longer sees HCL and
  scans the repo's other IaC only. Scanning the synthesized JSON is undecided.
- Renovate has no manager for `cdktf.json` provider pins. They are the only place provider
  versions live now, so a bump is manual until a custom manager is added.
- `.terraform.lock.hcl` files went with the HCL. `cdktn` writes a lock file per synthesized
  stack under `cdktf.out`, which is gitignored.
