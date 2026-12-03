# Parakeet Local Dictation for OpenClaw (`@hannesrudolph/openclaw-parakeet`) — Unofficial Beta

> **Unofficial Community Beta (`v0.5.0-beta.5`)**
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

After installing, open **Parakeet Dictation** in the OpenClaw Control UI and click **Download & Activate**.

## If dictation stops after an OpenClaw upgrade

From the plugin directory, run `npm run check:dictation -- <profile>` (omit the profile for the default). This checks the **running Gateway**, not just the installed files. It does not record audio or change settings.

If the Gateway reports `missing-openclaw-peer-link`, the plugin could not load against the current host SDK. Repair the plugin installation with the CLI for that Gateway and reload Parakeet; do not remove its peer dependency or switch to a cloud transcription provider. The worker, model cache, and microphone permission are separate from this error. Repeat the readiness check after repair.

## What this plugin does

1. **Zero-prerequisite 1-click setup.** No Homebrew, system Python, `uv`, or `ffmpeg` required. On first run, the plugin checks hardware, RAM, and free disk space, discloses the footprint upfront, downloads Astral's standalone `uv` binary into its isolated state folder (`~/.openclaw-local-dictation`), creates a private Python 3.12 environment, installs the matching backend and bundled `ffmpeg`, downloads the selected open-weight model, and activates dictation.
2. **Non-blocking realtime streaming & mid-stream commits.** Supports multi-minute dictation with automatic pause-based utterance commits and Stop finalization.
3. **Shared across OpenClaw gateways.** Multiple gateways on the same machine share one model download on disk and attach to a single resident local worker in RAM.
4. **Power-user local model paths.** Pick **Custom local path…** under Dictation Settings to point directly at a local Parakeet model directory on disk without re-downloading.
5. **100% local privacy.** All speech stays on your device and never falls back silently to cloud STT. Switch between Parakeet and any other configured transcription provider directly from the plugin page.

## Optional: Nemotron ASR models on Apple Silicon

Parakeet v3 remains the default. To try Nemotron on an Apple Silicon Mac (macOS 14+ for the MLX wheels), open **Parakeet Dictation → Dictation Settings**, select **Nemotron Labs Unified ASR 0.6B (8-bit · 25 languages)** and **Save changes**. Then click **Download & Activate**. This also works on an existing install: setup adds a separate `venv-nemotron` environment under the plugin’s state directory, leaving the original `venv` and cached Parakeet weights intact. To switch back, select Parakeet and save. Changing models stops the shared worker, so finish any active recording first.

The same Apple Silicon selector also offers [Nemotron 3.5 ASR Streaming 0.6B (8-bit)](https://huggingface.co/mlx-community/nemotron-3.5-asr-streaming-0.6b-8bit), a separate NVIDIA checkpoint covering 40 language locales (756 MB of weights, [NVIDIA Open Model License](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/)). Both options use the same isolated runtime. Live dictation uses the native streaming decoder for both checkpoints.

The [MLX community conversion](https://huggingface.co/mlx-community/nemotron-labs-unified-asr-0.6b-8bit) of [NVIDIA’s unified ASR model](https://huggingface.co/nvidia/nemotron-labs-unified-asr-0.6b) has **744 MB (decimal) of weights**, plus tokenizer/config files and the separate `mlx-audio` runtime (about 535 MiB installed in a clean Python 3.12 environment on macOS 27; dependencies and package caches vary). Linear and embedding weights are 8-bit; other weights are bfloat16. This model uses the [OpenMDW License Agreement 1.1](https://huggingface.co/mlx-community/nemotron-labs-unified-asr-0.6b-8bit/blob/main/LICENSE.md), **not** Parakeet’s CC-BY-4.0 license. The plugin downloads weights during setup rather than bundling them.

The dictation WebSocket feeds new mono 16 kHz audio into a private decoder for each recording. It requests the lowest supported model delay: **80 ms for 3.5**, **160 ms for Unified**. These are encoder settings, not a promise about time to first word. Microphone packet timing, model speed, and other inference on the worker also count. Partials show accumulating decoder text; a pause after speech commits the utterance. Stop flushes pending audio and trailing tokens before the connection closes. Dictionary and filler cleanup apply to committed text. File and voice-note transcription still use offline decoding.

After upgrading, finish any active recording, then use **Parakeet Dictation → Restart worker** if the plugin reports an incompatible Nemotron worker. A Gateway that shares the state directory will not silently reuse the older segment-based worker or start a second copy alongside it. Choose the catalog entry for Nemotron; custom local paths remain for Parakeet. Windows, Linux and Intel Macs retain the existing ONNX Parakeet options.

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

This plugin is in **public beta (`0.5.x`)**. Please report issues or hardware/platform feedback on [GitHub Issues](https://github.com/hannesrudolph/openclaw-parakeet/issues).

## License & Attribution

- Plugin code: MIT
- Parakeet TDT 0.6B v2 & v3 model weights: [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/legalcode.en) (originally released by NVIDIA)
- Nemotron Labs Unified ASR 0.6B model weights: [OpenMDW 1.1](https://huggingface.co/mlx-community/nemotron-labs-unified-asr-0.6b-8bit/blob/main/LICENSE.md) (NVIDIA; MLX conversion by the community)
- All third-party product names and trademarks belong to their respective owners.
