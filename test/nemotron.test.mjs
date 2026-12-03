import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NEMOTRON_MODEL, NEMOTRON_PACKAGE, NEMOTRON_STREAM_PROTOCOL, getModelCatalog, isAppleSilicon } from '../src/settings.mjs';
import { createWorkerManager } from '../src/worker-manager.mjs';

const parakeet = 'mlx-community/parakeet-tdt-0.6b-v3';

test('Nemotron is opt-in on MLX, never an ONNX or default model', () => {
  assert.equal(getModelCatalog('mlx')[0].id, parakeet);
  assert.equal(getModelCatalog('mlx').find(m => m.id === NEMOTRON_MODEL)?.license, 'OpenMDW 1.1');
  const streaming = 'mlx-community/nemotron-3.5-asr-streaming-0.6b-8bit';
  assert.equal(getModelCatalog('mlx').find(m => m.id === streaming)?.license, 'NVIDIA Open Model License');
  for (const backend of ['onnx-cpu', 'onnx-cuda']) assert.ok(!getModelCatalog(backend).some(m => [NEMOTRON_MODEL, streaming].includes(m.id)));
});

test('optional setup and cached switches preserve the existing Parakeet interpreter', { skip: !isAppleSilicon() }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dictation-switch-'));
  const put = (rel, data = '') => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, { mode: 0o700 });
    return file;
  };
  // Simulate the two venv interpreters with a tiny authenticated health endpoint.
  const python = `#!${process.execPath}\n` + `
    if (process.argv[2] === '-c') process.exit(process.argv[3].includes('mlx_audio.stt') && process.argv[4] === ${JSON.stringify(NEMOTRON_MODEL)} ? 0 : 1);
    const oldFile = ${JSON.stringify(path.join(dir, "old-protocol"))};
    require('node:http').createServer((req,res) => {
      res.statusCode = req.headers.authorization === 'Bearer ' + process.env.PARAKEET_WORKER_TOKEN ? 200 : 401;
      res.end(JSON.stringify({ ready:true, model:process.env.PARAKEET_MODEL, nemotronStreamProtocol:require('node:fs').existsSync(oldFile) && require('node:fs').readFileSync(oldFile, 'utf8') === String(process.pid) ? undefined : ${NEMOTRON_STREAM_PROTOCOL} }));
    }).listen(0, '127.0.0.1', function () { console.log(JSON.stringify({event:'listening',port:this.address().port})); });`;
  put('venv/bin/python', python);
  put('bin/ffmpeg', '#!/bin/sh\nexit 0\n');
  put('bin/uv', `#!${process.execPath}\n` + `
    const fs = require('node:fs'); const args = process.argv.slice(2);
    if (args[0] === 'venv') { const dir = args.at(-1); fs.mkdirSync(dir + '/bin', {recursive:true}); fs.writeFileSync(dir + '/bin/python', ${JSON.stringify(python)}, {mode:0o700}); }
    else if (!args.includes(${JSON.stringify(NEMOTRON_PACKAGE)}) || !args.includes(${JSON.stringify(path.join(dir, 'venv-nemotron/bin/python'))})) process.exit(1);`);
  const cache = id => `hf-cache/hub/models--${id.replace('/', '--')}`;
  fs.truncateSync(put(`${cache(parakeet)}/blob`), 10_000_001);
  const originalGateway = createWorkerManager({ stateDir: dir });
  const manager = createWorkerManager({ stateDir: dir });
  t.after(async () => {
    await manager.stopWorker();
    await originalGateway.stopWorker();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await originalGateway.startWorker();
  assert.equal((await originalGateway.getStatus()).worker.model, parakeet);
  // This Gateway hasn't queried status yet, but shares the state directory.
  await manager.updateSettings({ model: NEMOTRON_MODEL });
  assert.equal((await manager.getStatus()).installed, false);
  assert.equal(manager.getRealtimeEndpoint(), null);
  const revision = 'a'.repeat(40);
  put(`${cache(NEMOTRON_MODEL)}/refs/main`, revision);
  for (const name of ['config.json', 'model.safetensors', 'vocab.txt']) put(`${cache(NEMOTRON_MODEL)}/snapshots/${revision}/${name}`, 'fake');
  assert.equal(manager.isModelCached(), false);
  put(`${cache(NEMOTRON_MODEL)}/snapshots/${revision}/tokenizer.model`, 'fake');
  assert.equal(manager.isModelCached(), true);
  assert.equal(manager.isVenvInstalled(), false);
  await manager.runSetup();
  assert.equal((await manager.getStatus()).installed, true);
  assert.equal(manager.getRealtimeEndpoint().model, NEMOTRON_MODEL);
  for (const model of [parakeet, NEMOTRON_MODEL]) {
    await manager.updateSettings({ model });
    assert.equal(manager.getRealtimeEndpoint().model, model);
  }
  assert.equal(fs.readFileSync(path.join(dir, 'venv/bin/python'), 'utf8'), python);
  const fresh = createWorkerManager({ stateDir: dir });
  t.after(() => fresh.stopWorker());
  const reg = fs.readFileSync(path.join(dir, 'worker.json'), 'utf8');
  put('old-protocol', String(JSON.parse(reg).pid));
  assert.equal((await fresh.getStatus()).worker.ready, false);
  assert.equal(fresh.getRealtimeEndpoint(), null);
  await assert.rejects(fresh.startWorker({ waitForReady: false }), /Incompatible Nemotron worker/);
  assert.equal(fs.readFileSync(path.join(dir, 'worker.json'), 'utf8'), reg);
  await fresh.restartWorker();
  assert.ok(fresh.getRealtimeEndpoint());
  assert.notEqual(fs.readFileSync(path.join(dir, 'worker.json'), 'utf8'), reg);
});


test('Stop before handshake drains queued audio, then sends exactly one close', async () => {
  const { drainOnReady, acknowledgesStop } = await import('../src/nemotron-session.mjs');
  const calls = [];
  const wrapped = drainOnReady({ sendAudio: () => calls.push('audio'), isConnected: () => false,
    close: () => calls.push('commit') });
  wrapped.provider.sendAudio(Buffer.from([1]));
  wrapped.provider.close();
  wrapped.provider.close();
  wrapped.provider.sendAudio(Buffer.from([2]));
  assert.deepEqual(calls, ['audio']);
  wrapped.ready(); wrapped.ready(); wrapped.acknowledged();
  assert.deepEqual(calls, ['audio', 'commit']);
  for (const reason of ['pause', 'length', undefined]) assert.equal(acknowledgesStop(true, { reason }), false);
  assert.equal(acknowledgesStop(true, { reason: 'commit' }), true);
  assert.equal(acknowledgesStop(false, {}), true);
});
