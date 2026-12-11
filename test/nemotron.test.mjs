import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NEMOTRON_MODEL, NEMOTRON_PACKAGE, getModelCatalog, isAppleSilicon, loadSettings, saveSettings } from '../src/settings.mjs';
import { createWorkerManager } from '../src/worker-manager.mjs';

const parakeet = 'mlx-community/parakeet-tdt-0.6b-v3';

const standard = 'mlx-community/nemotron-3.5-asr-streaming-0.6b';
const eightBit = `${standard}-8bit`;
const unified = 'mlx-community/nemotron-labs-unified-asr-0.6b-8bit';

test('recommend standard BF16 only on compatible MLX hosts', () => {
  const mlx = getModelCatalog('mlx', 23);
  assert.equal(NEMOTRON_MODEL, standard);
  assert.equal(mlx[0].id, standard);
  assert.deepEqual(mlx.filter(m => m.recommended).map(m => m.id), [standard]);
  assert.equal(mlx[0].approxSizeGb, 1.276);
  for (const id of [standard, eightBit]) {
    assert.equal(mlx.find(m => m.id === id)?.license, 'NVIDIA Open Model License');
  }
  assert.equal(mlx.find(m => m.id === unified)?.license, 'OpenMDW 1.1');
  assert.equal(getModelCatalog('mlx', 22)[0].id, parakeet);
  for (const backend of ['onnx-cpu', 'onnx-cuda']) {
    const catalog = getModelCatalog(backend);
    assert.equal(catalog[0].id, 'nemo-parakeet-tdt-0.6b-v3');
    assert.ok(!catalog.some(m => m.id.includes('nemotron')));
  }
});

test('fresh selection is read-only; saved and configured choices outrank the old implicit cache', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dictation-default-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(loadSettings(dir, {}, 'mlx').model, standard);
  assert.deepEqual(fs.readdirSync(dir), []);
  const cache = path.join(dir, 'hf-cache/hub/models--mlx-community--parakeet-tdt-0.6b-v3');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"autoStart":false}');
  assert.equal(loadSettings(dir, {}, 'mlx').model, parakeet);
  assert.equal(loadSettings(dir, {}, 'onnx-cpu').model, 'nemo-parakeet-tdt-0.6b-v3');
  assert.equal(loadSettings(dir, { model: standard }, 'mlx').model, standard);
  for (const model of [parakeet, standard, eightBit, unified, '/local/model']) {
    saveSettings(dir, { model }, {}, 'mlx');
    assert.equal(loadSettings(dir, { model: 'other' }, 'mlx').model, model);
  }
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
    require('node:http').createServer((req,res) => {
      res.statusCode = req.headers.authorization === 'Bearer ' + process.env.PARAKEET_WORKER_TOKEN ? 200 : 401;
      res.end(JSON.stringify({ ready:true, model:process.env.PARAKEET_MODEL }));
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
});
