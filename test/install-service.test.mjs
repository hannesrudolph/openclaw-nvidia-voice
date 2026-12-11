import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { mutateConfigFile } from 'openclaw/plugin-sdk/config-mutation';
import plugin, { createPlugin } from '../src/index.mjs';
import manifest from '../openclaw.plugin.json' with { type: 'json' };

const request = { id: 'install-1', version: manifest.version, provider: 'parakeet-local' };
const entry = cfg => cfg.plugins.entries[manifest.id];

// The pinned SDK predates talk.transcription. Exercise its mutation engine with
// disposable file I/O rather than passing the new field to its old validator.
function fixture(t, approval = request) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'gateway.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = cfg => fs.writeFileSync(file, JSON.stringify(cfg));
  write({
    plugins: { entries: { [manifest.id]: { enabled: true, config: { stateDir: dir, dictationInstallRequest: approval } } } },
    talk: { transcription: { provider: request.provider }, realtime: { provider: 'other' } },
    tools: { media: { models: [{ provider: 'other' }] } },
  });
  const events = [];
  const settings = { model: 'saved', autoStart: true };
  const status = { settings, host: { supported: true, enoughDisk: true, enoughRam: true },
    installed: false, setup: {}, worker: { ready: false, model: settings.model } };
  const manager = {
    getSettings: () => settings, getStatus: async () => status,
    isVenvInstalled: () => false, stopWorker: async () => {},
    async runSetup({ model }) {
      events.push(`setup:${model}`);
      status.installed = status.worker.ready = true;
    },
    async startWorker() { events.push('start'); status.worker.ready = true; },
  };
  const io = {
    async readConfigFileSnapshotForWrite() {
      const raw = fs.readFileSync(file, 'utf8');
      return { snapshot: { path: file, raw, exists: true, valid: true, sourceConfig: JSON.parse(raw) },
        writeOptions: { databaseAccess: 'none' } };
    },
    async writeConfigFile(config, options) {
      events.push(`write:${options.afterWrite.mode}`);
      write(config);
      return { persistedConfig: config };
    },
  };
  const runtime = { version: '2026.11.12', config: { current: read,
    mutateConfigFile: params => mutateConfigFile({ ...params, io }) } };
  function register(config = read()) {
    const feature = createPlugin({ managerFactory: () => manager });
    let service;
    feature.register({ id: feature.id, version: manifest.version, config, pluginConfig: entry(config).config, runtime,
      registerService(value) { service = value; }, logger: { warn: message => events.push(message) },
      registerMediaUnderstandingProvider() {}, registerRealtimeTranscriptionProvider() {},
      session: { controls: { registerSessionAction() {} } },
    });
    return service;
  }
  return { register, manager, read, write, events, status, io, runtime };
}

test('manifest and runtime accept the same strict, optional install request', () => {
  assert.deepEqual(plugin.configSchema.jsonSchema.properties.dictationInstallRequest,
    manifest.configSchema.properties.dictationInstallRequest);
  for (const value of [{}, { dictationInstallRequest: request }]) assert.ok(plugin.configSchema.safeParse(value).success);
  for (const value of [null, {}, { ...request, id: ' ' }, { ...request, extra: true }]) {
    assert.equal(plugin.configSchema.safeParse({ dictationInstallRequest: value }).success, false);
  }
});

test('registered services consume once before setup, without reloading or changing routing', async t => {
  const f = fixture(t);
  const original = f.read();
  const first = f.register();
  const second = f.register();
  const gate = Promise.withResolvers();
  const write = f.io.writeConfigFile;
  f.io.writeConfigFile = async (...args) => { await gate.promise; return write(...args); };
  first.start(); await setImmediate(); first.start(); second.start(); await setImmediate();
  assert.deepEqual(f.events, []);
  gate.resolve(); await setImmediate();
  delete entry(original).config.dictationInstallRequest;
  assert.deepEqual(f.read(), original);
  await first.stop(); second.start(); f.register().start(); await setImmediate();
  assert.deepEqual(f.events, ['write:none', 'setup:saved']);
});

test('selection, malformed, foreign and stale requests never authorize preparation', async t => {
  for (const value of [null, [], {}, { ...request, id: '' }, { ...request, version: '2026.11.12' },
    { ...request, provider: 'other' }, { ...request, extra: 1 }]) {
    const f = fixture(t, value);
    f.register().start(); await setImmediate();
    assert.deepEqual(f.events, []);
  }
});

test('removed or superseded requests are not rewritten by a stale registration', async t => {
  for (const next of [undefined, { ...request, id: 'replacement' }, { ...request, version: 'old' }, { ...request, provider: 'other' }]) {
    const f = fixture(t); const service = f.register(); const cfg = f.read();
    entry(cfg).config.dictationInstallRequest = next; f.write(cfg);
    service.start(); await setImmediate();
    assert.deepEqual(f.events, []);
    assert.deepEqual(entry(f.read()).config.dictationInstallRequest, next);
  }
});

test('revocation discards consent; reselecting or enabling cannot replay it', async t => {
  for (const revoke of [cfg => { entry(cfg).enabled = false; }, cfg => { cfg.plugins.enabled = false; },
    cfg => { cfg.plugins.deny = [manifest.id]; }, cfg => { cfg.plugins.allow = ['other']; },
    cfg => { entry(cfg).config.autoStart = false; }, cfg => { cfg.talk.transcription.provider = 'other'; },
    cfg => { delete cfg.talk.transcription; }]) {
    const f = fixture(t); const service = f.register(); const original = f.read(); const cfg = f.read();
    revoke(cfg); f.write(cfg); service.start(); await setImmediate();
    assert.equal(entry(f.read()).config.dictationInstallRequest, undefined);
    delete entry(original).config.dictationInstallRequest; f.write(original);
    f.register().start(); await setImmediate();
    assert.deepEqual(f.events, ['write:none']);
  }
});

test('write failure, stop during commit or revocation during preflight cannot start setup', async t => {
  const f = fixture(t);
  f.io.writeConfigFile = async () => { throw new Error('write denied'); };
  f.register().start(); await setImmediate();
  assert.equal(f.events.length, 1); assert.match(f.events[0], /write denied/);
  assert.deepEqual(entry(f.read()).config.dictationInstallRequest, request);
  const g = fixture(t); const service = g.register();
  const write = g.io.writeConfigFile;
  g.io.writeConfigFile = async (...args) => { await service.stop(); return write(...args); };
  service.start(); await setImmediate(); assert.deepEqual(g.events, ['write:none']);
  const h = fixture(t);
  h.manager.getStatus = async () => { const cfg = h.read(); cfg.talk.transcription.provider = 'other'; h.write(cfg); return h.status; };
  h.register().start(); await setImmediate(); assert.deepEqual(h.events, ['write:none']);
});

test('cached install only starts; failed preparation is not retried on restart', async t => {
  const f = fixture(t); f.status.installed = true;
  f.register().start(); await setImmediate(); assert.deepEqual(f.events, ['write:none', 'start']);
  const g = fixture(t); g.manager.runSetup = async () => { throw new Error('offline'); };
  g.register().start(); await setImmediate(); g.register().start(); await setImmediate();
  assert.equal(g.events.length, 2); assert.match(g.events[1], /offline/);
});

test('missing host support or saved autoStart opt-out cannot launch the worker', async t => {
  const older = fixture(t);
  delete older.runtime.config.mutateConfigFile;
  older.register().start(); await setImmediate();
  assert.deepEqual(older.events, []);
  const disabled = fixture(t);
  disabled.status.settings.autoStart = false;
  disabled.register().start(); await setImmediate();
  assert.deepEqual(disabled.events, ['write:none']);
});
