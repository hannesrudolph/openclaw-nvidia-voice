import { defineFeaturePlugin } from 'openclaw/plugin-sdk/feature-plugin';
import { buildJsonPluginConfigSchema } from 'openclaw/plugin-sdk/plugin-entry';
import { getToolPluginMetadata } from 'openclaw/plugin-sdk/tool-plugin';
import { contract } from './contract.mjs';
import { postProcessTranscript } from './postprocess.mjs';
import { resolveStateDir } from './settings.mjs';
import { createWorkerManager } from './worker-manager.mjs';
import { consumeDictationInstall } from './install.mjs';

const configSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    dictationInstallRequest: {
      type: 'object', additionalProperties: false, required: ['id', 'provider', 'version'],
      properties: {
        id: { type: 'string', pattern: '\\S' },
        provider: { type: 'string', pattern: '\\S' },
        version: { type: 'string', pattern: '\\S' },
      },
    },
    stateDir: { type: 'string', minLength: 1, pattern: '^/' },
    model: { type: 'string' },
    autoStart: { type: 'boolean', default: true },
    workerPort: { type: 'integer', minimum: 0, maximum: 65535, default: 0 },
    maxQueueDepth: { type: 'integer', minimum: 1, maximum: 16, default: 4 },
  },
};

function encodeJson(value) {
  return { json: JSON.stringify(value) };
}

function applySettingsPostProcess(rawText, settings) {
  return postProcessTranscript(rawText, {
    dictionary: settings.dictionary,
    collapseWhitespace: settings.cleanup?.collapseWhitespace !== false,
    removeFillers: Boolean(settings.cleanup?.removeFillers),
    stripTrailingPeriod: Boolean(settings.cleanup?.stripTrailingPeriod),
  });
}

export function createPlugin({ managerFactory } = {}) {
  const feature = defineFeaturePlugin({
    contract,
    name: 'NVIDIA Voice (Unofficial Beta)',
    description: 'Local speech-to-text. On supported gateways, Install selects chat dictation and downloads the runtime and model. Older gateways or recovery: Pages → NVIDIA Voice → Download & Activate. Independent community plugin; not affiliated with NVIDIA.',
    setup(api, events) {
      const pluginConfig = api.pluginConfig || {};
      const stateDir = resolveStateDir(pluginConfig);
      const manager = (managerFactory || createWorkerManager)({
        stateDir,
        pluginConfig,
        onChange: (payload) => events.emit('changed', payload),
      });

      // Weights and the worker can be shared, but a provider backup belongs to
      // the gateway whose config was patched. Never replay legacy unscoped backups.
      let routingStore;
      const backups = () => routingStore ??= api.runtime.state.openKeyedStore({ namespace: 'dictation-routing', maxEntries: 1 });
      async function getStatus() {
        const [status, backup] = await Promise.all([manager.getStatus(), backups().lookup('previous')]);
        return { ...status, settings: { ...status.settings, providerBackup: backup ?? null } };
      }

      // Resident loopback worker lifecycle tied to Gateway service start/stop.
      let generation = 0;
      api.registerService({
        id: 'openclaw-parakeet:worker',
        start() {
          const run = generation;
          if (pluginConfig.dictationInstallRequest !== undefined) {
            // Keep gateway startup independent of package and model downloads.
            consumeDictationInstall(api, manager, () => run === generation).catch((error) => {
              api.logger?.warn?.(`NVIDIA Voice install setup failed: ${error.message}. Retry from Pages → NVIDIA Voice.`);
            });
            return;
          }
          const current = manager.getSettings();
          if (current.autoStart && manager.isVenvInstalled() && manager.isModelCached(current.model)) {
            manager.startWorker({ waitForReady: false }).catch((err) => {
              api.logger?.warn?.(
                `openclaw-parakeet autoStart skipped: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
          }
        },
        async stop() {
          generation++;
          await manager.stopWorker();
        },
      });

      const selectedModel = manager.getSettings().model;
      // Batch / voice-note / file audio transcription provider.
      api.registerMediaUnderstandingProvider({
        id: 'parakeet-local',
        capabilities: ['audio'],
        defaultModels: { audio: selectedModel },
        resolveAuth: () => ({
          kind: 'none',
          source: 'openclaw-parakeet loopback no-auth',
        }),
        async transcribeAudio(req) {
          const settings = manager.getSettings();
          const result = await manager.transcribeBatch({
            buffer: req.buffer,
            fileName: req.fileName,
            mime: req.mime,
            timeoutMs: req.timeoutMs || 90_000,
            signal: req.signal,
          });
          return {
            text: applySettingsPostProcess(result.text, settings),
            model: result.model || settings.model,
          };
        },
      });

      // Live streaming transcription provider for OpenClaw's built-in chat microphone.
      api.registerRealtimeTranscriptionProvider(({ createRealtimeTranscriptionWebSocketSession }) => ({
        id: 'parakeet-local',
        label: 'NVIDIA Voice (Unofficial Beta)',
        local: true,
        aliases: ['parakeet', 'local-dictation'],
        defaultModel: selectedModel,
        isConfigured: () => Boolean(manager.getRealtimeEndpoint()),
        isConfiguredAsync: async () => {
          if (manager.getRealtimeEndpoint()) return true;
          const current = manager.getSettings();
          return Boolean(manager.isVenvInstalled() && manager.isModelCached(current.model));
        },
        createSession: (req) => {
          manager.getSettings();
          const startup = new AbortController();
          let initialConnect;
          let initialEndpoint;
          let started = false;
          let closing = false;
          async function requireEndpoint(options) {
            const endpoint = await manager.ensureRealtimeEndpoint(options);
            if (!endpoint) {
              throw new Error(
                'Local dictation is not set up yet. Open NVIDIA Voice (Unofficial Beta) under Pages and click Download & Activate.',
              );
            }
            return endpoint;
          }
          const session = createRealtimeTranscriptionWebSocketSession({
            providerId: 'parakeet-local',
            callbacks: req,
            url: async () => (initialEndpoint ?? (await requireEndpoint())).url,
            headers: async () => {
              if (initialEndpoint) {
                const { headers } = initialEndpoint;
                initialEndpoint = undefined;
                return headers;
              }
              const endpoint = manager.getRealtimeEndpoint() || (await manager.ensureRealtimeEndpoint());
              return endpoint ? endpoint.headers : {};
            },
            connectTimeoutMessage: 'Local dictation worker connection timeout',
            reconnectLimitMessage: 'Local dictation worker reconnect limit reached',
            sendAudio: (audio, transport) => {
              // The worker accepts up to two seconds of 8 kHz mu-law per frame.
              const frameBytes = 2 * 8000;
              for (let offset = 0; offset < audio.length; offset += frameBytes) {
                transport.sendJson({
                  message_type: 'input_audio_chunk',
                  encoding: 'g711_ulaw',
                  sample_rate: 8000,
                  audio_base_64: audio.subarray(offset, offset + frameBytes).toString('base64'),
                });
              }
            },
            onClose: (transport) => {
              closing = true;
              transport.sendJson({
                message_type: 'input_audio_chunk',
                encoding: 'g711_ulaw',
                sample_rate: 8000,
                audio_base_64: '',
                commit: true,
              });
            },
            onMessage: (event, transport) => {
              if (event.message_type === 'session_started') {
                if (event.stop_ack !== true) {
                  transport.failConnect(new Error('The local dictation worker is out of date. Restart the worker in NVIDIA Voice (Unofficial Beta).'));
                  return;
                }
                closing = false;
                transport.markReady();
                return;
              }
              if (event.message_type === 'error' || typeof event.error === 'string') {
                const err = new Error(event.error || 'Local dictation realtime error');
                if (!transport.isReady()) {
                  transport.failConnect(err);
                } else {
                  req.onError?.(err);
                }
                return;
              }
              if (event.message_type === 'partial_transcript' && event.text) {
                const partialText = applySettingsPostProcess(event.text, manager.getSettings());
                if (partialText) req.onPartial?.(partialText);
                return;
              }
              if (event.message_type === 'committed_transcript') {
                const finalText = applySettingsPostProcess(event.text || '', manager.getSettings());
                if (finalText) {
                  req.onTranscript?.(finalText);
                }
                if (closing && event.reason === 'stop') {
                  transport.closeNow();
                }
              }
            },
          });

          async function connectWhenReady() {
            try {
              req.assertCurrent?.();
              const endpoint = await requireEndpoint({ signal: startup.signal });
              startup.signal.throwIfAborted();
              req.assertCurrent?.();
              initialEndpoint = endpoint;
            } catch (error) {
              if (startup.signal.aborted) return;
              req.onError?.(error);
              throw error;
            }
            started = true;
            return session.connect();
          }
          return {
            connect: () => started ? session.connect() : (initialConnect ??= connectWhenReady()),
            sendAudio: (audio) => session.sendAudio(audio),
            close() {
              startup.abort();
              initialEndpoint = undefined;
              session.close();
            },
            isConnected: () => session.isConnected(),
          };
        },
      }));

      // Control UI feature operations.
      const pendingUploads = new Map();
      const pruneUploads = () => {
        const cutoff = Date.now() - 120_000;
        for (const [id, entry] of pendingUploads.entries()) {
          if (entry.updatedAt < cutoff) pendingUploads.delete(id);
        }
      };

      return {
        async status() {
          return encodeJson(await getStatus());
        },
        async logs(input) {
          return encodeJson({ lines: manager.getLogs(input?.lines ?? 120) });
        },
        async setup(input) {
          const status = await manager.getStatus();
          if (!status.setup.running && !input?.forceReinstall && status.installed &&
              (!input?.model || input.model === status.settings.model)) {
            if (!status.worker.ready) await manager.startWorker({ waitForReady: true });
            return encodeJson(await getStatus());
          }
          if (!status.setup.running) {
            manager
              .runSetup({
                model: input?.model,
                forceReinstall: Boolean(input?.forceReinstall),
              })
              .catch(() => {
                // error captured in setupState and logs
              });
          }
          await new Promise((r) => setTimeout(r, 150));
          return encodeJson(await getStatus());
        },
        async worker_control(input) {
          if (input.action === 'start') {
            await manager.startWorker({ waitForReady: true });
          } else if (input.action === 'stop') {
            await manager.stopWorker({ forceShared: true });
          } else if (input.action === 'restart') {
            await manager.restartWorker({ forceShared: true });
          }
          return encodeJson(await getStatus());
        },
        async save_settings(input) {
          await manager.updateSettings({
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.autoStart !== undefined ? { autoStart: input.autoStart } : {}),
            ...(input.cleanup !== undefined ? { cleanup: input.cleanup } : {}),
            ...(input.dictionary !== undefined ? { dictionary: input.dictionary } : {}),
          });
          return encodeJson(await getStatus());
        },
        async delete_cache() {
          const res = await manager.deleteCache();
          const status = await getStatus();
          return encodeJson({ ...res, status });
        },
        async record_provider_backup(input) {
          const parsed = input.backupJson === null ? null : JSON.parse(input.backupJson);
          if (parsed === null) await backups().delete('previous');
          else await backups().register('previous', parsed);
          return encodeJson(await getStatus());
        },
        async test_upload_chunk(input) {
          pruneUploads();
          const { uploadId, index, total, chunkBase64, mime } = input;
          let entry = pendingUploads.get(uploadId);
          if (!entry) {
            if (pendingUploads.size >= 8) {
              const oldest = pendingUploads.keys().next().value;
              if (oldest) pendingUploads.delete(oldest);
            }
            entry = {
              chunks: new Array(total).fill(null),
              total,
              mime: mime || 'audio/webm',
              bytes: 0,
              updatedAt: Date.now(),
            };
            pendingUploads.set(uploadId, entry);
          }
          if (index >= entry.total) {
            throw new Error('Chunk index out of range');
          }
          const buf = Buffer.from(chunkBase64, 'base64');
          entry.bytes += buf.byteLength;
          if (entry.bytes > 10 * 1024 * 1024) {
            pendingUploads.delete(uploadId);
            throw new Error('Test recording exceeds 10 MB limit');
          }
          entry.chunks[index] = buf;
          entry.updatedAt = Date.now();
          return encodeJson({ ok: true, received: index + 1, total: entry.total });
        },
        async test_transcribe(input) {
          const entry = pendingUploads.get(input.uploadId);
          pendingUploads.delete(input.uploadId);
          if (!entry || entry.chunks.some((c) => c === null)) {
            throw new Error('Test recording upload is incomplete or expired');
          }
          const buffer = Buffer.concat(entry.chunks);
          const startedAt = Date.now();
          const settings = manager.getSettings();
          const ext = entry.mime.includes('mp4') ? 'm4a' : entry.mime.includes('ogg') ? 'ogg' : 'webm';
          const result = await manager.transcribeBatch({
            buffer,
            fileName: `mic-test.${ext}`,
            mime: entry.mime,
            timeoutMs: 60_000,
          });
          return encodeJson({
            text: applySettingsPostProcess(result.text || '', settings),
            latencyMs: Date.now() - startedAt,
            model: result.model || settings.model,
          });
        },
      };
    },
  });

  Object.defineProperty(feature, 'configSchema', {
    get: () => buildJsonPluginConfigSchema(configSchema),
  });
  getToolPluginMetadata(feature).configSchema = configSchema;
  return feature;
}

export default createPlugin();
