# Paperless-ngx (paperless.waltr.tech)

Self-hosted document archive: scans documents, runs OCR, indexes the text and
makes everything full-text searchable. For rwaltr's documents — primarily
email, PDF and images. Defined in `infra/k8s/kyz/apps/default/paperless/`.

|         |                                                                                         |
| ------- | --------------------------------------------------------------------------------------- |
| Web UI  | `https://paperless.waltr.tech` (envoy-internal **only** — not on the cloudflare tunnel) |
| Image   | `ghcr.io/paperless-ngx/paperless-ngx:3.4.2`, digest-pinned                              |
| Stack   | app (web + Celery worker + consumer) + valkey broker + gotenberg + tika                 |
| Storage | `media` + `consume` (tank hostPaths) · `data` (5Gi PVC)                                 |
| Backups | kopiur policy `paperless`, nightly `H 16 * * *`, mover uid/gid 1000                     |

## Why SQLite

Paperless defaults to SQLite and only _recommends_ PostgreSQL for multi-user or
high-throughput installs. This is a single-user archive, and SQLite keeps the
app to one container plus a couple of mounts — no extra database service to
keep, back up and reconcile. Same reasoning as FreshRSS (see the 2026-10-08
entry in `REFACTOR_PLANS.md`).

It is **not a one-way door.** Paperless ships `document_exporter` /
`document_importer` specifically for switching engines: export from the running
SQLite instance, start an empty install of the _same exact version_ with
`PAPERLESS_DBENGINE=postgresql`, import. The manifest is a database image, so
versions must match (pin the image, import, then upgrade) and the import target
must be empty. API tokens are re-created afterwards.

## Tika + Gotenberg

Both are deployed, and both are required: they are what lets Paperless ingest
**email** (`.eml`), one of the three primary inputs. They also cover Office
documents (`.docx`, `.xlsx`, `.odt`). PDFs and images would work with the base
image alone.

- Gotenberg renders email/Office to PDF (Chromium for email, LibreOffice for
  Office); Tika extracts text and metadata.
- Both endpoints are configured under the Tika namespace —
  `PAPERLESS_TIKA_ENDPOINT` and `PAPERLESS_TIKA_GOTENBERG_ENDPOINT`. There is no
  `PAPERLESS_GOTENBERG_ENDPOINT`; setting the wrong name fails silently.

## AI features

Native AI (Paperless 3.0+) is enabled: **suggestions** (title, tags,
correspondent, document type, storage path, dates), **document chat** and
**similar documents** (RAG). The non-LLM classifier still runs alongside it.

- **Generation** — `intel-vl`, a **Qwen3-VL-8B** on an Intel Arc in Dan Manners'
  cluster, reached through the local agentgateway alias, so nothing is billed to a
  model provider. His proxy does **not** store prompt or response content, so
  document text never reaches his spend logs — it is still processed in memory on
  his hardware. See `docs/agentgateway.md`.
- **Embeddings** — `huggingface` with `sentence-transformers/all-MiniLM-L6-v2`,
  running in-process. No embedding backend, no API key, nothing leaves the
  cluster. Cache lives on the tank (see storage); first use downloads ~90 MB.
- The two roles are independent. Swapping the generation model leaves the index
  alone; changing the **embedding** model requires rebuilding the LLM index
  (_Settings → LLM index_).
- Knobs are `PAPERLESS_AI_*` in the HelmRelease, or the admin under _Settings →
  Application Configuration_ — where the DB value overrides the env.

## Secrets (create before first boot)

The ExternalSecret reads 1Password item **`paperless`** (vault `home-ops`):

| Field            | Purpose                                            |
| ---------------- | -------------------------------------------------- |
| `secret_key`     | Django `SECRET_KEY` — any long random string       |
| `admin_password` | First-run superuser password (admin user `rwaltr`) |

`admin_password` is used **only when the database has no superuser yet** — the
image's `init-superuser` step does not reset an existing password. Change the
password in the UI afterwards; the 1P value only records what was used at
creation.

## Logging in through Kanidm

Paperless authenticates through Kanidm via django-allauth's `openid_connect`
provider, configured entirely by environment variables: `PAPERLESS_APPS` adds the
provider (it is additive, not a replacement), and
`PAPERLESS_SOCIALACCOUNT_PROVIDERS` carries the whole provider config as one JSON
blob.

That blob is why the Kanidm client is **public**. It cannot be assembled from
separate Secret keys, so the client id has to be a literal — and a public client's
id is its Kanidm name (`paperless`) with no secret beside it. PKCE is enabled, as
Kanidm requires for public clients. The trade-off is that public clients cannot use
client-authenticated APIs such as RFC 7662 token introspection; Paperless does not.

`PAPERLESS_SOCIAL_AUTO_SIGNUP` is on, so the first login creates the account. The
pre-existing local `rwaltr` account is a _separate_ account until it is linked —
either link it in the UI or use the OIDC-created one.

The registered redirect URL is allauth's callback path for the provider id
`kanidm`, and it is matched exactly by Kanidm.

**A consent screen is expected.** Kanidm requires the consent prompt on public
clients, so the first screen after logging in at `idm.waltr.tech` is Kanidm asking
you to allow Paperless. Asking the operator to disable it (`disableConsentPrompt`)
does not work — it retries a write Kanidm refuses (`PATCH /v1/oauth2/paperless` →
403 `requested_pres: {OAuth2ConsentPromptEnable} !⊆ allowed`) indefinitely while the
rest of the client stays reconciled. The prompt is inherent to the client type, not
a misconfiguration.

## First run

1. Create the 1Password item above (or `mise run secrets:verify` will flag it).
2. Let Flux apply. The app's startup probe allows up to 5 minutes for the first
   Django migration + index build.
3. Log in at `https://paperless.waltr.tech` as `rwaltr` with `admin_password`.
4. Add an email account (or set a mail rule) under _Settings → Mail_ to start
   ingesting email, and create API tokens under _Settings → API Tokens_ for the
   mobile app / scanner.

Off-LAN access is over the tailnet; there is deliberately no `envoy-external`
parentRef (email and personal documents should not be internet-reachable).
Adding that parentRef is the whole publish step if it is ever wanted.

## Tags and automatic classification

The archive is **keep-everything, permanent**: no retention field, no expiry,
no scheduled deletes. Tags are a **provenance trail** — what happened to a
document — split across two namespaces:

| Tag                      | Set by                     | Cleared by                  | Meaning                               |
| ------------------------ | -------------------------- | --------------------------- | ------------------------------------- |
| `status/inbox`           | Paperless (`is_inbox_tag`) | the classification workflow | transient; visible only if one failed |
| `status/ai-enriched`     | the AI workflow            | never                       | classified by the LLM, not by a rule  |
| `accounting/unlinked`    | rules + hourly sweep       | the bridge, on a match      | financial, not yet matched            |
| `accounting/beancounted` | the Beancount bridge       | never                       | matched to a transaction              |

`status/inbox` is stamped on every new document and removed by whichever
classification workflow handles it, in the same consume. It is deliberately
transient: a document keeps it only when a workflow failed, so it is an error
signal, not a to-do list. There is no retry; a stuck document is handled by hand.

Paperless stores this config in its **database**, not Git, so a wipe loses it.
`mise run paperless:seed` re-applies it through the REST API (idempotent, by
name):

- **Document types:** `Invoice`, `Receipt`, `Statement`, `Contract`, `Manual`,
  `Policy`, `Medical`, `Correspondence`, `Other`
- **Tags:** `status/inbox`, `status/ai-enriched`, `accounting/unlinked`,
  `accounting/beancounted`
- **Custom fields:** `Reference`, `Total` (monetary), `Payment method`,
  `Transaction date`
- **Workflows:** `auto-classify: invoice`, `auto-classify: receipt`,
  `auto-classify: ai`, `mark accounting/unlinked`

The three classification workflows trigger on **Document Added**:

1. `invoice` and `receipt` regex-match the OCR text, assign the document type
   and tag `accounting/unlinked`. Invoice runs first, receipt second, so a store
   receipt that also says "invoice" lands as `Receipt` (a later assignment wins).
2. `ai` runs on documents the rules left **untyped** and applies AI suggestions
   (title, correspondent, document type) plus `status/ai-enriched`. It may create
   correspondents; a document it cannot type becomes `Other`.

Because the rules only catch invoices and receipts, the AI is effectively the
primary classifier — expect `status/ai-enriched` on most documents. If the LLM
is unreachable the workflow fails and the document keeps `status/inbox`.

A fourth workflow, `mark accounting/unlinked`, is **scheduled** (hourly). It
re-queries documents typed Invoice/Receipt that have neither accounting tag and
adds `accounting/unlinked`. It exists because workflow mutations do not re-fire
`document_updated`, so a follow-up Added/Updated workflow cannot catch documents
the AI typed. Up to an hour of latency; the rules cover the immediate case.

The Beancount bridge owns the transition: it removes `accounting/unlinked` and
adds `accounting/beancounted` when it matches a transaction (issue #988).

Limits worth knowing:

- Paperless' Apply AI Suggestions action covers title/correspondent/type/storage
  path/created only — it cannot touch custom fields. Nothing fills
  `Total`/`Payment method`/`Reference` automatically now.
- There is no "was OCRed" tag: Paperless stores no such flag. Adding one would
  need a post-consume script comparing the original against the OCR'd archive.
- Mail rules are _not_ seeded (they need an IMAP account) — the content
  workflows cover mail-ingested documents anyway.
- `ai_create_missing` is global, so the AI can invent a document type as well as
  a correspondent. With nine types pre-seeded it usually picks one, but not
  always — a test manual came back typed `User Manual` rather than `Manual`.
  Merge the strays when they appear.
- AI classification lands **asynchronously**: the action queues
  `apply_ai_suggestions`, which runs seconds after consumption. `status/ai-enriched`
  is set when the workflow dispatches it, so a document can carry the tag with no
  type for a few seconds. If that task fails, the document keeps `ai-enriched` and
  no type — that shape is the failure signature.
- Re-run `mise run paperless:seed` after changing the definitions, and after any
  Paperless config wipe.

## Storage layout

Paperless puts everything under three defaults, mounted explicitly:

| Mount                        | Backing                           | Contents                                       |
| ---------------------------- | --------------------------------- | ---------------------------------------------- |
| `/usr/src/paperless/media`   | `/var/tank/nas/paperless/media`   | The archived documents (originals + PDF/A)     |
| `/usr/src/paperless/consume` | `/var/tank/nas/paperless/consume` | Ingestion dropbox                              |
| `/usr/src/paperless/data`    | `paperless-data` PVC (5Gi)        | SQLite DB, search index, matcher model         |
| `/usr/src/paperless/models`  | `/var/tank/nas/paperless/models`  | Hugging Face embedding cache (re-downloadable) |

`media` and `consume` are tank hostPaths (`DirectoryOrCreate`), so ZFS raidz1
covers the documents — the same tradeoff as immich's photo library: redundant
against disk failure, **not** versioned by kopia. `data` is on the PVC and is
snapshotted nightly, which is what preserves the metadata and tags.

## Operational notes

- **Runs as root, writable root FS.** The image's s6 init needs root to remap
  the internal `paperless` user to `USERMAP_UID=1000` and chown the mounts;
  `readOnlyRootFilesystem` must stay `false` (same call as freshrss). Caps are
  narrowed to CHOWN/SETUID/SETGID/DAC_OVERRIDE/FOWNER.
- **Probes use `/`**, which returns a 302 login redirect — a 2xx–3xx is success
  for the kubelet.
- **Restarting is safe** but the app is single-writer (SQLite, `strategy:
Recreate`); never run two pods against `data/`.
- **Gotenberg and Tika are separate Deployments** sized for conversion spikes
  (the JVM sizes its heap from the Tika container's memory limit).
- **Gotenberg is held on 8.x** (`.renovate/holds.json`). Paperless 3.5.1 uses
  `gotenberg-client` 1.0.0, which sends the Gotenberg 8 `pdfa` field and
  `/forms/pdfengines/*` routes. Gotenberg 9 renamed them and answers 400, so email
  and Office ingestion would fail while the pod stays healthy and no alert fires
  (paperless-ngx#14839, "we dont support v9 yet"). Lift the hold when a Paperless
  release supports Gotenberg 9, and check by dropping an `.eml` and a `.docx` into
  the consume folder.
- **The first AI call downloads the embedding model** (~90 MB) into the models
  hostPath. The RAG index is rebuilt nightly at 02:10 by default
  (`PAPERLESS_LLM_INDEX_TASK_CRON`) and on demand from the admin.
- **The generation model is shared.** `intel-vl` is one Qwen3-VL on someone
  else's GPU, so it can flap or run slow while its owner redeploys it. Paperless'
  own AI simply fails the workflow and leaves `status/inbox`.
- **The PVC name is pinned** with `forceRename: paperless-data`: app-template
  only suffixes PVC names once a second PVC exists, and the kopiur policy
  references this exact name.

## Automation pipelines (removed)

Two Windmill-driven pipelines used to run beside Paperless. Windmill was removed,
and nothing replaces them yet. Node-RED was tried as a replacement and removed
too, before its flows were finished:

- **Receipt extractor** filled the `Total`, `Payment method` and `Reference`
  custom fields from OCR text through `intel-vl`.
- **Immich bridge** classified Immich photos, uploaded documents to
  `/api/documents/post_document/`, and enriched them from the image.

Both are not running. Documents still arrive through manual upload, mail rules
and the consume directory, and Paperless' own AI still runs. The Windmill code is
in git history. Recover it with `git log --diff-filter=D --name-only -- f/paperless`.
The Node-RED flows only ever lived in the instance, so they are gone with it.
