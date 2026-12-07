// The click belongs to this mounted page, gateway revision and selected model.
// Only preparation may continue after navigation; routing needs fresh consent.
export async function prepareAndActivate({ initial, baseHash, current, invoke, show, wait, activate }) {
  if (!baseHash) throw new Error('Gateway config is unavailable. Refresh before activating.');
  const model = initial.settings.model;
  let state = initial;
  function checkState() {
    if (state.settings.model !== model) throw new Error('The selected model changed. Review it before activating.');
    show(state);
  }
  if (!current()) return;
  if (!state.installed) {
    state = await invoke('setup', { model });
    while (current()) {
      checkState();
      if (!state.setup.running) break;
      await wait();
      if (!current()) return;
      state = await invoke('status', {});
    }
    if (!current()) return;
    if (state.setup.error) throw new Error(`Setup failed: ${state.setup.error}`);
  } else if (!state.worker.ready) {
    state = await invoke('worker_control', { action: 'start' });
  }
  if (!current()) return;
  checkState();
  if (!state.installed || !state.worker.ready) throw new Error(state.worker.error || 'Setup finished without a ready worker. Check the worker logs.');
  return activate({ baseHash, model, current });
}
