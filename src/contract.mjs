import { Type } from 'typebox';
import { defineFeatureContract } from 'openclaw/plugin-sdk/feature-contract';

const DictionaryEntry = Type.Object(
  {
    from: Type.String({ minLength: 1, maxLength: 120 }),
    to: Type.String({ minLength: 1, maxLength: 120 }),
    caseSensitive: Type.Optional(Type.Boolean()),
    wholeWord: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const CleanupSettings = Type.Object(
  {
    collapseWhitespace: Type.Boolean(),
    removeFillers: Type.Boolean(),
    stripTrailingPeriod: Type.Boolean(),
  },
  { additionalProperties: false },
);

const JsonResult = Type.Object(
  {
    json: Type.String({ maxLength: 60000 }),
  },
  { additionalProperties: false },
);

export const contract = defineFeatureContract({
  pluginId: 'openclaw-parakeet',
  events: {
    changed: Type.Object(
      {
        reason: Type.String({ maxLength: 80 }),
        timestamp: Type.Number(),
      },
      { additionalProperties: false },
    ),
  },
  operations: {
    status: {
      kind: 'query',
      description: 'Read host hardware checks, worker health, setup progress, cache size, and settings',
      input: Type.Object({}, { additionalProperties: false }),
      output: JsonResult,
    },
    logs: {
      kind: 'query',
      description: 'Read recent setup and worker log lines',
      input: Type.Object(
        {
          lines: Type.Optional(Type.Integer({ minimum: 10, maximum: 500 })),
        },
        { additionalProperties: false },
      ),
      output: JsonResult,
    },
    setup: {
      kind: 'action',
      description: 'Download and configure isolated local dictation runtime and start the loopback worker',
      input: Type.Object(
        {
          model: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          forceReinstall: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
      output: JsonResult,
    },
    worker_control: {
      kind: 'action',
      description: 'Start, stop, or restart the resident loopback dictation worker',
      input: Type.Object(
        {
          action: Type.Union([
            Type.Literal('start'),
            Type.Literal('stop'),
            Type.Literal('restart'),
          ]),
        },
        { additionalProperties: false },
      ),
      output: JsonResult,
    },
    save_settings: {
      kind: 'action',
      description: 'Save model, cleanup toggles, and custom dictionary entries',
      input: Type.Object(
        {
          model: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
          autoStart: Type.Optional(Type.Boolean()),
          cleanup: Type.Optional(CleanupSettings),
          dictionary: Type.Optional(Type.Array(DictionaryEntry, { maxLength: 500 })),
        },
        { additionalProperties: false },
      ),
      output: JsonResult,
    },
    delete_cache: {
      kind: 'action',
      description: 'Stop worker if running and remove downloaded local model cache',
      input: Type.Object({}, { additionalProperties: false }),
      output: JsonResult,
    },
    record_provider_backup: {
      kind: 'action',
      description: 'Save or clear the previous OpenClaw dictation provider backup snapshot',
      input: Type.Object(
        {
          backupJson: Type.Union([Type.String({ maxLength: 32768 }), Type.Null()]),
        },
        { additionalProperties: false },
      ),
      output: JsonResult,
    },
    test_upload_chunk: {
      kind: 'action',
      description: 'Upload a base64 audio chunk (<48 KiB) for a temporary Control UI mic test',
      input: Type.Object(
        {
          uploadId: Type.String({ minLength: 4, maxLength: 64 }),
          index: Type.Integer({ minimum: 0, maximum: 500 }),
          total: Type.Integer({ minimum: 1, maximum: 500 }),
          chunkBase64: Type.String({ minLength: 1, maxLength: 48000 }),
          mime: Type.Optional(Type.String({ maxLength: 80 })),
        },
        { additionalProperties: false },
      ),
      output: JsonResult,
    },
    test_transcribe: {
      kind: 'action',
      description: 'Transcribe an uploaded mic test clip through the local dictation worker',
      input: Type.Object(
        {
          uploadId: Type.String({ minLength: 4, maxLength: 64 }),
        },
        { additionalProperties: false },
      ),
      output: JsonResult,
    },
  },
});
