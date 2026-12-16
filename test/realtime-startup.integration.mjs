import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createRealtimeTranscriptionWebSocketSession } from 'openclaw/plugin-sdk/realtime-transcription-session';
import { WebSocketServer } from 'ws';
import plugin, { createPlugin } from '../src/index.mjs';

const token = 'synthetic-worker-token';
const frame = Buffer.from([0x7f, 0xff]);
const nextFrame = Buffer.from([0xff, 0x7f]);

async function workerFixture(t, { ready: initialReady = false, announceSession = true, lateFinal } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parakeet-startup-'));
  const model = path.join(stateDir, 'model');
  const venv = path.join(stateDir, 'venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  fs.mkdirSync(model);
  fs.mkdirSync(venv, { recursive: true });
  fs.writeFileSync(path.join(venv, process.platform === 'win32' ? 'python.exe' : 'python'), '');
  const servers = new Set();
  const ports = new Set();
  let session;
  let newSession;
  const sessions = new Set();
  let activePort;
  let activeToken;
  let activeSocket;
  t.after(async () => {
    for (const session of sessions) session.close();
    for (const worker of servers) {
      for (const ws of worker.clients) ws.terminate();
      await new Promise(resolve => worker.close(resolve));
    }
    await setImmediate();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  let ready = initialReady;
  let loadError = null;
  const probe = Promise.withResolvers();
  const received = [];
  const messages = new EventEmitter();
  let commits = 0;
  const opened = Promise.withResolvers();
  let socketAttempts = 0;
  const realRequest = http.request;
  t.mock.method(http, 'request', (options, ...args) => {
    if (options?.path === '/realtime') socketAttempts++;
    if (options?.path !== '/health' || !ports.has(options.port)) return realRequest(options, ...args);
    const request = new EventEmitter();
    request.destroy = error => request.emit('error', error);
    request.end = () => queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = options.port === activePort && options.headers.Authorization === 'Bearer ' + activeToken ? 200 : 401;
      args[0](response);
      response.emit('data', Buffer.from(JSON.stringify({
        ready, loading: !ready && !loadError, error: loadError, model,
      })));
      response.emit('end');
      request.emit('close');
      probe.resolve();
    });
    return request;
  });
  async function listen(workerToken) {
    const worker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.add(worker);
    await once(worker, 'listening');
    const { port } = worker.address();
    ports.add(port);
    activePort = port;
    activeToken = workerToken;
    fs.writeFileSync(path.join(stateDir, 'worker.json'), JSON.stringify({
      pid: process.pid, port, token: workerToken, model,
    }));
    worker.on('connection', (ws, request) => {
      if (!ready || port !== activePort || request.url !== '/realtime' || request.headers.authorization !== 'Bearer ' + workerToken) {
        ws.close(1008);
        return;
      }
      activeSocket = ws;
      ws.on('message', data => {
        const message = JSON.parse(data.toString());
        if (message.audio_base_64) {
          received.push(message.audio_base_64);
          messages.emit('audio');
        }
        if (message.commit) {
          commits++;
          if (lateFinal !== undefined) {
            ws.send(JSON.stringify({ message_type: 'committed_transcript', reason: 'segment', text: 'Before the pause' }));
            setTimeout(() => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ message_type: 'committed_transcript', reason: 'stop', text: lateFinal })); }, 500);
          } else ws.send(JSON.stringify({ message_type: 'committed_transcript', reason: 'stop', text: '' }));
        }
      });
      opened.resolve();
      if (announceSession) ws.send(JSON.stringify({ message_type: 'session_started', stop_ack: true }));
    });
  }
  await listen(token);

  const errors = [];
  const transcripts = [];
  plugin.register({
    id: plugin.id,
    pluginConfig: { stateDir, model },
    registerService() {},
    registerMediaUnderstandingProvider(provider) { assert.equal(provider.defaultModels.audio, model); },
    registerRealtimeTranscriptionProvider(factory) {
      const provider = factory({ createRealtimeTranscriptionWebSocketSession });
      assert.equal(provider.defaultModel, model);
      assert.equal(provider.local, true);
      newSession = () => {
        const candidate = provider.createSession({ onTranscript: text => transcripts.push(text), onError: error => errors.push(error.message) });
        sessions.add(candidate);
        return candidate;
      };
      session = newSession();
    },
    session: { controls: { registerSessionAction() {} } },
  });
  return {
    session, newSession, errors, transcripts, opened: opened.promise,
    async receive(count) {
      while (received.length < count) await once(messages, 'audio');
      return received;
    },
    async waitForLoadingProbe() {
      await probe.promise;
      await setImmediate();
    },
    markReady() { ready = true; },
    failLoading(message) { loadError = message; },
    async replaceWorker() {
      const previous = activeSocket;
      await listen('synthetic-replacement-token');
      previous.terminate();
      while (session.isConnected()) {
        t.signal.throwIfAborted();
        await setImmediate();
      }
    },
    async finish(target = session) {
      const closed = once(activeSocket, 'close');
      target.close();
      await closed;
      assert.equal(commits, 1);
    },
    get socketAttempts() { return socketAttempts; },
  };
}

async function assertColdDictation(t, readyAfterMs) {
  const worker = await workerFixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const connected = worker.session.connect();
  worker.session.sendAudio(frame);
  await worker.waitForLoadingProbe();
  worker.session.sendAudio(nextFrame);
  t.mock.timers.tick(readyAfterMs);
  worker.markReady();

  await connected;
  assert.equal(worker.session.isConnected(), true);
  assert.deepEqual(await worker.receive(2), [frame.toString('base64'), nextFrame.toString('base64')]);
  assert.deepEqual(worker.errors, []);
  await worker.finish();
}

test('first dictation connects and delivers queued audio when a listening worker becomes ready after 11 seconds', { timeout: 5000 }, t => assertColdDictation(t, 11_000));

test('a worker that becomes ready before the handshake deadline delivers queued audio', { timeout: 5000 }, t => assertColdDictation(t, 9_000));

test('a warm worker accepts dictation immediately', { timeout: 5000 }, async t => {
  const worker = await workerFixture(t, { ready: true });
  await worker.session.connect();
  worker.session.sendAudio(frame);
  assert.deepEqual(await worker.receive(1), [frame.toString('base64')]);
  assert.equal(worker.socketAttempts, 1);
  assert.deepEqual(worker.errors, []);
  await worker.finish();
});

test('a long microphone callback is delivered in bounded frames without dropping its tail', { timeout: 5000 }, async t => {
  const worker = await workerFixture(t, { ready: true });
  await worker.session.connect();
  const body = Buffer.concat([Buffer.alloc(16000, 0xff), nextFrame]);
  worker.session.sendAudio(body);
  const frames = (await worker.receive(2)).map(data => Buffer.from(data, 'base64'));
  assert.deepEqual(frames.map(chunk => chunk.length), [16000, nextFrame.length]);
  assert.deepEqual(Buffer.concat(frames), body);
  await worker.finish();
});

test('reconnect resolves a replacement worker port and authorization before flushing audio', { timeout: 5000 }, async t => {
  const worker = await workerFixture(t, { ready: true });
  await worker.session.connect();
  worker.session.sendAudio(frame);
  assert.deepEqual(await worker.receive(1), [frame.toString('base64')]);
  await worker.replaceWorker();
  worker.session.sendAudio(nextFrame);
  assert.deepEqual(await worker.receive(2), [frame.toString('base64'), nextFrame.toString('base64')]);
  assert.equal(worker.session.isConnected(), true);
  assert.equal(worker.socketAttempts, 2);
  assert.deepEqual(worker.errors, []);
  await worker.finish();
});

test('a warm worker that never acknowledges the session still hits the normal handshake timeout', { timeout: 5000 }, async t => {
  const worker = await workerFixture(t, { ready: true, announceSession: false });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const connected = worker.session.connect();
  await worker.opened;
  t.mock.timers.tick(10_001);

  await assert.rejects(connected, /Local dictation worker connection timeout/);
  assert.equal(worker.session.isConnected(), false);
});

test('closing while the worker loads does not open a stale dictation or replay queued audio', { timeout: 5000 }, async t => {
  const worker = await workerFixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const connected = worker.session.connect();
  worker.session.sendAudio(frame);
  await worker.waitForLoadingProbe();
  worker.session.close();
  await connected;
  worker.markReady();
  t.mock.timers.tick(11_000);
  await setImmediate();

  assert.equal(worker.session.isConnected(), false);
  assert.equal(worker.socketAttempts, 0);
  assert.deepEqual(worker.errors, []);
});

test('cancelling one cold session leaves the other waiter and its audio intact', { timeout: 5000 }, async t => {
  const worker = await workerFixture(t);
  const second = worker.newSession();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const firstConnected = worker.session.connect();
  const secondConnected = second.connect();
  worker.session.sendAudio(frame);
  second.sendAudio(nextFrame);
  await worker.waitForLoadingProbe();
  worker.session.close();
  await firstConnected;
  t.mock.timers.tick(11_000);
  worker.markReady();

  await secondConnected;
  assert.equal(worker.session.isConnected(), false);
  assert.equal(second.isConnected(), true);
  assert.equal(worker.socketAttempts, 1);
  assert.deepEqual(await worker.receive(1), [nextFrame.toString('base64')]);
  assert.deepEqual(worker.errors, []);
  await worker.finish(second);
});

test('model startup failure is surfaced before connecting', { timeout: 5000 }, async t => {
  const worker = await workerFixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const connected = worker.session.connect();
  const rejection = assert.rejects(connected, /fixture model failed to load/);
  await worker.waitForLoadingProbe();
  worker.failLoading('fixture model failed to load');
  t.mock.timers.tick(500);

  await rejection;
  assert.equal(worker.session.isConnected(), false);
  assert.equal(worker.socketAttempts, 0);
  assert.deepEqual(worker.errors, ['fixture model failed to load']);
});

test('a worker that never becomes ready has a bounded failure and never connects', { timeout: 5000 }, async t => {
  const worker = await workerFixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const connected = worker.session.connect();
  const rejection = assert.rejects(connected, /timed out|timeout/i);
  await worker.waitForLoadingProbe();
  t.mock.timers.tick(215_000);

  await rejection;
  assert.equal(worker.session.isConnected(), false);
  assert.equal(worker.socketAttempts, 0);
  assert.match(worker.errors.join('\n'), /timed out|timeout/i);
});

for (const tail of ['Last words', '']) {
  test(`Stop waits for its own acknowledgement after a pause (tail: ${JSON.stringify(tail)})`, { timeout: 3000 }, async t => {
    const worker = await workerFixture(t, { ready: true, lateFinal: tail });
    await worker.session.connect();
    const start = performance.now();
    await worker.finish();
    assert.ok(performance.now() - start >= 490);
    assert.deepEqual(worker.transcripts, tail ? ['Before the pause', tail] : ['Before the pause']);
    assert.deepEqual(worker.errors, []);
  });
}

// Exercise the feature handlers through their real SDK session actions.
test('gateways sharing an installed runtime reuse it but never share routing backups', async () => {
  const shared = { installed: true, setup: { running: false }, worker: { ready: false },
    settings: { model: 'cached', providerBackup: { talkProvider: 'legacy-unscoped' } } };
  let starts = 0;
  function gateway() {
    const rows = new Map(); const actions = new Map();
    const feature = createPlugin({ managerFactory: () => ({
      getSettings: () => shared.settings,
      getStatus: async () => shared,
      startWorker: async () => { starts++; shared.worker.ready = true; },
      runSetup: () => assert.fail('A cached model must not run setup'),
    }) });
    feature.register({ id: feature.id,
      runtime: { state: { openKeyedStore: () => ({ lookup: key => rows.get(key),
        register: (key, value) => rows.set(key, value), delete: key => rows.delete(key) }) } },
      registerService() {}, registerMediaUnderstandingProvider() {}, registerRealtimeTranscriptionProvider() {},
      session: { controls: { registerSessionAction: op => actions.set(op.id, op.handler) } },
    });
    return async (op, payload = {}) => {
      const response = await actions.get(op)({ payload });
      assert.ok(response.ok, response.error); return JSON.parse(response.result.json);
    };
  }
  const a = gateway(); const b = gateway();
  await a('setup', { model: 'cached' }); await b('setup'); assert.equal(starts, 1);
  const backup = { talkProvider: 'deepgram' };
  await a('record_provider_backup', { backupJson: JSON.stringify(backup) });
  assert.equal((await b('status')).settings.providerBackup, null);
  await b('record_provider_backup', { backupJson: null });
  assert.deepEqual((await a('status')).settings.providerBackup, backup);
  assert.deepEqual(shared.settings.providerBackup, { talkProvider: 'legacy-unscoped' });
});

test('service startup without install approval never prepares a missing model', async () => {
  let service;
  const feature = createPlugin({ managerFactory: () => ({
    getSettings: () => ({ autoStart: true, model: 'saved' }),
    isVenvInstalled: () => true,
    isModelCached: () => false,
    runSetup: () => assert.fail('unapproved setup'),
    startWorker: () => assert.fail('missing model'),
    stopWorker: async () => {},
  }) });
  feature.register({ id: feature.id,
    registerService(value) { service = value; },
    registerMediaUnderstandingProvider() {}, registerRealtimeTranscriptionProvider() {},
    session: { controls: { registerSessionAction() {} } },
  });
  await service.start();
  await service.stop();
  await service.start();
});
