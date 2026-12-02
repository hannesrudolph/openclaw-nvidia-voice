# Parakeet Local Dictation for OpenClaw (`@hannesrudolph/openclaw-parakeet`) — Unofficial Beta

> **Unofficial Community Beta (`v0.5.0-beta.3`)**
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
2. **Non-blocking realtime streaming & mid-stream commits.** Supports multi-minute dictation with automatic pause-based utterance commits and instant Stop finalization.
3. **Shared across OpenClaw gateways.** Multiple gateways on the same machine share one model download on disk and attach to a single resident local worker in RAM.
4. **Power-user local model paths.** Pick **Custom local path…** under Dictation Settings to point directly at a local Parakeet model directory on disk without re-downloading.
5. **100% local privacy.** All speech stays on your device and never falls back silently to cloud STT. Switch between Parakeet and any other configured transcription provider directly from the plugin page.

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

## Beta Notes & Feedback

This plugin is in **public beta (`0.5.x`)**. Please report issues or hardware/platform feedback on [GitHub Issues](https://github.com/hannesrudolph/openclaw-parakeet/issues).

## License & Attribution

- Plugin code: MIT
- Parakeet TDT 0.6B v2 & v3 model weights: [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/legalcode.en) (originally released by NVIDIA)
- All third-party product names and trademarks belong to their respective owners.
