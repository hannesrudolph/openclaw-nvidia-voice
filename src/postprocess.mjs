/**
 * FluidVoice-inspired transcript post-processing:
 * custom dictionary replacements + whitespace/punctuation/filler cleanup.
 */

const FILLER_PATTERN = /\b(?:um+|uh+|erm+|hmm+)\b[,.]?\s*/gi;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeDictionaryEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const seen = new Set();
  const normalized = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const from = typeof raw.from === 'string' ? raw.from.trim() : '';
    const to = typeof raw.to === 'string' ? raw.to.trim() : '';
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

export function applyCustomDictionary(text, entries) {
  if (typeof text !== 'string' || !text) return '';
  const rules = normalizeDictionaryEntries(entries);
  if (rules.length === 0) return text;
  // Apply longer phrases first so multi-word terms win over sub-words.
  const ordered = [...rules].sort((a, b) => b.from.length - a.from.length);
  let out = text;
  for (const rule of ordered) {
    const escaped = escapeRegex(rule.from);
    const pattern = rule.wholeWord ? `\\b${escaped}\\b` : escaped;
    const flags = rule.caseSensitive ? 'g' : 'gi';
    out = out.replace(new RegExp(pattern, flags), () => rule.to);
  }
  return out;
}

export function postProcessTranscript(rawText, options = {}) {
  if (typeof rawText !== 'string') return '';
  // The ASR decoder can emit its unknown-token sentinel, including long runs.
  // Remove only that reserved token; preserve other bracketed/dictated text.
  let text = rawText.replace(/(?:<unk>)+/g, ' ');
  if (!text.trim()) return '';

  if (options.removeFillers) {
    text = text.replace(FILLER_PATTERN, '');
  }

  if (Array.isArray(options.dictionary) && options.dictionary.length > 0) {
    text = applyCustomDictionary(text, options.dictionary);
  }

  if (options.collapseWhitespace !== false) {
    text = text.replace(/\s+/g, ' ').trim();
  } else if (options.trimWhitespace !== false) {
    text = text.trim();
  }

  if (
    options.stripTrailingPeriod &&
    text.endsWith('.') &&
    !text.endsWith('...') &&
    text.length <= 120 &&
    !text.includes('\n') &&
    !/[.!?]\s+\S/.test(text.slice(0, -1))
  ) {
    text = text.slice(0, -1);
  }

  return text;
}
