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
  buildSwitchProviderPatch,
  buildUpdateActiveModelPatch,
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

test('Python worker syntax is valid', () => {
  execFileSync('python3', ['-B', '-c', "import pathlib; p = pathlib.Path('worker/parakeet_worker.py'); compile(p.read_bytes(), str(p), 'exec')"]);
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

  const active = { ...cfg, ...activate.patch };
  const edited = { provider: 'openai', model: 'gpt-4o', capabilities: ['image'] };
  active.tools.media.models[1] = edited;
  const switched = buildSwitchProviderPatch('elevenlabs', active, backup);
  assert.deepEqual(switched.patch.talk, { transcription: { provider: 'elevenlabs' } });
  assert.equal(switched.patch.plugins, undefined);
  assert.deepEqual(switched.patch.tools.media.models, [edited]);
  assert.deepEqual(switched.replacePaths, ['tools.media.models']);
});

test('provider switch refuses to remove ambiguous local rows and never restores when none remains', () => {
  const model = 'local-model';
  const local = { provider: 'parakeet-local', model, capabilities: ['audio'] };
  const audio = { provider: 'openai', model: 'whisper-1', capabilities: ['audio'] };
  const withModels = (models) => ({ tools: { media: { models } } });
  const backup = buildProviderBackup(withModels([audio]), null);
  for (const models of [[local, local], [{ ...local, capabilities: ['audio', 'image'] }]]) {
    assert.throws(() => buildSwitchProviderPatch('deepgram', withModels(models), backup), /Review your batch audio/);
  }
  assert.deepEqual(buildSwitchProviderPatch('deepgram', withModels([audio]), backup), {
    patch: { talk: { transcription: { provider: 'deepgram' } } },
    replacePaths: [],
  });
});

test('reactivation updates just the existing local row without replaying an archived list', () => {
  const prior = { provider: 'parakeet-local', model: 'old-cache', capabilities: ['audio'] };
  const edited = { provider: 'openai', model: 'gpt-4o', capabilities: ['image'] };
  const cfg = { talk: { transcription: { provider: 'deepgram' } }, tools: { media: { models: [prior, edited] } } };
  assert.equal(buildUpdateActiveModelPatch(cfg, null, 'new-cache'), null);
  assert.deepEqual(buildUpdateActiveModelPatch(cfg, null, 'new-cache', { activate: true }), {
    patch: {
      talk: { transcription: { provider: 'parakeet-local' } },
      tools: { media: { models: [{ ...prior, model: 'new-cache' }, edited] } },
    },
    replacePaths: ['tools.media.models'],
  });
});

test('unknown decoder tokens cannot flood the composer or swallow adjacent speech', () => {
  const run = '<unk>'.repeat(128);
  assert.equal(postProcessTranscript(`Okay, so now it works? ${run}`), 'Okay, so now it works?');
  assert.equal(postProcessTranscript(run, { collapseWhitespace: false, trimWhitespace: false }), '');
  assert.equal(postProcessTranscript('before<unk>after <tag>'), 'before after <tag>');
});

test('an explicitly disabled batch route is not active until consent re-enables it', () => {
  const cfg = { talk: { transcription: { provider: 'parakeet-local' } },
    tools: { media: { audio: { enabled: false }, models: [{ provider: 'parakeet-local', model: 'cached', capabilities: ['audio'] }] } } };
  assert.equal(getRoutingState(cfg).isFullyActive, false);
  assert.deepEqual(buildUpdateActiveModelPatch(cfg, null, 'cached', { activate: true }), {
    patch: { tools: { media: { audio: { enabled: true } } } }, replacePaths: [],
  });
});
