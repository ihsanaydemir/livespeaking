// Ayarlar, konuşma geçmişi ve kullanım sayacı: yalnızca bu cihazda (localStorage) saklanır.

import { DEFAULT_MODEL } from './config.js';
import { DEV } from './dev.js';

// Sahte sunucuyla yapılan denemeler gerçek geçmişe ve sayaca karışmasın.
const NS = DEV.mock ? 'livespeaking.mock' : 'livespeaking';
const KEYS = { settings: `${NS}.settings`, history: `${NS}.history`, usage: `${NS}.usage` };
const HISTORY_LIMIT = 150;

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? { ...fallback, ...JSON.parse(raw) } : { ...fallback };
  } catch {
    return { ...fallback };
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Gizli sekme ya da dolu depolama: sessizce geç, uygulama çalışmaya devam eder.
  }
}

export const settings = read(KEYS.settings, {
  apiKey: '',
  lang: 'en',
  scene: 'general',
  view: 'chat',
  model: DEFAULT_MODEL,
  ownVoice: true,
});

export function saveSettings() {
  write(KEYS.settings, settings);
}

// inSec / outSec: Google'a giden ve gelen ses süresi (ücretin dayanağı).
// wallSec: dinlemenin açık kaldığı süre.
export const usage = read(KEYS.usage, { inSec: 0, outSec: 0, wallSec: 0 });

export function saveUsage() {
  write(KEYS.usage, usage);
}

export function loadHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(KEYS.history) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveHistory(entries) {
  const list = entries
    .filter((e) => e.visible && (e.src || e.dst))
    .slice(-HISTORY_LIMIT)
    .map(({ id, dir, lang, src, dst, at }) => ({ id, dir, lang, src, dst, at }));
  write(KEYS.history, list);
}
