import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeDictionaryEntries } from './postprocess.mjs';
import nemotron from '../worker/nemotron.json' with { type: 'json' };

export const NEMOTRON_MODEL = nemotron.id;
export const isNemotronModel = id => id === nemotron.id || nemotron.alternatives.some(model => model.id === id);
export const NEMOTRON_STREAM_PROTOCOL = nemotron.streamProtocol;
export const NEMOTRON_PACKAGE = nemotron.package;

export const MLX_MODEL_CATALOG = [
  {
    id: 'mlx-community/parakeet-tdt-0.6b-v3',
    label: 'Parakeet TDT 0.6B v3 (Multilingual · 25 languages)',
    approxSizeGb: 2.51,
    languages: '25 European languages + English',
    recommended: true,
  },
  {
    id: 'mlx-community/parakeet-tdt-0.6b-v2',
    label: 'Parakeet TDT 0.6B v2 (English-only)',
    approxSizeGb: 2.47,
    languages: 'English',
    recommended: false,
  },
  {
    id: nemotron.id,
    label: nemotron.label,
    approxSizeGb: nemotron.approxSizeGb,
    license: nemotron.license,
    runtime: 'mlx-audio',
    languages: '25 European languages',
    recommended: false,
  },
  ...nemotron.alternatives.map(model => ({ ...model, runtime: 'mlx-audio', recommended: false })),
];

export const ONNX_MODEL_CATALOG = [
  {
    id: 'nemo-parakeet-tdt-0.6b-v3',
    label: 'Parakeet TDT 0.6B v3 INT8 (Multilingual · 25 languages)',
    approxSizeGb: 0.64,
    languages: '25 European languages + English',
    recommended: true,
  },
  {
    id: 'nemo-parakeet-tdt-0.6b-v2',
    label: 'Parakeet TDT 0.6B v2 INT8 (English-only)',
    approxSizeGb: 0.64,
    languages: 'English',
    recommended: false,
  },
];

export function isAppleSilicon(platform = process.platform, arch = process.arch) {
  return platform === 'darwin' && arch === 'arm64';
}

export function getModelCatalog(backend = isAppleSilicon() ? 'mlx' : 'onnx-cpu') {
  return backend === 'mlx' ? MLX_MODEL_CATALOG : ONNX_MODEL_CATALOG;
}

export const MODEL_CATALOG = getModelCatalog();
export const DEFAULT_MODEL = MODEL_CATALOG[0].id;

export const DEFAULT_DICTIONARY = [
  { from: 'open claw', to: 'OpenClaw', caseSensitive: false, wholeWord: true },
  { from: 'claw cast', to: 'ClawCast', caseSensitive: false, wholeWord: true },
  { from: 'claw hub', to: 'ClawHub', caseSensitive: false, wholeWord: true },
];

export function isLocalModelPath(modelId) {
  if (typeof modelId !== 'string') return false;
  const trimmed = modelId.trim();
  return (
    trimmed.startsWith('/') ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith('\\\\')
  );
}

export function resolveModelPath(modelId) {
  if (typeof modelId !== 'string') return DEFAULT_MODEL;
  const trimmed = modelId.trim();
  if (trimmed.startsWith('~/')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveStateDir(pluginConfig = {}) {
  const configured = typeof pluginConfig?.stateDir === 'string' ? pluginConfig.stateDir.trim() : '';
  if (configured) {
    return configured.startsWith('~') ? path.join(os.homedir(), configured.slice(1)) : configured;
  }
  return path.join(os.homedir(), '.openclaw-local-dictation');
}

export function defaultSettings(pluginConfig = {}, backend) {
  const catalog = getModelCatalog(backend);
  const fallbackModel = catalog[0].id;
  return {
    model:
      typeof pluginConfig?.model === 'string' && pluginConfig.model.trim()
        ? pluginConfig.model.trim()
        : fallbackModel,
    autoStart: pluginConfig?.autoStart !== false,
    cleanup: {
      collapseWhitespace: true,
      removeFillers: true,
      stripTrailingPeriod: true,
    },
    dictionary: DEFAULT_DICTIONARY,
    providerBackup: null,
  };
}

export function sanitizeSettings(raw, fallback) {
  const base = fallback ?? defaultSettings();
  const obj = raw && typeof raw === 'object' ? raw : {};
  const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : base.model;
  const autoStart = typeof obj.autoStart === 'boolean' ? obj.autoStart : base.autoStart;
  const cleanupRaw = obj.cleanup && typeof obj.cleanup === 'object' ? obj.cleanup : {};
  const cleanup = {
    collapseWhitespace:
      typeof cleanupRaw.collapseWhitespace === 'boolean'
        ? cleanupRaw.collapseWhitespace
        : base.cleanup.collapseWhitespace,
    removeFillers:
      typeof cleanupRaw.removeFillers === 'boolean'
        ? cleanupRaw.removeFillers
        : base.cleanup.removeFillers,
    stripTrailingPeriod:
      typeof cleanupRaw.stripTrailingPeriod === 'boolean'
        ? cleanupRaw.stripTrailingPeriod
        : base.cleanup.stripTrailingPeriod,
  };
  const dictionary = Array.isArray(obj.dictionary)
    ? normalizeDictionaryEntries(obj.dictionary)
    : base.dictionary;
  const providerBackup =
    obj.providerBackup && typeof obj.providerBackup === 'object'
      ? obj.providerBackup
      : base.providerBackup;
  return { model, autoStart, cleanup, dictionary, providerBackup };
}

export function loadSettings(stateDir, pluginConfig = {}, backend) {
  const fallback = defaultSettings(pluginConfig, backend);
  const filePath = path.join(stateDir, 'settings.json');
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    return sanitizeSettings(JSON.parse(text), fallback);
  } catch {
    return fallback;
  }
}

export function saveSettings(stateDir, nextSettings, pluginConfig = {}, backend) {
  fs.mkdirSync(stateDir, { recursive: true });
  const sanitized = sanitizeSettings(nextSettings, defaultSettings(pluginConfig, backend));
  const filePath = path.join(stateDir, 'settings.json');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(sanitized, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  return sanitized;
}
