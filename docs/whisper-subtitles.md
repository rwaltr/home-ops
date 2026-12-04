# Whisper for Bazarr subtitles

Bazarr's Whisper provider generates subtitles from a film's audio. It needs an HTTP
endpoint. The cluster already runs `wyoming-whisper` for Home Assistant Assist, and
memory on `mouse` is tight. So one pod serves both protocols from one loaded model.

```
 Home Assistant ── Wyoming TCP ──→ wyoming-whisper:10300 ┐
 Bazarr ────────── HTTP ─────────→ wyoming-whisper:9000  ┴→ one faster-whisper model
```

## The image

The upstream `rhasspy/wyoming-whisper` image has no HTTP API. The pod runs a fork
instead: **github.com/rwaltr/wyoming-faster-whisper**. It is upstream `v3.9.0` plus
`--http-port`, published to `ghcr.io/rwaltr/wyoming-whisper`.

- `POST /asr` returns SRT with timestamps. It also accepts `output=txt`.
- `POST /detect-language` returns `detected_language`, `language_code` and `confidence`.
- Both take a multipart upload in `audio_file`. Bazarr sends raw 16 kHz mono s16le with
  `encode=false`.

Bumping the image:

1. Merge or rebase upstream into the fork.
2. Push a tag `v<upstream version>-http.<n>`. The workflow tests, builds and pushes.
3. Edit the tag and digest in `apps/default/wyoming-whisper/app/helmrelease.yaml`.

## Bazarr setup (manual)

Bazarr keeps provider settings in its config PVC, not in git. Set them once in the UI.

1. Open Settings, then Providers, then add **Whisper**.
2. Set the endpoint to `http://wyoming-whisper.default.svc.cluster.local:9000`.
3. Set a long response timeout. A film takes minutes.

## Resource behavior

Measured on the 12-thread host with `base-int8`. The cluster runs `small-int8`, so
expect a little more. These numbers were not re-measured against the cluster pod.

| Case                        | Result                                           |
| --------------------------- | ------------------------------------------------ |
| Idle server                 | about 515 to 710 MB RSS                          |
| 20 minute file              | peak about 1.1 GB                                |
| 2 hour file                 | peak about 1.6 GB, 268 s, memory returns to idle |
| Wyoming request during film | 1.8 s, against 0.5 s idle                        |

The pod memory limit is 3Gi. Audio is transcribed in 20 minute windows that end at the
quietest moment, so memory does not grow with film length.

## Limits

- One HTTP job runs at a time. A second film waits.
- Home Assistant requests do not queue behind a film. They share the CPU with it.
- Language detection listens to the first 10 minutes only.
- The HTTP API needs the faster-whisper backend. Other backends answer 501.
- This does not scale to zero. Home Assistant needs the Wyoming port always on.
