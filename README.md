# Parakeet Local Dictation for OpenClaw

[Open Parakeet Dictation setup](/plugin?plugin=openclaw-parakeet&id=parakeet) (installed Control UI listing, gateway at the site root).

**After install: Pages → Parakeet Dictation → Download & Activate.** Use this menu path on gateways with a URL prefix, or when reading on GitHub or ClawHub. The listing’s **Settings** button opens advanced configuration, not setup.

> **Unofficial Community Beta (`v1.0.0-beta.3`)**
> This is an independent community-maintained beta plugin for running open-weight **Parakeet** speech-to-text models (released under [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/legalcode.en) by NVIDIA) locally in OpenClaw. It is **not** an official NVIDIA product and is not affiliated with, endorsed by, or sponsored by NVIDIA Corporation.

Plug-and-play local **Parakeet** speech-to-text dictation for OpenClaw on **macOS, Windows, and Linux** (Apple Silicon MLX, CUDA GPUs, and CPU) — with zero cloud audio.

## Install

### From ClawHub (recommended)

```bash
openclaw plugins install @hannesrudolph/openclaw-parakeet
```

### From GitHub

```bash
openclaw plugins install git:https://github.com/hannesrudolph/openclaw-parakeet
```

Keep the setup page open: once the worker is ready, that click selects Parakeet for this gateway’s chat microphone and batch audio. If you leave during the download, setup continues without changing routing; return and choose **Use for dictation**. A gateway with the selected model and runtime already installed can use that button without repeating setup. If the gateway configuration changes in the meantime, review the new routing before activating.

## If dictation stops after an OpenClaw upgrade

From the plugin directory, run `npm run check:dictation -- <profile>` (omit the profile for the default). This checks the **running Gateway**, not just the installed files. It does not record audio or change settings.

If the Gateway reports `missing-openclaw-peer-link`, the plugin could not load against the current host SDK. Repair the plugin installation with the CLI for that Gateway and reload Parakeet; do not remove its peer dependency or switch to a cloud transcription provider. The worker, model cache, and microphone permission are separate from this error. Repeat the readiness check after repair.

## What this plugin does

1. **Zero-prerequisite 1-click setup.** No Homebrew, system Python, `uv`, or `ffmpeg` required. On first run, the plugin checks hardware, RAM, and free disk space, discloses the footprint upfront, downloads Astral's standalone `uv` binary into its isolated state folder (`~/.openclaw-local-dictation`), creates a private Python 3.12 environment, installs the matching backend and bundled `ffmpeg`, downloads the selected open-weight model, and activates dictation.
2. **Non-blocking realtime streaming & mid-stream commits.** Supports multi-minute dictation with automatic pause-based utterance commits and Stop finalization.
3. **Shared across OpenClaw gateways.** Multiple gateways on the same machine share one model download on disk and attach to a single resident local worker in RAM. Routing and new provider backups are gateway-specific. Older backups in shared `settings.json` are preserved but not automatically restored because their originating gateway is unknown.
4. **Power-user local model paths.** Pick **Custom local path…** under Dictation Settings to point directly at a local Parakeet model directory on disk without re-downloading.
5. **100% local privacy.** All speech stays on your device and never falls back silently to cloud STT. Switch between Parakeet and any other configured transcription provider directly from the plugin page.

## Optional: Nemotron ASR models on Apple Silicon

Parakeet v3 remains the default. To try Nemotron on an Apple Silicon Mac (macOS 14+ for the MLX wheels), open **Parakeet Dictation → Dictation Settings**, select **Nemotron Labs Unified ASR 0.6B (8-bit · 25 languages)** and **Save changes**. Then click **Download & Activate**. This also works on an existing install: setup adds a separate `venv-nemotron` environment under the plugin’s state directory, leaving the original `venv` and cached Parakeet weights intact. To switch back, select Parakeet and save. Changing models stops the shared worker, so finish any active recording first.

The same Apple Silicon selector also offers [Nemotron 3.5 ASR Streaming 0.6B (8-bit)](https://huggingface.co/mlx-community/nemotron-3.5-asr-streaming-0.6b-8bit), a separate NVIDIA checkpoint covering 40 language locales (756 MB of weights, [NVIDIA Open Model License](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/)). Both options use the same isolated runtime. Live dictation currently transcribes buffered segments; it does not expose the model’s native streaming latency.

The [MLX community conversion](https://huggingface.co/mlx-community/nemotron-labs-unified-asr-0.6b-8bit) of [NVIDIA’s unified ASR model](https://huggingface.co/nvidia/nemotron-labs-unified-asr-0.6b) has **744 MB (decimal) of weights**, plus tokenizer/config files and the separate `mlx-audio` runtime (about 535 MiB installed in a clean Python 3.12 environment on macOS 27; dependencies and package caches vary). Linear and embedding weights are 8-bit; other weights are bfloat16. This model uses the [OpenMDW License Agreement 1.1](https://huggingface.co/mlx-community/nemotron-labs-unified-asr-0.6b-8bit/blob/main/LICENSE.md), **not** Parakeet’s CC-BY-4.0 license. The plugin downloads weights during setup rather than bundling them.

Nemotron handles batch audio and the existing dictation WebSocket: audio is normalized to mono 16 kHz, and the plugin decodes buffered segments for partials, pause commits, and the final commit. It does **not** use the model’s native streaming session or promise its advertised streaming latency. Language detection is automatic. Choose the catalog entry for Nemotron; custom local paths remain for Parakeet. Windows, Linux and Intel Macs retain the existing ONNX Parakeet options.

## About the Open-Weight Parakeet Models

This plugin runs community-exported weights of the open **FastConformer-TDT** automatic speech recognition models originally published by NVIDIA under CC-BY-4.0:

- **[`nvidia/parakeet-tdt-0.6b-v3`](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)** (default) — 600M-parameter multilingual ASR model trained on the [Granary](https://huggingface.co/datasets/nvidia/Granary) corpus, automatically detecting and transcribing **25 European languages** without language prompting (Bulgarian, Croatian, Czech, Danish, Dutch, English, Estonian, Finnish, French, German, Greek, Hungarian, Italian, Latvian, Lithuanian, Maltese, Polish, Portuguese, Romanian, Slovak, Slovenian, Spanish, Swedish, Russian, and Ukrainian).
- **[`nvidia/parakeet-tdt-0.6b-v2`](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2)** (selectable in Dictation Settings) — English-only 600M-parameter model.
- Automatic punctuation and capitalization out of the box, permissive [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/legalcode.en) weights, and published [Technical Report](https://arxiv.org/abs/2509.14128).

### What gets downloaded

Depending on your hardware, the plugin automatically selects the matching pre-exported weights from Hugging Face (or loads a local model directory you specify):

| Platform / Hardware | Runtime Backend | Default Model Weights | Approx. Download |
| --- | --- | --- | --- |
| macOS Apple Silicon (`arm64`) | `parakeet-mlx` (Apple Silicon GPU) | [`mlx-community/parakeet-tdt-0.6b-v3`](https://huggingface.co/mlx-community/parakeet-tdt-0.6b-v3) | ~2.5 GB |
| Windows & Linux with CUDA GPU | `onnx-asr` (ONNX Runtime CUDA, CPU fallback) | [`istupakov/parakeet-tdt-0.6b-v3-onnx`](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx) (`int8`) | ~640 MB |
| Windows, Linux & Intel Mac (CPU) | `onnx-asr` (ONNX Runtime CPU) | [`istupakov/parakeet-tdt-0.6b-v3-onnx`](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx) (`int8`) | ~640 MB |

## Requirements

- **macOS** (Apple Silicon or Intel), **Windows** (`x64` or `arm64`), or **Linux** (`x64` or `arm64`)
- 8 GB+ RAM / 5 GB+ free disk on Apple Silicon MLX, or 4 GB+ RAM / 2 GB+ free disk on ONNX (CUDA or CPU)
- OpenClaw `>= 2026.11.0`

## Developer checks

Run `npm test` for catalog, routing and manager tests (the MLX switch fixture runs on Apple Silicon). For the worker’s offline batch/WebSocket regression tests, use a **separate test environment**; no model weights or Gateway are needed:

```sh
uv run --isolated --python 3.12 --with numpy --with aiohttp --with imageio-ffmpeg python -B test/worker_models.py
```

## Beta Notes & Feedback

This plugin is in **public beta for 1.0.0**. Please report issues or hardware/platform feedback on [GitHub Issues](https://github.com/hannesrudolph/openclaw-parakeet/issues).

## License & Attribution

- Plugin code: MIT
- Parakeet TDT 0.6B v2 & v3 model weights: [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/legalcode.en) (originally released by NVIDIA)
- Nemotron Labs Unified ASR 0.6B model weights: [OpenMDW 1.1](https://huggingface.co/mlx-community/nemotron-labs-unified-asr-0.6b-8bit/blob/main/LICENSE.md) (NVIDIA; MLX conversion by the community)
- All third-party product names and trademarks belong to their respective owners.
