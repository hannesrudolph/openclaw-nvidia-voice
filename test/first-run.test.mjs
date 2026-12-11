import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

// Mount the shipped page with a small DOM and the real bundled SDK client.
const manifest = JSON.parse(fs.readFileSync(new URL('../openclaw.plugin.json', import.meta.url)));
const { default: plugin } = await import(new URL(`../${manifest.controlUi.entry}`, import.meta.url));
test('new listing retains existing plugin, page, and transcription provider identities', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(pkg.name, '@hannesrudolph/openclaw-nvidia-voice');
  assert.equal(manifest.name, 'NVIDIA Voice (Unofficial Beta)');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.id, 'openclaw-parakeet');
  assert.deepEqual(manifest.contracts.realtimeTranscriptionProviders, ['parakeet-local']);
  assert.deepEqual(manifest.contracts.mediaUnderstandingProviders, ['parakeet-local']);
  let page, nav;
  plugin.activate({ ui: { registerPage(p) { page = p; }, registerNavigation(n) { nav = n; } } });
  assert.equal(page.id, 'parakeet');
  assert.equal(nav.page.id, page.id);
  assert.equal(page.label, manifest.name);
  assert.equal(nav.label, manifest.name);
});
class Element {
  children = [];
  events = {};
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
  setAttribute() {}
  remove() {}
  addEventListener(name, fn) { this.events[name] = fn; }
  button(text) { return this.textContent === text && this.events.click ? this : this.children.map(child => child.button(text)).find(Boolean); }
  find(text) { return this.textContent?.includes(text) ? this : this.children.map(child => child.find(text)).find(Boolean); }
}
async function fixture(t, { installed = false, ready = false, deferred = false } = {}) {
  globalThis.document = { createElement: () => new Element(), createElementNS: () => new Element() };
  t.after(() => { delete globalThis.document; });
  const g = { hash: 'one', config: { talk: { transcription: { provider: 'elevenlabs' } } } };
  let state = { installed, worker: { ready }, setup: { running: false }, settings: { model: 'test' }, host: { supported: true, enoughDisk: true, enoughRam: true, readyToInstall: true }, catalog: [{ id: 'test', label: 'Test' }] };
  const started = Promise.withResolvers();
  const setup = Promise.withResolvers();
  const calls = [];
  let mountPage;
  plugin.activate({ ui: { registerPage(page) { mountPage = page.mount; }, registerNavigation() {} } });
  const host = {
    pluginId: manifest.id, signal: new AbortController().signal, connection: { canWrite: true }, onEvent: () => () => {},
    async request(method, input) {
      if (method === 'config.get') return structuredClone(g);
      if (method === 'talk.catalog') return { transcription: { providers: [] } };
      if (method === 'config.patch') {
        calls.push('patch'); assert.equal(input.baseHash, g.hash); g.hash = 'patched'; g.config = JSON.parse(input.raw);
        if (deferred) throw new Error('saved but deferred');
        return {};
      }
      assert.equal(method, 'plugins.sessionAction');
      const { actionId, payload } = input;
      if (actionId === 'setup') { calls.push('setup'); started.resolve(); await setup.promise; }
      else if (actionId === 'worker_control') { calls.push(payload.action); state.worker.ready = true; }
      else if (actionId === 'record_provider_backup') calls.push('backup');
      else assert.equal(actionId, 'status');
      return { ok: true, result: { json: JSON.stringify(state) } };
    },
  };
  return { calls, g, started: started.promise,
    finish(error) { state = { ...state, installed: !error, setup: { running: false, error }, worker: { ready: !error } }; setup.resolve(); },
    progress() { state.setup = { running: true, phase: 'download', message: 'Downloading test weights' }; setup.resolve(); },
    async mount() { const root = new Element(); const page = mountPage(root, { host }); await setImmediate(); return { root, page }; },
  };
}

test('one click shows setup progress and activates once, reporting a deferred config save', async t => {
  const f = await fixture(t, { deferred: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, page } = await f.mount();
  const onClick = root.button('Download & Activate').events.click;
  const first = onClick(); await onClick(); await f.started; f.progress(); await setImmediate();
  assert.ok(root.find('Downloading test weights')); f.finish(); t.mock.timers.tick(1500); await first;
  assert.deepEqual(f.calls, ['setup', 'patch', 'backup']);
  assert.ok(root.find('after active chat turns finish')); page.dispose();
});

test('external config change blocks delayed activation; fresh consent uses the cache', async t => {
  const f = await fixture(t); const { root, page } = await f.mount();
  const action = root.button('Download & Activate').events.click(); await f.started;
  f.g.hash = 'external'; f.g.config.talk.transcription.provider = 'deepgram'; f.finish(); await action;
  assert.deepEqual(f.calls, ['setup']); assert.ok(root.find('Gateway config changed'));
  await root.button('Use for dictation').events.click(); assert.deepEqual(f.calls, ['setup', 'patch', 'backup']); page.dispose();
});

test('leaving setup does not switch routing on completion or remount', async t => {
  const f = await fixture(t); const { root, page } = await f.mount();
  const action = root.button('Download & Activate').events.click(); await f.started; page.dispose(); f.finish(); await action;
  const next = await f.mount(); assert.ok(next.root.find('Use for dictation')); assert.deepEqual(f.calls, ['setup']); next.page.dispose();
});

test('installed but stopped starts the worker without package or model setup', async t => {
  const f = await fixture(t, { installed: true }); const { root, page } = await f.mount();
  await root.button('Use for dictation').events.click(); assert.deepEqual(f.calls, ['start', 'patch', 'backup']); page.dispose();
});

test('terminal setup error is shown and never patches the gateway', async t => {
  const f = await fixture(t); const { root, page } = await f.mount();
  const action = root.button('Download & Activate').events.click(); await f.started;
  f.finish('insufficient disk space'); await action;
  assert.ok(root.find('Setup failed: insufficient disk space'));
  assert.deepEqual(f.calls, ['setup']); page.dispose();
});

test('a ready chat-only install does not imply batch activation or prompt another setup', async t => {
  const f = await fixture(t, { installed: true, ready: true });
  f.g.config.talk.transcription.provider = 'parakeet-local';
  const { root, page } = await f.mount();
  assert.ok(root.find('Active for chat dictation'));
  assert.ok(root.button('Also use for batch audio'));
  assert.deepEqual(f.calls, []);
  page.dispose();
});
