# NVIDIA Voice (Unofficial Beta)

[Open NVIDIA Voice setup](/plugin?plugin=openclaw-parakeet&id=parakeet) (installed Control UI, gateway at the site root).

**Chat dictation:** One-click setup requires a gateway that includes [OpenClaw #218652](https://github.com/openclaw/openclaw/pull/218652). When the install prompt discloses both actions, a fresh, enabled **Install** replaces the chat microphone provider with NVIDIA Voice and authorizes a one-time background download of the local runtime and selected model. You can close the page. **Selected does not mean ready:** wait for the worker to load the matching model before dictating. Install does not change Live Talk or batch audio. Provider selection alone, updates and ordinary restarts do not authorize downloads.

**Older gateways or recovery:** If Install did not offer runtime and model setup, or preparation failed or was interrupted, open **Pages → NVIDIA Voice (Unofficial Beta)** and choose **Download & Activate**. This manual action also changes batch audio routing. On gateways with a URL prefix, use that menu rather than the link above. The listing’s **Settings** button is for advanced configuration, not setup.

> **Independent community plugin, not an NVIDIA product.** This beta is not affiliated with, endorsed by, or sponsored by NVIDIA Corporation. The icon is original community artwork. NVIDIA released the underlying Parakeet and Nemotron speech models; the plugin runs them locally in OpenClaw.

## Install

### From ClawHub (recommended)

```bash
openclaw plugins install clawhub:@hannesrudolph/openclaw-nvidia-voice@1.0.0-beta.7
```

### From GitHub

Review the source before using this alternative. On current OpenClaw versions `--force` confirms a non-ClawHub source and allows an existing installation to be replaced.

```bash
openclaw plugins install git:https://github.com/hannesrudolph/openclaw-nvidia-voice@v1.0.0-beta.7 --force
```

For manual setup on a supported gateway with enough RAM and disk, network access for downloads, and permission to change configuration, **Download & Activate** is the single setup action. Keep the setup page open: once the worker is ready, that click selects the local model for this gateway’s chat microphone and batch audio. If you leave during the download, setup continues without changing routing; return and choose **Use for dictation**. A gateway with the selected model and runtime already installed can use that button without repeating setup. If the gateway configuration changes in the meantime, review the new routing before activating. Installation and any browser microphone permission prompt are separate. In a chat, click **Dictation**, speak, then **Stop and keep text** to leave the transcript as an unsent draft.

## Moving from Parakeet Local Dictation

This is a package rename, not a second provider. Existing bookmarks (`/plugin?plugin=openclaw-parakeet&id=parakeet`), runtime ID `openclaw-parakeet`, and provider ID `parakeet-local` are unchanged. Keep `~/.openclaw-local-dictation` (or your configured `stateDir`), settings, model cache, and Python environments in place. Do not choose **Remove model**. A previously installed model and matching runtime do not need to be downloaded again.

If you already have `@hannesrudolph/openclaw-parakeet`, **replace it; don’t install two copies or uninstall the old ID afterward**. For an ordinary managed install, back up the profile configuration and note the current model, microphone provider and batch routing. Run these commands with the CLI for that gateway (add `--profile <name>` before `plugins` for a named profile):

```sh
openclaw plugins install 'clawhub:@hannesrudolph/openclaw-nvidia-voice@1.0.0-beta.7' --force --no-enable
openclaw plugins inspect openclaw-parakeet --json
```

`--force` replaces the installed package; `--no-enable` preserves its existing enablement and allow/deny policy. Check the new package name, version and source, with only one active copy under the original ID. If an old checkout is registered in `plugins.load.paths`, remove only that reference when switching sources; don’t delete the checkout or its data. Follow the CLI’s reload instructions and confirm the model and both routes are unchanged. A generic **Update** follows the old source and does not switch listings. If several gateways share the same worker, finish recordings and migrate one gateway at a time.

## If dictation stops after an OpenClaw upgrade

From the plugin directory, run `npm run check:dictation -- <profile>` (omit the profile for the default). This checks the **running Gateway**, not just the installed files. It does not record audio or change settings.

If the Gateway reports `missing-openclaw-peer-link`, the plugin could not load against the current host SDK. Repair the plugin installation with the CLI for that Gateway and reload NVIDIA Voice; do not remove its peer dependency or switch to a cloud transcription provider. The worker, model cache, and microphone permission are separate from this error. Repeat the readiness check after repair.

## What this plugin does

1. **Isolated runtime setup.** No Homebrew, system Python, `uv`, or `ffmpeg` required. On first run, the plugin checks hardware, RAM, and free disk space, discloses the footprint upfront, downloads Astral's standalone `uv` binary into its isolated state folder (`~/.openclaw-local-dictation`), creates a private Python 3.12 environment, installs the matching backend and bundled `ffmpeg`, downloads the selected open-weight model, and activates dictation.
2. **Non-blocking realtime streaming & mid-stream commits.** Supports multi-minute dictation with automatic pause-based utterance commits and Stop finalization.
3. **Shared across OpenClaw gateways.** Multiple gateways on the same machine share one model download on disk and attach to a single resident local worker in RAM. Routing and new provider backups are gateway-specific. Older backups in shared `settings.json` are preserved but not automatically restored because their originating gateway is unknown.
4. **Power-user local model paths.** Pick **Custom local path…** under Dictation Settings to point directly at a local Parakeet model directory on disk without re-downloading.
5. **Local transcription.** With this provider selected, the gateway transcribes audio locally and does not fall back silently to cloud STT. A remote browser still sends microphone audio to your gateway. Switch between the local worker and any other configured transcription provider directly from the plugin page.

## Nemotron ASR on Apple Silicon

Fresh installs on Apple Silicon (macOS 14+) select [Nemotron 3.5 ASR Streaming 0.6B, BF16](https://huggingface.co/mlx-community/nemotron-3.5-asr-streaming-0.6b) by default. On gateways without install-time preparation, choose **Download & Activate** to install the runtime and weights. If preparation fails, check the setup log and free disk space, restore network access, then retry from the NVIDIA Voice page. Restarting the gateway does not retry downloads. Upgrades keep your saved selection, configured model, or previously cached implicit Parakeet v3 default.

The standard checkpoint has **1.276 GB** of weights; the [8-bit alternative](https://huggingface.co/mlx-community/nemotron-3.5-asr-streaming-0.6b-8bit) has **756 MB** (decimal). Both are MLX community conversions of [NVIDIA’s Nemotron 3.5 ASR Streaming](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b), cover 40 language locales and use the [NVIDIA Open Model License](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/).

To switch, finish any recording, choose a model under **Dictation Settings**, then **Save changes** and, if needed, **Download & Activate**. Nemotron models share `venv-nemotron` under the plugin state directory. Parakeet v2 and v3 remain selectable with their own `venv` and cached weights. Changing models stops the shared worker.

The [MLX community conversion](https://huggingface.co/mlx-community/nemotron-labs-unified-asr-0.6b-8bit) of [NVIDIA’s unified ASR model](https://huggingface.co/nvidia/nemotron-labs-unified-asr-0.6b) has **744 MB (decimal) of weights**, plus tokenizer/config files and the separate `mlx-audio` runtime (about 535 MiB installed in a clean Python 3.12 environment on macOS 27; dependencies and package caches vary). Linear and embedding weights are 8-bit; other weights are bfloat16. This model uses the [OpenMDW License Agreement 1.1](https://huggingface.co/mlx-community/nemotron-labs-unified-asr-0.6b-8bit/blob/main/LICENSE.md), **not** Parakeet’s CC-BY-4.0 license. The plugin downloads weights during setup rather than bundling them.

Nemotron handles batch audio and the existing dictation WebSocket: audio is normalized to mono 16 kHz, and the plugin decodes buffered segments for partials, pause commits, and the final commit. It does **not** use the model’s native streaming session or promise its advertised streaming latency. Language detection is automatic. Choose the catalog entry for Nemotron; custom local paths remain for Parakeet. Windows, Linux and Intel Macs retain the existing ONNX Parakeet options.

## About the Open-Weight Parakeet Models

This plugin runs community-exported weights of the open **FastConformer-TDT** automatic speech recognition models originally published by NVIDIA under CC-BY-4.0:

- **[`nvidia/parakeet-tdt-0.6b-v3`](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)** (ONNX default) — 600M-parameter multilingual ASR model trained on the [Granary](https://huggingface.co/datasets/nvidia/Granary) corpus, automatically detecting and transcribing **25 European languages** without language prompting (Bulgarian, Croatian, Czech, Danish, Dutch, English, Estonian, Finnish, French, German, Greek, Hungarian, Italian, Latvian, Lithuanian, Maltese, Polish, Portuguese, Romanian, Slovak, Slovenian, Spanish, Swedish, Russian, and Ukrainian).
- **[`nvidia/parakeet-tdt-0.6b-v2`](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2)** (selectable in Dictation Settings) — English-only 600M-parameter model.
- Automatic punctuation and capitalization out of the box, permissive [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/legalcode.en) weights, and published [Technical Report](https://arxiv.org/abs/2509.14128).

## What gets downloaded

Depending on your hardware, the plugin automatically selects the matching pre-exported weights from Hugging Face (or loads a local model directory you specify):

| Platform / Hardware | Runtime Backend | Default Model Weights | Approx. Download |
| --- | --- | --- | --- |
| macOS 14+ Apple Silicon (`arm64`) | `mlx-audio` (Apple Silicon GPU) | [`mlx-community/nemotron-3.5-asr-streaming-0.6b`](https://huggingface.co/mlx-community/nemotron-3.5-asr-streaming-0.6b) | ~1.28 GB |
| Windows & Linux with CUDA GPU | `onnx-asr` (ONNX Runtime CUDA, CPU fallback) | [`istupakov/parakeet-tdt-0.6b-v3-onnx`](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx) (`int8`) | ~640 MB |
| Windows, Linux & Intel Mac (CPU) | `onnx-asr` (ONNX Runtime CPU) | [`istupakov/parakeet-tdt-0.6b-v3-onnx`](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx) (`int8`) | ~640 MB |

## Requirements

- **macOS** (Apple Silicon or Intel), **Windows** (`x64` or `arm64`), or **Linux** (`x64` or `arm64`)
- 8 GB+ RAM / 5 GB+ free disk on Apple Silicon MLX, or 4 GB+ RAM / 2 GB+ free disk on ONNX (CUDA or CPU)
- OpenClaw `>= 2026.11.0`

## Worker audio limits

When upgrading a gateway with a running worker, finish active recordings, then **Stop worker** and start it from the updated plugin so the shared process uses the new limits. No model download is needed.

Batch uploads stream to temporary files, up to 32 MiB each. `maxQueueDepth` (default 4, range 1–16) includes uploads, queued files, and active batch inference. A full worker returns HTTP 429 before reading the upload. Uploaded clips (including WAV and Control UI mic tests) may contain up to **60 seconds** of audio after normalization: 960,000 mono samples at 16 kHz, or 1,920,000 PCM16 bytes. The worker counts decoder output as it arrives. Exceeding either the upload or decoded limit rejects the entire clip with HTTP 413; it never transcribes a truncated prefix. Split longer recordings before uploading.

Conversion runs outside the shared model lock, with a 30-second deadline (HTTP 408). Each accepted clip makes at most one inference call on the resident model. The sample limit bounds its input, not native execution time: once inference starts, cancellation retains the slot and model lock until that call exits.

Live dictation accepts up to four simultaneous sessions. Each frame can carry up to two seconds of mono G.711 μ-law at 8 kHz or PCM16 at 16 kHz. The worker commits segments at pauses or around 25 seconds of continuous speech, freeing space for the next segment. The 32-second pending-audio limit is **not** a limit on total dictation time. If inference falls too far behind, the worker reports a backlog error and closes the session rather than silently dropping audio. Already committed text is unaffected. Idle connections close after two minutes.

## Developer checks

Run `npm test` for catalog, routing and manager tests (the MLX switch fixture runs on Apple Silicon). For the worker’s offline batch/WebSocket regression tests, use a **separate test environment**; no model weights or Gateway are needed:

```sh
uv run --isolated --python 3.12 --with numpy --with aiohttp --with imageio-ffmpeg python -B test/worker_models.py
```

## Beta Notes & Feedback

This release is **1.0.0-beta.7**. Please report issues or hardware/platform feedback on [GitHub Issues](https://github.com/hannesrudolph/openclaw-nvidia-voice/issues).

## License & Attribution

- Plugin code: MIT
- Parakeet TDT 0.6B v2 & v3 model weights: [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/legalcode.en) (originally released by NVIDIA)
- Nemotron 3.5 ASR Streaming 0.6B weights (BF16 and 8-bit): [NVIDIA Open Model License](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/) (NVIDIA; MLX conversions by the community)
- Nemotron Labs Unified ASR 0.6B model weights: [OpenMDW 1.1](https://huggingface.co/mlx-community/nemotron-labs-unified-asr-0.6b-8bit/blob/main/LICENSE.md) (NVIDIA; MLX conversion by the community)
- All third-party product names and trademarks belong to their respective owners.
