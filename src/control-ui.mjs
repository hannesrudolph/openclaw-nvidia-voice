import { defineControlUiPlugin } from 'openclaw/plugin-sdk/control-ui';
import { createFeatureClient } from 'openclaw/plugin-sdk/feature-contract';
import { contract } from './contract.mjs';
import {
  buildActivateParakeetPatch,
  buildProviderBackup,
  buildSwitchProviderPatch,
  buildUpdateActiveModelPatch,
  getRoutingState as resolveRoutingState,
} from './routing.mjs';
import { prepareAndActivate } from './first-run.mjs';
import './control-ui.css';

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function btn(label, onClick, variant = '') {
  const b = el('button', label, `pk-btn${variant ? ` pk-btn--${variant}` : ''}`);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx >= 2 ? 2 : 0)} ${units[idx]}`;
}

function bytesToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function createChevronIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'pk-chevron');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M6 3.5L10.5 8L6 12.5');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

function createDisclosureSummary(label, hint = '') {
  const summary = el('summary', undefined, 'pk-disclosure-summary');
  const textWrap = el('span', undefined, 'pk-disclosure-label');
  textWrap.append(el('span', label, 'pk-disclosure-title'));
  if (hint) {
    textWrap.append(el('span', hint, 'pk-disclosure-hint'));
  }
  summary.append(textWrap, createChevronIcon());
  return summary;
}

function impactTile(label, value, note) {
  const box = el('div', undefined, 'pk-impact-item');
  box.append(
    el('span', label, 'pk-impact-label'),
    el('span', value, 'pk-impact-value'),
    el('span', note, 'pk-impact-note'),
  );
  return box;
}

function mountParakeetPage(container, initialContext) {
  let context = initialContext;
  let disposed = false;
  let state = null;
  let gatewayConfig = null;
  let talkCatalog = null;
  let switchingProvider = false;
  let pollTimer = null;
  let bannerMsg = '';
  let bannerError = false;
  let activating = false;
  let configHash = null;
  let refreshEpoch = 0;

  // Draft form state so edits survive background status refreshes.
  let draftModel = '';
  let draftCustomModelMode = false;
  let draftCustomModelPath = '';
  let draftAutoStart = true;
  let draftCollapseWs = true;
  let draftRemoveFillers = false;
  let draftStripPeriod = false;
  let draftDict = [];
  let settingsDirty = false;
  let saving = false;

  // Secondary collapsible states.
  let testOpen = false;
  let maintenanceOpen = false;
  let logLines = null;

  // Secondary mic test state.
  let recorder = null;
  let recordingStream = null;
  let recordedChunks = [];
  let testBusy = false;
  let testStatus = '';
  let testResult = null;
  let testError = '';

  const feature = createFeatureClient(contract, context.host);
  const root = el('main', undefined, 'pk-page');
  container.append(root);

  async function invoke(op, input = {}) {
    const res = await feature.invoke(op, input);
    return JSON.parse(res.json);
  }

  function setBanner(msg, isError = false) {
    bannerMsg = msg;
    bannerError = isError;
    render();
  }

  function syncDraftFromState() {
    if (!state?.settings) return;
    const savedModel = state.settings.model || state.catalog?.[0]?.id || '';
    const inCatalog = (state.catalog || []).some((m) => m.id === savedModel);
    draftModel = savedModel;
    draftCustomModelMode = !inCatalog;
    draftCustomModelPath = inCatalog ? '' : savedModel;
    draftAutoStart = state.settings.autoStart !== false;
    draftCollapseWs = state.settings.cleanup?.collapseWhitespace !== false;
    draftRemoveFillers = state.settings.cleanup?.removeFillers !== false;
    draftStripPeriod = state.settings.cleanup?.stripTrailingPeriod !== false;
    draftDict = (state.settings.dictionary || []).map((d) => ({ ...d }));
    settingsDirty = false;
  }

  async function readGatewayConfig() {
    const [cfgRes, catalogRes] = await Promise.all([
      context.host.request('config.get', {}),
      context.host.request('talk.catalog', {}).catch(() => null),
    ]);
    if (!cfgRes?.config) throw new Error('Gateway did not provide its config. Refresh and retry.');
    return { config: cfgRes.config, baseHash: cfgRes.hash || cfgRes.baseHash, catalog: catalogRes?.transcription };
  }

  function displayGatewayConfig(snapshot) {
    gatewayConfig = snapshot?.config ?? null;
    configHash = snapshot?.baseHash ?? null;
    talkCatalog = snapshot?.catalog ?? null;
  }

  async function refreshGatewayConfig() {
    displayGatewayConfig(await readGatewayConfig().catch(() => null));
  }

  const PROVIDER_LABELS = {
    'parakeet-local': 'NVIDIA Voice (Unofficial Beta)',
    elevenlabs: 'ElevenLabs',
    openai: 'OpenAI',
    deepgram: 'Deepgram',
    mistral: 'Mistral',
    xai: 'xAI',
  };

  function getAvailableProviders(routing) {
    const byId = new Map();
    const add = (id, label) => {
      if (!id || typeof id !== 'string') return;
      const key = id.trim();
      if (!key) return;
      if (!byId.has(key)) {
        byId.set(key, { id: key, label: label || PROVIDER_LABELS[key] || key });
      }
    };

    if (state?.installed) {
      add('parakeet-local', 'NVIDIA Voice (Unofficial Beta)');
    }
    for (const p of talkCatalog?.providers || []) {
      if (p?.configured) add(p.id, PROVIDER_LABELS[p.id] || p.label || p.id);
    }
    const configuredStreaming =
      gatewayConfig?.plugins?.entries?.['voice-call']?.config?.streaming?.providers || {};
    for (const id of Object.keys(configuredStreaming)) {
      add(id, PROVIDER_LABELS[id] || id);
    }
    if (routing.activeProvider) {
      add(routing.activeProvider, PROVIDER_LABELS[routing.activeProvider] || routing.activeProvider);
    }
    const backupPrev =
      state?.settings?.providerBackup?.talkProvider ||
      state?.settings?.providerBackup?.streamingProvider;
    if (backupPrev) {
      add(backupPrev, PROVIDER_LABELS[backupPrev] || backupPrev);
    }
    return Array.from(byId.values());
  }

  function getRoutingState() {
    return resolveRoutingState(gatewayConfig, talkCatalog);
  }

  function isDeferredSaveError(err) {
    const msg = err instanceof Error ? err.message : String(err);
    return /saved but deferred/i.test(msg);
  }

  async function patchGatewayConfig({ patch, replacePaths }, baseHash) {
    if (!baseHash) throw new Error('Gateway did not provide a config revision. Refresh and retry.');
    try {
      await context.host.request('config.patch', {
        raw: JSON.stringify(patch),
        ...(replacePaths.length ? { replacePaths } : {}),
        baseHash,
      });
      return { deferred: false };
    } catch (err) {
      if (isDeferredSaveError(err)) {
        return { deferred: true };
      }
      throw err;
    }
  }

  async function switchTranscriptionProvider(targetProvider) {
    if (!targetProvider || switchingProvider || activating) return;
    if (targetProvider === 'parakeet-local') return runDownloadOrActivate();
    switchingProvider = true;
    render();
    try {
      const targetLabel = PROVIDER_LABELS[targetProvider] || targetProvider;
      const { config, baseHash } = await readGatewayConfig();
      const { providerBackup } = state.settings;
      const plan = buildSwitchProviderPatch(targetProvider, config, providerBackup);
      const { deferred } = await patchGatewayConfig(plan, baseHash);
      if (providerBackup) await settleProviderBackup(null);
      await refreshAll();
      if (deferred) {
        setTimeout(() => {
          if (!disposed) refreshAll();
        }, 3000);
        setBanner(
          `Saved dictation provider as ${targetLabel}. Applying as soon as active chat turns finish.`,
          false,
        );
      } else {
        setBanner(`Dictation provider switched to ${targetLabel}.`, false);
      }
    } catch (err) {
      setBanner(
        `Could not switch provider: ${err instanceof Error ? err.message : String(err)}`,
        true,
      );
    } finally {
      switchingProvider = false;
      render();
    }
  }

  async function settleProviderBackup(backup) {
    try {
      state = await invoke('record_provider_backup', { backupJson: backup === null ? null : JSON.stringify(backup) });
    } catch (err) {
      throw new Error('Gateway config was saved, but the routing backup could not be updated.', { cause: err });
    }
  }

  async function wireOpenClawToParakeet({ baseHash: consentHash, model, current }) {
    const { config, baseHash, catalog } = await readGatewayConfig();
    if (!current()) return;
    if (baseHash !== consentHash) throw new Error('Gateway config changed. Review the current routing and click Use for dictation to confirm.');
    const { providerBackup } = state.settings;
    if (config?.tools?.media?.models?.some((entry) => entry.provider === 'parakeet-local')) {
      const plan = buildUpdateActiveModelPatch(config, providerBackup, model, { activate: true });
      if (!plan) return { deferred: false };
      const res = await patchGatewayConfig(plan, baseHash);
      return res;
    }
    const backup = buildProviderBackup(config, catalog);
    const res = await patchGatewayConfig(buildActivateParakeetPatch(config, model), baseHash);
    await settleProviderBackup(backup);
    return res;
  }

  async function runDownloadOrActivate() {
    if (activating || disposed || switchingProvider || state.setup.running) return;
    activating = true;
    refreshEpoch++;
    const initial = state;
    const baseHash = configHash;
    setBanner(initial.installed ? (initial.worker.ready ? 'Activating local dictation…' : 'Starting the installed worker…') : 'Preparing the selected model and local runtime…');
    try {
      const result = await prepareAndActivate({ initial, baseHash,
        current: () => !disposed && context.host.connection?.canWrite !== false,
        invoke, show(next) { state = next; render(); },
        wait: () => new Promise(resolve => setTimeout(resolve, 1500)),
        activate: wireOpenClawToParakeet,
      });
      if (!disposed) setBanner(result?.deferred ? 'Dictation routing saved. It will apply after active chat turns finish.' : result ? 'Local dictation is active.' : 'Activation stopped. Review the gateway before trying again.');
    } catch (err) {
      if (!disposed) setBanner(err instanceof Error ? err.message : String(err), true);
    } finally {
      activating = false;
      if (!disposed) await refreshAll();
    }
  }

  async function saveSettings() {
    const resolvedModel = draftCustomModelMode ? draftCustomModelPath.trim() : draftModel;
    if (!resolvedModel) {
      setBanner('Enter a local model path or select a built-in model.', true);
      return;
    }
    saving = true;
    render();
    try {
      const cleanedDict = draftDict
        .map((d) => ({
          from: (d.from || '').trim(),
          to: (d.to || '').trim(),
          caseSensitive: Boolean(d.caseSensitive),
          wholeWord: d.wholeWord !== false,
        }))
        .filter((d) => d.from && d.to);
      state = await invoke('save_settings', {
        model: resolvedModel,
        autoStart: draftAutoStart,
        cleanup: {
          collapseWhitespace: draftCollapseWs,
          removeFillers: draftRemoveFillers,
          stripTrailingPeriod: draftStripPeriod,
        },
        dictionary: cleanedDict,
      });
      syncDraftFromState();
      if (state.installed && state.worker.ready) {
        try {
          const { config, baseHash } = await readGatewayConfig();
          const plan = buildUpdateActiveModelPatch(config, state.settings.providerBackup, resolvedModel);
          if (plan) {
            await patchGatewayConfig(plan, baseHash);
            await refreshGatewayConfig();
          }
        } catch (err) {
          setBanner(`Settings saved, but routing was not changed: ${err instanceof Error ? err.message : String(err)}`, true);
          return;
        }
      }
      setBanner(state.installed ? 'Settings saved.' : 'Model selected. Click Download & Activate to set it up.', false);
    } catch (err) {
      setBanner(`Save failed: ${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      saving = false;
      render();
    }
  }

  function stopMicStream() {
    if (recordingStream) {
      for (const track of recordingStream.getTracks()) track.stop();
      recordingStream = null;
    }
  }

  async function startMicTest() {
    testError = '';
    testResult = null;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      testError = 'Microphone recording is not available in this browser.';
      render();
      return;
    }
    try {
      recordingStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recordedChunks = [];
      const mimeCandidates = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4;codecs=mp4a.40.2',
        'audio/mp4',
        'audio/ogg;codecs=opus',
      ];
      const preferredMime =
        typeof MediaRecorder.isTypeSupported === 'function'
          ? mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || ''
          : '';
      recorder = preferredMime
        ? new MediaRecorder(recordingStream, { mimeType: preferredMime })
        : new MediaRecorder(recordingStream);
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data);
      };
      recorder.onstop = async () => {
        const resolvedMime =
          recorder?.mimeType || recordedChunks[0]?.type || preferredMime || 'audio/mp4';
        stopMicStream();
        const blob = new Blob(recordedChunks, { type: resolvedMime });
        recorder = null;
        if (blob.size < 256) {
          testStatus = '';
          testError = 'Recording was too short. Hold and speak for a second or two.';
          render();
          return;
        }
        testBusy = true;
        testStatus = 'Transcribing locally…';
        render();
        try {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const chunkBytes = 30 * 1024; // ~40 KiB base64, safely under 64 KiB cap
          const total = Math.max(1, Math.ceil(bytes.length / chunkBytes));
          const uploadId = `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          for (let i = 0; i < total; i += 1) {
            const slice = bytes.subarray(i * chunkBytes, (i + 1) * chunkBytes);
            await invoke('test_upload_chunk', {
              uploadId,
              index: i,
              total,
              chunkBase64: bytesToBase64(slice),
              mime: blob.type || resolvedMime,
            });
          }
          const res = await invoke('test_transcribe', { uploadId });
          testResult = res;
          testStatus = '';
        } catch (err) {
          testStatus = '';
          testError = err instanceof Error ? err.message : String(err);
        } finally {
          testBusy = false;
          render();
        }
      };
      recorder.start();
      testStatus = 'Recording… click Stop when finished.';
      render();
    } catch (err) {
      stopMicStream();
      recorder = null;
      testError = err instanceof Error ? err.message : String(err);
      render();
    }
  }

  function stopMicTest() {
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
    }
  }

  async function refreshAll() {
    if (disposed || activating) return;
    const epoch = ++refreshEpoch;
    try {
      const [nextState, snapshot] = await Promise.all([invoke('status', {}), readGatewayConfig().catch(() => null)]);
      if (disposed || epoch !== refreshEpoch) return;
      displayGatewayConfig(snapshot);
      state = nextState;
      if (!settingsDirty) {
        syncDraftFromState();
      }
      schedulePoll();
      render();
    } catch (err) {
      if (!disposed && epoch === refreshEpoch) {
        schedulePoll();
        setBanner(err instanceof Error ? err.message : String(err), true);
      }
    }
  }

  function schedulePoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (disposed) return;
    if (state?.setup?.running || state?.worker?.loading) {
      pollTimer = setTimeout(() => {
        refreshAll();
      }, 1500);
    }
  }

  function renderStatusCard(routing, canWrite, selectedCatalog) {
    const host = state.host;
    const isActive = state.installed && state.worker.ready && routing.isFullyActive;
    const providers = getAvailableProviders(routing);

    if (state.installed && !state.setup.running) {
      const card = el('section', undefined, `pk-card${isActive ? ' pk-card--active' : ''}`);
      const top = el('div', undefined, 'pk-status-row');
      const left = el('div', undefined, 'pk-status-main');
      const heading = el('div', undefined, 'pk-status-heading');
      const dotCls = isActive || state.worker.ready ? 'pk-dot pk-dot--ok' : 'pk-dot pk-dot--idle';
      const chatOnly = !isActive && state.worker.ready && routing.isStreamingLocal;
      const titleText = isActive
        ? 'Active for dictation'
        : state.worker.ready
          ? chatOnly ? 'Active for chat dictation' : 'Ready (using another provider)'
          : state.worker.loading ? 'Installed (worker loading)' : 'Installed (worker stopped)';
      heading.append(el('span', '', dotCls), el('h2', titleText));
      const runLabel = state.worker.ready
        ? state.worker.shared
          ? 'Running locally (shared)'
          : 'Running locally'
        : state.worker.loading ? 'Loading locally' : 'Stopped';
      const modelLabel = selectedCatalog?.label || state.settings.model;
      const diskLabel = state.cacheBytes > 0 ? ` · ${formatBytes(state.cacheBytes)} on disk` : '';
      const meta = el('p', `${modelLabel} · ${runLabel}${diskLabel}`, 'pk-muted');
      left.append(heading, meta);
      top.append(left);

      if (providers.length > 1) {
        const switcher = el('div', undefined, 'pk-provider-switcher');
        switcher.append(el('label', 'Dictation provider', 'pk-provider-label'));
        const select = el('select', undefined, 'pk-select pk-provider-select');
        const current = routing.activeProvider || (isActive ? 'parakeet-local' : providers[0].id);
        for (const p of providers) {
          const opt = el('option', p.label);
          opt.value = p.id;
          if (p.id === current) opt.selected = true;
          select.append(opt);
        }
        select.disabled = !canWrite || switchingProvider || activating;
        select.addEventListener('change', () => {
          switchTranscriptionProvider(select.value);
        });
        switcher.append(select);
        top.append(switcher);
      }
      if (!isActive) {
        const activateBtn = btn(activating ? 'Activating…' : chatOnly ? 'Also use for batch audio' : 'Use for dictation', runDownloadOrActivate, 'primary');
        activateBtn.disabled = !canWrite || activating || switchingProvider;
        top.append(activateBtn);
      }

      card.append(top);
      if (chatOnly) card.append(el('p', 'Chat dictation is ready. Batch audio keeps its current routing unless you change it.', 'pk-muted'));
      else if (!isActive) card.append(el('p', 'Use for dictation sets this gateway’s chat microphone and batch audio routing to the installed model. No setup download is needed.', 'pk-muted'));
      if (state.worker.error) card.append(el('div', state.worker.error, 'pk-banner pk-banner--err'));
      return card;
    }

    // First-run setup card with upfront resource disclosure.
    const setupCard = el('section', undefined, 'pk-card');
    setupCard.append(
      el('h2', 'Set up local dictation on this device'),
      el(
        'p',
        `Sets up ${selectedCatalog?.label || state.settings.model}${selectedCatalog ? ` (${selectedCatalog.license || 'CC-BY-4.0'})` : ''} for private dictation using ${host.accelerator || 'local hardware'}.`,
        'pk-muted',
      ),
    );

    const grid = el('div', undefined, 'pk-impact-grid');
    const sizeGb = selectedCatalog?.approxSizeGb;
    const optionalRuntime = selectedCatalog?.runtime === 'mlx-audio';
    const runtimeMb = host.approxRuntimeMb ?? 450;
    const ramGb = host.approxRamGb ?? 1.5;
    grid.append(
      impactTile(
        'Disk',
        sizeGb ? `~${sizeGb} GB weights` : 'Local model',
        optionalRuntime ? 'Plus a separate mlx-audio runtime (~535 MiB installed; varies)' : state.host.freeDiskGb !== null
          ? `${state.host.freeDiskGb} GB free (+ ~${runtimeMb} MB runtime)`
          : `+ ~${runtimeMb} MB isolated runtime`,
      ),
      impactTile('Memory', optionalRuntime ? 'Varies by clip length' : `~${ramGb} GB active`, `${host.totalMemGb} GB total RAM`),
      impactTile('Compute', host.accelerator || 'Local compute', host.cpuModel || 'On-device'),
      impactTile('Privacy', '100% local', 'Audio never leaves this device'),
    );
    setupCard.append(grid, el('p', `Download & Activate changes this gateway’s chat microphone and batch audio routing to the selected local model${routing.activeProvider ? ` (current dictation provider: ${routing.activeProvider})` : ''}. Keep this page open to activate. If you leave during setup, return and choose Use for dictation once the model is ready.`, 'pk-muted'));

    const blockers = [];
    if (!host.supported) blockers.push(`Unsupported OS/architecture (${host.platform}/${host.arch})`);
    if (!host.enoughRam) blockers.push(`Needs at least ${host.minRamGb ?? 4} GB RAM (found ${host.totalMemGb} GB)`);
    if (!host.enoughDisk) blockers.push(`Needs at least ${host.minDiskGb ?? 2} GB free disk (${host.freeDiskGb ?? '?'} GB free)`);

    if (blockers.length > 0) {
      const list = el('div', undefined, 'pk-checks');
      for (const msg of blockers) {
        list.append(el('span', msg, 'pk-badge pk-badge--err'));
      }
      setupCard.append(list);
    }

    if (state.setup.running) {
      const phases = [
        ['venv', 'Create isolated Python environment'],
        ['packages', `Install ${host.accelerator || 'local'} runtime`],
        ['download', `Download ${selectedCatalog?.label || state.settings.model}`],
        ['starting', 'Start local worker'],
      ];
      const phaseOrder = ['venv', 'packages', 'download', 'starting', 'ready'];
      const curIdx = phaseOrder.indexOf(state.setup.phase);
      const list = el('ul', undefined, 'pk-steps');
      for (const [key, label] of phases) {
        const idx = phaseOrder.indexOf(key);
        const cls =
          idx < curIdx
            ? 'pk-step pk-step--done'
            : idx === curIdx
              ? 'pk-step pk-step--active'
              : 'pk-step';
        list.append(el('li', `${idx < curIdx ? '✓ ' : ''}${label}`, cls));
      }
      setupCard.append(list, el('p', state.setup.message, 'pk-muted'));
    }

    if (state.setup.error) {
      setupCard.append(el('div', state.setup.error, 'pk-banner pk-banner--err'));
    }

    const actions = el('div', undefined, 'pk-actions');
    const primaryBtn = btn(
      state.setup.running || activating ? 'Setting up…' : 'Download & Activate',
      runDownloadOrActivate,
      'primary',
    );
    primaryBtn.disabled = !canWrite || settingsDirty || saving || activating || state.setup.running || !host.readyToInstall;
    actions.append(primaryBtn);
    setupCard.append(actions);
    return setupCard;
  }

  function renderSettingsCard(canWrite) {
    const card = el('section', undefined, 'pk-card');
    card.append(el('h2', 'Dictation Settings'));

    const modelRow = el('div', undefined, 'pk-form-row');
    modelRow.append(el('label', 'Model'));
    const modelSelect = el('select', undefined, 'pk-select');
    for (const item of state.catalog) {
      const opt = el('option', `${item.label} (~${item.approxSizeGb} GB)`);
      opt.value = item.id;
      if (!draftCustomModelMode && item.id === draftModel) opt.selected = true;
      modelSelect.append(opt);
    }
    const customOpt = el('option', 'Custom local path…');
    customOpt.value = '__custom__';
    if (draftCustomModelMode) customOpt.selected = true;
    modelSelect.append(customOpt);
    modelSelect.addEventListener('change', () => {
      if (modelSelect.value === '__custom__') {
        draftCustomModelMode = true;
      } else {
        draftCustomModelMode = false;
        draftModel = modelSelect.value;
      }
      settingsDirty = true;
      render();
    });
    modelRow.append(modelSelect);
    card.append(modelRow);

    if (draftCustomModelMode) {
      const pathRow = el('div', undefined, 'pk-form-row');
      pathRow.append(el('label', 'Local model path'));
      const pathInput = el('input', undefined, 'pk-input');
      pathInput.value = draftCustomModelPath;
      pathInput.placeholder = '~/models/parakeet-tdt-0.6b-v3';
      pathInput.addEventListener('input', () => {
        draftCustomModelPath = pathInput.value;
        draftModel = pathInput.value.trim();
        settingsDirty = true;
        saveBtn.disabled = false;
      });
      pathRow.append(pathInput);
      card.append(pathRow);
    }

    const checks = el('div', undefined, 'pk-checkbox-list');
    const mkCheck = (labelText, checked, onChange) => {
      const lbl = el('label', undefined, 'pk-checkbox');
      const input = el('input');
      input.type = 'checkbox';
      input.checked = Boolean(checked);
      input.addEventListener('change', () => {
        onChange(input.checked);
        settingsDirty = true;
        saveBtn.disabled = false;
      });
      lbl.append(input, el('span', labelText));
      checks.append(lbl);
    };
    mkCheck('Start automatically when OpenClaw starts', draftAutoStart, (v) => {
      draftAutoStart = v;
    });
    mkCheck('Collapse extra whitespace', draftCollapseWs, (v) => {
      draftCollapseWs = v;
    });
    mkCheck('Remove spoken filler words (um, uh, erm, hmm)', draftRemoveFillers, (v) => {
      draftRemoveFillers = v;
    });
    mkCheck('Strip trailing period on short prompts', draftStripPeriod, (v) => {
      draftStripPeriod = v;
    });
    card.append(checks);

    // Custom Dictionary
    const dictHeader = el('div', undefined, 'pk-subhead');
    const dictTitle = el('div');
    dictTitle.append(
      el('h3', 'Word replacements'),
      el('p', 'Fix names or product terms automatically after transcription.', 'pk-muted'),
    );
    dictHeader.append(
      dictTitle,
      btn('Add word', () => {
        draftDict.push({ from: '', to: '', caseSensitive: false, wholeWord: true });
        settingsDirty = true;
        render();
      }),
    );
    card.append(dictHeader);

    if (draftDict.length > 0) {
      const dictTable = el('table', undefined, 'pk-dict-table');
      const thead = el('thead');
      const headRow = el('tr');
      headRow.append(el('th', 'Heard as'), el('th', 'Replace with'), el('th', 'Whole word'), el('th', ''));
      thead.append(headRow);
      dictTable.append(thead);

      const tbody = el('tbody');
      draftDict.forEach((entry, index) => {
        const tr = el('tr');
        const fromIn = el('input', undefined, 'pk-input');
        fromIn.placeholder = 'e.g. open claw';
        fromIn.value = entry.from;
        fromIn.addEventListener('input', () => {
          draftDict[index].from = fromIn.value;
          settingsDirty = true;
          saveBtn.disabled = false;
        });
        const toIn = el('input', undefined, 'pk-input');
        toIn.placeholder = 'e.g. OpenClaw';
        toIn.value = entry.to;
        toIn.addEventListener('input', () => {
          draftDict[index].to = toIn.value;
          settingsDirty = true;
          saveBtn.disabled = false;
        });
        const wholeChk = el('input');
        wholeChk.type = 'checkbox';
        wholeChk.checked = entry.wholeWord !== false;
        wholeChk.addEventListener('change', () => {
          draftDict[index].wholeWord = wholeChk.checked;
          settingsDirty = true;
          saveBtn.disabled = false;
        });
        const delBtn = btn('Remove', () => {
          draftDict.splice(index, 1);
          settingsDirty = true;
          render();
        });
        const td1 = el('td');
        td1.append(fromIn);
        const td2 = el('td');
        td2.append(toIn);
        const td3 = el('td');
        td3.append(wholeChk);
        const td4 = el('td');
        td4.append(delBtn);
        tr.append(td1, td2, td3, td4);
        tbody.append(tr);
      });
      dictTable.append(tbody);
      card.append(dictTable);
    }

    const actions = el('div', undefined, 'pk-actions');
    const saveBtn = btn(saving ? 'Saving…' : 'Save changes', saveSettings, 'primary');
    saveBtn.disabled = !canWrite || saving || !settingsDirty;
    actions.append(saveBtn);
    card.append(actions);
    return card;
  }

  function renderTestDetails() {
    const details = el('details', undefined, 'pk-disclosure');
    details.open = testOpen;
    details.addEventListener('toggle', () => {
      testOpen = details.open;
    });
    details.append(createDisclosureSummary('Test microphone', 'Record a short clip locally'));

    const body = el('div', undefined, 'pk-disclosure-body');
    body.append(
      el('p', 'Record a short clip to verify local transcription and your word replacements.', 'pk-muted'),
    );

    const actions = el('div', undefined, 'pk-actions');
    if (recorder && recorder.state === 'recording') {
      actions.append(btn('Stop & transcribe', stopMicTest, 'primary'));
    } else {
      const recBtn = btn(testBusy ? 'Transcribing…' : 'Record test clip', startMicTest);
      recBtn.disabled = testBusy || !state.worker.ready;
      actions.append(recBtn);
    }
    body.append(actions);

    if (testStatus) {
      body.append(el('p', testStatus, 'pk-muted pk-test-status'));
    }
    if (testError) {
      body.append(el('div', testError, 'pk-banner pk-banner--err pk-test-status'));
    }
    if (testResult) {
      const box = el('div', undefined, 'pk-test-result');
      box.append(
        el('div', testResult.text || '(No speech detected)', 'pk-test-text'),
        el('div', `${testResult.latencyMs} ms locally`, 'pk-muted'),
      );
      body.append(box);
    }

    details.append(body);
    return details;
  }

  function renderMaintenanceDetails() {
    const details = el('details', undefined, 'pk-disclosure');
    details.open = maintenanceOpen;
    details.addEventListener('toggle', () => {
      maintenanceOpen = details.open;
    });
    details.append(createDisclosureSummary('Advanced & maintenance', 'Worker controls, model storage, and logs'));

    const body = el('div', undefined, 'pk-disclosure-body');
    const actions = el('div', undefined, 'pk-actions');
    if (state.installed) {
      if (state.worker.running) {
        actions.append(
          btn('Restart worker', async () => {
            try {
              state = await invoke('worker_control', { action: 'restart' });
              setBanner('Worker restarted.', false);
            } catch (err) {
              setBanner(err instanceof Error ? err.message : String(err), true);
            }
          }),
          btn('Stop worker', async () => {
            try {
              state = await invoke('worker_control', { action: 'stop' });
              setBanner('Worker stopped.', false);
            } catch (err) {
              setBanner(err instanceof Error ? err.message : String(err), true);
            }
          }),
        );
      } else {
        actions.append(
          btn('Start worker', async () => {
            try {
              state = await invoke('worker_control', { action: 'start' });
              setBanner('Worker started.', false);
            } catch (err) {
              setBanner(err instanceof Error ? err.message : String(err), true);
            }
          }),
        );
      }
    }

    if (state.cacheBytes > 0) {
      actions.append(
        btn(
          `Remove model (${formatBytes(state.cacheBytes)})`,
          async () => {
            if (!globalThis.confirm(`Delete downloaded local model (${formatBytes(state.cacheBytes)})?`)) {
              return;
            }
            try {
              const res = await invoke('delete_cache', {});
              state = res.status;
              setBanner(`Removed model (${formatBytes(res.freedBytes)} freed).`, false);
            } catch (err) {
              setBanner(err instanceof Error ? err.message : String(err), true);
            }
          },
          'danger',
        ),
      );
    }

    actions.append(
      btn(logLines === null ? 'View logs' : 'Refresh logs', async () => {
        try {
          const res = await invoke('logs', { lines: 120 });
          logLines = res.lines || [];
          maintenanceOpen = true;
          render();
        } catch (err) {
          logLines = [err instanceof Error ? err.message : String(err)];
          maintenanceOpen = true;
          render();
        }
      }),
    );

    body.append(actions);

    if (logLines !== null) {
      body.append(
        el('pre', logLines.length ? logLines.join('\n') : '(No logs yet)', 'pk-logs'),
      );
    }

    details.append(body);
    return details;
  }

  function render() {
    root.replaceChildren();

    const header = el('header', undefined, 'pk-header');
    header.append(
      el('h1', 'NVIDIA Voice (Unofficial Beta)'),
      el(
        'p',
        state?.host?.accelerator
          ? `Independent community plugin. Not affiliated with or endorsed by NVIDIA. · ${state.host.accelerator}`
          : 'Independent community plugin. Not affiliated with or endorsed by NVIDIA.',
        'pk-subtitle',
      ),
    );
    root.append(header);

    if (bannerMsg) {
      root.append(el('div', bannerMsg, `pk-banner${bannerError ? ' pk-banner--err' : ''}`));
    }

    if (!state) {
      root.append(el('div', 'Loading…', 'pk-card pk-muted'));
      return;
    }

    const routing = getRoutingState();
    const canWrite = context.host.connection?.canWrite !== false;
    const selectedCatalog =
      state.catalog.find((m) => m.id === state.settings.model);

    if (!configHash) root.append(el('div', 'Could not read this gateway’s config revision. Refresh before changing dictation routing.', 'pk-banner pk-banner--err'));
    root.append(renderStatusCard(routing, canWrite && Boolean(configHash), selectedCatalog));

    if (!activating && !state.setup.running && canWrite) root.append(renderSettingsCard(canWrite));

    const secondary = el('div', undefined, 'pk-secondary');
    if (state.installed) {
      secondary.append(renderTestDetails());
    }
    if (!activating) secondary.append(renderMaintenanceDetails());
    root.append(secondary);
  }

  const unwatch = feature.on('changed', () => {
    refreshAll();
  });

  refreshAll();

  return {
    update(next) {
      context = next;
    },
    dispose() {
      disposed = true;
      stopMicStream();
      if (pollTimer) clearTimeout(pollTimer);
      unwatch();
      root.remove();
    },
    focus() {
      root.focus?.();
    },
  };
}

export default defineControlUiPlugin({
  id: 'openclaw-parakeet',
  activate(host) {
    const unregisterPage = host.ui.registerPage({
      id: 'parakeet',
      label: 'NVIDIA Voice (Unofficial Beta)',
      mount: mountParakeetPage,
    });
    const unregisterNav = host.ui.registerNavigation({
      id: 'parakeet',
      label: 'NVIDIA Voice (Unofficial Beta)',
      page: { id: 'parakeet' },
      icon: 'mic',
      order: 45,
    });
    return () => {
      unregisterNav();
      unregisterPage();
    };
  },
});
