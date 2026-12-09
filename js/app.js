// LiveSpeaking — arayüz ve oturum yönetimi.

import { ME, LANGS, SCENES, RATES, DEFAULT_MODEL, PRESET_VOICE, langByCode, sceneById, buildInstruction } from './config.js';
import { settings, saveSettings, usage, saveUsage, loadHistory, saveHistory } from './store.js';
import { DEV, liveEndpoint, effectiveKey } from './dev.js';
import { LiveSession, CHUNK_MS } from './live-session.js';
import { AudioEngine } from './audio.js';

const $ = (id) => document.getElementById(id);
const app = $('app');
const now = () => performance.now();

// Yönler: 'out' = ben konuşuyorum (Türkçe → yabancı), 'in' = karşı taraf konuşuyor (yabancı → Türkçe).
const DIRS = ['out', 'in'];
const OTHER = { out: 'in', in: 'out' };
// Hangi düğme hangi yönleri dinler.
const NEEDS = { auto: ['out', 'in'], me: ['out'], them: ['in'] };

// Açık oturum, kimse konuşmasa da ücret işletir; bu yüzden boşta kalan dinleme kapatılır.
const IDLE_STOP_MS = 2 * 60 * 1000; // bu kadar süre konuşma olmazsa dinlemeyi kapat
const HIDDEN_STOP_MS = 30 * 1000; // uygulama arka plandayken bu kadar bekle, sonra kapat
const HEALTHY_SESSION_MS = 20 * 1000;
// Mikrofon çekildikten sonra model cümlenin sonunu çevirebilsin diye sessizlik akıtılan süre.
// (Gerçek API'de son yazı, konuşma bittikten 2,5 sn kadar sonra geliyor.)
const DRAIN_MIN_MS = 3000;
const DRAIN_QUIET_MS = 1500;
const DRAIN_MAX_MS = 10000;

const state = {
  mode: null, // null | 'auto' | 'me' | 'them'
  entries: loadHistory().map((e) => ({ ...e, visible: true, final: true })),
  sessions: { out: null, in: null },
  open: { out: null, in: null }, // o yönde hâlâ yazılmakta olan balon
  voiced: { out: null, in: null }, // o yönde en son seslendirilen balon
  activityAt: { out: 0, in: 0 }, // o yönden en son yazı ya da konuşma sesi gelen an
  failures: 0,
  lastSpeechAt: 0,
  error: '',
};

const audio = new AudioEngine();
const lang = () => langByCode(settings.lang);
const scene = () => sceneById(settings.scene);
const hasKey = () => Boolean(settings.apiKey) || Boolean(DEV.mock);
const needs = (dir) => Boolean(state.mode) && NEEDS[state.mode].includes(dir);

// ───────────────────────── Dinlemeyi başlat / değiştir / durdur ─────────────────────────

async function setMode(next) {
  if (next === state.mode) {
    stop();
    return;
  }
  if (!hasKey()) {
    openSettings();
    return;
  }

  audio.unlock(); // dokunma olayının içinde olmalı
  navigator.vibrate?.(8);
  state.mode = next;
  state.error = '';
  state.failures = 0;
  state.lastSpeechAt = now();
  renderChrome();

  try {
    await audio.startMic();
  } catch (err) {
    if (state.mode === next) {
      state.mode = null;
      fail(micProblem(err));
    }
    return;
  }
  if (state.mode !== next) {
    if (!state.mode) audio.stopMic();
    return;
  }

  for (const dir of DIRS) {
    if (needs(dir)) ensureSession(dir);
    else release(dir);
  }
  keepScreenOn(true);
  renderChrome();
}

function stop({ immediately = false } = {}) {
  if (!state.mode && !audio.micOn) return;
  state.mode = null;
  audio.stopMic();
  setLevel(0);
  for (const dir of DIRS) release(dir, { immediately });
  keepScreenOn(false);
  saveUsage();
  renderChrome();
}

// Bir yönün oturumunu bırakır: hemen kapatır ya da önce yarım kalan çeviriyi bitirtir.
function release(dir, { immediately = false } = {}) {
  const session = state.sessions[dir];
  if (!session) return;
  if (immediately || session.state !== 'ready') {
    state.sessions[dir] = null;
    session.close();
  } else {
    drain(dir, session);
  }
}

// Model sesi gerçek zamanlı işler: konuşma bitince giriş kesilirse cümlenin sonu çevrilmez.
// Bu yüzden bir süre sessizlik akıtılır, çeviri bitince bağlantı kapatılır.
function drain(dir, session) {
  if (session.draining) return;
  session.draining = true;
  const startedAt = now();
  const timer = setInterval(() => {
    const t = now();
    const reused = !session.draining; // kullanıcı bu yönü yeniden açtı
    const replaced = state.sessions[dir] !== session;
    const quietFor = t - Math.max(state.activityAt[dir], startedAt);
    const finished = t - startedAt > DRAIN_MIN_MS && quietFor > DRAIN_QUIET_MS && !audio.players[dir]?.playing;
    if (reused || replaced || finished || t - startedAt > DRAIN_MAX_MS) {
      clearInterval(timer);
      if (!reused && !replaced) {
        state.sessions[dir] = null;
        session.close();
        renderChrome();
      }
      return;
    }
    session.sendSilence();
    usage.inSec += CHUNK_MS / 1000;
  }, CHUNK_MS);
}

function fail(message) {
  state.error = message;
  stop({ immediately: true });
  renderChrome();
  toast(message, 'error');
}

// ───────────────────────── Çeviri oturumları ─────────────────────────

function ensureSession(dir) {
  const existing = state.sessions[dir];
  if (existing?.isOpen) {
    existing.draining = false;
    return existing;
  }
  const l = lang();
  const session = new LiveSession(
    {
      endpoint: liveEndpoint(),
      apiKey: effectiveKey(settings.apiKey),
      model: settings.model || DEFAULT_MODEL,
      target: dir === 'out' ? l.code : ME.code,
      instruction: buildInstruction(dir, l, scene()),
      voiceName: settings.ownVoice ? undefined : PRESET_VOICE,
    },
    {
      onReady: renderChrome,
      onInput: (text, code) => heard(dir, text, code),
      onOutput: (text) => translated(dir, text),
      onAudio: (pcm, rate) => spoken(dir, pcm, rate),
      onTurnComplete: () => {
        if (state.open[dir]) state.open[dir].turnDone = true;
      },
      onInterrupted: () => audio.players[dir]?.stop(),
      onClose: (info) => sessionClosed(dir, session, info),
    },
  );
  state.sessions[dir] = session;
  session.connect();
  return session;
}

function sessionClosed(dir, session, info) {
  if (state.sessions[dir] !== session) return; // yerine yenisi açılmış
  state.sessions[dir] = null;
  if (info.byUs || !needs(dir)) {
    renderChrome();
    return;
  }

  const problem = diagnose(info);
  const wasHealthy = info.livedMs > HEALTHY_SESSION_MS;
  // Google bağlantıyı yaklaşık 10 dakikada bir kapatır; bu olağandır, sessizce yeniden bağlan.
  if (!problem.fatal && (wasHealthy || state.failures < 2)) {
    if (!wasHealthy) state.failures++;
    setTimeout(
      () => {
        if (needs(dir) && !state.sessions[dir]) ensureSession(dir);
        renderChrome();
      },
      wasHealthy ? 0 : 700,
    );
    renderChrome();
    return;
  }
  fail(problem.text);
}

function diagnose({ reason, timedOut }) {
  const r = reason.toLowerCase();
  if (!navigator.onLine) return { fatal: true, text: 'İnternet bağlantısı yok.' };
  if (/api key|api_key|unauthenticated|permission/.test(r)) {
    return { fatal: true, text: 'API anahtarı geçersiz. Ayarlardan kontrol et.' };
  }
  if (/quota|exceeded|exhausted|billing/.test(r)) {
    return { fatal: true, text: 'Kullanım kotası doldu. Biraz sonra yeniden dene.' };
  }
  if (/not found|not supported|unsupported/.test(r)) {
    return { fatal: true, text: 'Çeviri modeli bu anahtarla kullanılamıyor (Ayarlar → Gelişmiş).' };
  }
  if (timedOut) return { fatal: false, text: 'Sunucu yanıt vermedi. Bağlantını kontrol edip yeniden dene.' };
  return { fatal: false, text: reason ? `Bağlantı kesildi: ${reason}` : 'Bağlantı kesildi. Yeniden dene.' };
}

function restartSessions() {
  for (const dir of DIRS) {
    const session = state.sessions[dir];
    state.sessions[dir] = null;
    session?.close();
    closeEntry(dir);
  }
  audio.stopPlayback();
  if (state.mode) for (const dir of NEEDS[state.mode]) ensureSession(dir);
  renderChrome();
}

// ───────────────────────── Mikrofon → oturumlar ─────────────────────────

audio.onchunk = (b64, rms) => {
  const mode = state.mode;
  if (!mode) return;
  setLevel(rms);
  usage.wallSec += CHUNK_MS / 1000;
  for (const dir of NEEDS[mode]) {
    const session = state.sessions[dir];
    if (!session) continue;
    // Otomatik kipte iki yön de mikrofonu dinler. Bir yönün çevirisi hoparlörden çıkarken
    // öbür yön onu duyarsa geri çevirir; bu yüzden o sırada öbür yöne mikrofon yerine
    // sessizlik gönderilir. (Çeviren yönün kendisi sorun değil: model kendi hedef dilini
    // duyunca sessiz kalır.) İki yön aynı anda konuşuyorsa biri yanılıyordur; hangisi
    // olduğu belli olana dek ikisi de dinlemeyi sürdürür ki söz kaçmasın.
    const othersTurn = audio.players[OTHER[dir]]?.audible && !audio.players[dir]?.audible;
    if (mode === 'auto' && othersTurn) session.sendSilence();
    else session.sendAudio(b64);
    usage.inSec += CHUNK_MS / 1000;
  }
};

audio.onmiclost = () => fail('Mikrofon bağlantısı kesildi.');

function micProblem(err) {
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Mikrofon izni verilmedi. Tarayıcı ayarlarından izin ver.';
    case 'NotFoundError':
      return 'Mikrofon bulunamadı.';
    case 'NotReadableError':
      return 'Mikrofonu başka bir uygulama kullanıyor.';
    case 'InsecureContext':
      return 'Mikrofon yalnızca güvenli (https) bağlantıda çalışır.';
    default:
      return 'Mikrofon başlatılamadı.';
  }
}

function playerOf(dir) {
  const player = audio.player(dir);
  if (!player.hooked) {
    player.hooked = true;
    player.onchange = () => {
      renderStatus();
      renderEntries();
    };
  }
  return player;
}

// ───────────────────────── Konuşma balonları ─────────────────────────

let sequence = 0;

function openEntry(dir) {
  let entry = state.open[dir];
  if (!entry) {
    entry = {
      id: `${Date.now()}-${++sequence}`,
      dir,
      lang: settings.lang,
      src: '',
      dst: '',
      at: Date.now(),
      visible: false,
      final: false,
      turnDone: false,
    };
    state.entries.push(entry);
    state.open[dir] = entry;
  }
  entry.touched = now();
  state.lastSpeechAt = now();
  return entry;
}

// ── İki oturumun birbirini denetlemesi ──
//
// Model, kısa ya da iki dilde benzer duyulan sözlerde ("Günaydın" / "Good morning") dili
// karıştırabiliyor: zaten hedef dilde olan sözü yabancı sanıp "çeviriyor". Gerçek API'de
// kısa cümlelerin yaklaşık onda birinde görüldü. Öbür oturum aynı sesi dinlediği için
// bunu yakalamak mümkün: iki yönün son birkaç saniyede duyduğu ve söylediği sözcükler tutulur.
const MEMORY_MS = 8000;
const recent = { out: { heard: [], said: [] }, in: { heard: [], said: [] } };
const wordsOf = (text) => text.toLocaleLowerCase('tr').match(/[\p{L}\p{N}]+/gu) || [];

function remember(dir, kind, text) {
  const list = recent[dir][kind];
  const t = now();
  for (const word of wordsOf(text)) list.push({ word, at: t });
  while (list.length && t - list[0].at > MEMORY_MS) list.shift();
}

/** `text` içindeki sözcüklerin ne kadarı listede (son birkaç saniyede) geçiyor? 0..1 */
function overlap(text, list) {
  const mine = wordsOf(text);
  if (mine.length < 2) return 0; // tek sözcük rastlantı olabilir
  const t = now();
  const theirs = new Set(list.filter((item) => t - item.at <= MEMORY_MS).map((item) => item.word));
  return mine.filter((word) => theirs.has(word)).length / mine.length;
}

// Yineleme: bu yönün "çevirisi", öbür oturumun duyduğu sözün aynısı. Demek ki söz zaten
// bu yönün hedef dilindeydi ve çevrilecek bir şey yoktu.
const isRepetition = (dir, entry) => overlap(entry.dst, recent[OTHER[dir]].heard) >= 0.6;
// Yankı: bu yönün duyduğu söz, öbür yönün az önce seslendirdiği çevirinin aynısı.
const isEcho = (dir, entry) => overlap(entry.src, recent[OTHER[dir]].said) >= 0.7;

function discard(dir, entry) {
  entry.bogus = true;
  entry.visible = false;
  recent[dir].said.length = 0; // yanlış çeviri, öbür yön için "yankı" ölçütü olmasın
  audio.players[dir]?.stop();
}

// Modelin duyduğu söz (yazıya dökülmüş hâli).
function heard(dir, text, code) {
  remember(dir, 'heard', text);
  const target = dir === 'out' ? settings.lang : ME.code;
  const spokenLang = (code || '').toLowerCase().split('-')[0];
  // Hedef dilde duyulan söz: hoparlör yankısı ya da öbür kişinin konuşması. Model bunu çevirmez.
  if (spokenLang && spokenLang === target) return;
  const entry = openEntry(dir);
  entry.src += text;
  state.activityAt[dir] = now();
  if (entry.bogus) return;
  if (isEcho(dir, entry)) {
    discard(dir, entry);
  } else if (spokenLang || state.mode !== 'auto') {
    // Otomatik kipte iki oturum da aynı sesi duyar. Dil bilgisi gelmediyse,
    // hangisinin çevireceği belli olana dek balonu gösterme.
    entry.visible = true;
  }
  renderEntries();
}

// Çevirinin yazısı.
function translated(dir, text) {
  const entry = openEntry(dir);
  entry.dst += text;
  state.activityAt[dir] = now();
  if (entry.bogus) return;
  if (isRepetition(dir, entry)) {
    discard(dir, entry);
  } else {
    remember(dir, 'said', text);
    entry.visible = true;
  }
  renderEntries();
}

// Modelden gelen ses. Oturum açık kaldıkça kesintisiz akar; söz yokken sessizliktir.
function spoken(dir, pcm, rate) {
  usage.outSec += pcm.length / rate; // sessizlik dahil: akışın tamamı ücretlendirilir
  if (state.open[dir]?.bogus) return; // yineleme ya da yankı: seslendirme
  if (!playerOf(dir).enqueue(pcm, rate)) return;
  state.voiced[dir] = openEntry(dir);
  state.activityAt[dir] = now();
}

function closeEntry(dir) {
  const entry = state.open[dir];
  if (!entry) return;
  state.open[dir] = null;
  entry.final = true;
  if (!entry.visible || !(entry.src.trim() || entry.dst.trim())) {
    state.entries.splice(state.entries.indexOf(entry), 1);
  } else {
    saveHistory(state.entries);
  }
  renderEntries();
}

// Düzenli bakım: biten balonları kapat, boşta kalan dinlemeyi durdur.
setInterval(() => {
  const t = now();
  for (const dir of DIRS) {
    const entry = state.open[dir];
    if (!entry || audio.players[dir]?.playing) continue;
    // Ayıklanan (yineleme/yankı) balon çabuk kapanır ki ardından gelen gerçek söz ona karışmasın.
    const limit = entry.bogus ? 1200 : entry.turnDone ? 900 : entry.visible ? 3000 : 5000;
    if (t - entry.touched > limit) closeEntry(dir);
  }
  if (state.mode && t - state.lastSpeechAt > IDLE_STOP_MS) {
    stop();
    toast('Bir süredir konuşma yok, dinleme durduruldu.');
  }
}, 400);

setInterval(saveUsage, 10000);

// ───────────────────────── Çizim: balonlar ─────────────────────────

const clean = (text) => text.replace(/\s+/g, ' ').trim();
const lists = { chat: new Map(), them: new Map(), me: new Map() };
let paintQueued = false;

function renderEntries() {
  if (paintQueued) return;
  paintQueued = true;
  setTimeout(paintEntries, 40);
}

function paintEntries() {
  paintQueued = false;
  const visible = state.entries.filter((e) => e.visible);
  app.classList.toggle('has-entries', visible.length > 0);
  if (settings.view === 'chat') {
    sync($('chat'), lists.chat, visible, buildBubble, updateBubble);
  } else {
    // Üst yarı: karşı tarafın dili. Alt yarı: Türkçe.
    sync($('listThem'), lists.them, visible.map((e) => lineFor(e, 'them')).filter(Boolean), buildLine, updateLine);
    sync($('listMe'), lists.me, visible.map((e) => lineFor(e, 'me')).filter(Boolean), buildLine, updateLine);
  }
}

function sync(container, nodes, items, build, update) {
  const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 90;
  const seen = new Set();
  for (const item of items) {
    seen.add(item.id);
    let node = nodes.get(item.id);
    if (!node) {
      node = build(item);
      nodes.set(item.id, node);
      container.append(node);
    }
    update(node, item);
  }
  for (const [id, node] of nodes) {
    if (!seen.has(id)) {
      node.remove();
      nodes.delete(id);
    }
  }
  if (atBottom) container.scrollTop = container.scrollHeight;
}

function buildBubble(entry) {
  const node = document.createElement('article');
  node.className = `entry ${entry.dir}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const src = document.createElement('div');
  src.className = 'src';
  src.dir = 'auto';
  src.lang = entry.dir === 'out' ? ME.code : entry.lang;
  const dst = document.createElement('div');
  dst.className = 'dst';
  dst.dir = 'auto';
  dst.lang = entry.dir === 'out' ? entry.lang : ME.code;
  bubble.append(src, dst);
  node.append(bubble);
  node.parts = { src, dst };
  return node;
}

function updateBubble(node, entry) {
  const src = clean(entry.src);
  const dst = clean(entry.dst);
  if (node.parts.src.textContent !== src) node.parts.src.textContent = src;
  if (dst) {
    if (node.parts.dst.textContent !== dst) node.parts.dst.textContent = dst;
  } else if (!entry.final && !node.parts.dst.firstElementChild) {
    node.parts.dst.innerHTML = '<span class="dots" aria-label="Çevriliyor"><i></i><i></i><i></i></span>';
  } else if (entry.final) {
    node.parts.dst.textContent = '';
  }
  node.classList.toggle('speaking', isSpeaking(entry));
}

// Karşılıklı görünümde her yarı yalnızca kendi dilindeki metni gösterir.
function lineFor(entry, side) {
  const foreign = entry.dir === 'out' ? entry.dst : entry.src;
  const turkish = entry.dir === 'out' ? entry.src : entry.dst;
  const text = clean(side === 'them' ? foreign : turkish);
  if (!text) return null;
  // 'heard': bu kişiye söylenen (çeviri, büyük). 'own': bu kişinin kendi sözü (küçük).
  const heardBySide = (side === 'them') === (entry.dir === 'out');
  return { id: entry.id, text, kind: heardBySide ? 'heard' : 'own', lang: side === 'them' ? entry.lang : ME.code };
}

function buildLine(item) {
  const node = document.createElement('p');
  node.className = `line ${item.kind}`;
  node.dir = 'auto';
  node.lang = item.lang;
  return node;
}

function updateLine(node, item) {
  if (node.textContent !== item.text) node.textContent = item.text;
}

function isSpeaking(entry) {
  return state.voiced[entry.dir] === entry && Boolean(audio.players[entry.dir]?.playing);
}

// ───────────────────────── Çizim: düğmeler, durum ─────────────────────────

function renderChrome() {
  const l = lang();
  const s = scene();
  $('langFlag').textContent = l.flag;
  $('langName').textContent = l.name;
  $('sceneIcon').textContent = s.icon;
  $('sceneName').textContent = s.short || s.name;
  for (const el of document.querySelectorAll('[data-bind]')) el.textContent = l[el.dataset.bind];
  for (const button of document.querySelectorAll('.talk')) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === state.mode));
  }
  if (state.mode) app.dataset.active = state.mode;
  else delete app.dataset.active;

  app.dataset.view = settings.view;
  $('viewBtn').setAttribute('aria-pressed', String(settings.view === 'face'));
  $('chat').hidden = settings.view !== 'chat';
  $('face').hidden = settings.view !== 'face';
  $('listThem').dataset.empty = l.waiting;
  $('listMe').dataset.empty = 'Çeviri burada görünecek';

  const ready = hasKey();
  $('emptyTitle').textContent = ready ? 'Konuşmaya hazır' : 'Hoş geldin';
  $('emptyText').textContent = ready
    ? 'Ortadaki düğmeye dokun. İki tarafı da dinler, konuşulanı anında sesli çevirir.'
    : 'Başlamak için ücretsiz bir Gemini API anahtarı gerekiyor. Bir kez girmen yeterli.';
  $('keyCta').hidden = ready;
  $('tips').hidden = !ready;

  renderStatus();
}

function renderStatus() {
  const l = lang();
  let kind = 'idle';
  let text = hasKey() ? 'Hazır' : 'API anahtarı gerekli';
  const speaking = DIRS.some((dir) => audio.players[dir]?.playing);

  if (state.mode) {
    const connecting = NEEDS[state.mode].some((dir) => state.sessions[dir]?.state !== 'ready');
    if (connecting) {
      kind = 'connecting';
      text = 'Bağlanıyor…';
    } else if (speaking) {
      kind = 'speaking';
      text = 'Çeviri okunuyor';
    } else {
      kind = 'listening';
      text = {
        auto: `Dinliyor · Türkçe ⇄ ${l.name}`,
        me: `Seni dinliyor · Türkçe → ${l.name}`,
        them: `Karşı tarafı dinliyor · ${l.name} → Türkçe`,
      }[state.mode];
    }
  } else if (state.error) {
    kind = 'error';
    text = state.error;
  } else if (speaking || DIRS.some((dir) => state.sessions[dir]?.draining)) {
    kind = 'speaking';
    text = 'Çeviri tamamlanıyor…';
  }

  $('status').dataset.kind = kind;
  $('statusText').textContent = text;
  app.dataset.phase = kind;
}

let shownLevel = 0;
function setLevel(rms) {
  // Konuşma sesi kabaca 0.02–0.25 RMS aralığındadır; 0..1'e yay ve inişi yumuşat.
  const target = Math.min(1, Math.max(0, (rms - 0.008) * 7));
  shownLevel = target > shownLevel ? target : shownLevel * 0.7 + target * 0.3;
  app.style.setProperty('--level', shownLevel.toFixed(3));
}

let toastTimer;
function toast(text, kind = 'info') {
  const el = $('toast');
  el.textContent = text;
  el.dataset.kind = kind;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), kind === 'error' ? 5500 : 3200);
}

// ───────────────────────── Ekran açık kalsın / arka plan ─────────────────────────

let wakeLock = null;
async function keepScreenOn(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    } else if (!on && wakeLock) {
      await wakeLock.release();
    }
  } catch {
    // Pil tasarrufu kipinde reddedilebilir; önemli değil.
  }
}

let hiddenTimer;
document.addEventListener('visibilitychange', () => {
  clearTimeout(hiddenTimer);
  if (document.hidden) {
    // Telefon cebe konduysa boşuna dinleyip kota harcamasın.
    hiddenTimer = setTimeout(() => {
      if (document.hidden && state.mode) stop({ immediately: true });
    }, HIDDEN_STOP_MS);
  } else if (state.mode) {
    audio.unlock();
    keepScreenOn(true);
  }
});

window.addEventListener('offline', () => {
  if (state.mode) fail('İnternet bağlantısı kesildi.');
});
window.addEventListener('pagehide', saveUsage);

// ───────────────────────── Paneller ─────────────────────────

function openSheet(dialog) {
  if (!dialog.open) dialog.showModal();
}

for (const dialog of document.querySelectorAll('dialog.sheet')) {
  // Panelin dışına (karartılmış alana) dokununca kapat.
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    const inside =
      event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    if (!inside) dialog.close();
  });
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
}

function option(className, icon, name, extra, checked, onPick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.setAttribute('role', 'radio');
  button.setAttribute('aria-checked', String(checked));
  const iconEl = document.createElement('span');
  iconEl.className = 'o-flag';
  iconEl.textContent = icon;
  const nameEl = document.createElement('span');
  nameEl.className = 'o-name';
  nameEl.textContent = name;
  button.append(iconEl, nameEl);
  if (extra) {
    const extraEl = document.createElement('span');
    extraEl.className = 'o-native';
    extraEl.textContent = extra;
    button.append(extraEl);
  }
  button.addEventListener('click', onPick);
  return button;
}

$('langBtn').addEventListener('click', () => {
  $('langList').replaceChildren(
    ...LANGS.map((l) =>
      option('option', l.flag, l.name, l.native, l.code === settings.lang, () => {
        $('langSheet').close();
        if (l.code === settings.lang) return;
        settings.lang = l.code;
        saveSettings();
        restartSessions();
      }),
    ),
  );
  openSheet($('langSheet'));
});

$('sceneBtn').addEventListener('click', () => {
  $('sceneList').replaceChildren(
    ...SCENES.map((s) =>
      option('tile', s.icon, s.name, '', s.id === settings.scene, () => {
        $('sceneSheet').close();
        if (s.id === settings.scene) return;
        settings.scene = s.id;
        saveSettings();
        restartSessions();
      }),
    ),
  );
  openSheet($('sceneSheet'));
});

$('viewBtn').addEventListener('click', () => {
  settings.view = settings.view === 'chat' ? 'face' : 'chat';
  saveSettings();
  renderChrome();
  paintEntries();
  for (const id of ['chat', 'listThem', 'listMe']) $(id).scrollTop = $(id).scrollHeight;
});

for (const button of document.querySelectorAll('.talk')) {
  button.addEventListener('click', () => setMode(button.dataset.mode));
}

// ───────────────────────── Ayarlar ─────────────────────────

function openSettings() {
  $('apiKey').value = settings.apiKey;
  $('ownVoice').checked = settings.ownVoice;
  $('model').value = settings.model;
  renderUsage();
  openSheet($('settingsSheet'));
  if (!settings.apiKey) $('apiKey').focus();
}

function renderUsage() {
  const clock = (sec) => {
    const total = Math.round(sec);
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  };
  const cost = (usage.inSec / 60) * RATES.inputPerMin + (usage.outSec / 60) * RATES.outputPerMin;
  $('useTime').textContent = clock(usage.wallSec);
  $('useCost').textContent = `$${cost.toFixed(2)}`;
}

function keyStatus(text, kind = '') {
  $('keyStatus').textContent = text;
  $('keyStatus').dataset.kind = kind;
}

async function verifyKey(key) {
  if (DEV.mock) return 'ok';
  try {
    const model = encodeURIComponent(settings.model || DEFAULT_MODEL);
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}`, {
      headers: { 'x-goog-api-key': key },
    });
    if (res.ok) return 'ok';
    if (res.status === 404) return 'model';
    if ([400, 401, 403].includes(res.status)) return 'bad';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

$('keyForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const key = $('apiKey').value.trim();
  settings.apiKey = key;
  saveSettings();
  state.error = '';
  restartSessions();
  if (!key) {
    keyStatus('Anahtar silindi.');
    return;
  }
  $('keySave').disabled = true;
  keyStatus('Doğrulanıyor…');
  const result = await verifyKey(key);
  $('keySave').disabled = false;
  if (result === 'ok') keyStatus('Anahtar doğrulandı ✓ Artık kullanabilirsin.', 'ok');
  else if (result === 'bad') keyStatus('Bu anahtar geçersiz görünüyor. Kopyalarken eksik kalmış olabilir.', 'error');
  else if (result === 'model') keyStatus('Anahtar kaydedildi, ancak çeviri modeli bulunamadı (Gelişmiş bölümüne bak).', 'error');
  else keyStatus('Anahtar kaydedildi (şu an doğrulanamadı).');
});

$('ownVoice').addEventListener('change', (event) => {
  settings.ownVoice = event.target.checked;
  saveSettings();
  restartSessions();
});

$('model').addEventListener('change', (event) => {
  settings.model = event.target.value.trim().replace(/^models\//, '') || DEFAULT_MODEL;
  event.target.value = settings.model;
  saveSettings();
  restartSessions();
});

$('resetUsage').addEventListener('click', () => {
  usage.inSec = 0;
  usage.outSec = 0;
  usage.wallSec = 0;
  saveUsage();
  renderUsage();
});

$('clearHistory').addEventListener('click', () => {
  state.entries = [];
  state.open = { out: null, in: null };
  state.voiced = { out: null, in: null };
  saveHistory(state.entries);
  paintEntries();
  $('settingsSheet').close();
  toast('Konuşma temizlendi.');
});

$('settingsBtn').addEventListener('click', openSettings);
$('keyCta').addEventListener('click', openSettings);

// ───────────────────────── Başlangıç ─────────────────────────

renderChrome();
paintEntries();
$('chat').scrollTop = $('chat').scrollHeight;

if ('serviceWorker' in navigator && !DEV.mock) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
