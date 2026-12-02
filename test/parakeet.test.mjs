import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { applyCustomDictionary, postProcessTranscript } from '../src/postprocess.mjs';
import {
  MLX_MODEL_CATALOG,
  ONNX_MODEL_CATALOG,
  getModelCatalog,
  isLocalModelPath,
  loadSettings,
  resolveModelPath,
  saveSettings,
} from '../src/settings.mjs';
import { resolveUvRelease, selectBackend } from '../src/worker-manager.mjs';
import {
  buildActivateParakeetPatch,
  buildProviderBackup,
  buildRestoreProviderPatch,
  buildSwitchProviderPatch,
  getRoutingState,
} from '../src/routing.mjs';

test('custom dictionary applies longest-phrase-first and respects wholeWord', () => {
  const dict = [
    { from: 'open claw', to: 'OpenClaw', caseSensitive: false, wholeWord: true },
    { from: 'claw cast', to: 'ClawCast', caseSensitive: false, wholeWord: true },
  ];
  assert.equal(
    applyCustomDictionary('welcome to open claw and claw cast', dict),
    'welcome to OpenClaw and ClawCast',
  );
});

test('postProcessTranscript strips trailing period on short single-sentence prompts only', () => {
  const shortOut = postProcessTranscript('  Um,  test open claw.  ', {
    removeFillers: true,
    collapseWhitespace: true,
    stripTrailingPeriod: true,
    dictionary: [{ from: 'open claw', to: 'OpenClaw', caseSensitive: false, wholeWord: true }],
  });
  assert.equal(shortOut, 'test OpenClaw');

  const multiSentence = postProcessTranscript('First sentence. Second sentence.', {
    collapseWhitespace: true,
    stripTrailingPeriod: true,
  });
  assert.equal(multiSentence, 'First sentence. Second sentence.');
});

test('settings persist atomically including cleanup defaults and provider backup', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-parakeet-settings-'));
  try {
    const init = loadSettings(tmp, {}, 'mlx');
    assert.equal(init.model, MLX_MODEL_CATALOG[0].id);
    assert.equal(init.cleanup.removeFillers, true);
    assert.equal(init.cleanup.stripTrailingPeriod, true);
    saveSettings(tmp, { ...init, providerBackup: { streamingProvider: 'elevenlabs' } }, {}, 'mlx');
    const reloaded = loadSettings(tmp, {}, 'mlx');
    assert.deepEqual(reloaded.providerBackup, { streamingProvider: 'elevenlabs' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('local model path detection handles POSIX and Windows paths', () => {
  assert.equal(isLocalModelPath('mlx-community/parakeet-tdt-0.6b-v3'), false);
  assert.equal(isLocalModelPath('nemo-parakeet-tdt-0.6b-v3'), false);
  assert.equal(isLocalModelPath('~/models/parakeet'), true);
  assert.equal(isLocalModelPath('/opt/models/parakeet'), true);
  assert.equal(isLocalModelPath('C:\\Models\\parakeet-v3'), true);
  assert.equal(resolveModelPath('~/models/parakeet'), path.join(os.homedir(), 'models/parakeet'));
});

test('backend selection picks optimal engine across Apple Silicon, NVIDIA CUDA, and CPU', () => {
  const mac = selectBackend({ platform: 'darwin', arch: 'arm64', nvidiaGpu: null });
  assert.equal(mac.backend, 'mlx');
  assert.equal(getModelCatalog(mac.backend)[0].id, MLX_MODEL_CATALOG[0].id);

  const winCuda = selectBackend({ platform: 'win32', arch: 'x64', nvidiaGpu: 'NVIDIA GeForce RTX 4090' });
  assert.equal(winCuda.backend, 'onnx-cuda');
  assert.equal(getModelCatalog(winCuda.backend)[0].id, ONNX_MODEL_CATALOG[0].id);

  const spark = selectBackend({ platform: 'linux', arch: 'arm64', nvidiaGpu: 'NVIDIA GB10' });
  assert.equal(spark.backend, 'onnx-cuda');

  const winCpu = selectBackend({ platform: 'win32', arch: 'x64', nvidiaGpu: null });
  assert.equal(winCpu.backend, 'onnx-cpu');

  const intelMac = selectBackend({ platform: 'darwin', arch: 'x64', nvidiaGpu: null });
  assert.equal(intelMac.backend, 'onnx-cpu');
});

test('standalone uv release URLs resolve for all 6 desktop/edge platforms', () => {
  for (const [platform, arch, ext] of [
    ['darwin', 'arm64', 'tar.gz'],
    ['darwin', 'x64', 'tar.gz'],
    ['linux', 'x64', 'tar.gz'],
    ['linux', 'arm64', 'tar.gz'],
    ['win32', 'x64', 'zip'],
    ['win32', 'arm64', 'zip'],
  ]) {
    const rel = resolveUvRelease(platform, arch);
    assert.ok(rel, `missing uv release for ${platform}/${arch}`);
    assert.equal(rel.archiveKind, ext);
    assert.ok(rel.url.startsWith('https://github.com/astral-sh/uv/releases/latest/download/'));
  }
});

test('Python worker syntax and VAD segmentation are valid', () => {
  execFileSync('python3', ['-m', 'py_compile', path.resolve('worker/parakeet_worker.py')], {
    stdio: 'pipe',
  });
  const venvPy = path.join(os.homedir(), '.openclaw-local-dictation', 'venv', 'bin', 'python');
  if (fs.existsSync(venvPy)) {
    execFileSync(
      venvPy,
      [
        '-c',
        `
import importlib.util, numpy as np
spec = importlib.util.spec_from_file_location('pw', 'worker/parakeet_worker.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
speech = np.full(16000 * 2, 0.1, dtype=np.float32)
silence = np.zeros(int(16000 * 0.9), dtype=np.float32)
split = mod._detect_vad_split(np.concatenate([speech, silence]))
assert split == len(speech) + len(silence), f"expected full split, got {split}"
long_speech = np.full(16000 * 26, 0.1, dtype=np.float32)
long_split = mod._detect_vad_split(long_speech)
assert long_split is not None and 16000 * 22 <= long_split <= len(long_speech), f"unexpected long_split {long_split}"
`,
      ],
      { stdio: 'pipe' },
    );
  }
});

test('dictation routing reads and writes talk.transcription.provider without touching voice-call', () => {
  const cfg = {
    talk: { transcription: { provider: 'elevenlabs' } },
    tools: {
      media: {
        models: [{ provider: 'openai', model: 'gpt-4o-mini', capabilities: ['image'] }],
      },
    },
    plugins: {
      entries: {
        'voice-call': { config: { streaming: { provider: 'deepgram' } } },
      },
    },
  };

  assert.equal(getRoutingState(cfg, { activeProvider: 'deepgram' }).activeProvider, 'elevenlabs');

  const backup = buildProviderBackup(cfg, null, '2026-12-01T00:00:00.000Z');
  assert.equal(backup.talkProvider, 'elevenlabs');

  const activate = buildActivateParakeetPatch(cfg, 'mlx-community/parakeet-tdt-0.6b-v3');
  assert.deepEqual(activate.patch.talk, { transcription: { provider: 'parakeet-local' } });
  assert.equal(activate.patch.plugins, undefined);
  assert.equal(activate.patch.tools.media.models[0].provider, 'parakeet-local');
  assert.equal(activate.patch.tools.media.models[1].provider, 'openai');

  const switched = buildSwitchProviderPatch('elevenlabs', cfg, backup);
  assert.deepEqual(switched.patch.talk, { transcription: { provider: 'elevenlabs' } });
  assert.equal(switched.patch.plugins, undefined);
  assert.deepEqual(switched.replacePaths, ['tools.media.models']);

  const restored = buildRestoreProviderPatch(backup);
  assert.deepEqual(restored.patch.talk, { transcription: { provider: 'elevenlabs' } });
  assert.equal(restored.patch.plugins, undefined);
});

test('unknown decoder tokens cannot flood the composer or swallow adjacent speech', () => {
  const run = '<unk>'.repeat(128);
  assert.equal(postProcessTranscript(`Okay, so now it works? ${run}`), 'Okay, so now it works?');
  assert.equal(postProcessTranscript(run, { collapseWhitespace: false, trimWhitespace: false }), '');
  assert.equal(postProcessTranscript('before<unk>after <tag>'), 'before after <tag>');
});
