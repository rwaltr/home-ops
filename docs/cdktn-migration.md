# Migrating Terraform to CDK Terrain (cdktn) — assessment

What it would take to replace `infra/terraform/` HCL with [CDK Terrain](https://cdktn.io/docs)
(a.k.a. CDKTN, the community successor to CDKTF), based on a spike run on 2026-11-09
against the live workspaces. Verdict: **feasible and non-destructive, roughly one day
of work**, gated on one clean `plan` per workspace.

## What is actually there

| workspace  | HCL | providers (binding source)                                                 | state instances |
| ---------- | --- | -------------------------------------------------------------------------- | --------------- |
| bootstrap  | 245 | tailscale 0.29.3, onepassword 3.4.1, cloudflare 5.28.1 (no prebuilt for 2) | 10              |
| cloudflare | 619 | cloudflare 5.28.1 (prebuilt `@cdktn/provider-cloudflare`), icco/porkbun    | 126 (48 addrs)  |
| tailscale  | 75  | tailscale 0.29.3 (no prebuilt)                                             | 4               |
| tf-cloud   | 65  | hashicorp/tfe 0.81.0 (no prebuilt)                                         | 7               |

1152 lines of HCL total. Every workspace already uses an HCP Terraform `cloud {}`
backend with a single named workspace (`*-provisioner`), so there is no local state to
relocate. `tf-cloud` manages the other three TFC workspaces — the only ordering
constraint is that it must not be the first workspace converted.

Prebuilt provider packages exist only for cloudflare. tailscale, onepassword, tfe and
porkbun have to be generated locally by `cdktn get` (jsii codegen, minutes, cached).

## What the spike proved

Run in `/tmp/spike`; no changes were applied to any workspace.

1. **Conversion works.** `cdktn init --template=typescript --from-terraform-project <dir>`
   converted the tailscale and cloudflare workspaces verbatim, including the commented-out
   block in `public.tf`, `locals`, `data` sources, `jsonencode`, and the
   `overrideLogicalId("...")` calls that keep every resource name identical.
2. **Addresses match the live state.** After the four hand fixes below, the cloudflare
   stack synthesizes to exactly the same 48 resource-level addresses as
   `terraform state list` (126 instances, `for_each` keys included).
3. **State continuity works.** `CloudBackend` +
   `NamedCloudWorkspace("tailscale-provisioner")` reuses the existing TFC workspace;
   `cdktn diff` in the converted project reported `No changes. Your infrastructure
matches the configuration.` for the tailscale workspace.
4. **Secrets stay out of synth.** Provider credentials keep arriving as env vars from
   the per-workspace `fnox get` case statements in `.mise/tasks/tf/{plan,apply}`. Nothing
   in the converted code reads a secret at synth time, so `cdktf.out` holds no secret.

## The hand work (all found, all small)

1. **`for_each` on a map is converted wrong.** The converter emits
   `TerraformIterator.fromList(Token.asAny(map))`, which synthesizes
   `for_each = toset(map)` — the instance keys become the map _values_, so Terraform would
   destroy and recreate every instance. Fix: `TerraformIterator.fromMap(map)`.
   Hits `cloudflare/zone_settings.tf` (3 resources, 126 instances).
2. **`for_each` on a data source is converted wrong.** `TerraformIterator.fromList(dataSource)`
   aborts synth with `Unable to resolve object tree with circular reference ... over 200`.
   Fix: `TerraformIterator.fromDataSources(dataSource)`.
   Hits `cloudflare/porkbun.tf` (`data.cloudflare_zone.porkbun`, `porkbun_domain_nameservers.domain`).
   `for_each = toset(list)` (the common case) converts correctly as-is.
3. **`file("${path.module}/…")` is emitted as a dangling path.** The converter keeps
   `Fn.file("${path.module}/policy.hujson")` but does not move the file (documented
   limitation). Fix: `TerraformAsset` + `Fn.file(asset.path)`; verified staged to
   `cdktf.out/stacks/<stack>/assets/policy/<hash>/policy.hujson` and planned clean.
   Hits `tailscale/acl.tf`.
4. **The `cloud {}` backend is not carried over.** Add one `CloudBackend` block per stack,
   named after the existing workspace. Without it the stack defaults to local state, and a
   plan would propose creating everything from scratch.
5. **Cosmetic converter output** needing a pass: duplicate `import { Construct }`,
   `Fn.lookupNested(myDomains, ['"prof"'])` for a plain map lookup, singleton objects
   rewritten as lists (`security_header: [{ strict_transport_security: [{...}] }]`),
   and `sendUsageTelemetry: true` in the generated `cdktf.json`, which should be `false`.

Not tested in the spike, check during conversion: whether the converter preserves
`lifecycle { create_before_destroy = true }` on the two `cloudflare_account_token`
resources (`bootstrap/cloudflare-tokens.tf`). It is expressible in CDKTN either way.

## Shape of the end state

```
infra/cdktn/
  cdktf.json        # terraformProviders for all five providers, sendUsageTelemetry: false
  package.json
  main.ts           # 4 stacks: bootstrap, cloudflare, tailscale, tfcloud-provision
  stack/…           # one file per stack, each with its own CloudBackend
  policy.hujson     # stays next to the stack that reads it, staged with TerraformAsset
```

One app, four stacks, each stack named after its existing HCP Terraform workspace, so
`infra/cdktn` is a drop-in replacement for `infra/terraform` — the same state, one
workspace at a time. `cdktf.out` and `.gen` are gitignored, so `cdktn get` has to run
wherever `synth` runs (local and CI).

## Repo plumbing to change

- `.mise.toml`: add `node` (CDKTN needs >= 22.23.4; the repo currently just inherits
  node 26.0.0-alpha from the global mise config) and `npm:cdktn-cli`. Keep `terraform` —
  CDKTN shells out to it for `get`/`diff`/`deploy`.
- `.mise/tasks/tf/*`: `plan`/`apply` become `cdktn diff <stack>` / `cdktn deploy <stack>`
  with the same per-workspace `fnox get` case statements. `fmt`/`init`/`validate`/`check`
  become `cdktn get` + `tsc --noEmit` (+ `npm test` if snapshot tests are wanted).
- `hk.pkl`: the `tflint` step loses its files (`**/*.tf`); either drop it or point it at
  the synthesized JSON in `cdktf.out`. `trivy config` no longer sees HCL — decide
  separately whether to scan it against synthesized plans.
- Renovate has no terraform manager config today, so nothing to rewire; add npm coverage
  for `@cdktn/provider-*` and the `cdktf.json` `terraformProviders` constraints, which are
  now the only place provider versions are pinned (`.terraform.lock.hcl` moves into the
  gitignored `cdktf.out`).
- Docs: `docs/tailscale.md` (the `terraform import tailscale_acl.tailnet acl` line),
  `docs/secrets.md` (two `terraform -chdir=` invocations), `README.md`, `AGENTS.md`.

## Risk

The whole risk is a `for_each` key or resource address drifting: that silently turns a
migration into a destroy/recreate of live DNS records, Tailscale policy, the two
cloudflare account tokens and — worst case — three `onepassword_item` resources.
Guardrails:

- Convert and check **one workspace at a time**, in this order: tailscale, cloudflare,
  tf-cloud, bootstrap (1Password items last).
- Gate each on a clean plan against the existing TFC workspace. `terraform state list`
  vs. the synthesized JSON address set is a fast pre-check, and `cdktn diff` is the
  real one.
- Keep the HCL on `main` until every workspace plans clean. Both configs share the same
  TFC workspaces, so only one of them may be applied at a time; `git revert` is the
  rollback.
