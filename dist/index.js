// src/index.mjs
import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { buildJsonPluginConfigSchema } from "openclaw/plugin-sdk/plugin-entry";
import { getToolPluginMetadata } from "openclaw/plugin-sdk/tool-plugin";

// src/contract.mjs
import { Type } from "typebox";
import { defineFeatureContract } from "openclaw/plugin-sdk/feature-contract";
var DictionaryEntry = Type.Object(
  {
    from: Type.String({ minLength: 1, maxLength: 120 }),
    to: Type.String({ minLength: 1, maxLength: 120 }),
    caseSensitive: Type.Optional(Type.Boolean()),
    wholeWord: Type.Optional(Type.Boolean())
  },
  { additionalProperties: false }
);
var CleanupSettings = Type.Object(
  {
    collapseWhitespace: Type.Boolean(),
    removeFillers: Type.Boolean(),
    stripTrailingPeriod: Type.Boolean()
  },
  { additionalProperties: false }
);
var JsonResult = Type.Object(
  {
    json: Type.String({ maxLength: 6e4 })
  },
  { additionalProperties: false }
);
var contract = defineFeatureContract({
  pluginId: "openclaw-parakeet",
  events: {
    changed: Type.Object(
      {
        reason: Type.String({ maxLength: 80 }),
        timestamp: Type.Number()
      },
      { additionalProperties: false }
    )
  },
  operations: {
    status: {
      kind: "query",
      description: "Read host hardware checks, worker health, setup progress, cache size, and settings",
      input: Type.Object({}, { additionalProperties: false }),
      output: JsonResult
    },
    logs: {
      kind: "query",
      description: "Read recent setup and worker log lines",
      input: Type.Object(
        {
          lines: Type.Optional(Type.Integer({ minimum: 10, maximum: 500 }))
        },
        { additionalProperties: false }
      ),
      output: JsonResult
    },
    setup: {
      kind: "action",
      description: "Download and configure isolated local dictation runtime and start the loopback worker",
      input: Type.Object(
        {
          model: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          forceReinstall: Type.Optional(Type.Boolean())
        },
        { additionalProperties: false }
      ),
      output: JsonResult
    },
    worker_control: {
      kind: "action",
      description: "Start, stop, or restart the resident loopback dictation worker",
      input: Type.Object(
        {
          action: Type.Union([
            Type.Literal("start"),
            Type.Literal("stop"),
            Type.Literal("restart")
          ])
        },
        { additionalProperties: false }
      ),
      output: JsonResult
    },
    save_settings: {
      kind: "action",
      description: "Save model, cleanup toggles, and custom dictionary entries",
      input: Type.Object(
        {
          model: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
          autoStart: Type.Optional(Type.Boolean()),
          cleanup: Type.Optional(CleanupSettings),
          dictionary: Type.Optional(Type.Array(DictionaryEntry, { maxLength: 500 }))
        },
        { additionalProperties: false }
      ),
      output: JsonResult
    },
    delete_cache: {
      kind: "action",
      description: "Stop worker if running and remove downloaded local model cache",
      input: Type.Object({}, { additionalProperties: false }),
      output: JsonResult
    },
    record_provider_backup: {
      kind: "action",
      description: "Save or clear the previous OpenClaw dictation provider backup snapshot",
      input: Type.Object(
        {
          backupJson: Type.Union([Type.String({ maxLength: 32768 }), Type.Null()])
        },
        { additionalProperties: false }
      ),
      output: JsonResult
    },
    test_upload_chunk: {
      kind: "action",
      description: "Upload a base64 audio chunk (<48 KiB) for a temporary Control UI mic test",
      input: Type.Object(
        {
          uploadId: Type.String({ minLength: 4, maxLength: 64 }),
          index: Type.Integer({ minimum: 0, maximum: 500 }),
          total: Type.Integer({ minimum: 1, maximum: 500 }),
          chunkBase64: Type.String({ minLength: 1, maxLength: 48e3 }),
          mime: Type.Optional(Type.String({ maxLength: 80 }))
        },
        { additionalProperties: false }
      ),
      output: JsonResult
    },
    test_transcribe: {
      kind: "action",
      description: "Transcribe an uploaded mic test clip through the local dictation worker",
      input: Type.Object(
        {
          uploadId: Type.String({ minLength: 4, maxLength: 64 })
        },
        { additionalProperties: false }
      ),
      output: JsonResult
    }
  }
});

// src/postprocess.mjs
var FILLER_PATTERN = /\b(?:um+|uh+|erm+|hmm+)\b[,.]?\s*/gi;
function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function normalizeDictionaryEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const seen = /* @__PURE__ */ new Set();
  const normalized = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const from = typeof raw.from === "string" ? raw.from.trim() : "";
    const to = typeof raw.to === "string" ? raw.to.trim() : "";
    if (!from || !to) continue;
    const caseSensitive = Boolean(raw.caseSensitive);
    const wholeWord = raw.wholeWord !== false;
    const key = `${caseSensitive ? from : from.toLowerCase()}::${wholeWord}`;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({ from, to, caseSensitive, wholeWord });
  }
  return normalized;
}
function applyCustomDictionary(text, entries) {
  if (typeof text !== "string" || !text) return "";
  const rules = normalizeDictionaryEntries(entries);
  if (rules.length === 0) return text;
  const ordered = [...rules].sort((a, b) => b.from.length - a.from.length);
  let out = text;
  for (const rule of ordered) {
    const escaped = escapeRegex(rule.from);
    const pattern = rule.wholeWord ? `\\b${escaped}\\b` : escaped;
    const flags = rule.caseSensitive ? "g" : "gi";
    out = out.replace(new RegExp(pattern, flags), () => rule.to);
  }
  return out;
}
function postProcessTranscript(rawText, options = {}) {
  if (typeof rawText !== "string") return "";
  let text = rawText.replace(/(?:<unk>)+/g, " ");
  if (!text.trim()) return "";
  if (options.removeFillers) {
    text = text.replace(FILLER_PATTERN, "");
  }
  if (Array.isArray(options.dictionary) && options.dictionary.length > 0) {
    text = applyCustomDictionary(text, options.dictionary);
  }
  if (options.collapseWhitespace !== false) {
    text = text.replace(/\s+/g, " ").trim();
  } else if (options.trimWhitespace !== false) {
    text = text.trim();
  }
  if (options.stripTrailingPeriod && text.endsWith(".") && !text.endsWith("...") && text.length <= 120 && !text.includes("\n") && !/[.!?]\s+\S/.test(text.slice(0, -1))) {
    text = text.slice(0, -1);
  }
  return text;
}

// src/settings.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// worker/nemotron.json
var nemotron_default = {
  id: "mlx-community/nemotron-3.5-asr-streaming-0.6b",
  label: "Nemotron 3.5 ASR Streaming 0.6B (BF16 \xB7 40 locales)",
  approxSizeGb: 1.276,
  license: "NVIDIA Open Model License",
  languages: "40 language locales",
  package: "mlx-audio[stt]==0.6.9",
  alternatives: [
    {
      id: "mlx-community/nemotron-3.5-asr-streaming-0.6b-8bit",
      label: "Nemotron 3.5 ASR Streaming 0.6B (8-bit \xB7 40 locales)",
      approxSizeGb: 0.756,
      license: "NVIDIA Open Model License",
      languages: "40 language locales"
    },
    {
      id: "mlx-community/nemotron-labs-unified-asr-0.6b-8bit",
      label: "Nemotron Labs Unified ASR 0.6B (8-bit \xB7 25 languages)",
      approxSizeGb: 0.744,
      license: "OpenMDW 1.1",
      languages: "25 European languages"
    }
  ]
};

// src/settings.mjs
var NEMOTRON_MODEL = nemotron_default.id;
var isNemotronModel = (id) => id === nemotron_default.id || nemotron_default.alternatives.some((model) => model.id === id);
var LEGACY_MLX_MODEL = "mlx-community/parakeet-tdt-0.6b-v3";
var { package: NEMOTRON_PACKAGE, alternatives, ...standard } = nemotron_default;
var MLX_MODEL_CATALOG = [
  { ...standard, runtime: "mlx-audio", recommended: true },
  ...alternatives.map((model) => ({ ...model, runtime: "mlx-audio", recommended: false })),
  {
    id: LEGACY_MLX_MODEL,
    label: "Parakeet TDT 0.6B v3 (Multilingual \xB7 25 languages)",
    approxSizeGb: 2.51,
    languages: "25 European languages + English",
    recommended: false
  },
  {
    id: "mlx-community/parakeet-tdt-0.6b-v2",
    label: "Parakeet TDT 0.6B v2 (English-only)",
    approxSizeGb: 2.47,
    languages: "English",
    recommended: false
  }
];
var ONNX_MODEL_CATALOG = [
  {
    id: "nemo-parakeet-tdt-0.6b-v3",
    label: "Parakeet TDT 0.6B v3 INT8 (Multilingual \xB7 25 languages)",
    approxSizeGb: 0.64,
    languages: "25 European languages + English",
    recommended: true
  },
  {
    id: "nemo-parakeet-tdt-0.6b-v2",
    label: "Parakeet TDT 0.6B v2 INT8 (English-only)",
    approxSizeGb: 0.64,
    languages: "English",
    recommended: false
  }
];
function isAppleSilicon(platform = process.platform, arch = process.arch) {
  return platform === "darwin" && arch === "arm64";
}
function getModelCatalog(backend = isAppleSilicon() ? "mlx" : "onnx-cpu", darwinMajor = isAppleSilicon() ? parseInt(os.release(), 10) : void 0) {
  if (backend !== "mlx") return ONNX_MODEL_CATALOG;
  if (darwinMajor < 23) {
    return MLX_MODEL_CATALOG.filter((m) => !isNemotronModel(m.id)).map((m) => ({ ...m, recommended: m.id === LEGACY_MLX_MODEL }));
  }
  return MLX_MODEL_CATALOG;
}
var MODEL_CATALOG = getModelCatalog();
var DEFAULT_MODEL = MODEL_CATALOG[0].id;
var DEFAULT_DICTIONARY = [
  { from: "open claw", to: "OpenClaw", caseSensitive: false, wholeWord: true },
  { from: "claw cast", to: "ClawCast", caseSensitive: false, wholeWord: true },
  { from: "claw hub", to: "ClawHub", caseSensitive: false, wholeWord: true }
];
function isLocalModelPath(modelId) {
  if (typeof modelId !== "string") return false;
  const trimmed = modelId.trim();
  return trimmed.startsWith("/") || trimmed.startsWith("~/") || trimmed.startsWith("./") || trimmed.startsWith("../") || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
}
function resolveModelPath(modelId) {
  if (typeof modelId !== "string") return DEFAULT_MODEL;
  const trimmed = modelId.trim();
  if (trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}
function resolveStateDir(pluginConfig = {}) {
  const configured = typeof pluginConfig?.stateDir === "string" ? pluginConfig.stateDir.trim() : "";
  if (configured) {
    return configured.startsWith("~") ? path.join(os.homedir(), configured.slice(1)) : configured;
  }
  return path.join(os.homedir(), ".openclaw-local-dictation");
}
function defaultSettings(pluginConfig = {}, backend) {
  const catalog = getModelCatalog(backend);
  const fallbackModel = catalog[0].id;
  return {
    model: typeof pluginConfig?.model === "string" && pluginConfig.model.trim() ? pluginConfig.model.trim() : fallbackModel,
    autoStart: pluginConfig?.autoStart !== false,
    cleanup: {
      collapseWhitespace: true,
      removeFillers: true,
      stripTrailingPeriod: true
    },
    dictionary: DEFAULT_DICTIONARY,
    providerBackup: null
  };
}
function sanitizeSettings(raw, fallback) {
  const base = fallback ?? defaultSettings();
  const obj = raw && typeof raw === "object" ? raw : {};
  const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : base.model;
  const autoStart = typeof obj.autoStart === "boolean" ? obj.autoStart : base.autoStart;
  const cleanupRaw = obj.cleanup && typeof obj.cleanup === "object" ? obj.cleanup : {};
  const cleanup = {
    collapseWhitespace: typeof cleanupRaw.collapseWhitespace === "boolean" ? cleanupRaw.collapseWhitespace : base.cleanup.collapseWhitespace,
    removeFillers: typeof cleanupRaw.removeFillers === "boolean" ? cleanupRaw.removeFillers : base.cleanup.removeFillers,
    stripTrailingPeriod: typeof cleanupRaw.stripTrailingPeriod === "boolean" ? cleanupRaw.stripTrailingPeriod : base.cleanup.stripTrailingPeriod
  };
  const dictionary = Array.isArray(obj.dictionary) ? normalizeDictionaryEntries(obj.dictionary) : base.dictionary;
  const providerBackup = obj.providerBackup && typeof obj.providerBackup === "object" ? obj.providerBackup : base.providerBackup;
  return { model, autoStart, cleanup, dictionary, providerBackup };
}
function stateDefaults(stateDir, pluginConfig, backend) {
  const fallback = defaultSettings(pluginConfig, backend);
  if (fallback.model !== NEMOTRON_MODEL || typeof pluginConfig?.model === "string" && pluginConfig.model.trim()) return fallback;
  const legacyCache = path.join(stateDir, "hf-cache", "hub", `models--${LEGACY_MLX_MODEL.replace("/", "--")}`);
  if (fs.existsSync(legacyCache)) fallback.model = LEGACY_MLX_MODEL;
  return fallback;
}
function loadSettings(stateDir, pluginConfig = {}, backend) {
  const fallback = stateDefaults(stateDir, pluginConfig, backend);
  const filePath = path.join(stateDir, "settings.json");
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return sanitizeSettings(JSON.parse(text), fallback);
  } catch {
    return fallback;
  }
}
function saveSettings(stateDir, nextSettings, pluginConfig = {}, backend) {
  fs.mkdirSync(stateDir, { recursive: true });
  const sanitized = sanitizeSettings(nextSettings, stateDefaults(stateDir, pluginConfig, backend));
  const filePath = path.join(stateDir, "settings.json");
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(sanitized, null, 2) + "\n", { mode: 384 });
  fs.renameSync(tmpPath, filePath);
  return sanitized;
}

// src/worker-manager.mjs
import crypto from "node:crypto";
import { addAbortListener } from "node:events";
import fs2 from "node:fs";
import http from "node:http";
import os2 from "node:os";
import path2 from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
function loopbackRequest({ port, method = "GET", reqPath, headers = {}, body = null, timeoutMs = 1e4, signal }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = {};
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch {
            json = { raw };
          }
          resolve({
            status: res.statusCode || 0,
            ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
            json
          });
        });
      }
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`Loopback request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      req.destroy(new Error("Request aborted"));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    req.on("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    req.on("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    });
    if (body) req.write(body);
    req.end();
  });
}
var __dirname = path2.dirname(fileURLToPath(import.meta.url));
var WORKER_SCRIPT = path2.resolve(__dirname, "../worker/parakeet_worker.py");
function resolveUvRelease(platform = process.platform, arch = process.arch) {
  const base = "https://github.com/astral-sh/uv/releases/latest/download";
  if (platform === "darwin" && arch === "arm64") {
    return {
      url: `${base}/uv-aarch64-apple-darwin.tar.gz`,
      archiveKind: "tar.gz",
      extractedRel: path2.join("uv-aarch64-apple-darwin", "uv"),
      binName: "uv"
    };
  }
  if (platform === "darwin" && arch === "x64") {
    return {
      url: `${base}/uv-x86_64-apple-darwin.tar.gz`,
      archiveKind: "tar.gz",
      extractedRel: path2.join("uv-x86_64-apple-darwin", "uv"),
      binName: "uv"
    };
  }
  if (platform === "linux" && arch === "x64") {
    return {
      url: `${base}/uv-x86_64-unknown-linux-gnu.tar.gz`,
      archiveKind: "tar.gz",
      extractedRel: path2.join("uv-x86_64-unknown-linux-gnu", "uv"),
      binName: "uv"
    };
  }
  if (platform === "linux" && arch === "arm64") {
    return {
      url: `${base}/uv-aarch64-unknown-linux-gnu.tar.gz`,
      archiveKind: "tar.gz",
      extractedRel: path2.join("uv-aarch64-unknown-linux-gnu", "uv"),
      binName: "uv"
    };
  }
  if (platform === "win32" && arch === "x64") {
    return {
      url: `${base}/uv-x86_64-pc-windows-msvc.zip`,
      archiveKind: "zip",
      extractedRel: "uv.exe",
      binName: "uv.exe"
    };
  }
  if (platform === "win32" && arch === "arm64") {
    return {
      url: `${base}/uv-aarch64-pc-windows-msvc.zip`,
      archiveKind: "zip",
      extractedRel: "uv.exe",
      binName: "uv.exe"
    };
  }
  return null;
}
function detectNvidiaGpu(platform = process.platform) {
  if (platform === "darwin") return null;
  const cmd = platform === "win32" ? "nvidia-smi.exe" : "nvidia-smi";
  try {
    const out = execFileSync(cmd, ["--query-gpu=name", "--format=csv,noheader"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3e3
    }).trim();
    const firstLine = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return firstLine || "NVIDIA GPU";
  } catch {
    return null;
  }
}
function selectBackend({ platform = process.platform, arch = process.arch, nvidiaGpu = null } = {}) {
  if (isAppleSilicon(platform, arch)) {
    return {
      backend: "mlx",
      accelerator: "Apple Silicon GPU (MLX)",
      minRamGb: 8,
      minDiskGb: 5,
      approxRamGb: 1.5,
      approxRuntimeMb: 450
    };
  }
  if ((platform === "win32" || platform === "linux") && nvidiaGpu) {
    return {
      backend: "onnx-cuda",
      accelerator: `NVIDIA CUDA (${nvidiaGpu})`,
      minRamGb: 4,
      minDiskGb: 2,
      approxRamGb: 1,
      approxRuntimeMb: 550
    };
  }
  return {
    backend: "onnx-cpu",
    accelerator: "CPU (ONNX INT8)",
    minRamGb: 4,
    minDiskGb: 2,
    approxRamGb: 0.9,
    approxRuntimeMb: 280
  };
}
function buildSearchPath(stateDir) {
  const isWin = process.platform === "win32";
  const sep = path2.delimiter;
  const stateBin = path2.join(stateDir, "bin");
  const localBin = path2.join(os2.homedir(), ".local", "bin");
  const base = isWin ? [stateBin, localBin] : [stateBin, "/opt/homebrew/bin", "/usr/local/bin", localBin];
  const existing = (process.env.PATH || "").split(sep).filter(Boolean);
  return Array.from(/* @__PURE__ */ new Set([...base, ...existing])).join(sep);
}
function buildEnv(stateDir, extra = {}) {
  const hfCache = path2.join(stateDir, "hf-cache");
  return {
    ...process.env,
    PATH: buildSearchPath(stateDir),
    HF_HOME: hfCache,
    HF_HUB_CACHE: path2.join(hfCache, "hub"),
    HF_HUB_DISABLE_XET: "1",
    PYTHONUNBUFFERED: "1",
    ...extra
  };
}
function findBinary(name, stateDir) {
  const isWin = process.platform === "win32";
  const binName = isWin && !name.endsWith(".exe") ? `${name}.exe` : name;
  const stateCandidate = path2.join(stateDir, "bin", binName);
  if (fs2.existsSync(stateCandidate)) return stateCandidate;
  try {
    const locator = isWin ? "where" : "/usr/bin/which";
    const out = execFileSync(locator, [binName], {
      env: { ...process.env, PATH: buildSearchPath(stateDir) },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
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
  if (!fs2.existsSync(targetDir)) return 0;
  let total = 0;
  const stack = [targetDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs2.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path2.join(cur, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += fs2.statSync(full).size;
        } catch {
        }
      }
    }
  }
  return total;
}
function modelCacheSlug(modelId) {
  return `models--${modelId.replace(/\//g, "--")}`;
}
function onnxHubRepoSlug(modelId) {
  if (modelId === "nemo-parakeet-tdt-0.6b-v3") return "models--istupakov--parakeet-tdt-0.6b-v3-onnx";
  if (modelId === "nemo-parakeet-tdt-0.6b-v2") return "models--istupakov--parakeet-tdt-0.6b-v2-onnx";
  return modelCacheSlug(modelId);
}
function createWorkerManager({ stateDir, pluginConfig = {}, onChange = () => {
} }) {
  const isWin = process.platform === "win32";
  const binDir = path2.join(stateDir, "bin");
  const hfCacheDir = path2.join(stateDir, "hf-cache");
  const workerRegistryPath = path2.join(stateDir, "worker.json");
  const logFile = path2.join(stateDir, "setup.log");
  const nvidiaGpu = detectNvidiaGpu(process.platform);
  const backendPlan = selectBackend({
    platform: process.platform,
    arch: process.arch,
    nvidiaGpu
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
  let realtimeInFlight;
  let setupState = {
    running: false,
    phase: "idle",
    message: "",
    error: null,
    startedAt: null,
    finishedAt: null
  };
  const recentLogs = [];
  function appendLog(line) {
    const stamped = `[${(/* @__PURE__ */ new Date()).toISOString()}] ${line}`;
    recentLogs.push(stamped);
    if (recentLogs.length > 400) recentLogs.splice(0, recentLogs.length - 400);
    try {
      fs2.mkdirSync(stateDir, { recursive: true });
      fs2.appendFileSync(logFile, stamped + "\n", { mode: 384 });
    } catch {
    }
  }
  function notify(reason) {
    try {
      onChange({ reason, timestamp: Date.now() });
    } catch {
    }
  }
  function readWorkerRegistry() {
    try {
      const raw = fs2.readFileSync(workerRegistryPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.port === "number" && typeof parsed.token === "string" && typeof parsed.pid === "number") {
        return parsed;
      }
    } catch {
    }
    return null;
  }
  function writeWorkerRegistry(record) {
    try {
      fs2.mkdirSync(stateDir, { recursive: true });
      const tmpPath = `${workerRegistryPath}.${process.pid}.${Date.now()}.tmp`;
      fs2.writeFileSync(tmpPath, JSON.stringify(record, null, 2) + "\n", { mode: 384 });
      fs2.renameSync(tmpPath, workerRegistryPath);
    } catch {
    }
  }
  function clearWorkerRegistryIfOwned(expectedPid) {
    try {
      const existing = readWorkerRegistry();
      if (!existing || existing.pid === expectedPid || !isPidAlive(existing.pid)) {
        fs2.rmSync(workerRegistryPath, { force: true });
      }
    } catch {
    }
  }
  function runtimeFor(model = settings.model) {
    const nemotron = isNemotronModel(model);
    const dir = path2.join(stateDir, nemotron ? "venv-nemotron" : "venv");
    return {
      dir,
      python: isWin ? path2.join(dir, "Scripts", "python.exe") : path2.join(dir, "bin", "python"),
      // A cached checkpoint and an empty/partially installed venv aren't ready.
      marker: nemotron ? path2.join(dir, "openclaw-runtime.txt") : null
    };
  }
  function assertSupportedModel(model) {
    if (isNemotronModel(model) && backendPlan.backend !== "mlx") {
      throw new Error("Nemotron ASR requires macOS on Apple Silicon.");
    }
  }
  function isVenvInstalled(model = settings.model) {
    const runtime = runtimeFor(model);
    if (!fs2.existsSync(runtime.python)) return false;
    if (!runtime.marker) return true;
    try {
      return fs2.readFileSync(runtime.marker, "utf8").trim() === NEMOTRON_PACKAGE;
    } catch {
      return false;
    }
  }
  function isModelCached(modelId = settings.model) {
    if (isLocalModelPath(modelId)) {
      const resolved = resolveModelPath(modelId);
      return fs2.existsSync(resolved);
    }
    const slug = backendPlan.backend === "mlx" ? modelCacheSlug(modelId) : onnxHubRepoSlug(modelId);
    const hubModelDir = path2.join(hfCacheDir, "hub", slug);
    if (isNemotronModel(modelId)) {
      try {
        const revision = fs2.readFileSync(path2.join(hubModelDir, "refs", "main"), "utf8").trim();
        if (!/^[0-9a-f]{40}$/.test(revision)) return false;
        const snapshot = path2.join(hubModelDir, "snapshots", revision);
        return ["config.json", "model.safetensors", "tokenizer.model", "vocab.txt"].every(
          (name) => fs2.statSync(path2.join(snapshot, name)).isFile()
        );
      } catch {
        return false;
      }
    }
    if (fs2.existsSync(hubModelDir) && dirSizeBytes(hubModelDir) > 1e7) {
      return true;
    }
    const directDir = path2.join(hfCacheDir, "hub", modelCacheSlug(modelId));
    return fs2.existsSync(directDir) && dirSizeBytes(directDir) > 1e7;
  }
  function getHostInfo() {
    const platform = process.platform;
    const arch = process.arch;
    const uvRelease = resolveUvRelease(platform, arch);
    const supported = Boolean(uvRelease);
    const uvPath = findBinary("uv", stateDir);
    const ffmpegPath = findBinary("ffmpeg", stateDir);
    let freeDiskGb = null;
    try {
      const stats = fs2.statfsSync(fs2.existsSync(stateDir) ? stateDir : os2.homedir());
      freeDiskGb = Math.round(stats.bavail * stats.bsize / 1024 ** 3 * 10) / 10;
    } catch {
      freeDiskGb = null;
    }
    const cpuModel = os2.cpus()?.[0]?.model || "Local CPU";
    const cpuCores = os2.cpus()?.length || 0;
    const totalMemGb = Math.round(os2.totalmem() / 1024 ** 3 * 10) / 10;
    const freeMemGb = Math.round(os2.freemem() / 1024 ** 3 * 10) / 10;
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
      stateDir
    };
  }
  async function probeEndpointHealth(port, token) {
    if (!port || !token) return null;
    try {
      const res = await loopbackRequest({
        port,
        method: "GET",
        reqPath: "/health",
        headers: { Authorization: `Bearer ${token}` },
        timeoutMs: 2500
      });
      return res.ok ? res.json : null;
    } catch {
      return null;
    }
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
    const health = await probeEndpointHealth(reg.port, reg.token);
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
      const health = await probeEndpointHealth(workerPort, workerToken);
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
    const running = Boolean(child && child.exitCode === null || sharedWorker && health);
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
        completedJobs: health?.completedJobs ?? 0
      },
      setup: { ...setupState },
      settings,
      catalog
    };
  }
  function getLogs(limit = 120) {
    if (recentLogs.length > 0) {
      return recentLogs.slice(-limit);
    }
    try {
      const content = fs2.readFileSync(logFile, "utf8");
      return content.trim().split("\n").slice(-limit);
    } catch {
      return [];
    }
  }
  function runCommand(cmd, args, { env, label }) {
    return new Promise((resolve, reject) => {
      appendLog(`$ ${cmd} ${args.join(" ")}`);
      const proc = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
      let stderrTail = "";
      const handleChunk = (buf) => {
        for (const rawLine of buf.toString("utf8").split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          appendLog(`[${label}] ${line}`);
          stderrTail = line;
        }
      };
      proc.stdout.on("data", handleChunk);
      proc.stderr.on("data", handleChunk);
      proc.on("error", (err) => reject(err));
      proc.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${label} failed (exit ${code}): ${stderrTail || "see logs"}`));
      });
    });
  }
  async function ensureUvBinary(env) {
    const existing = findBinary("uv", stateDir);
    if (existing) return existing;
    const release = resolveUvRelease(process.platform, process.arch);
    if (!release) {
      throw new Error(`Unsupported platform/arch for standalone uv: ${process.platform}/${process.arch}`);
    }
    fs2.mkdirSync(binDir, { recursive: true });
    const tmpDir = fs2.mkdtempSync(path2.join(os2.tmpdir(), "openclaw-parakeet-uv-"));
    const archivePath = path2.join(tmpDir, release.archiveKind === "zip" ? "uv.zip" : "uv.tar.gz");
    try {
      appendLog(`Downloading standalone uv binary from ${release.url}\u2026`);
      const res = await fetch(release.url, { redirect: "follow" });
      if (!res.ok) {
        throw new Error(`Could not download uv (HTTP ${res.status})`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      fs2.writeFileSync(archivePath, buf);
      if (release.archiveKind === "zip") {
        await runCommand("tar", ["-xf", archivePath, "-C", tmpDir], {
          env,
          label: "uv-extract"
        });
      } else {
        await runCommand("tar", ["-xzf", archivePath, "-C", tmpDir], {
          env,
          label: "uv-extract"
        });
      }
      const extracted = path2.join(tmpDir, release.extractedRel);
      if (!fs2.existsSync(extracted)) {
        throw new Error(`Downloaded uv archive did not contain ${release.extractedRel}`);
      }
      const target = path2.join(binDir, release.binName);
      fs2.copyFileSync(extracted, target);
      if (!isWin) fs2.chmodSync(target, 493);
      appendLog(`Installed standalone uv to ${target}`);
      return target;
    } finally {
      fs2.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  async function stopWorker({ forceShared = false } = {}) {
    if (!child) {
      if (forceShared && !workerPid) await attachSharedWorkerIfHealthy(settings.model);
      const reg = forceShared ? readWorkerRegistry() : null;
      if (reg && reg.pid === workerPid && reg.token === workerToken && isPidAlive(workerPid) && await probeEndpointHealth(reg.port, reg.token)) {
        appendLog(`Stopping shared dictation worker (PID ${workerPid})\u2026`);
        try {
          process.kill(workerPid, "SIGTERM");
        } catch (err) {
          if (err.code !== "ESRCH") throw err;
        }
        const deadline = Date.now() + 5e3;
        while (isPidAlive(reg.pid) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        if (isPidAlive(reg.pid)) throw new Error("Shared dictation worker is still stopping. Try again.");
        clearWorkerRegistryIfOwned(reg.pid);
      }
      workerPort = null;
      workerToken = null;
      workerPid = null;
      sharedWorker = false;
      workerReady = false;
      workerLoading = false;
      notify("worker_stopped");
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
    appendLog("Stopping local dictation worker\u2026");
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
        }
        done();
      }, 4e3);
      proc.once("exit", () => {
        clearTimeout(timer);
        done();
      });
      try {
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        done();
      }
    });
    clearWorkerRegistryIfOwned(ownedPid);
    notify("worker_stopped");
  }
  async function startWorker({ waitForReady = true } = {}) {
    settings = loadSettings(stateDir, pluginConfig, backendPlan.backend);
    assertSupportedModel(settings.model);
    if (!isVenvInstalled()) {
      throw new Error("Local dictation runtime is not installed yet. Click Download & Activate first.");
    }
    const resolvedModel = resolveModelPath(settings.model);
    const existingHealth = await attachSharedWorkerIfHealthy(resolvedModel);
    if (existingHealth) {
      if (existingHealth.ready || !waitForReady) {
        return;
      }
    } else if (child && child.exitCode === null) {
      if (workerReady || !waitForReady) return;
    } else {
      await stopWorker();
      const token = crypto.randomBytes(24).toString("hex");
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
        PARAKEET_MAX_QUEUE: String(maxQueue)
      });
      appendLog(`Starting dictation worker (${backendPlan.backend}) for ${resolvedModel}\u2026`);
      const proc = spawn(runtimeFor().python, [WORKER_SCRIPT], {
        env,
        stdio: ["ignore", "pipe", "pipe"]
      });
      child = proc;
      workerPid = proc.pid || null;
      const portPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for worker to bind loopback port")),
          3e4
        );
        let stdoutBuf = "";
        proc.stdout.on("data", (chunk) => {
          stdoutBuf += chunk.toString("utf8");
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() || "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            appendLog(`[worker] ${trimmed}`);
            try {
              const evt = JSON.parse(trimmed);
              if (evt.event === "listening" && typeof evt.port === "number") {
                workerPort = evt.port;
                writeWorkerRegistry({
                  pid: proc.pid,
                  port: evt.port,
                  token,
                  model: resolvedModel,
                  backend: backendPlan.backend,
                  startedAt: (/* @__PURE__ */ new Date()).toISOString()
                });
                clearTimeout(timer);
                resolve(evt.port);
              } else if (evt.event === "ready") {
                workerReady = true;
                workerLoading = false;
                workerError = null;
                notify("worker_ready");
              } else if (evt.event === "load_error") {
                workerLoading = false;
                workerReady = false;
                workerError = evt.error || "Model load failed";
                notify("worker_error");
              }
            } catch {
            }
          }
        });
        proc.stderr.on("data", (chunk) => {
          for (const line of chunk.toString("utf8").split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed) appendLog(`[worker:err] ${trimmed}`);
          }
        });
        proc.once("exit", (code, sig) => {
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
            notify("worker_exited");
          }
          reject(new Error(`Worker exited before listening (code=${code})`));
        });
      });
      await portPromise;
      notify("worker_started");
    }
    if (waitForReady) {
      const deadline = Date.now() + 18e4;
      while (Date.now() < deadline) {
        if (!sharedWorker && (!child || child.exitCode !== null)) {
          throw new Error(workerError || "Dictation worker stopped while loading model");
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
      throw new Error("Timed out waiting for the dictation model to finish loading");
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
        phase: "venv",
        message: "Preparing isolated Python environment\u2026",
        error: null,
        startedAt: Date.now(),
        finishedAt: null
      };
      notify("setup_started");
      try {
        const host = getHostInfo();
        if (!host.supported) throw new Error(`Unsupported platform/architecture: ${host.platform}/${host.arch}.`);
        const env = buildEnv(stateDir);
        fs2.mkdirSync(hfCacheDir, { recursive: true });
        settings = getSettings();
        const targetModel = model || settings.model;
        assertSupportedModel(targetModel);
        const resolvedModel = resolveModelPath(targetModel);
        const localPath = isLocalModelPath(targetModel);
        if (localPath && !fs2.existsSync(resolvedModel)) {
          throw new Error(`Local model path does not exist: ${resolvedModel}`);
        }
        const { dir: venvDir, python: venvPython, marker } = runtimeFor(targetModel);
        const uvBin = await ensureUvBinary(env);
        if (forceReinstall && fs2.existsSync(venvDir)) {
          await stopWorker({ forceShared: true });
          fs2.rmSync(venvDir, { recursive: true, force: true });
        }
        if (!fs2.existsSync(venvPython)) {
          await runCommand(uvBin, ["venv", "--python", "3.12", venvDir], {
            env,
            label: "uv-venv"
          }).catch(async () => {
            await runCommand(uvBin, ["venv", venvDir], { env, label: "uv-venv" });
          });
        }
        setupState = {
          ...setupState,
          phase: "packages",
          message: `Installing ${backendPlan.accelerator} runtime packages\u2026`
        };
        notify("setup_progress");
        if (backendPlan.backend === "mlx") {
          await runCommand(
            uvBin,
            [
              "pip",
              "install",
              "--python",
              venvPython,
              "--upgrade",
              isNemotronModel(targetModel) ? NEMOTRON_PACKAGE : "parakeet-mlx",
              "aiohttp",
              "numpy",
              "imageio-ffmpeg"
            ],
            { env, label: "uv-pip" }
          );
        } else if (backendPlan.backend === "onnx-cuda") {
          try {
            await runCommand(
              uvBin,
              [
                "pip",
                "install",
                "--python",
                venvPython,
                "--upgrade",
                "onnx-asr[gpu,hub]",
                "aiohttp",
                "numpy",
                "imageio-ffmpeg"
              ],
              { env, label: "uv-pip-cuda" }
            );
          } catch (gpuErr) {
            appendLog(
              `CUDA runtime wheel unavailable (${gpuErr instanceof Error ? gpuErr.message : String(gpuErr)}); falling back to CPU ONNX runtime\u2026`
            );
            await runCommand(
              uvBin,
              [
                "pip",
                "install",
                "--python",
                venvPython,
                "--upgrade",
                "onnx-asr[cpu,hub]",
                "aiohttp",
                "numpy",
                "imageio-ffmpeg"
              ],
              { env, label: "uv-pip-cpu" }
            );
          }
        } else {
          await runCommand(
            uvBin,
            [
              "pip",
              "install",
              "--python",
              venvPython,
              "--upgrade",
              "onnx-asr[cpu,hub]",
              "aiohttp",
              "numpy",
              "imageio-ffmpeg"
            ],
            { env, label: "uv-pip-cpu" }
          );
        }
        if (!findBinary("ffmpeg", stateDir)) {
          fs2.mkdirSync(binDir, { recursive: true });
          const ffmpegDest = path2.join(binDir, isWin ? "ffmpeg.exe" : "ffmpeg");
          await runCommand(
            venvPython,
            [
              "-c",
              `import os, shutil, imageio_ffmpeg; src = imageio_ffmpeg.get_ffmpeg_exe(); dst = ${JSON.stringify(ffmpegDest)}; (os.path.exists(dst) or (shutil.copy2(src, dst) if os.name == 'nt' else os.symlink(src, dst))); print("FFMPEG_SHIM_OK", dst)`
            ],
            { env, label: "ffmpeg-shim" }
          );
        }
        setupState = {
          ...setupState,
          phase: "download",
          message: localPath ? `Verifying local model at ${resolvedModel}\u2026` : `Downloading ${targetModel}\u2026`
        };
        notify("setup_progress");
        if (backendPlan.backend === "mlx") {
          await runCommand(
            venvPython,
            [
              "-c",
              isNemotronModel(targetModel) ? 'from mlx_audio.stt import load; import sys; load(sys.argv[1], strict=True); print("MODEL_DOWNLOAD_OK")' : 'from parakeet_mlx import from_pretrained; import sys; from_pretrained(sys.argv[1]); print("MODEL_DOWNLOAD_OK")',
              resolvedModel
            ],
            { env, label: "model-download" }
          );
        } else {
          const loadSnippet = localPath ? `import onnx_asr; inferred = "nemo-parakeet-tdt-0.6b-v2" if "v2" in ${JSON.stringify(resolvedModel)}.lower() else "nemo-parakeet-tdt-0.6b-v3"; onnx_asr.load_model(inferred, path=${JSON.stringify(resolvedModel)}, quantization="int8"); print("MODEL_DOWNLOAD_OK")` : `import onnx_asr; onnx_asr.load_model(${JSON.stringify(resolvedModel)}, quantization="int8"); print("MODEL_DOWNLOAD_OK")`;
          await runCommand(venvPython, ["-c", loadSnippet], {
            env,
            label: "model-download"
          });
        }
        setupState = {
          ...setupState,
          phase: "starting",
          message: "Starting resident dictation worker\u2026"
        };
        notify("setup_progress");
        if (marker) fs2.writeFileSync(marker, NEMOTRON_PACKAGE + "\n", { mode: 384 });
        await stopWorker({ forceShared: true });
        settings = saveSettings(stateDir, { ...getSettings(), model: targetModel }, pluginConfig, backendPlan.backend);
        await startWorker({ waitForReady: true });
        setupState = {
          ...setupState,
          running: false,
          phase: "ready",
          message: `Ready with ${targetModel}`,
          error: null,
          finishedAt: Date.now()
        };
        notify("setup_complete");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        appendLog(`Setup failed: ${message}`);
        setupState = {
          ...setupState,
          running: false,
          phase: "error",
          message: "Setup failed",
          error: message,
          finishedAt: Date.now()
        };
        notify("setup_error");
        throw err;
      }
    }).finally(() => {
      setupInFlight = null;
    });
    return setupInFlight;
  }
  async function deleteCache() {
    await stopWorker({ forceShared: true });
    const before = dirSizeBytes(hfCacheDir);
    if (fs2.existsSync(hfCacheDir)) {
      fs2.rmSync(hfCacheDir, { recursive: true, force: true });
    }
    fs2.mkdirSync(hfCacheDir, { recursive: true });
    appendLog(`Removed model cache (${before} bytes freed).`);
    notify("cache_deleted");
    return { freedBytes: before };
  }
  async function updateSettings(patch) {
    if (patch.model) assertSupportedModel(patch.model.trim());
    if (setupState.running && patch.model && patch.model !== settings.model) throw new Error("Setup is already running.");
    const prevModel = getSettings().model;
    if (patch.model && patch.model !== prevModel) await stopWorker({ forceShared: true });
    settings = saveSettings(stateDir, { ...settings, ...patch }, pluginConfig, backendPlan.backend);
    notify("settings_saved");
    if (patch.model && patch.model !== prevModel) {
      if (isVenvInstalled() && isModelCached(settings.model)) await startWorker({ waitForReady: true });
    }
    return settings;
  }
  async function transcribeBatch({ buffer, fileName = "audio.webm", mime = "audio/webm", timeoutMs = 9e4, signal }) {
    const health = await fetchWorkerHealth();
    if (!health?.ready || !workerPort || !workerToken) {
      if (isVenvInstalled() && isModelCached(settings.model) && settings.autoStart) {
        await startWorker({ waitForReady: true });
      } else {
        throw new Error(
          "Local dictation worker is not running. Open NVIDIA Voice (Unofficial Beta) in Control UI to set up or start it (no cloud fallback used)."
        );
      }
    }
    const res = await loopbackRequest({
      port: workerPort,
      method: "POST",
      reqPath: "/transcribe",
      headers: {
        Authorization: `Bearer ${workerToken}`,
        "Content-Type": mime || "application/octet-stream",
        "Content-Length": String(buffer.length),
        "X-Audio-Filename": fileName || "audio.webm"
      },
      body: buffer,
      timeoutMs,
      signal
    });
    const payload = res.json || {};
    if (!res.ok) {
      throw new Error(payload.error || `Local dictation worker error (HTTP ${res.status})`);
    }
    return {
      text: typeof payload.text === "string" ? payload.text : "",
      model: payload.model || settings.model,
      elapsedMs: payload.elapsedMs ?? 0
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
      model: workerModel || resolveModelPath(settings.model)
    };
  }
  async function prepareRealtimeEndpoint() {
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
  async function ensureRealtimeEndpoint({ signal } = {}) {
    signal?.throwIfAborted();
    realtimeInFlight ??= prepareRealtimeEndpoint().finally(() => {
      realtimeInFlight = void 0;
    });
    if (!signal) return realtimeInFlight;
    const abort = Promise.withResolvers();
    const listener = addAbortListener(signal, () => abort.reject(signal.reason));
    try {
      return await Promise.race([realtimeInFlight, abort.promise]);
    } finally {
      listener[Symbol.dispose]();
    }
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
    isModelCached
  };
}

// src/install.mjs
async function prepareDictationInstall(manager, stillApproved = () => true) {
  const { settings: { model, autoStart }, installed, host, setup } = await manager.getStatus();
  if (!stillApproved()) return;
  if (!autoStart) throw new Error("Automatic worker start is disabled. Start NVIDIA Voice manually.");
  if (installed && !setup.running) {
    await manager.startWorker({ waitForReady: true });
  } else {
    if (!host.supported) throw new Error(`Unsupported platform: ${host.platform}/${host.arch}.`);
    if (!host.enoughDisk) throw new Error(`NVIDIA Voice requires ${host.minDiskGb} GiB free disk space.`);
    if (!host.enoughRam) throw new Error(`NVIDIA Voice requires ${host.minRamGb} GiB RAM.`);
    await manager.runSetup({ model });
  }
  const status = await manager.getStatus();
  if (!status.installed || !status.worker.ready || status.settings.model !== model || status.worker.model !== resolveModelPath(model)) {
    throw new Error(status.worker.error || `NVIDIA Voice is not ready for ${model}. Check the setup log.`);
  }
  return model;
}
var pluginId = "openclaw-parakeet";
var provider = "parakeet-local";
var pending = /* @__PURE__ */ new Set();
function matchesRequest(request, version) {
  return request && typeof request === "object" && !Array.isArray(request) && Object.keys(request).length === 3 && request.provider === provider && typeof request.id === "string" && request.id.trim() && typeof version === "string" && version.trim() && request.version === version;
}
function selected(config) {
  const plugins = config?.plugins;
  const entry = plugins?.entries?.[pluginId];
  return entry?.enabled === true && plugins.enabled !== false && !plugins.deny?.includes(pluginId) && (!plugins.allow?.length || plugins.allow.includes(pluginId)) && entry.config?.autoStart !== false && config.talk?.transcription?.provider === provider;
}
async function consumeDictationInstall(api, manager, isCurrent) {
  const request = api.pluginConfig?.dictationInstallRequest;
  if (!matchesRequest(request, api.version) || !api.runtime?.config?.mutateConfigFile) return;
  const { id } = request;
  if (pending.has(id)) return;
  pending.add(id);
  try {
    await claimAndPrepare(api, manager, isCurrent, id);
  } finally {
    pending.delete(id);
  }
}
async function claimAndPrepare(api, manager, isCurrent, id) {
  const superseded = new Error("Dictation install request no longer current");
  let receipt;
  try {
    receipt = await api.runtime.config.mutateConfigFile({
      afterWrite: { mode: "none", reason: "Consume NVIDIA Voice setup request without restarting the worker service" },
      mutate(draft) {
        const config = draft.plugins?.entries?.[pluginId]?.config;
        const live = config?.dictationInstallRequest;
        if (!isCurrent() || !matchesRequest(live, api.version) || live.id !== id) throw superseded;
        delete config.dictationInstallRequest;
        return selected(draft) && selected(api.config) && manager.getSettings().autoStart;
      }
    });
  } catch (error) {
    if (error === superseded) return;
    throw error;
  }
  if (receipt.result !== true || !isCurrent() || !selected(receipt.nextConfig)) return;
  await prepareDictationInstall(manager, () => isCurrent() && selected(api.runtime.config.current()));
}

// src/index.mjs
var configSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    dictationInstallRequest: {
      type: "object",
      additionalProperties: false,
      required: ["id", "provider", "version"],
      properties: {
        id: { type: "string", pattern: "\\S" },
        provider: { type: "string", pattern: "\\S" },
        version: { type: "string", pattern: "\\S" }
      }
    },
    stateDir: { type: "string", minLength: 1, pattern: "^/" },
    model: { type: "string" },
    autoStart: { type: "boolean", default: true },
    workerPort: { type: "integer", minimum: 0, maximum: 65535, default: 0 },
    maxQueueDepth: { type: "integer", minimum: 1, maximum: 16, default: 4 }
  }
};
function encodeJson(value) {
  return { json: JSON.stringify(value) };
}
function applySettingsPostProcess(rawText, settings) {
  return postProcessTranscript(rawText, {
    dictionary: settings.dictionary,
    collapseWhitespace: settings.cleanup?.collapseWhitespace !== false,
    removeFillers: Boolean(settings.cleanup?.removeFillers),
    stripTrailingPeriod: Boolean(settings.cleanup?.stripTrailingPeriod)
  });
}
function createPlugin({ managerFactory } = {}) {
  const feature = defineFeaturePlugin({
    contract,
    name: "NVIDIA Voice (Unofficial Beta)",
    description: "Local speech-to-text. On supported gateways, Install selects chat dictation and downloads the runtime and model. Older gateways or recovery: Pages \u2192 NVIDIA Voice \u2192 Download & Activate. Independent community plugin; not affiliated with NVIDIA.",
    setup(api, events) {
      const pluginConfig = api.pluginConfig || {};
      const stateDir = resolveStateDir(pluginConfig);
      const manager = (managerFactory || createWorkerManager)({
        stateDir,
        pluginConfig,
        onChange: (payload) => events.emit("changed", payload)
      });
      let routingStore;
      const backups = () => routingStore ??= api.runtime.state.openKeyedStore({ namespace: "dictation-routing", maxEntries: 1 });
      async function getStatus() {
        const [status, backup] = await Promise.all([manager.getStatus(), backups().lookup("previous")]);
        return { ...status, settings: { ...status.settings, providerBackup: backup ?? null } };
      }
      let generation = 0;
      api.registerService({
        id: "openclaw-parakeet:worker",
        start() {
          const run = generation;
          if (pluginConfig.dictationInstallRequest !== void 0) {
            consumeDictationInstall(api, manager, () => run === generation).catch((error) => {
              api.logger?.warn?.(`NVIDIA Voice install setup failed: ${error.message}. Retry from Pages \u2192 NVIDIA Voice.`);
            });
            return;
          }
          const current = manager.getSettings();
          if (current.autoStart && manager.isVenvInstalled() && manager.isModelCached(current.model)) {
            manager.startWorker({ waitForReady: false }).catch((err) => {
              api.logger?.warn?.(
                `openclaw-parakeet autoStart skipped: ${err instanceof Error ? err.message : String(err)}`
              );
            });
          }
        },
        async stop() {
          generation++;
          await manager.stopWorker();
        }
      });
      const selectedModel = manager.getSettings().model;
      api.registerMediaUnderstandingProvider({
        id: "parakeet-local",
        capabilities: ["audio"],
        defaultModels: { audio: selectedModel },
        resolveAuth: () => ({
          kind: "none",
          source: "openclaw-parakeet loopback no-auth"
        }),
        async transcribeAudio(req) {
          const settings = manager.getSettings();
          const result = await manager.transcribeBatch({
            buffer: req.buffer,
            fileName: req.fileName,
            mime: req.mime,
            timeoutMs: req.timeoutMs || 9e4,
            signal: req.signal
          });
          return {
            text: applySettingsPostProcess(result.text, settings),
            model: result.model || settings.model
          };
        }
      });
      api.registerRealtimeTranscriptionProvider(({ createRealtimeTranscriptionWebSocketSession }) => ({
        id: "parakeet-local",
        label: "NVIDIA Voice (Unofficial Beta)",
        local: true,
        aliases: ["parakeet", "local-dictation"],
        defaultModel: selectedModel,
        isConfigured: () => Boolean(manager.getRealtimeEndpoint()),
        isConfiguredAsync: async () => {
          if (manager.getRealtimeEndpoint()) return true;
          const current = manager.getSettings();
          return Boolean(manager.isVenvInstalled() && manager.isModelCached(current.model));
        },
        createSession: (req) => {
          manager.getSettings();
          const startup = new AbortController();
          let initialConnect;
          let initialEndpoint;
          let started = false;
          let closing = false;
          async function requireEndpoint(options) {
            const endpoint = await manager.ensureRealtimeEndpoint(options);
            if (!endpoint) {
              throw new Error(
                "Local dictation is not set up yet. Open NVIDIA Voice (Unofficial Beta) under Pages and click Download & Activate."
              );
            }
            return endpoint;
          }
          const session = createRealtimeTranscriptionWebSocketSession({
            providerId: "parakeet-local",
            callbacks: req,
            url: async () => (initialEndpoint ?? await requireEndpoint()).url,
            headers: async () => {
              if (initialEndpoint) {
                const { headers } = initialEndpoint;
                initialEndpoint = void 0;
                return headers;
              }
              const endpoint = manager.getRealtimeEndpoint() || await manager.ensureRealtimeEndpoint();
              return endpoint ? endpoint.headers : {};
            },
            connectTimeoutMessage: "Local dictation worker connection timeout",
            reconnectLimitMessage: "Local dictation worker reconnect limit reached",
            sendAudio: (audio, transport) => {
              const frameBytes = 2 * 8e3;
              for (let offset = 0; offset < audio.length; offset += frameBytes) {
                transport.sendJson({
                  message_type: "input_audio_chunk",
                  encoding: "g711_ulaw",
                  sample_rate: 8e3,
                  audio_base_64: audio.subarray(offset, offset + frameBytes).toString("base64")
                });
              }
            },
            onClose: (transport) => {
              closing = true;
              transport.sendJson({
                message_type: "input_audio_chunk",
                encoding: "g711_ulaw",
                sample_rate: 8e3,
                audio_base_64: "",
                commit: true
              });
            },
            onMessage: (event, transport) => {
              if (event.message_type === "session_started") {
                if (event.stop_ack !== true) {
                  transport.failConnect(new Error("The local dictation worker is out of date. Restart the worker in NVIDIA Voice (Unofficial Beta)."));
                  return;
                }
                closing = false;
                transport.markReady();
                return;
              }
              if (event.message_type === "error" || typeof event.error === "string") {
                const err = new Error(event.error || "Local dictation realtime error");
                if (!transport.isReady()) {
                  transport.failConnect(err);
                } else {
                  req.onError?.(err);
                }
                return;
              }
              if (event.message_type === "partial_transcript" && event.text) {
                const partialText = applySettingsPostProcess(event.text, manager.getSettings());
                if (partialText) req.onPartial?.(partialText);
                return;
              }
              if (event.message_type === "committed_transcript") {
                const finalText = applySettingsPostProcess(event.text || "", manager.getSettings());
                if (finalText) {
                  req.onTranscript?.(finalText);
                }
                if (closing && event.reason === "stop") {
                  transport.closeNow();
                }
              }
            }
          });
          async function connectWhenReady() {
            try {
              req.assertCurrent?.();
              const endpoint = await requireEndpoint({ signal: startup.signal });
              startup.signal.throwIfAborted();
              req.assertCurrent?.();
              initialEndpoint = endpoint;
            } catch (error) {
              if (startup.signal.aborted) return;
              req.onError?.(error);
              throw error;
            }
            started = true;
            return session.connect();
          }
          return {
            connect: () => started ? session.connect() : initialConnect ??= connectWhenReady(),
            sendAudio: (audio) => session.sendAudio(audio),
            close() {
              startup.abort();
              initialEndpoint = void 0;
              session.close();
            },
            isConnected: () => session.isConnected()
          };
        }
      }));
      const pendingUploads = /* @__PURE__ */ new Map();
      const pruneUploads = () => {
        const cutoff = Date.now() - 12e4;
        for (const [id, entry] of pendingUploads.entries()) {
          if (entry.updatedAt < cutoff) pendingUploads.delete(id);
        }
      };
      return {
        async status() {
          return encodeJson(await getStatus());
        },
        async logs(input) {
          return encodeJson({ lines: manager.getLogs(input?.lines ?? 120) });
        },
        async setup(input) {
          const status = await manager.getStatus();
          if (!status.setup.running && !input?.forceReinstall && status.installed && (!input?.model || input.model === status.settings.model)) {
            if (!status.worker.ready) await manager.startWorker({ waitForReady: true });
            return encodeJson(await getStatus());
          }
          if (!status.setup.running) {
            manager.runSetup({
              model: input?.model,
              forceReinstall: Boolean(input?.forceReinstall)
            }).catch(() => {
            });
          }
          await new Promise((r) => setTimeout(r, 150));
          return encodeJson(await getStatus());
        },
        async worker_control(input) {
          if (input.action === "start") {
            await manager.startWorker({ waitForReady: true });
          } else if (input.action === "stop") {
            await manager.stopWorker({ forceShared: true });
          } else if (input.action === "restart") {
            await manager.restartWorker({ forceShared: true });
          }
          return encodeJson(await getStatus());
        },
        async save_settings(input) {
          await manager.updateSettings({
            ...input.model !== void 0 ? { model: input.model } : {},
            ...input.autoStart !== void 0 ? { autoStart: input.autoStart } : {},
            ...input.cleanup !== void 0 ? { cleanup: input.cleanup } : {},
            ...input.dictionary !== void 0 ? { dictionary: input.dictionary } : {}
          });
          return encodeJson(await getStatus());
        },
        async delete_cache() {
          const res = await manager.deleteCache();
          const status = await getStatus();
          return encodeJson({ ...res, status });
        },
        async record_provider_backup(input) {
          const parsed = input.backupJson === null ? null : JSON.parse(input.backupJson);
          if (parsed === null) await backups().delete("previous");
          else await backups().register("previous", parsed);
          return encodeJson(await getStatus());
        },
        async test_upload_chunk(input) {
          pruneUploads();
          const { uploadId, index, total, chunkBase64, mime } = input;
          let entry = pendingUploads.get(uploadId);
          if (!entry) {
            if (pendingUploads.size >= 8) {
              const oldest = pendingUploads.keys().next().value;
              if (oldest) pendingUploads.delete(oldest);
            }
            entry = {
              chunks: new Array(total).fill(null),
              total,
              mime: mime || "audio/webm",
              bytes: 0,
              updatedAt: Date.now()
            };
            pendingUploads.set(uploadId, entry);
          }
          if (index >= entry.total) {
            throw new Error("Chunk index out of range");
          }
          const buf = Buffer.from(chunkBase64, "base64");
          entry.bytes += buf.byteLength;
          if (entry.bytes > 10 * 1024 * 1024) {
            pendingUploads.delete(uploadId);
            throw new Error("Test recording exceeds 10 MB limit");
          }
          entry.chunks[index] = buf;
          entry.updatedAt = Date.now();
          return encodeJson({ ok: true, received: index + 1, total: entry.total });
        },
        async test_transcribe(input) {
          const entry = pendingUploads.get(input.uploadId);
          pendingUploads.delete(input.uploadId);
          if (!entry || entry.chunks.some((c) => c === null)) {
            throw new Error("Test recording upload is incomplete or expired");
          }
          const buffer = Buffer.concat(entry.chunks);
          const startedAt = Date.now();
          const settings = manager.getSettings();
          const ext = entry.mime.includes("mp4") ? "m4a" : entry.mime.includes("ogg") ? "ogg" : "webm";
          const result = await manager.transcribeBatch({
            buffer,
            fileName: `mic-test.${ext}`,
            mime: entry.mime,
            timeoutMs: 6e4
          });
          return encodeJson({
            text: applySettingsPostProcess(result.text || "", settings),
            latencyMs: Date.now() - startedAt,
            model: result.model || settings.model
          });
        }
      };
    }
  });
  Object.defineProperty(feature, "configSchema", {
    get: () => buildJsonPluginConfigSchema(configSchema)
  });
  getToolPluginMetadata(feature).configSchema = configSchema;
  return feature;
}
var index_default = createPlugin();
export {
  createPlugin,
  index_default as default
};
