import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDictation } from '../scripts/check-dictation.mjs';
const loaded = { gatewayRuntime: { state: 'active' } };
const run = (...answers) => checkDictation(() => answers.shift());
test('reports a rejected host peer before checking the selected provider', () => {
  assert.throws(() => run({gatewayRuntime: {state: 'unloaded', error: 'missing-openclaw-peer-link'}}), /missing-openclaw-peer-link/);
});
test('requires ready local dictation, not just a loaded plugin or ready cloud provider', () => {
  for (const [activeProvider, ready] of [['parakeet-local', false], ['elevenlabs', true]]) {
    assert.throws(() => run(loaded, {transcription: {activeProvider, ready}}), /not ready/);
  }
  run(loaded, {transcription: {activeProvider: 'parakeet-local', ready: true}});
});
