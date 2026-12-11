import { resolveModelPath } from './settings.mjs';

// Only call for an explicit, fresh installation. Provider selection is host-owned.
export async function prepareDictationInstall(manager) {
  const { settings: { model, autoStart }, installed, host, setup } = await manager.getStatus();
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
