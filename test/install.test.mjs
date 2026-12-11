import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareDictationInstall } from '../src/install.mjs';

function fixture() {
  const status = {
    settings: { model: 'saved', autoStart: true },
    installed: false, setup: { running: false }, worker: { ready: false, model: 'saved' },
    host: { supported: true, enoughDisk: true, enoughRam: true, minDiskGb: 6 },
  };
  const calls = [];
  const manager = {
    getStatus: async () => status,
    async runSetup(options) {
      calls.push(options);
      status.installed = status.worker.ready = true;
    },
    async startWorker(options) {
      calls.push(options);
      status.worker.ready = true;
    },
  };
  return { manager, calls, status };
}

test('one approved preparation downloads and activates the selected model; cached retry only starts it', async () => {
  const { manager, calls, status } = fixture();
  assert.equal(await prepareDictationInstall(manager), 'saved');
  assert.deepEqual(calls, [{ model: 'saved' }]);
  status.worker.ready = false;
  assert.equal(await prepareDictationInstall(manager), 'saved');
  assert.deepEqual(calls[1], { waitForReady: true });
});

test('failed download propagates once and can be explicitly retried', async () => {
  const { manager, calls } = fixture();
  const setup = manager.runSetup;
  manager.runSetup = async () => { throw new Error('Network unavailable'); };
  await assert.rejects(prepareDictationInstall(manager), /Network unavailable/);
  manager.runSetup = setup;
  assert.equal(await prepareDictationInstall(manager), 'saved');
  assert.equal(calls.length, 1);
});

test('selection alone, an inactive worker or a different running model is not ready', async () => {
  const { manager, status } = fixture();
  manager.runSetup = async () => {};
  await assert.rejects(prepareDictationInstall(manager), /not ready/);
  status.installed = true;
  manager.startWorker = async () => {};
  await assert.rejects(prepareDictationInstall(manager), /not ready/);
  status.worker = { ready: true, model: 'other' };
  await assert.rejects(prepareDictationInstall(manager), /not ready/);
});

test('respect disabled automatic start and insufficient disk before downloading', async () => {
  const { manager, calls, status } = fixture();
  status.settings.autoStart = false;
  await assert.rejects(prepareDictationInstall(manager), /disabled/);
  status.settings.autoStart = true;
  status.host.enoughDisk = false;
  await assert.rejects(prepareDictationInstall(manager), /6 GiB/);
  assert.deepEqual(calls, []);
});
