export function getRoutingState(gatewayConfig, talkCatalog) {
  const mediaModels = gatewayConfig?.tools?.media?.models || [];
  const firstAudio = mediaModels.find((m) => !m.capabilities || m.capabilities.includes('audio'));
  const activeProvider =
    gatewayConfig?.talk?.transcription?.provider ||
    talkCatalog?.activeProvider ||
    gatewayConfig?.plugins?.entries?.['voice-call']?.config?.streaming?.provider ||
    null;
  return {
    activeProvider,
    isBatchLocal: firstAudio?.provider === 'parakeet-local',
    isStreamingLocal: activeProvider === 'parakeet-local',
    isFullyActive:
      gatewayConfig?.tools?.media?.audio?.enabled !== false && firstAudio?.provider === 'parakeet-local' && activeProvider === 'parakeet-local',
  };
}

export function buildProviderBackup(gatewayConfig, talkCatalog, now = new Date().toISOString()) {
  const previousProvider =
    gatewayConfig?.talk?.transcription?.provider ??
    talkCatalog?.activeProvider ??
    gatewayConfig?.plugins?.entries?.['voice-call']?.config?.streaming?.provider ??
    null;
  return {
    savedAt: now,
    mediaModels: gatewayConfig?.tools?.media?.models ?? null,
    talkProvider: previousProvider,
    streamingProvider: previousProvider,
  };
}

function retainedOnActivation(models) {
  return models.filter((entry) => Array.isArray(entry.capabilities) && !entry.capabilities.includes('audio'));
}

function localAudioRow(model) {
  return { provider: 'parakeet-local', model, capabilities: ['audio'] };
}

function sameConfigValue(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameConfigValue(left[key], right[key]));
}

function ownedLocalIndex(models, backup) {
  const index = models.findIndex((entry) => entry.provider === 'parakeet-local');
  if (index < 0) return index;
  const { model } = models[index];
  if (typeof model !== 'string' || !model || !sameConfigValue(models[index], localAudioRow(model)) ||
      models.some((entry, i) => i !== index && entry.provider === 'parakeet-local') ||
      (Array.isArray(backup?.mediaModels) && backup.mediaModels.some((entry) => entry.provider === 'parakeet-local'))) {
    throw new Error('Review your batch audio models before changing the local dictation route.');
  }
  return index;
}

export function buildActivateParakeetPatch(gatewayConfig, model) {
  const nextModels = [localAudioRow(model), ...retainedOnActivation(gatewayConfig?.tools?.media?.models || [])];
  return {
    patch: {
      tools: { media: { audio: { enabled: true }, models: nextModels } },
      talk: {
        transcription: {
          provider: 'parakeet-local',
        },
      },
    },
    replacePaths: ['tools.media.models'],
  };
}

export function buildSwitchProviderPatch(targetProvider, gatewayConfig, backup) {
  const patch = { talk: { transcription: { provider: targetProvider } } };
  const models = gatewayConfig?.tools?.media?.models || [];
  const owned = ownedLocalIndex(models, backup);
  if (owned < 0) return { patch, replacePaths: [] };

  const live = models.filter((_, index) => index !== owned);
  const archived = backup?.mediaModels;
  let next = live;
  if (archived === null && live.length === 0) {
    next = null;
  } else if (Array.isArray(archived) && sameConfigValue(live, retainedOnActivation(archived))) {
    next = archived;
  } else if (Array.isArray(archived) && !live.some((entry) => Array.isArray(entry.capabilities) && entry.capabilities.includes('audio'))) {
    if ([...live, ...archived].some((entry) => !Array.isArray(entry.capabilities))) {
      throw new Error('Review models without explicit capabilities before restoring previous batch audio.');
    }
    const displacedAudio = archived
      .filter((entry) => entry.capabilities.includes('audio'))
      .map((entry) => ({ ...entry, capabilities: ['audio'] }));
    next = [...live, ...displacedAudio];
  }
  patch.tools = { media: { models: next } };
  return { patch, replacePaths: ['tools.media.models'] };
}

export function buildUpdateActiveModelPatch(gatewayConfig, backup, nextModel, { activate = false } = {}) {
  const hasLocalTalk = gatewayConfig?.talk?.transcription?.provider === 'parakeet-local';
  const models = gatewayConfig?.tools?.media?.models || [];
  if (!activate && (!hasLocalTalk || !models.some((entry) => entry.provider === 'parakeet-local' && entry.model !== nextModel))) {
    return null;
  }

  const owned = ownedLocalIndex(models, backup);
  if (owned < 0 || models.some((entry, index) => index !== owned &&
      (!Array.isArray(entry.capabilities) || entry.capabilities.includes('audio')))) {
    throw new Error('Review your batch audio models before changing the active dictation model.');
  }

  const patch = {};
  const replacePaths = [];
  if (models[owned].model !== nextModel) {
    patch.tools = { media: { models: models.map((entry, index) => index === owned ? localAudioRow(nextModel) : entry) } };
    replacePaths.push('tools.media.models');
  }
  if (activate && gatewayConfig?.tools?.media?.audio?.enabled === false) {
    (patch.tools ??= { media: {} }).media.audio = { enabled: true };
  }
  if (activate && !hasLocalTalk) patch.talk = { transcription: { provider: 'parakeet-local' } };
  return Object.keys(patch).length ? { patch, replacePaths } : null;
}
