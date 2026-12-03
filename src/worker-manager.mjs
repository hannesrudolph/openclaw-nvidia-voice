import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isNemotronModel,
  NEMOTRON_PACKAGE,
  NEMOTRON_STREAM_PROTOCOL,
  getModelCatalog,
  isAppleSilicon,
  isLocalModelPath,
  loadSettings,
  resolveModelPath,
  saveSettings,
} from './settings.mjs';

function loopbackRequest({ port, method = 'GET', reqPath, headers = {}, body = null, timeoutMs = 10_000, signal }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = {};
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch {
            json = { raw };
          }
          resolve({
            status: res.statusCode || 0,
            ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
            json,
          });
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`Loopback request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      req.destroy(new Error('Request aborted'));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    });
    if (body) req.write(body);
    req.end();
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.resolve(__dirname, '../worker/parakeet_worker.py');

export function resolveUvRelease(platform = process.platform, arch = process.arch) {
  const base = 'https://github.com/astral-sh/uv/releases/latest/download';
  if (platform === 'darwin' && arch === 'arm64') {
    return {
      url: `${base}/uv-aarch64-apple-darwin.tar.gz`,
      archiveKind: 'tar.gz',
      extractedRel: path.join('uv-aarch64-apple-darwin', 'uv'),
      binName: 'uv',
    };
  }
  if (platform === 'darwin' && arch === 'x64') {
    return {
      url: `${base}/uv-x86_64-apple-darwin.tar.gz`,
      archiveKind: 'tar.gz',
      extractedRel: path.join('uv-x86_64-apple-darwin', 'uv'),
      binName: 'uv',
    };
  }
  if (platform === 'linux' && arch === 'x64') {
    return {
      url: `${base}/uv-x86_64-unknown-linux-gnu.tar.gz`,
      archiveKind: 'tar.gz',
      extractedRel: path.join('uv-x86_64-unknown-linux-gnu', 'uv'),
      binName: 'uv',
    };
  }
  if (platform === 'linux' && arch === 'arm64') {
    return {
      url: `${base}/uv-aarch64-unknown-linux-gnu.tar.gz`,
      archiveKind: 'tar.gz',
      extractedRel: path.join('uv-aarch64-unknown-linux-gnu', 'uv'),
      binName: 'uv',
    };
  }
  if (platform === 'win32' && arch === 'x64') {
    return {
      url: `${base}/uv-x86_64-pc-windows-msvc.zip`,
      archiveKind: 'zip',
      extractedRel: 'uv.exe',
      binName: 'uv.exe',
    };
  }
  if (platform === 'win32' && arch === 'arm64') {
    return {
      url: `${base}/uv-aarch64-pc-windows-msvc.zip`,
      archiveKind: 'zip',
      extractedRel: 'uv.exe',
      binName: 'uv.exe',
    };
  }
  return null;
}

export function detectNvidiaGpu(platform = process.platform) {
  if (platform === 'darwin') return null;
  const cmd = platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi';
  try {
    const out = execFileSync(cmd, ['--query-gpu=name', '--format=csv,noheader'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    const firstLine = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return firstLine || 'NVIDIA GPU';
  } catch {
    return null;
  }
}

export function selectBackend({ platform = process.platform, arch = process.arch, nvidiaGpu = null } = {}) {
  if (isAppleSilicon(platform, arch)) {
    return {
      backend: 'mlx',
      accelerator: 'Apple Silicon GPU (MLX)',
      minRamGb: 8,
      minDiskGb: 5,
      approxRamGb: 1.5,
      approxRuntimeMb: 450,
    };
  }
  if ((platform === 'win32' || platform === 'linux') && nvidiaGpu) {
    return {
      backend: 'onnx-cuda',
      accelerator: `NVIDIA CUDA (${nvidiaGpu})`,
      minRamGb: 4,
      minDiskGb: 2,
      approxRamGb: 1.0,
      approxRuntimeMb: 550,
    };
  }
  return {
    backend: 'onnx-cpu',
    accelerator: 'CPU (ONNX INT8)',
    minRamGb: 4,
    minDiskGb: 2,
    approxRamGb: 0.9,
    approxRuntimeMb: 280,
  };
}

function buildSearchPath(stateDir) {
  const isWin = process.platform === 'win32';
  const sep = path.delimiter;
  const stateBin = path.join(stateDir, 'bin');
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const base = isWin
    ? [stateBin, localBin]
    : [stateBin, '/opt/homebrew/bin', '/usr/local/bin', localBin];
  const existing = (process.env.PATH || '').split(sep).filter(Boolean);
  return Array.from(new Set([...base, ...existing])).join(sep);
}

function buildEnv(stateDir, extra = {}) {
  const hfCache = path.join(stateDir, 'hf-cache');
  return {
    ...process.env,
    PATH: buildSearchPath(stateDir),
    HF_HOME: hfCache,
    HF_HUB_CACHE: path.join(hfCache, 'hub'),
    HF_HUB_DISABLE_XET: '1',
    PYTHONUNBUFFERED: '1',
    ...extra,
  };
}

function findBinary(name, stateDir) {
  const isWin = process.platform === 'win32';
  const binName = isWin && !name.endsWith('.exe') ? `${name}.exe` : name;
  const stateCandidate = path.join(stateDir, 'bin', binName);
  if (fs.existsSync(stateCandidate)) return stateCandidate;
  try {
    const locator = isWin ? 'where' : '/usr/bin/which';
    const out = execFileSync(locator, [binName], {
      env: { ...process.env, PATH: buildSearchPath(stateDir) },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function dirSizeBytes(targetDir) {
  if (!fs.existsSync(targetDir)) return 0;
  let total = 0;
  const stack = [targetDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // ignore transient files
        }
      }
    }
  }
  return total;
}

function modelCacheSlug(modelId) {
  return `models--${modelId.replace(/\//g, '--')}`;
}

function onnxHubRepoSlug(modelId) {
  if (modelId === 'nemo-parakeet-tdt-0.6b-v3') return 'models--istupakov--parakeet-tdt-0.6b-v3-onnx';
  if (modelId === 'nemo-parakeet-tdt-0.6b-v2') return 'models--istupakov--parakeet-tdt-0.6b-v2-onnx';
  return modelCacheSlug(modelId);
}

export function createWorkerManager({ stateDir, pluginConfig = {}, onChange = () => {} }) {
  const isWin = process.platform === 'win32';
  const binDir = path.join(stateDir, 'bin');
  const hfCacheDir = path.join(stateDir, 'hf-cache');
  const workerRegistryPath = path.join(stateDir, 'worker.json');
  const logFile = path.join(stateDir, 'setup.log');

  const nvidiaGpu = detectNvidiaGpu(process.platform);
  const backendPlan = selectBackend({
    platform: process.platform,
    arch: process.arch,
    nvidiaGpu,
  });
  const catalog = getModelCatalog(backendPlan.backend);

  let settings = loadSettings(stateDir, pluginConfig, backendPlan.backend);
  let child = null;
  let workerPort = null;
  let workerToken = null;
  let workerPid = null;
  let sharedWorker = false;
  let workerReady = false;
  let workerLoading = false;
  let workerModel = null;
  let workerError = null;
  let setupInFlight = null;
  let setupState = {
    running: false,
    phase: 'idle',
    message: '',
    error: null,
    startedAt: null,
    finishedAt: null,
  };
  const recentLogs = [];

  function appendLog(line) {
    const stamped = `[${new Date().toISOString()}] ${line}`;
    recentLogs.push(stamped);
    if (recentLogs.length > 400) recentLogs.splice(0, recentLogs.length - 400);
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.appendFileSync(logFile, stamped + '\n', { mode: 0o600 });
    } catch {
      // ignore log write failure
    }
  }

  function notify(reason) {
    try {
      onChange({ reason, timestamp: Date.now() });
    } catch {
      // ignore listener errors
    }
  }

  function readWorkerRegistry() {
    try {
      const raw = fs.readFileSync(workerRegistryPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed.port === 'number' &&
        typeof parsed.token === 'string' &&
        typeof parsed.pid === 'number'
      ) {
        return parsed;
      }
    } catch {
      // missing or invalid registry
    }
    return null;
  }

  function writeWorkerRegistry(record) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const tmpPath = `${workerRegistryPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmpPath, workerRegistryPath);
    } catch {
      // ignore registry write failure
    }
  }

  function clearWorkerRegistryIfOwned(expectedPid) {
    try {
      const existing = readWorkerRegistry();
      if (!existing || existing.pid === expectedPid || !isPidAlive(existing.pid)) {
        fs.rmSync(workerRegistryPath, { force: true });
      }
    } catch {
      // ignore cleanup error
    }
  }

  // Keep the optional engine's package graph out of existing Parakeet installs.
  function runtimeFor(model = settings.model) {
    const nemotron = isNemotronModel(model);
    const dir = path.join(stateDir, nemotron ? 'venv-nemotron' : 'venv');
    return {
      dir,
      python: isWin ? path.join(dir, 'Scripts', 'python.exe') : path.join(dir, 'bin', 'python'),
      // A cached checkpoint and an empty/partially installed venv aren't ready.
      marker: nemotron ? path.join(dir, 'openclaw-runtime.txt') : null,
    };
  }

  function assertSupportedModel(model) {
    if (isNemotronModel(model) && backendPlan.backend !== 'mlx') {
      throw new Error('Nemotron ASR requires macOS on Apple Silicon.');
    }
  }

  function isVenvInstalled(model = settings.model) {
    const runtime = runtimeFor(model);
    if (!fs.existsSync(runtime.python)) return false;
    if (!runtime.marker) return true;
    try { return fs.readFileSync(runtime.marker, 'utf8').trim() === NEMOTRON_PACKAGE; }
    catch { return false; }
  }

  function isModelCached(modelId = settings.model) {
    if (isLocalModelPath(modelId)) {
      const resolved = resolveModelPath(modelId);
      return fs.existsSync(resolved);
    }
    const slug =
      backendPlan.backend === 'mlx' ? modelCacheSlug(modelId) : onnxHubRepoSlug(modelId);
    const hubModelDir = path.join(hfCacheDir, 'hub', slug);
    if (isNemotronModel(modelId)) {
      // Incomplete Hub blobs are large too. Check the files in the current snapshot.
      try {
        const revision = fs.readFileSync(path.join(hubModelDir, 'refs', 'main'), 'utf8').trim();
        if (!/^[0-9a-f]{40}$/.test(revision)) return false;
        const snapshot = path.join(hubModelDir, 'snapshots', revision);
        return ['config.json', 'model.safetensors', 'tokenizer.model', 'vocab.txt'].every(
          (name) => fs.statSync(path.join(snapshot, name)).isFile(),
        );
      } catch { return false; }
    }
    if (fs.existsSync(hubModelDir) && dirSizeBytes(hubModelDir) > 10_000_000) {
      return true;
    }
    // Fallback for any custom HF repo cached under hf-cache/hub
    const directDir = path.join(hfCacheDir, 'hub', modelCacheSlug(modelId));
    return fs.existsSync(directDir) && dirSizeBytes(directDir) > 10_000_000;
  }

  function getHostInfo() {
    const platform = process.platform;
    const arch = process.arch;
    const uvRelease = resolveUvRelease(platform, arch);
    const supported = Boolean(uvRelease);
    const uvPath = findBinary('uv', stateDir);
    const ffmpegPath = findBinary('ffmpeg', stateDir);
    let freeDiskGb = null;
    try {
      const stats = fs.statfsSync(fs.existsSync(stateDir) ? stateDir : os.homedir());
      freeDiskGb = Math.round(((stats.bavail * stats.bsize) / 1024 ** 3) * 10) / 10;
    } catch {
      freeDiskGb = null;
    }
    const cpuModel = os.cpus()?.[0]?.model || 'Local CPU';
    const cpuCores = os.cpus()?.length || 0;
    const totalMemGb = Math.round((os.totalmem() / 1024 ** 3) * 10) / 10;
    const freeMemGb = Math.round((os.freemem() / 1024 ** 3) * 10) / 10;
    const enoughDisk = freeDiskGb === null ? true : freeDiskGb >= backendPlan.minDiskGb;
    const enoughRam = totalMemGb >= backendPlan.minRamGb;
    return {
      platform,
      arch,
      supported,
      backend: backendPlan.backend,
      accelerator: backendPlan.accelerator,
      nvidiaGpu,
      minRamGb: backendPlan.minRamGb,
      minDiskGb: backendPlan.minDiskGb,
      approxRamGb: backendPlan.approxRamGb,
      approxRuntimeMb: backendPlan.approxRuntimeMb,
      uvPath,
      ffmpegPath,
      cpuModel,
      cpuCores,
      totalMemGb,
      freeMemGb,
      freeDiskGb,
      enoughDisk,
      enoughRam,
      readyToInstall: Boolean(supported && enoughDisk && enoughRam),
      stateDir,
    };
  }

  async function probeEndpointHealth(port, token) {
    if (!port || !token) return null;
    try {
      const res = await loopbackRequest({
        port,
        method: 'GET',
        reqPath: '/health',
        headers: { Authorization: `Bearer ${token}` },
        timeoutMs: 2500,
      });
      return res.ok ? res.json : null;
    } catch {
      return null;
    }
  }

  function compatibleHealth(health, model) {
    if (health && isNemotronModel(model) && (health.model !== model || health.nemotronStreamProtocol !== NEMOTRON_STREAM_PROTOCOL)) {
      // Preserve this authenticated registry identity for an explicit Restart;
      // don't serve old code, interrupt a recording, or spawn a second model.
      return { ...health, ready: false, loading: false, error: 'Incompatible Nemotron worker. Finish any recording, then restart the worker in Parakeet Dictation.' };
    }
    return health;
  }

  async function attachSharedWorkerIfHealthy(expectedModel) {
    const reg = readWorkerRegistry();
    if (!reg) return null;
    if (!isPidAlive(reg.pid)) {
      clearWorkerRegistryIfOwned(reg.pid);
      return null;
    }
    const resolvedExpected = resolveModelPath(expectedModel || settings.model);
    if (reg.model && resolveModelPath(reg.model) !== resolvedExpected) {
      return null;
    }
    const health = compatibleHealth(await probeEndpointHealth(reg.port, reg.token), resolvedExpected);
    if (!health) return null;
    workerPort = reg.port;
    workerToken = reg.token;
    workerPid = reg.pid;
    sharedWorker = !(child && child.pid === reg.pid);
    workerReady = Boolean(health.ready);
    workerLoading = Boolean(health.loading);
    workerModel = health.model || reg.model || resolvedExpected;
    workerError = health.error || null;
    return health;
  }

  async function fetchWorkerHealth() {
    if (workerPort && workerToken) {
      const health = compatibleHealth(await probeEndpointHealth(workerPort, workerToken), settings.model);
      if (health) {
        workerReady = Boolean(health.ready);
        workerLoading = Boolean(health.loading);
        workerModel = health.model || workerModel;
        workerError = health.error || null;
        return health;
      }
      if (sharedWorker) {
        workerPort = null;
        workerToken = null;
        workerPid = null;
        sharedWorker = false;
        workerReady = false;
        workerLoading = false;
      }
    }
    return attachSharedWorkerIfHealthy(settings.model);
  }

  async function getStatus() {
    settings = loadSettings(stateDir, pluginConfig, backendPlan.backend);
    const host = getHostInfo();
    const health = await fetchWorkerHealth();
    const cacheBytes = dirSizeBytes(hfCacheDir);
    const venvInstalled = isVenvInstalled();
    const modelCached = isModelCached(settings.model);
    const running = Boolean((child && child.exitCode === null) || (sharedWorker && health));
    return {
      host,
      installed: venvInstalled && modelCached,
      venvInstalled,
      modelCached,
      cacheBytes,
      worker: {
        running,
        shared: sharedWorker,
        ready: Boolean(health?.ready ?? workerReady),
        loading: Boolean(health?.loading ?? workerLoading),
        backend: health?.backend ?? backendPlan.backend,
        device: health?.device ?? backendPlan.backend,
        port: workerPort,
        model: health?.model ?? workerModel ?? settings.model,
        error: health?.error ?? workerError,
        uptimeSec: health?.uptimeSec ?? 0,
        activeJobs: health?.activeJobs ?? 0,
        queueDepth: health?.queueDepth ?? 0,
        completedJobs: health?.completedJobs ?? 0,
      },
      setup: { ...setupState },
      settings,
      catalog,
    };
  }

  function getLogs(limit = 120) {
    if (recentLogs.length > 0) {
      return recentLogs.slice(-limit);
    }
    try {
      const content = fs.readFileSync(logFile, 'utf8');
      return content.trim().split('\n').slice(-limit);
    } catch {
      return [];
    }
  }

  function runCommand(cmd, args, { env, label }) {
    return new Promise((resolve, reject) => {
      appendLog(`$ ${cmd} ${args.join(' ')}`);
      const proc = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stderrTail = '';
      const handleChunk = (buf) => {
        for (const rawLine of buf.toString('utf8').split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          appendLog(`[${label}] ${line}`);
          stderrTail = line;
        }
      };
      proc.stdout.on('data', handleChunk);
      proc.stderr.on('data', handleChunk);
      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${label} failed (exit ${code}): ${stderrTail || 'see logs'}`));
      });
    });
  }

  async function ensureUvBinary(env) {
    const existing = findBinary('uv', stateDir);
    if (existing) return existing;

    const release = resolveUvRelease(process.platform, process.arch);
    if (!release) {
      throw new Error(`Unsupported platform/arch for standalone uv: ${process.platform}/${process.arch}`);
    }

    fs.mkdirSync(binDir, { recursive: true });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-parakeet-uv-'));
    const archivePath = path.join(tmpDir, release.archiveKind === 'zip' ? 'uv.zip' : 'uv.tar.gz');
    try {
      appendLog(`Downloading standalone uv binary from ${release.url}…`);
      const res = await fetch(release.url, { redirect: 'follow' });
      if (!res.ok) {
        throw new Error(`Could not download uv (HTTP ${res.status})`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(archivePath, buf);

      if (release.archiveKind === 'zip') {
        // Windows 10/11 includes bsdtar (`tar.exe -xf`) which extracts .zip archives cleanly.
        await runCommand('tar', ['-xf', archivePath, '-C', tmpDir], {
          env,
          label: 'uv-extract',
        });
      } else {
        await runCommand('tar', ['-xzf', archivePath, '-C', tmpDir], {
          env,
          label: 'uv-extract',
        });
      }

      const extracted = path.join(tmpDir, release.extractedRel);
      if (!fs.existsSync(extracted)) {
        throw new Error(`Downloaded uv archive did not contain ${release.extractedRel}`);
      }
      const target = path.join(binDir, release.binName);
      fs.copyFileSync(extracted, target);
      if (!isWin) fs.chmodSync(target, 0o755);
      appendLog(`Installed standalone uv to ${target}`);
      return target;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  async function stopWorker({ forceShared = false } = {}) {
    if (!child) {
      // A settings action may be the first call from a newly attached Gateway.
      if (forceShared && !workerPid) await attachSharedWorkerIfHealthy(settings.model);
      const reg = forceShared ? readWorkerRegistry() : null;
      if (reg && reg.pid === workerPid && reg.token === workerToken &&
          isPidAlive(workerPid) && await probeEndpointHealth(reg.port, reg.token)) {
        appendLog(`Stopping shared Parakeet worker (PID ${workerPid})…`);
        try {
          process.kill(workerPid, 'SIGTERM');
        } catch (err) {
          if (err.code !== 'ESRCH') throw err;
        }
        // A replacement may use the same configured port. Don't race its bind.
        const deadline = Date.now() + 5_000;
        while (isPidAlive(reg.pid) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        if (isPidAlive(reg.pid)) throw new Error('Shared dictation worker is still stopping. Try again.');
        clearWorkerRegistryIfOwned(reg.pid);
      }
      workerPort = null;
      workerToken = null;
      workerPid = null;
      sharedWorker = false;
      workerReady = false;
      workerLoading = false;
      notify('worker_stopped');
      return;
    }
    const proc = child;
    const ownedPid = proc.pid;
    child = null;
    workerPort = null;
    workerToken = null;
    workerPid = null;
    sharedWorker = false;
    workerReady = false;
    workerLoading = false;
    appendLog('Stopping local Parakeet worker…');
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, 4000);
      proc.once('exit', () => {
        clearTimeout(timer);
        done();
      });
      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        done();
      }
    });
    clearWorkerRegistryIfOwned(ownedPid);
    notify('worker_stopped');
  }

  async function startWorker({ waitForReady = true } = {}) {
    settings = loadSettings(stateDir, pluginConfig, backendPlan.backend);
    assertSupportedModel(settings.model);
    if (!isVenvInstalled()) {
      throw new Error('Local dictation runtime is not installed yet. Click Download & Activate first.');
    }

    const resolvedModel = resolveModelPath(settings.model);

    const existingHealth = await attachSharedWorkerIfHealthy(resolvedModel);
    if (existingHealth) {
      if (isNemotronModel(resolvedModel) && existingHealth.error) throw new Error(existingHealth.error);
      if (existingHealth.ready || !waitForReady) {
        return;
      }
    } else if (child && child.exitCode === null) {
      if (workerReady || !waitForReady) return;
    } else {
      await stopWorker();
      const token = crypto.randomBytes(24).toString('hex');
      const requestedPort = Number.isInteger(pluginConfig?.workerPort) ? pluginConfig.workerPort : 0;
      const maxQueue = Number.isInteger(pluginConfig?.maxQueueDepth) ? pluginConfig.maxQueueDepth : 4;
      workerToken = token;
      sharedWorker = false;
      workerLoading = true;
      workerReady = false;
      workerError = null;
      workerModel = resolvedModel;

      const env = buildEnv(stateDir, {
        PARAKEET_BIN_DIR: binDir,
        PARAKEET_BACKEND: backendPlan.backend,
        PARAKEET_WORKER_PORT: String(requestedPort),
        PARAKEET_WORKER_TOKEN: token,
        PARAKEET_MODEL: resolvedModel,
        PARAKEET_MAX_QUEUE: String(maxQueue),
      });

      appendLog(`Starting Parakeet worker (${backendPlan.backend}) for ${resolvedModel}…`);
      const proc = spawn(runtimeFor().python, [WORKER_SCRIPT], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = proc;
      workerPid = proc.pid || null;

      const portPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for worker to bind loopback port')),
          30_000,
        );
        let stdoutBuf = '';
        proc.stdout.on('data', (chunk) => {
          stdoutBuf += chunk.toString('utf8');
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            appendLog(`[worker] ${trimmed}`);
            try {
              const evt = JSON.parse(trimmed);
              if (evt.event === 'listening' && typeof evt.port === 'number') {
                workerPort = evt.port;
                writeWorkerRegistry({
                  pid: proc.pid,
                  port: evt.port,
                  token,
                  model: resolvedModel,
                  backend: backendPlan.backend,
                  startedAt: new Date().toISOString(),
                });
                clearTimeout(timer);
                resolve(evt.port);
              } else if (evt.event === 'ready') {
                workerReady = true;
                workerLoading = false;
                workerError = null;
                notify('worker_ready');
              } else if (evt.event === 'load_error') {
                workerLoading = false;
                workerReady = false;
                workerError = evt.error || 'Model load failed';
                notify('worker_error');
              }
            } catch {
              // non-JSON stdout line
            }
          }
        });
        proc.stderr.on('data', (chunk) => {
          for (const line of chunk.toString('utf8').split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed) appendLog(`[worker:err] ${trimmed}`);
          }
        });
        proc.once('exit', (code, sig) => {
          clearTimeout(timer);
          appendLog(`Worker exited (code=${code}, signal=${sig})`);
          clearWorkerRegistryIfOwned(proc.pid);
          if (child === proc) {
            child = null;
            workerPort = null;
            workerPid = null;
            workerReady = false;
            workerLoading = false;
            if (code && code !== 0 && !workerError) {
              workerError = `Worker exited with code ${code}`;
            }
            notify('worker_exited');
          }
          reject(new Error(`Worker exited before listening (code=${code})`));
        });
      });

      await portPromise;
      notify('worker_started');
    }

    if (waitForReady) {
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        if (!sharedWorker && (!child || child.exitCode !== null)) {
          throw new Error(workerError || 'Parakeet worker stopped while loading model');
        }
        const health = await fetchWorkerHealth();
        if (health?.ready) {
          return;
        }
        if (health?.error) {
          throw new Error(health.error);
        }
        await new Promise((r) => setTimeout(r, 400));
      }
      throw new Error('Timed out waiting for Parakeet model to finish loading');
    }
  }

  async function restartWorker({ forceShared = true } = {}) {
    await stopWorker({ forceShared });
    await startWorker({ waitForReady: true });
  }

  async function runSetup({ model, forceReinstall = false } = {}) {
    if (setupInFlight) return setupInFlight;

    setupInFlight = Promise.resolve().then(async () => {
      setupState = {
        running: true,
        phase: 'venv',
        message: 'Preparing isolated Python environment…',
        error: null,
        startedAt: Date.now(),
        finishedAt: null,
      };
      notify('setup_started');

      try {
        const host = getHostInfo();
        if (!host.supported) throw new Error(`Unsupported platform/architecture: ${host.platform}/${host.arch}.`);
        const env = buildEnv(stateDir);
        fs.mkdirSync(hfCacheDir, { recursive: true });
        settings = getSettings();
        const targetModel = model || settings.model;
        assertSupportedModel(targetModel);
        const resolvedModel = resolveModelPath(targetModel);
        const localPath = isLocalModelPath(targetModel);
        if (localPath && !fs.existsSync(resolvedModel)) {
          throw new Error(`Local model path does not exist: ${resolvedModel}`);
        }
        const { dir: venvDir, python: venvPython, marker } = runtimeFor(targetModel);
        const uvBin = await ensureUvBinary(env);

        if (forceReinstall && fs.existsSync(venvDir)) {
          await stopWorker({ forceShared: true });
          fs.rmSync(venvDir, { recursive: true, force: true });
        }

        if (!fs.existsSync(venvPython)) {
          await runCommand(uvBin, ['venv', '--python', '3.12', venvDir], {
            env,
            label: 'uv-venv',
          }).catch(async () => {
            await runCommand(uvBin, ['venv', venvDir], { env, label: 'uv-venv' });
          });
        }

        setupState = {
          ...setupState,
          phase: 'packages',
          message: `Installing ${backendPlan.accelerator} runtime packages…`,
        };
        notify('setup_progress');

        if (backendPlan.backend === 'mlx') {
          await runCommand(
            uvBin,
            [
              'pip',
              'install',
              '--python',
              venvPython,
              '--upgrade',
              isNemotronModel(targetModel) ? NEMOTRON_PACKAGE : 'parakeet-mlx',
              'aiohttp',
              'numpy',
              'imageio-ffmpeg',
            ],
            { env, label: 'uv-pip' },
          );
        } else if (backendPlan.backend === 'onnx-cuda') {
          try {
            await runCommand(
              uvBin,
              [
                'pip',
                'install',
                '--python',
                venvPython,
                '--upgrade',
                'onnx-asr[gpu,hub]',
                'aiohttp',
                'numpy',
                'imageio-ffmpeg',
              ],
              { env, label: 'uv-pip-cuda' },
            );
          } catch (gpuErr) {
            appendLog(
              `CUDA runtime wheel unavailable (${gpuErr instanceof Error ? gpuErr.message : String(gpuErr)}); falling back to CPU ONNX runtime…`,
            );
            await runCommand(
              uvBin,
              [
                'pip',
                'install',
                '--python',
                venvPython,
                '--upgrade',
                'onnx-asr[cpu,hub]',
                'aiohttp',
                'numpy',
                'imageio-ffmpeg',
              ],
              { env, label: 'uv-pip-cpu' },
            );
          }
        } else {
          await runCommand(
            uvBin,
            [
              'pip',
              'install',
              '--python',
              venvPython,
              '--upgrade',
              'onnx-asr[cpu,hub]',
              'aiohttp',
              'numpy',
              'imageio-ffmpeg',
            ],
            { env, label: 'uv-pip-cpu' },
          );
        }

        if (!findBinary('ffmpeg', stateDir)) {
          fs.mkdirSync(binDir, { recursive: true });
          const ffmpegDest = path.join(binDir, isWin ? 'ffmpeg.exe' : 'ffmpeg');
          await runCommand(
            venvPython,
            [
              '-c',
              `import os, shutil, imageio_ffmpeg; src = imageio_ffmpeg.get_ffmpeg_exe(); dst = ${JSON.stringify(ffmpegDest)}; (os.path.exists(dst) or (shutil.copy2(src, dst) if os.name == 'nt' else os.symlink(src, dst))); print("FFMPEG_SHIM_OK", dst)`,
            ],
            { env, label: 'ffmpeg-shim' },
          );
        }

        setupState = {
          ...setupState,
          phase: 'download',
          message: localPath
            ? `Verifying local model at ${resolvedModel}…`
            : `Downloading ${targetModel}…`,
        };
        notify('setup_progress');

        if (backendPlan.backend === 'mlx') {
          await runCommand(
            venvPython,
            [
              '-c',
              isNemotronModel(targetModel)
                ? 'from mlx_audio.stt import load; import sys; load(sys.argv[1], strict=True); print("MODEL_DOWNLOAD_OK")'
                : 'from parakeet_mlx import from_pretrained; import sys; from_pretrained(sys.argv[1]); print("MODEL_DOWNLOAD_OK")',
              resolvedModel,
            ],
            { env, label: 'model-download' },
          );
        } else {
          const loadSnippet = localPath
            ? `import onnx_asr; inferred = "nemo-parakeet-tdt-0.6b-v2" if "v2" in ${JSON.stringify(resolvedModel)}.lower() else "nemo-parakeet-tdt-0.6b-v3"; onnx_asr.load_model(inferred, path=${JSON.stringify(resolvedModel)}, quantization="int8"); print("MODEL_DOWNLOAD_OK")`
            : `import onnx_asr; onnx_asr.load_model(${JSON.stringify(resolvedModel)}, quantization="int8"); print("MODEL_DOWNLOAD_OK")`;
          await runCommand(venvPython, ['-c', loadSnippet], {
            env,
            label: 'model-download',
          });
        }

        setupState = {
          ...setupState,
          phase: 'starting',
          message: 'Starting resident Parakeet worker…',
        };
        notify('setup_progress');

        if (marker) fs.writeFileSync(marker, NEMOTRON_PACKAGE + '\n', { mode: 0o600 });
        await stopWorker({ forceShared: true });
        settings = saveSettings(stateDir, { ...getSettings(), model: targetModel }, pluginConfig, backendPlan.backend);
        await startWorker({ waitForReady: true });

        setupState = {
          ...setupState,
          running: false,
          phase: 'ready',
          message: `Ready with ${targetModel}`,
          error: null,
          finishedAt: Date.now(),
        };
        notify('setup_complete');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        appendLog(`Setup failed: ${message}`);
        setupState = {
          ...setupState,
          running: false,
          phase: 'error',
          message: 'Setup failed',
          error: message,
          finishedAt: Date.now(),
        };
        notify('setup_error');
        throw err;
      }
    }).finally(() => { setupInFlight = null; });

    return setupInFlight;
  }

  async function deleteCache() {
    await stopWorker({ forceShared: true });
    const before = dirSizeBytes(hfCacheDir);
    if (fs.existsSync(hfCacheDir)) {
      fs.rmSync(hfCacheDir, { recursive: true, force: true });
    }
    fs.mkdirSync(hfCacheDir, { recursive: true });
    appendLog(`Removed model cache (${before} bytes freed).`);
    notify('cache_deleted');
    return { freedBytes: before };
  }

  async function updateSettings(patch) {
    if (patch.model) assertSupportedModel(patch.model.trim());
    if (setupState.running && patch.model && patch.model !== settings.model) throw new Error('Setup is already running.');
    const prevModel = getSettings().model;
    if (patch.model && patch.model !== prevModel) await stopWorker({ forceShared: true });
    settings = saveSettings(stateDir, { ...settings, ...patch }, pluginConfig, backendPlan.backend);
    notify('settings_saved');
    if (patch.model && patch.model !== prevModel) {
      if (isVenvInstalled() && isModelCached(settings.model)) await startWorker({ waitForReady: true });
    }
    return settings;
  }

  async function transcribeBatch({ buffer, fileName = 'audio.webm', mime = 'audio/webm', timeoutMs = 90_000, signal }) {
    const health = await fetchWorkerHealth();
    if (!health?.ready || !workerPort || !workerToken) {
      if (isVenvInstalled() && isModelCached(settings.model) && settings.autoStart) {
        await startWorker({ waitForReady: true });
      } else {
        throw new Error(
          'Local Parakeet worker is not running. Open NVIDIA Parakeet in Control UI to set up or start it (no cloud fallback used).',
        );
      }
    }
    const res = await loopbackRequest({
      port: workerPort,
      method: 'POST',
      reqPath: '/transcribe',
      headers: {
        Authorization: `Bearer ${workerToken}`,
        'Content-Type': mime || 'application/octet-stream',
        'Content-Length': String(buffer.length),
        'X-Audio-Filename': fileName || 'audio.webm',
      },
      body: buffer,
      timeoutMs,
      signal,
    });
    const payload = res.json || {};
    if (!res.ok) {
      throw new Error(payload.error || `Local Parakeet worker error (HTTP ${res.status})`);
    }
    return {
      text: typeof payload.text === 'string' ? payload.text : '',
      model: payload.model || settings.model,
      elapsedMs: payload.elapsedMs ?? 0,
    };
  }

  function getRealtimeEndpoint() {
    if (!workerPort || !workerToken || !workerReady) {
      return null;
    }
    if (!sharedWorker && (!child || child.exitCode !== null)) {
      return null;
    }
    return {
      url: `ws://127.0.0.1:${workerPort}/realtime`,
      headers: { Authorization: `Bearer ${workerToken}` },
      token: workerToken,
      model: workerModel || resolveModelPath(settings.model),
    };
  }

  async function ensureRealtimeEndpoint() {
    const health = await fetchWorkerHealth();
    if (health?.ready && workerPort && workerToken) {
      return getRealtimeEndpoint();
    }
    if (isVenvInstalled() && isModelCached(settings.model)) {
      await startWorker({ waitForReady: true });
      return getRealtimeEndpoint();
    }
    return null;
  }

  function getSettings() {
    settings = loadSettings(stateDir, pluginConfig, backendPlan.backend);
    return settings;
  }

  return {
    getStatus,
    getLogs,
    getSettings,
    updateSettings,
    runSetup,
    startWorker,
    stopWorker,
    restartWorker,
    deleteCache,
    transcribeBatch,
    getRealtimeEndpoint,
    ensureRealtimeEndpoint,
    isVenvInstalled,
    isModelCached,
  };
}
