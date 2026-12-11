import { resolveModelPath } from './settings.mjs';

// Only call for an explicit, fresh installation. Provider selection is host-owned.
export async function prepareDictationInstall(manager, stillApproved = () => true) {
  const { settings: { model, autoStart }, installed, host, setup } = await manager.getStatus();
  if (!stillApproved()) return;
  if (!autoStart) throw new Error('Automatic worker start is disabled. Start NVIDIA Voice manually.');
  if (installed && !setup.running) {
    await manager.startWorker({ waitForReady: true });
  } else {
    if (!host.supported) throw new Error(`Unsupported platform: ${host.platform}/${host.arch}.`);
    if (!host.enoughDisk) throw new Error(`NVIDIA Voice requires ${host.minDiskGb} GiB free disk space.`);
    if (!host.enoughRam) throw new Error(`NVIDIA Voice requires ${host.minRamGb} GiB RAM.`);
    await manager.runSetup({ model });
  }
  const status = await manager.getStatus();
  if (!status.installed || !status.worker.ready || status.settings.model !== model ||
      status.worker.model !== resolveModelPath(model)) {
    throw new Error(status.worker.error || `NVIDIA Voice is not ready for ${model}. Check the setup log.`);
  }
  return model;
}

const pluginId = 'openclaw-parakeet';
const provider = 'parakeet-local';
const pending = new Set();

function matchesRequest(request, version) {
  return request && typeof request === 'object' && !Array.isArray(request) &&
    Object.keys(request).length === 3 && request.provider === provider &&
    typeof request.id === 'string' && request.id.trim() &&
    typeof version === 'string' && version.trim() && request.version === version;
}

function selected(config) {
  const plugins = config?.plugins;
  const entry = plugins?.entries?.[pluginId];
  return entry?.enabled === true && plugins.enabled !== false &&
    !plugins.deny?.includes(pluginId) && (!plugins.allow?.length || plugins.allow.includes(pluginId)) &&
    entry.config?.autoStart !== false && config.talk?.transcription?.provider === provider;
}

export async function consumeDictationInstall(api, manager, isCurrent) {
  const request = api.pluginConfig?.dictationInstallRequest;
  // api.version is the loaded plugin version, not the gateway SDK version.
  if (!matchesRequest(request, api.version) || !api.runtime?.config?.mutateConfigFile) return;
  const { id } = request;
  // Overlapping service registrations can observe the same request. A second
  // idempotent write is not independent approval to launch a second worker.
  if (pending.has(id)) return;
  pending.add(id);
  try {
    await claimAndPrepare(api, manager, isCurrent, id);
  } finally {
    pending.delete(id);
  }
}

async function claimAndPrepare(api, manager, isCurrent, id) {
  const superseded = new Error('Dictation install request no longer current');
  let receipt;
  try {
    // The host locks the source snapshot through commit. Throw on a lost race:
    // a no-op mutation would still write, potentially triggering another reload.
    receipt = await api.runtime.config.mutateConfigFile({
      afterWrite: { mode: 'none', reason: 'Consume NVIDIA Voice setup request without restarting the worker service' },
      mutate(draft) {
        const config = draft.plugins?.entries?.[pluginId]?.config;
        const live = config?.dictationInstallRequest;
        if (!isCurrent() || !matchesRequest(live, api.version) || live.id !== id) throw superseded;
        // Discard revoked approvals too: selecting the provider later is not consent.
        delete config.dictationInstallRequest;
        return selected(draft) && selected(api.config) && manager.getSettings().autoStart;
      },
    });
  } catch (error) {
    if (error === superseded) return;
    throw error;
  }
  if (receipt.result !== true || !isCurrent() || !selected(receipt.nextConfig)) return;
  await prepareDictationInstall(manager, () => isCurrent() && selected(api.runtime.config.current()));
}
