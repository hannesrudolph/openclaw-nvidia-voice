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
      firstAudio?.provider === 'parakeet-local' && activeProvider === 'parakeet-local',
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

export function buildActivateParakeetPatch(gatewayConfig, model) {
  const nonAudio = (gatewayConfig?.tools?.media?.models || []).filter(
    (m) => Array.isArray(m.capabilities) && !m.capabilities.includes('audio'),
  );
  const nextModels = [
    {
      provider: 'parakeet-local',
      model,
      capabilities: ['audio'],
    },
    ...nonAudio,
  ];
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
  const patch = {
    talk: {
      transcription: {
        provider: targetProvider,
      },
    },
  };
  let replacePaths = [];
  if (backup?.mediaModels !== undefined && backup?.mediaModels !== null) {
    patch.tools = { media: { models: backup.mediaModels } };
    replacePaths = ['tools.media.models'];
  } else {
    const mediaModels = gatewayConfig?.tools?.media?.models || [];
    if (mediaModels.some((m) => m.provider === 'parakeet-local')) {
      patch.tools = {
        media: {
          models: mediaModels.filter((m) => m.provider !== 'parakeet-local'),
        },
      };
      replacePaths = ['tools.media.models'];
    }
  }
  return { patch, replacePaths };
}

export function buildRestoreProviderPatch(backup) {
  if (!backup) return null;
  const patch = {};
  const replacePaths = [];
  if (backup.mediaModels !== null && backup.mediaModels !== undefined) {
    patch.tools = { media: { models: backup.mediaModels } };
    replacePaths.push('tools.media.models');
  }
  const prevProvider = backup.talkProvider ?? backup.streamingProvider ?? null;
  if (prevProvider !== null) {
    patch.talk = {
      transcription: {
        provider: prevProvider,
      },
    };
  }
  return { patch, replacePaths };
}
