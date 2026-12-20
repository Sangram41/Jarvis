/* J.A.R.V.I.S v4.0 // STARK EDITION CORE
 * - Unified Locked Voice Everywhere (/tts/speak + zero-symbol speech cleaner)
 * - Live Lens + Integrated Multi-Turn Visual Chat & Voice Q&A
 * - Iron Man Holographic Info Popup Cards (Photo + Summary + YouTube + Images)
 * - Persistent Local Vault (IndexedDB + localStorage mirror) + Cross-Device Account Sync
 * - Schedule & Reminders with Spoken Alerts + Proactive Entry Greeting + Companion/Debate Mode
 * - Mobile Native App Deep-Links (Android intents/URIs) + Apps Directory
 * - Full Mail Diagnostics/Briefing + Cyber Security Shield + Smart VAD Whisper Mic
 */

const API = (typeof window !== 'undefined' && window.location.origin && window.location.origin !== 'null')
  ? window.location.origin
  : 'http://localhost:8000';

const CAM_BYPASS_TOKEN = 'TTCAMTOKENTT';
const SETTINGS_KEY = 'jarvis_v4_settings';
const BYOK_KEY = 'jarvis_v4_byok';
const AUTH_KEY = 'jarvis_v4_auth';
const MIRROR_KEY = 'jarvis_v4_mirror';

const DEFAULT_SETTINGS = {
  voice: 'en-GB-RyanNeural',
  ttsEngine: 'auto',
  rate: 5,
  pitch: -2,
  voiceInterrupt: true,
  forceWhisperMic: true,
  wakeWord: false,
  proactiveGreeting: true,
  debateMode: false,
  ttsEnabled: true,
  localOnly: true,
};

const APP_DIRECTORY = [
  { key: 'youtube', name: 'YouTube', mobileUri: 'vnd.youtube://', webUrl: 'https://www.youtube.com', type: 'APP' },
  { key: 'whatsapp', name: 'WhatsApp', mobileUri: 'whatsapp://send', webUrl: 'https://web.whatsapp.com', type: 'APP' },
  { key: 'instagram', name: 'Instagram', mobileUri: 'instagram://app', webUrl: 'https://www.instagram.com', type: 'APP' },
  { key: 'spotify', name: 'Spotify', mobileUri: 'spotify://', webUrl: 'https://open.spotify.com', type: 'APP' },
  { key: 'gmail', name: 'Gmail', mobileUri: 'googlegmail://', webUrl: 'https://mail.google.com', type: 'APP' },
  { key: 'maps', name: 'Maps', mobileUri: 'geo:0,0?q=', webUrl: 'https://maps.google.com', type: 'APP' },
  { key: 'phone', name: 'Phone', mobileUri: 'tel:', webUrl: 'tel:', type: 'NATIVE' },
  { key: 'messages', name: 'SMS', mobileUri: 'sms:', webUrl: 'sms:', type: 'NATIVE' },
  { key: 'telegram', name: 'Telegram', mobileUri: 'tg://', webUrl: 'https://web.telegram.org', type: 'APP' },
  { key: 'github', name: 'GitHub', mobileUri: 'https://github.com', webUrl: 'https://github.com', type: 'WEB' },
  { key: 'netflix', name: 'Netflix', mobileUri: 'nflx://', webUrl: 'https://www.netflix.com', type: 'APP' },
  { key: 'linkedin', name: 'LinkedIn', mobileUri: 'linkedin://', webUrl: 'https://www.linkedin.com', type: 'APP' },
  { key: 'x', name: 'X / Twitter', mobileUri: 'twitter://', webUrl: 'https://x.com', type: 'APP' },
  { key: 'google', name: 'Google', mobileUri: 'https://www.google.com', webUrl: 'https://www.google.com', type: 'WEB' },
];

let settings = { ...DEFAULT_SETTINGS };
let byok = { groq: '', tavily: '', mailHost: 'imap.gmail.com', mailUser: '', mailPass: '' };
let auth = { username: '', token: '' };

let currentSessionId = null;
let currentMessages = [];
let memoryNotes = '';
let scheduleItems = [];
let contactsCache = [];
let lensMessages = [];
let lastLensFrame = null;

let isStreaming = false;
let activeController = null;
let ttsPlayer = null;
let recognition = null;
let mediaRecorder = null;
let recordedChunks = [];
let isListening = false;
let micCallback = null;
let vadAudioCtx = null;
let vadRaf = null;
let activeStream = null;
let camFacingMode = 'environment';
let liveLensTimer = null;
let liveLensRunning = false;
let deferredInstallPrompt = null;
let lastDraft = null;
let greetingDone = false;
let lastThreatCount = 0;

// Wake-Word
let wakeRecognition = null;
let wakeState = 'off';
let wakeRestartTimer = null;
let wakeCmdTimer = null;
let audioCtxForChime = null;

const $ = (id) => document.getElementById(id);
const isMobile = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');

/* ==================== PERSISTENT STORAGE (INDEXEDDB + LOCALSTORAGE MIRROR) ==================== */
const JarvisVault = {
  db: null,
  async init() {
    return new Promise((resolve) => {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open('JarvisStarkVaultV4', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        ['sessions', 'contacts', 'schedule', 'meta'].forEach((name) => {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
        });
      };
      req.onsuccess = (e) => { this.db = e.target.result; resolve(this.db); };
      req.onerror = () => resolve(null);
    });
  },
  async put(store, value) {
    if (!this.db) return;
    return new Promise((resolve) => {
      const tx = this.db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  },
  async getAll(store) {
    if (!this.db) return [];
    return new Promise((resolve) => {
      const tx = this.db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  },
  async del(store, key) {
    if (!this.db) return;
    return new Promise((resolve) => {
      const tx = this.db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  },
  async clear(store) {
    if (!this.db) return;
    return new Promise((resolve) => {
      const tx = this.db.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  },
};

function saveMirrorBackup() {
  try {
    localStorage.setItem(MIRROR_KEY, JSON.stringify({
      currentSessionId,
      currentMessages: currentMessages.slice(-40),
      memoryNotes,
      scheduleItems,
      contactsCache,
    }));
  } catch (_) {}
}

function loadMirrorBackup() {
  try { return JSON.parse(localStorage.getItem(MIRROR_KEY) || 'null'); } catch (_) { return null; }
}

/* ==================== ZERO-SYMBOL SPEECH CLEANER & LOCKED VOICE PLAYER ==================== */
function cleanTextForSpeech(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' I have placed the code on your screen. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/^[\s]*[-*+•▪▸►]+\s+/gm, '')
    .replace(/[—–|/_\\~^<>#*\[\]{}@+=]+/g, ' ')
    .replace(/[^A-Za-z0-9\s.,?!':;\-]/g, ' ')
    .replace(/\s*-\s+/g, ', ')
    .replace(/([.,?!])\1+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickBestBrowserVoice() {
  if (!('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices() || [];
  if (!voices.length) return null;
  const wantFemale = /(sonia|libby|ava)/i.test(settings.voice || '');
  const score = (v) => {
    const n = (v.name || '').toLowerCase();
    const l = (v.lang || '').toLowerCase();
    let s = 0;
    if (l.startsWith('en-gb')) s += 55;
    else if (l.startsWith('en')) s += 20;
    else return -100;
    if (wantFemale && /(female|sonia|libby|samantha|victoria)/i.test(n)) s += 30;
    if (!wantFemale && /(ryan|daniel|arthur|oliver|thomas|george|male|brian)/i.test(n)) s += 30;
    if (/espeak|compact/i.test(n)) s -= 20;
    return s;
  };
  return [...voices].sort((a, b) => score(b) - score(a))[0] || null;
}

class TTSPlayer {
  constructor() {
    this.queue = [];
    this.playing = false;
    this.stopped = false;
    this.enabled = true;
    this.hadOutput = false;
    this.onDone = null;
    this.audio = document.createElement('audio');
    this.audio.preload = 'auto';
  }
  unlock() {
    const silent = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
    this.audio.src = silent;
    const p = this.audio.play();
    if (p) p.catch(() => {});
  }
  enqueue(b64) {
    if (!this.enabled || this.stopped || !b64) return;
    this.hadOutput = true;
    this.queue.push({ type: 'mp3', data: b64 });
    if (!this.playing) this._loop();
  }
  enqueueBrowserFallback(text) {
    if (!this.enabled || this.stopped || !text || settings.ttsEngine === 'edge' || !('speechSynthesis' in window)) return;
    const clean = cleanTextForSpeech(text);
    if (!clean) return;
    this.hadOutput = true;
    const chunks = clean.match(/[^.!?\n]+[.!?\n]*/g) || [clean];
    chunks.forEach((c) => { if (c.trim()) this.queue.push({ type: 'speech', text: c.trim() }); });
    if (!this.playing) this._loop();
  }
  stop() {
    this.stopped = true;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    if ('speechSynthesis' in window) { try { window.speechSynthesis.cancel(); } catch (_) {} }
    this.queue = [];
    this.playing = false;
    if ($('arc-reactor')) $('arc-reactor').classList.remove('speaking');
    if (typeof this.onDone === 'function') this.onDone();
  }
  reset() {
    this.stopped = true;
    this.hadOutput = false;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    if ('speechSynthesis' in window) { try { window.speechSynthesis.cancel(); } catch (_) {} }
    this.queue = [];
    this.playing = false;
    this.stopped = false;
  }
  async _loop() {
    this.playing = true;
    if ($('arc-reactor')) $('arc-reactor').classList.add('speaking');
    while (this.queue.length > 0 && !this.stopped) {
      const seg = this.queue.shift();
      if (seg.type === 'mp3') {
        await new Promise((resolve) => {
          this.audio.src = 'data:audio/mp3;base64,' + seg.data;
          this.audio.onended = resolve;
          this.audio.onerror = resolve;
          const p = this.audio.play();
          if (p) p.catch(resolve);
        });
      } else {
        await new Promise((resolve) => {
          if (!('speechSynthesis' in window) || this.stopped) return resolve();
          const utt = new SpeechSynthesisUtterance(seg.text);
          const v = pickBestBrowserVoice();
          if (v) utt.voice = v;
          utt.rate = Math.max(0.78, Math.min(1.35, 1 + (Number(settings.rate) || 0) / 100));
          utt.pitch = Math.max(0.72, Math.min(1.25, 1 + (Number(settings.pitch) || 0) / 25));
          let doneFlag = false;
          const done = () => { if (doneFlag) return; doneFlag = true; clearTimeout(t); resolve(); };
          const t = setTimeout(done, Math.max(4000, seg.text.length * 110));
          utt.onend = done; utt.onerror = done;
          try { window.speechSynthesis.speak(utt); } catch (_) { done(); }
        });
      }
    }
    this.playing = false;
    if ($('arc-reactor')) $('arc-reactor').classList.remove('speaking');
    if (typeof this.onDone === 'function') this.onDone();
  }
}

/* ONE UNIFIED VOICE CALL USED EVERYWHERE (Console, Lens, Mail, Schedule, Greeting, Security) */
async function speakUnified(text) {
  if (!settings.ttsEnabled || !ttsPlayer) return;
  const clean = cleanTextForSpeech(text);
  if (!clean) return;
  ttsPlayer.unlock();
  if (settings.ttsEngine === 'browser') {
    ttsPlayer.enqueueBrowserFallback(clean);
    return;
  }
  try {
    const r = await fetch(`${API}/tts/speak`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: clean,
        voice: settings.voice,
        rate: formatRate(settings.rate),
        pitch: formatPitch(settings.pitch),
        tts_engine: settings.ttsEngine || 'auto',
      }),
    });
    const d = await r.json();
    if (d.audio) ttsPlayer.enqueue(d.audio);
    else if (d.fallback) ttsPlayer.enqueueBrowserFallback(d.text || clean);
  } catch (_) {
    ttsPlayer.enqueueBrowserFallback(clean);
  }
}

function playChime() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtxForChime) audioCtxForChime = new AC();
    if (audioCtxForChime.state === 'suspended') audioCtxForChime.resume().catch(() => {});
    const now = audioCtxForChime.currentTime;
    const osc = audioCtxForChime.createOscillator();
    const g = audioCtxForChime.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(580, now);
    osc.frequency.exponentialRampToValueAtTime(1040, now + 0.12);
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.1, now + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
    osc.connect(g); g.connect(audioCtxForChime.destination);
    osc.start(now); osc.stop(now + 0.22);
  } catch (_) {}
}

/* ==================== HELPERS ==================== */
function showToast(msg, ms = 3600) {
  const stack = $('toast-container');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = String(s || '');
  return div.innerHTML;
}

function renderMarkdownSafe(raw) {
  const parts = String(raw || '').split(/(```[\s\S]*?```)/g);
  return parts.map((part) => {
    if (part.startsWith('```') && part.endsWith('```')) {
      const inner = part.slice(3, -3);
      const nl = inner.indexOf('\n');
      const lang = nl > -1 ? inner.slice(0, nl).trim() || 'code' : 'code';
      const code = nl > -1 ? inner.slice(nl + 1) : inner;
      return `<div class="code-block-wrap"><div class="code-block-head"><span>${escapeHtml(lang.toUpperCase())}</span><button class="copy-code-btn" type="button">COPY</button></div><pre><code>${escapeHtml(code)}</code></pre></div>`;
    }
    return escapeHtml(part)
      .replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\n/g, '<br>');
  }).join('');
}

function formatRate(v) { const n = Number(v) || 0; return (n >= 0 ? '+' : '') + n + '%'; }
function formatPitch(v) { const n = Number(v) || 0; return (n >= 0 ? '+' : '') + n + 'Hz'; }

function buildAuthHeaders(extra = {}) {
  const h = { ...extra };
  if (byok.groq) h['X-Groq-Key'] = byok.groq;
  if (byok.tavily) h['X-Tavily-Key'] = byok.tavily;
  if (byok.mailHost) h['X-Mail-Host'] = byok.mailHost;
  if (byok.mailUser) h['X-Mail-User'] = byok.mailUser;
  if (byok.mailPass) h['X-Mail-Pass'] = byok.mailPass;
  if (auth.token) h['Authorization'] = `Bearer ${auth.token}`;
  h['X-Local-Only'] = settings.localOnly ? '1' : '0';
  return h;
}

function buildMemoryContext() {
  const lines = [];
  if (memoryNotes.trim()) lines.push(`Personal Notes:\n${memoryNotes.trim()}`);
  const upcoming = scheduleItems.filter((s) => !s.done).slice(0, 6);
  if (upcoming.length) {
    lines.push('Upcoming Schedule:\n' + upcoming.map((s) => `- ${s.title} at ${s.time ? new Date(s.time).toLocaleString() : 'unscheduled'}`).join('\n'));
  }
  return lines.join('\n\n');
}

/* ==================== CONFIG & NAVIGATION ==================== */
function loadLocalConfig() {
  try { settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; } catch (_) {}
  try { byok = { ...byok, ...JSON.parse(localStorage.getItem(BYOK_KEY) || '{}') }; } catch (_) {}
  try { auth = { ...auth, ...JSON.parse(localStorage.getItem(AUTH_KEY) || '{}') }; } catch (_) {}

  if ($('tts-engine-select')) $('tts-engine-select').value = settings.ttsEngine || 'auto';
  if ($('rate-slider')) $('rate-slider').value = settings.rate;
  if ($('rate-val')) $('rate-val').textContent = formatRate(settings.rate);
  if ($('pitch-slider')) $('pitch-slider').value = settings.pitch;
  if ($('pitch-val')) $('pitch-val').textContent = formatPitch(settings.pitch);
  if ($('toggle-wake-word')) $('toggle-wake-word').checked = Boolean(settings.wakeWord);
  if ($('toggle-whisper-mic')) $('toggle-whisper-mic').checked = settings.forceWhisperMic !== false;
  if ($('toggle-voice-interrupt')) $('toggle-voice-interrupt').checked = settings.voiceInterrupt !== false;
  if ($('toggle-proactive-greeting')) $('toggle-proactive-greeting').checked = settings.proactiveGreeting !== false;
  if ($('toggle-debate-mode')) $('toggle-debate-mode').checked = Boolean(settings.debateMode);
  if ($('tts-btn')) $('tts-btn').classList.toggle('tts-active', settings.ttsEnabled);

  if ($('mail-host')) $('mail-host').value = byok.mailHost || 'imap.gmail.com';
  if ($('mail-user')) $('mail-user').value = byok.mailUser || '';
  if ($('mail-pass')) $('mail-pass').value = byok.mailPass || '';
  if ($('byok-groq')) $('byok-groq').value = byok.groq || '';
  if ($('byok-tavily')) $('byok-tavily').value = byok.tavily || '';
  updateAuthUI();
}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
}

function switchPage(page) {
  document.querySelectorAll('.hud-page').forEach((p) => p.classList.remove('active'));
  document.querySelectorAll('.nav-tab[data-page]').forEach((b) => b.classList.remove('active'));
  if ($(`page-${page}`)) $(`page-${page}`).classList.add('active');
  if ($(`nav-${page}`)) $(`nav-${page}`).classList.add('active');
  if (page === 'brain') renderScheduleUI();
  if (page === 'hub') { renderAppDirectory(); refreshContactsUI(); refreshSecurityAudit(); }
  if (page === 'vault') refreshSessionsUI();
}

/* ==================== APPS & NATIVE DEEP-LINK LAUNCHER ==================== */
function renderAppDirectory() {
  const grid = $('app-directory-grid');
  if (!grid) return;
  if ($('device-mode-tag')) $('device-mode-tag').textContent = isMobile() ? 'MOBILE NATIVE' : 'DESKTOP WEB';
  grid.innerHTML = APP_DIRECTORY.map((a) => `
    <button class="app-tile" data-appkey="${a.key}">
      <span>${escapeHtml(a.name)}</span>
      <small>${isMobile() ? a.type : 'LAUNCH'}</small>
    </button>`).join('');
  grid.querySelectorAll('[data-appkey]').forEach((b) => {
    b.addEventListener('click', () => launchApp(b.dataset.appkey));
  });
}

function launchApp(query) {
  const q = String(query || '').toLowerCase().trim();
  const app = APP_DIRECTORY.find((a) => a.key === q || a.name.toLowerCase().includes(q) || q.includes(a.key));
  if (!app) {
    const url = q.includes('.') ? (q.startsWith('http') ? q : `https://${q}`) : `https://www.google.com/search?q=${encodeURIComponent(q)}`;
    window.open(url, '_blank', 'noopener');
    return `Opening ${query} now.`;
  }
  if (isMobile() && app.mobileUri && !app.mobileUri.startsWith('http')) {
    // Open native mobile app directly via URI scheme
    window.location.href = app.mobileUri;
    return `Launching the ${app.name} app on your phone.`;
  }
  window.open(app.webUrl, '_blank', 'noopener');
  return `Opening ${app.name} for you.`;
}

/* ==================== IRON MAN HOLOGRAPHIC INTEL POPUP ==================== */
async function maybeAttachHoloCard(query, contentEl) {
  if (!contentEl || query.length < 4) return;
  if (!/^(?:who is|what is|tell me about|explain|show me|where is|history of|about )/i.test(query.trim())) return;
  try {
    const r = await fetch(`${API}/intel/cards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    const d = await r.json();
    if (!d.found || !d.wiki) return;
    const w = d.wiki;
    const card = document.createElement('div');
    card.className = 'holo-card';
    card.innerHTML = `
      ${w.image ? `<img src="${escapeHtml(w.image)}" alt="${escapeHtml(w.title)}" loading="lazy" />` : ''}
      <div class="holo-info">
        <div class="holo-title">${escapeHtml(w.title)}${w.description ? ` — ${escapeHtml(w.description)}` : ''}</div>
        <div class="holo-desc">${escapeHtml(w.extract)}</div>
        <div class="holo-links">
          ${w.url ? `<a class="holo-link" href="${escapeHtml(w.url)}" target="_blank" rel="noopener">WIKI INTEL</a>` : ''}
          <a class="holo-link" href="${escapeHtml(d.youtube_url)}" target="_blank" rel="noopener">VIDEOS</a>
          <a class="holo-link" href="${escapeHtml(d.google_images_url)}" target="_blank" rel="noopener">PHOTOS</a>
        </div>
      </div>`;
    contentEl.appendChild(card);
    $('chat-messages').scrollTop = $('chat-messages').scrollHeight;
  } catch (_) {}
}

/* ==================== CHAT UI & PERSISTENCE ==================== */
function hideWelcome() {
  if ($('welcome-screen')) $('welcome-screen').style.display = 'none';
}

function appendMessageEl(role, rawText) {
  hideWelcome();
  const list = $('chat-messages');
  const wrap = document.createElement('div');
  wrap.className = `message ${role}`;
  const avatar = document.createElement('div');
  avatar.className = 'msg-avatar';
  avatar.textContent = role === 'assistant' ? 'J' : 'U';
  const body = document.createElement('div');
  body.className = 'msg-body';
  const label = document.createElement('div');
  label.className = 'msg-label';
  label.textContent = role === 'assistant' ? 'J.A.R.V.I.S' : 'YOU';
  const content = document.createElement('div');
  content.className = 'msg-content';
  content.innerHTML = renderMarkdownSafe(rawText);
  body.appendChild(label); body.appendChild(content);
  wrap.appendChild(avatar); wrap.appendChild(body);
  list.appendChild(wrap);
  list.scrollTop = list.scrollHeight;
  return content;
}

async function persistCurrentSession() {
  saveMirrorBackup();
  if (!currentMessages.length) return;
  if (!currentSessionId) currentSessionId = 'local-' + Date.now().toString(36);
  const firstUser = currentMessages.find((m) => m.role === 'user');
  await JarvisVault.put('sessions', {
    id: currentSessionId,
    title: firstUser ? firstUser.content.slice(0, 48) : 'Session',
    updatedAt: Date.now(),
    messages: currentMessages,
  });
}

async function refreshSessionsUI() {
  const sessions = (await JarvisVault.getAll('sessions')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if ($('vault-count')) $('vault-count').textContent = String(sessions.length);
  const box = $('session-list');
  if (!box) return;
  if (!sessions.length) { box.innerHTML = '<div class="empty-note">No saved chats yet.</div>'; return; }
  box.innerHTML = '';
  sessions.forEach((s) => {
    const row = document.createElement('div');
    row.className = 'list-row';
    row.style.cursor = 'pointer';
    row.innerHTML = `<div style="min-width:0;flex:1;"><div class="list-row-title">${escapeHtml(s.title)}</div><div class="list-row-meta">${s.messages.length} msgs</div></div><button class="hud-btn sm danger" data-dels="${escapeHtml(s.id)}">X</button>`;
    row.addEventListener('click', (e) => {
      if (e.target.dataset.dels) { e.stopPropagation(); JarvisVault.del('sessions', e.target.dataset.dels).then(refreshSessionsUI); return; }
      currentSessionId = s.id;
      currentMessages = [...(s.messages || [])];
      $('chat-messages').querySelectorAll('.message').forEach((m) => m.remove());
      currentMessages.forEach((m) => appendMessageEl(m.role, m.content));
      saveMirrorBackup();
      switchPage('console');
    });
    box.appendChild(row);
  });
}

function startNewChat() {
  stopActiveStream();
  currentSessionId = 'local-' + Date.now().toString(36);
  currentMessages = [];
  saveMirrorBackup();
  $('chat-messages').querySelectorAll('.message').forEach((m) => m.remove());
  if ($('welcome-screen')) $('welcome-screen').style.display = 'flex';
  switchPage('console');
}

/* ==================== SCHEDULE, REMINDERS & PROACTIVE GREETING ==================== */
async function renderScheduleUI() {
  const list = $('schedule-list');
  if (!list) return;
  if ($('schedule-count')) $('schedule-count').textContent = `${scheduleItems.filter((i) => !i.done).length} ACTIVE`;
  if (!scheduleItems.length) { list.innerHTML = '<div class="empty-note">No scheduled events yet.</div>'; return; }
  list.innerHTML = '';
  scheduleItems.sort((a, b) => (a.time || 9e15) - (b.time || 9e15)).forEach((item) => {
    const row = document.createElement('div');
    row.className = 'list-row';
    const when = item.time ? new Date(item.time).toLocaleString() : 'Anytime';
    row.innerHTML = `<div style="min-width:0;flex:1;"><div class="list-row-title" style="${item.done ? 'text-decoration:line-through;opacity:0.5;' : ''}">${escapeHtml(item.title)}</div><div class="list-row-meta">${escapeHtml(when)}</div></div>
      <div class="btn-row"><button class="hud-btn sm" data-done="${item.id}">${item.done ? 'UNDO' : 'DONE'}</button><button class="hud-btn sm danger" data-delr="${item.id}">X</button></div>`;
    row.addEventListener('click', async (e) => {
      if (e.target.dataset.done) {
        item.done = !item.done;
        await JarvisVault.put('schedule', item);
        saveMirrorBackup(); renderScheduleUI();
      } else if (e.target.dataset.delr) {
        scheduleItems = scheduleItems.filter((x) => x.id !== item.id);
        await JarvisVault.del('schedule', item.id);
        saveMirrorBackup(); renderScheduleUI();
      }
    });
    list.appendChild(row);
  });
}

async function addScheduleItem(title, timeMs) {
  const item = { id: 'sch-' + Date.now(), title: title.trim(), time: timeMs || null, done: false, notified: false };
  scheduleItems.push(item);
  await JarvisVault.put('schedule', item);
  saveMirrorBackup();
  renderScheduleUI();
  return item;
}

function startReminderWatcher() {
  setInterval(async () => {
    const now = Date.now();
    for (const item of scheduleItems) {
      if (!item.done && !item.notified && item.time && item.time <= now) {
        item.notified = true;
        await JarvisVault.put('schedule', item);
        saveMirrorBackup();
        const alertMsg = `Reminder, sir. It is time for ${item.title}.`;
        showToast(alertMsg, 7000);
        if ('Notification' in window && Notification.permission === 'granted') {
          try { new Notification('J.A.R.V.I.S Reminder', { body: item.title }); } catch (_) {}
        }
        speakUnified(alertMsg);
      }
    }
  }, 20000);
}

async function runProactiveBriefing() {
  const h = new Date().getHours();
  const greet = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const activeSched = scheduleItems.filter((s) => !s.done);
  const schedPart = activeSched.length
    ? `You have ${activeSched.length} item${activeSched.length > 1 ? 's' : ''} on your schedule, starting with ${activeSched[0].title}.`
    : 'Your schedule is clear right now.';
  const mailPart = byok.mailUser && byok.mailPass
    ? 'Would you like me to brief you on your emails?'
    : 'Whenever you link your Gmail in Vault, I can brief you on your emails too.';
  const line = `${greet}, sir. ${schedPart} ${mailPart}`;
  appendMessageEl('assistant', line);
  await speakUnified(line);
}

/* ==================== VOICE COMMAND INTERCEPTOR ==================== */
async function tryLocalVoiceCommand(text) {
  const t = text.trim();
  const tl = t.toLowerCase();

  // 1. Open native app / site
  const openMatch = tl.match(/^(?:please\s+)?(?:open|launch|start)\s+(youtube|whatsapp|instagram|spotify|gmail|maps|phone|messages|sms|telegram|github|netflix|linkedin|twitter|x|google)\b/i);
  if (openMatch) {
    const msg = launchApp(openMatch[1]);
    appendMessageEl('user', t);
    appendMessageEl('assistant', msg);
    await speakUnified(msg);
    return true;
  }

  // 2. Schedule / Reminder by voice: "Remind me to study at 8 PM"
  const remMatch = t.match(/^(?:remind me to|add to schedule|schedule)\s+(.+?)(?:\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/i);
  if (remMatch) {
    const title = remMatch[1].trim();
    let timeMs = null;
    if (remMatch[2]) {
      let hr = parseInt(remMatch[2], 10);
      const mn = parseInt(remMatch[3] || '0', 10);
      const ap = (remMatch[4] || '').toLowerCase();
      if (ap === 'pm' && hr < 12) hr += 12;
      if (ap === 'am' && hr === 12) hr = 0;
      const d = new Date(); d.setHours(hr, mn, 0, 0);
      if (d.getTime() < Date.now()) d.setDate(d.getDate() + 1);
      timeMs = d.getTime();
    }
    await addScheduleItem(title, timeMs);
    const reply = timeMs
      ? `Got it. I have scheduled ${title} for ${new Date(timeMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} and I will alert you.`
      : `Added ${title} to your schedule.`;
    appendMessageEl('user', t);
    appendMessageEl('assistant', reply);
    await speakUnified(reply);
    return true;
  }

  // 3. Call someone
  const callMatch = tl.match(/^(?:please\s+)?(?:call|dial|phone)\s+(.+)$/i);
  if (callMatch) {
    appendMessageEl('user', t);
    await triggerCall(callMatch[1].trim());
    return true;
  }

  // 4. Caller lookup
  const lookupMatch = tl.match(/^(?:who is calling|caller lookup|lookup number|identify caller|check number)\s+(.+)$/i);
  if (lookupMatch) {
    switchPage('hub');
    $('caller-input').value = lookupMatch[1].trim();
    await runCallerLookup();
    return true;
  }

  // 5. Mail summary
  if (/(summarize|read|check|tell me about|how many).*(mail|email|inbox)/i.test(tl)) {
    switchPage('hub');
    await runInboxSummary(/unread|alert/i.test(tl));
    return true;
  }

  // 6. Write email
  const mailMatch = t.match(/^(?:write|draft|compose)\s+(?:an?\s+)?(?:e?mail)\s+(?:to\s+([^\s]+@[^\s]+|\S+)\s+)?(?:about\s+|saying\s+)?(.+)$/i);
  if (mailMatch) {
    switchPage('hub');
    $('mail-to').value = (mailMatch[1] && mailMatch[1].includes('@')) ? mailMatch[1] : '';
    $('mail-instruction').value = mailMatch[2] || t;
    await runMailDraft();
    return true;
  }

  // 7. Live Lens
  if (/(open live lens|start live lens|open camera|what is in front of me)/i.test(tl)) {
    switchPage('vision');
    await startWebcam();
    setTimeout(() => askLensQuestion('Identify what is directly in front of the camera in 2 natural sentences.'), 900);
    return true;
  }

  return false;
}

/* ==================== LIVE LENS + INTEGRATED CHAT ==================== */
function appendLensMsg(role, text) {
  const log = $('lens-chat-log');
  if (!log) return;
  const empty = log.querySelector('.empty-note');
  if (empty) empty.remove();
  const el = document.createElement('div');
  el.className = `lens-msg ${role}`;
  el.textContent = text;
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
  return el;
}

async function startWebcam() {
  stopVisualFeed();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { showToast('Camera unavailable.'); return; }
  try {
    activeStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: camFacingMode } }, audio: false });
  } catch (_) {
    activeStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
  }
  $('cam-video').srcObject = activeStream;
  $('video-placeholder').style.display = 'none';
  $('vision-feed-status').textContent = camFacingMode === 'environment' ? 'REAR LENS LIVE' : 'FRONT CAM LIVE';
}

async function flipCamera() {
  camFacingMode = camFacingMode === 'environment' ? 'user' : 'environment';
  if (activeStream) await startWebcam();
}

async function startScreenShare() {
  stopVisualFeed();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) { showToast('Screen share is desktop-only.'); return; }
  try {
    activeStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    $('cam-video').srcObject = activeStream;
    $('video-placeholder').style.display = 'none';
    $('vision-feed-status').textContent = 'SCREEN LIVE';
    activeStream.getVideoTracks()[0].onended = stopVisualFeed;
  } catch (_) {}
}

function stopLiveLens() {
  liveLensRunning = false;
  clearInterval(liveLensTimer);
  liveLensTimer = null;
  if ($('live-lens-btn')) $('live-lens-btn').textContent = 'AUTO SCAN: OFF';
  if ($('lens-scan-line')) $('lens-scan-line').classList.remove('active');
}

async function toggleLiveLens() {
  if (liveLensRunning) { stopLiveLens(); return; }
  if (!activeStream) await startWebcam();
  liveLensRunning = true;
  if ($('live-lens-btn')) $('live-lens-btn').textContent = 'AUTO SCAN: ON';
  if ($('lens-scan-line')) $('lens-scan-line').classList.add('active');
  const tick = () => {
    if (!liveLensRunning || isStreaming || (ttsPlayer && ttsPlayer.playing)) return;
    askLensQuestion('Briefly tell me what is in front of the camera right now in one natural sentence.', true);
  };
  setTimeout(tick, 900);
  liveLensTimer = setInterval(tick, 6000);
}

function stopVisualFeed() {
  stopLiveLens();
  if (activeStream) { activeStream.getTracks().forEach((t) => t.stop()); activeStream = null; }
  if ($('cam-video')) $('cam-video').srcObject = null;
  if ($('video-placeholder')) $('video-placeholder').style.display = '';
  if ($('vision-feed-status')) $('vision-feed-status').textContent = 'STANDBY';
}

function captureFrameBase64() {
  const video = $('cam-video');
  const canvas = $('cam-canvas');
  if (video && activeStream && video.videoWidth >= 32) {
    const scale = Math.min(1, 960 / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    lastLensFrame = canvas.toDataURL('image/jpeg', 0.82).split(',')[1];
  }
  return lastLensFrame;
}

async function askLensQuestion(questionOverride, isAutoScan = false) {
  const inp = $('lens-question-input');
  const q = (questionOverride !== undefined ? questionOverride : inp.value).trim();
  if (!q) return;
  if (questionOverride === undefined) inp.value = '';

  const frameB64 = captureFrameBase64();
  if (!frameB64) { showToast('Tap CAMERA or SCREEN first so Jarvis can see!'); return; }

  if (!isAutoScan) {
    appendLensMsg('user', q);
    lensMessages.push({ role: 'user', content: q });
  }
  const replyEl = appendLensMsg('assistant', 'Analyzing...');
  const lensHistory = lensMessages.slice(-8);

  // Send with the EXACT locked voice settings via unified streaming endpoint
  const reply = await sendMessage(q, {
    imgBase64: frameB64,
    silentConsole: true,
    customHistory: lensHistory,
    onChunk: (txt) => { replyEl.textContent = txt; $('lens-chat-log').scrollTop = $('lens-chat-log').scrollHeight; },
  });
  if (reply) {
    replyEl.textContent = reply;
    lensMessages.push({ role: 'assistant', content: reply });
  }
}

/* ==================== COMMS, MAIL & SECURITY ==================== */
async function refreshContactsUI() {
  const list = $('contacts-list');
  if (!list) return;
  if (!contactsCache.length) { list.innerHTML = '<div class="empty-note">Save contacts here to say "Call Mom".</div>'; return; }
  list.innerHTML = '';
  contactsCache.forEach((c) => {
    const row = document.createElement('div');
    row.className = 'list-row';
    row.innerHTML = `<div><div class="list-row-title">${escapeHtml(c.name)}</div><div class="list-row-meta">${escapeHtml(c.phone)}</div></div>
      <div class="btn-row"><button class="hud-btn sm primary" data-dial="${escapeHtml(c.phone)}">DIAL</button><button class="hud-btn sm danger" data-delc="${escapeHtml(c.id)}">X</button></div>`;
    row.addEventListener('click', (e) => {
      if (e.target.dataset.dial) window.location.href = `tel:${e.target.dataset.dial.replace(/\s+/g, '')}`;
      if (e.target.dataset.delc) {
        contactsCache = contactsCache.filter((x) => x.id !== e.target.dataset.delc);
        JarvisVault.del('contacts', e.target.dataset.delc).then(() => { saveMirrorBackup(); refreshContactsUI(); });
      }
    });
    list.appendChild(row);
  });
}

async function triggerCall(targetRaw) {
  const q = String(targetRaw || $('caller-input')?.value || '').trim();
  if (!q) { showToast('Enter a name or phone number.'); return; }
  const match = contactsCache.find((c) => c.name.toLowerCase().includes(q.toLowerCase()));
  const phone = match ? match.phone : q.replace(/[^\d+]/g, '');
  if (!phone || phone.length < 3) {
    const msg = `I could not find ${q} in your contacts. Add them in the Hub tab first.`;
    appendMessageEl('assistant', msg);
    await speakUnified(msg);
    switchPage('hub');
    return;
  }
  const msg = `Opening your dialer for ${match ? match.name : phone}. Tap the call button to connect.`;
  appendMessageEl('assistant', msg);
  await speakUnified(msg);
  window.location.href = `tel:${phone.replace(/\s+/g, '')}`;
}

async function runCallerLookup() {
  const q = ($('caller-input')?.value || '').trim();
  if (!q) { showToast('Enter a number or name.'); return; }
  $('caller-output').textContent = 'Searching contacts and public web intel...';
  const hit = contactsCache.find((c) => c.phone.replace(/\D/g, '').endsWith(q.replace(/\D/g, '').slice(-7)) || c.name.toLowerCase().includes(q.toLowerCase()));
  if (hit) {
    const msg = `That matches your saved contact ${hit.name}, number ${hit.phone}.`;
    $('caller-output').textContent = msg;
    await speakUnified(msg);
    return;
  }
  try {
    const r = await fetch(`${API}/caller/lookup`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ query: q, tts: settings.ttsEnabled, tts_engine: settings.ttsEngine, voice: settings.voice, rate: formatRate(settings.rate), pitch: formatPitch(settings.pitch) }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    $('caller-output').textContent = d.brief;
    if (d.audio) ttsPlayer.enqueue(d.audio);
    else if (d.fallback) ttsPlayer.enqueueBrowserFallback(d.brief);
  } catch (err) { $('caller-output').textContent = err.message; }
}

async function testMailLink() {
  $('mail-summary-output').textContent = 'Testing IMAP connection...';
  try {
    const r = await fetch(`${API}/mail/test`, { method: 'POST', headers: buildAuthHeaders() });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    const msg = `Mail connected! You have ${d.total_count} total emails and ${d.unread_count} unread.`;
    $('mail-summary-output').textContent = msg;
    if ($('mail-stats-badge')) $('mail-stats-badge').textContent = `${d.unread_count} UNREAD / ${d.total_count} TOTAL`;
    await speakUnified(msg);
  } catch (err) {
    $('mail-summary-output').textContent = err.message;
    showToast('Mail connection needs 16-char Gmail App Password.', 5000);
  }
}

async function runInboxSummary(unreadOnly = false) {
  $('mail-summary-output').textContent = 'Scanning inbox...';
  try {
    const r = await fetch(`${API}/mail/summary`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ limit: 10, unread_only: unreadOnly, tts: settings.ttsEnabled, tts_engine: settings.ttsEngine, voice: settings.voice, rate: formatRate(settings.rate), pitch: formatPitch(settings.pitch) }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    if ($('mail-stats-badge')) $('mail-stats-badge').textContent = `${d.unread_count} UNREAD / ${d.total_count} TOTAL`;
    $('mail-summary-output').textContent = d.summary;
    $('mail-items-list').innerHTML = (d.emails || []).map((m) => `
      <div class="list-row">
        <div style="min-width:0;flex:1;">
          <div class="list-row-title">${m.unread ? '● ' : ''}${escapeHtml(m.subject)}</div>
          <div class="list-row-meta">${escapeHtml(m.from)}</div>
        </div>
        <span class="cat-badge">${escapeHtml(m.category)}</span>
      </div>`).join('') || '<div class="empty-note">No emails found.</div>';
    if (d.audio) ttsPlayer.enqueue(d.audio);
    else if (d.fallback) ttsPlayer.enqueueBrowserFallback(d.summary);
  } catch (err) { $('mail-summary-output').textContent = err.message; }
}

async function runMailDraft() {
  const to = ($('mail-to')?.value || '').trim();
  const instruction = ($('mail-instruction')?.value || '').trim();
  if (!instruction) { showToast('Tell Jarvis what the email should say.'); return; }
  $('mail-draft-output').style.display = '';
  $('mail-draft-output').textContent = 'Drafting...';
  try {
    const r = await fetch(`${API}/mail/draft`, { method: 'POST', headers: buildAuthHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ to, instruction }) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    lastDraft = d;
    $('mail-draft-output').textContent = `TO: ${d.to || '(select recipient)'}\nSUBJECT: ${d.subject}\n\n${d.body}`;
    $('open-mail-app-btn').style.display = '';
    $('copy-mail-btn').style.display = '';
    await speakUnified(`I have drafted your email with subject ${d.subject}. Tap Open Mail App to send it.`);
  } catch (err) { $('mail-draft-output').textContent = err.message; }
}

async function refreshSecurityAudit(silent = false) {
  try {
    const r = await fetch(`${API}/security/status`);
    const d = await r.json();
    const isHttps = window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    const level = !isHttps ? 'HTTP WARN' : d.threat_level;
    if ($('security-pill')) {
      $('security-pill').textContent = `SHIELD: ${level}`;
      $('security-pill').className = `hud-pill ${level === 'ELEVATED' ? 'alert' : level === 'WATCH' || level === 'HTTP WARN' ? 'warn' : 'armed'}`;
    }
    if ($('shield-level-tag')) $('shield-level-tag').textContent = level;
    if ($('shield-status-box')) {
      const evLines = (d.recent_events || []).slice(0, 4).map((e) => `[${e.code}] ${e.message}`).join('\n');
      $('shield-status-box').textContent =
        `Transport: ${isHttps ? 'Encrypted HTTPS / Localhost' : 'UNENCRYPTED HTTP WARNING'}\n` +
        `Failed Logins: ${d.failed_logins} | Blocked Scanner Probes: ${d.blocked_probes}\n` +
        (evLines ? `\nRecent Alerts:\n${evLines}` : 'No intrusion attempts detected on your J.A.R.V.I.S server.');
    }
    const totalAlerts = (d.failed_logins || 0) + (d.blocked_probes || 0);
    if (!silent && totalAlerts > lastThreatCount && lastThreatCount > 0) {
      const alertText = `Security alert, sir. I detected ${totalAlerts - lastThreatCount} suspicious access attempt on your J.A.R.V.I.S server.`;
      showToast(alertText, 6000);
      speakUnified(alertText);
    }
    lastThreatCount = totalAlerts;
  } catch (_) {}
}

async function runThreatScan() {
  const content = ($('scan-input')?.value || '').trim();
  if (!content) { showToast('Paste a link or suspicious message first.'); return; }
  try {
    const r = await fetch(`${API}/security/scan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
    const d = await r.json();
    $('shield-status-box').textContent = `VERDICT: ${d.verdict} (Risk ${d.risk_score}/100)\n${d.summary}`;
    await speakUnified(d.summary);
  } catch (err) { showToast('Scan error: ' + err.message); }
}

/* ==================== CROSS-DEVICE ACCOUNT & VAULT SYNC ==================== */
function updateAuthUI() {
  const signedIn = Boolean(auth.token && auth.username);
  if ($('auth-status-tag')) $('auth-status-tag').textContent = signedIn ? `SYNCED: ${auth.username.toUpperCase()}` : 'LOCAL ONLY';
  if ($('auth-logout-btn')) $('auth-logout-btn').style.display = signedIn ? '' : 'none';
  if ($('sync-actions-row')) $('sync-actions-row').style.display = signedIn ? 'flex' : 'none';
  if (signedIn && $('auth-user')) $('auth-user').value = auth.username;
}

async function doAuth(endpoint) {
  const username = ($('auth-user')?.value || '').trim();
  const password = ($('auth-pass')?.value || '').trim();
  if (username.length < 3 || password.length < 6) { showToast('Username min 3 chars, password min 6 chars.'); return; }
  try {
    const r = await fetch(`${API}${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    auth = { username: d.username, token: d.token };
    localStorage.setItem(AUTH_KEY, JSON.stringify(auth));
    updateAuthUI();
    showToast(`Signed in as ${auth.username}!`);
    if (endpoint === '/auth/login') await pullVaultFromCloud(true);
  } catch (err) { showToast(err.message); }
}

async function pushVaultToCloud() {
  const sessions = await JarvisVault.getAll('sessions');
  try {
    const r = await fetch(`${API}/sync/push`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ vault: { sessions, memoryNotes, scheduleItems, contactsCache, settings } }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    showToast('Vault synced up to your account!');
  } catch (err) { showToast('Sync error: ' + err.message); }
}

async function pullVaultFromCloud(silent = false) {
  try {
    const r = await fetch(`${API}/sync/pull`, { headers: buildAuthHeaders() });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    if (!d.vault) { if (!silent) showToast('No cloud backup yet — tap SYNC UP first.'); return; }
    const v = d.vault;
    for (const s of (v.sessions || [])) await JarvisVault.put('sessions', s);
    if (typeof v.memoryNotes === 'string') { memoryNotes = v.memoryNotes; await JarvisVault.put('meta', { id: 'memory', text: memoryNotes }); if ($('memory-notes')) $('memory-notes').value = memoryNotes; }
    if (Array.isArray(v.scheduleItems)) { scheduleItems = v.scheduleItems; for (const it of scheduleItems) await JarvisVault.put('schedule', it); renderScheduleUI(); }
    if (Array.isArray(v.contactsCache)) { contactsCache = v.contactsCache; for (const c of contactsCache) await JarvisVault.put('contacts', c); refreshContactsUI(); }
    saveMirrorBackup();
    refreshSessionsUI();
    if (!silent) showToast('Pulled synced vault to this device!');
  } catch (err) { if (!silent) showToast('Pull error: ' + err.message); }
}

/* ==================== STREAMING CHAT ENGINE ==================== */
function stopActiveStream() {
  if (activeController) { activeController.abort(); activeController = null; }
  if (ttsPlayer) ttsPlayer.stop();
  isStreaming = false;
  if ($('stop-btn')) $('stop-btn').style.display = 'none';
  if ($('send-btn')) $('send-btn').style.display = '';
  if ($('arc-reactor')) $('arc-reactor').classList.remove('active');
}

async function sendMessage(textOverride, opts = {}) {
  const input = $('message-input');
  const text = (textOverride !== undefined ? textOverride : input.value).trim();
  if (!text || isStreaming) return;

  if (textOverride === undefined) {
    input.value = '';
    input.style.height = 'auto';
  }

  if (!opts.imgBase64 && !opts.silentConsole && !opts.skipLocalCommands) {
    const handled = await tryLocalVoiceCommand(text);
    if (handled) return;
  }

  const endpoint = opts.forceMode === 'realtime' && !opts.imgBase64 ? '/chat/realtime/stream' : '/chat/jarvis/stream';
  const payloadMsg = opts.imgBase64 ? `${text} ${CAM_BYPASS_TOKEN}` : text;
  const historyToSend = (opts.customHistory || currentMessages.slice(-14)).map((m) => ({ role: m.role, content: m.content }));

  if (!opts.silentConsole) {
    appendMessageEl('user', text);
    currentMessages.push({ role: 'user', content: text });
  }

  pauseWakeForTurn();
  isStreaming = true;
  activeController = new AbortController();
  if ($('stop-btn')) $('stop-btn').style.display = '';
  if ($('send-btn')) $('send-btn').style.display = 'none';
  if ($('arc-reactor')) $('arc-reactor').classList.add('active');
  if (ttsPlayer) { ttsPlayer.reset(); ttsPlayer.unlock(); }

  const contentEl = opts.silentConsole ? null : appendMessageEl('assistant', '...');
  let fullText = '';

  try {
    const res = await fetch(`${API}${endpoint}`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        message: payloadMsg,
        session_id: currentSessionId,
        tts: Boolean(settings.ttsEnabled && !opts.disableTts),
        tts_engine: settings.ttsEngine || 'auto',
        imgbase64: opts.imgBase64 || null,
        history: historyToSend,
        memory_context: buildMemoryContext(),
        voice: settings.voice,
        rate: formatRate(settings.rate),
        pitch: formatPitch(settings.pitch),
        local_only: settings.localOnly,
        debate_mode: Boolean(settings.debateMode && !opts.imgBase64),
      }),
      signal: activeController.signal,
    });

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try { const j = await res.json(); detail = j.detail || detail; } catch (_) {}
      throw new Error(detail);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const blocks = buf.split('\n\n');
      buf = blocks.pop();
      for (const blk of blocks) {
        if (!blk.startsWith('data: ')) continue;
        let data;
        try { data = JSON.parse(blk.slice(6)); } catch (_) { continue; }
        if (data.session_id && !currentSessionId) currentSessionId = data.session_id;
        if (data.actions) {
          (data.actions.wopens || []).forEach((u) => window.open(u, '_blank', 'noopener'));
          (data.actions.plays || []).forEach((u) => window.open(u, '_blank', 'noopener'));
          (data.actions.googlesearches || []).forEach((u) => window.open(u, '_blank', 'noopener'));
          (data.actions.youtubesearches || []).forEach((u) => window.open(u, '_blank', 'noopener'));
        }
        if (data.chunk) {
          fullText += data.chunk;
          if (contentEl) {
            contentEl.innerHTML = renderMarkdownSafe(fullText);
            $('chat-messages').scrollTop = $('chat-messages').scrollHeight;
          }
          if (opts.onChunk) opts.onChunk(fullText);
        }
        if (data.audio && ttsPlayer && settings.ttsEnabled) ttsPlayer.enqueue(data.audio);
        if (data.tts_fallback && data.text && ttsPlayer && settings.ttsEnabled && settings.ttsEngine !== 'edge') {
          ttsPlayer.enqueueBrowserFallback(data.text);
        }
        if (data.error) throw new Error(data.error);
      }
    }

    if (settings.ttsEnabled && !opts.disableTts && settings.ttsEngine !== 'edge' && ttsPlayer && !ttsPlayer.hadOutput && fullText.trim()) {
      ttsPlayer.enqueueBrowserFallback(fullText);
    }
    if (!opts.silentConsole) {
      currentMessages.push({ role: 'assistant', content: fullText || '(No response)' });
      await persistCurrentSession();
      maybeAttachHoloCard(text, contentEl);
    }
    return fullText;
  } catch (err) {
    if (err.name !== 'AbortError') {
      const msg = `Error: ${err.message}`;
      if (contentEl) contentEl.textContent = msg;
      showToast(msg, 5000);
    }
    return '';
  } finally {
    isStreaming = false;
    activeController = null;
    if ($('stop-btn')) $('stop-btn').style.display = 'none';
    if ($('send-btn')) $('send-btn').style.display = '';
    if ($('arc-reactor')) $('arc-reactor').classList.remove('active');
    if (settings.wakeWord && !(ttsPlayer && ttsPlayer.playing)) scheduleWakeRestart(600);
  }
}

/* ==================== SMART VAD WHISPER MIC (WORKS FOR BOTH CONSOLE & LIVE LENS) ==================== */
function setMicUI(active, label = 'LISTENING', hint = 'Speak now...') {
  isListening = active;
  if ($('mic-btn')) $('mic-btn').classList.toggle('listening', active);
  if ($('lens-mic-btn')) $('lens-mic-btn').classList.toggle('listening', active);
  if ($('speech-widget')) $('speech-widget').classList.toggle('visible', active);
  if ($('speech-label')) $('speech-label').textContent = label;
  if ($('speech-widget-text')) $('speech-widget-text').textContent = hint;
  if (!active && $('mic-meter-fill')) $('mic-meter-fill').style.width = '0%';
}

function stopVadMonitor() {
  if (vadRaf) { cancelAnimationFrame(vadRaf); vadRaf = null; }
  if (vadAudioCtx) { try { vadAudioCtx.close(); } catch (_) {} vadAudioCtx = null; }
}

function pickAudioMime() {
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

async function startWhisperRecording(onTranscript) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { showToast('Mic requires HTTPS or localhost.'); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    recordedChunks = [];
    const mime = pickAudioMime();
    const ext = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
    mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) recordedChunks.push(e.data); };
    mediaRecorder.onstop = async () => {
      stopVadMonitor();
      stream.getTracks().forEach((t) => t.stop());
      setMicUI(false);
      const blob = new Blob(recordedChunks, { type: mime || 'audio/webm' });
      if (blob.size < 450) { showToast('Speak a little longer or closer to mic.'); return; }
      setMicUI(true, 'TRANSCRIBING', 'Understanding your voice...');
      const fd = new FormData();
      fd.append('file', blob, `voice.${ext}`);
      try {
        const r = await fetch(`${API}/stt`, { method: 'POST', headers: buildAuthHeaders(), body: fd });
        const d = await r.json();
        setMicUI(false);
        if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
        if (d.text && d.text.trim()) onTranscript(d.text.trim());
        else showToast('Did not catch any speech — try again.');
      } catch (err) { setMicUI(false); showToast('Voice STT error: ' + err.message); }
    };

    mediaRecorder.start(250);
    setMicUI(true, 'LISTENING', 'Speak now — auto-sends when you pause...');

    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      vadAudioCtx = new AC();
      const src = vadAudioCtx.createMediaStreamSource(stream);
      const analyser = vadAudioCtx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const arr = new Uint8Array(analyser.fftSize);
      let heard = false, silenceAt = 0;
      const started = Date.now();
      const tick = () => {
        if (!mediaRecorder || mediaRecorder.state !== 'recording') return;
        analyser.getByteTimeDomainData(arr);
        let sum = 0;
        for (let i = 0; i < arr.length; i++) { const v = (arr[i] - 128) / 128; sum += v * v; }
        const rms = Math.sqrt(sum / arr.length);
        if ($('mic-meter-fill')) $('mic-meter-fill').style.width = `${Math.min(100, Math.round(rms * 420))}%`;
        const now = Date.now();
        if (rms > 0.025) { heard = true; silenceAt = 0; }
        else if (heard) { if (!silenceAt) silenceAt = now; if (now - silenceAt > 1500) { stopWhisperRecording(); return; } }
        else if (now - started > 9000) { stopWhisperRecording(); return; }
        vadRaf = requestAnimationFrame(tick);
      };
      vadRaf = requestAnimationFrame(tick);
    }
  } catch (err) { showToast('Mic denied: ' + err.message); }
}

function stopWhisperRecording() {
  stopVadMonitor();
  if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
  else setMicUI(false);
}

function toggleMic(customHandler) {
  pauseWakeForTurn();
  if (settings.voiceInterrupt && ttsPlayer && ttsPlayer.playing) ttsPlayer.stop();
  if (isListening) {
    if (mediaRecorder && mediaRecorder.state === 'recording') stopWhisperRecording();
    else if (recognition) { try { recognition.stop(); } catch (_) {} setMicUI(false); }
    return;
  }
  micCallback = typeof customHandler === 'function' ? customHandler : (txt) => sendMessage(txt);
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (settings.forceWhisperMic || !SR) { startWhisperRecording(micCallback); return; }

  recognition = new SR();
  recognition.lang = 'en-US'; recognition.interimResults = true; recognition.continuous = false;
  let finalTxt = '';
  recognition.onstart = () => setMicUI(true, 'LISTENING', 'Speak now...');
  recognition.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) finalTxt += e.results[i][0].transcript;
      else interim += e.results[i][0].transcript;
    }
    if ($('speech-widget-text')) $('speech-widget-text').textContent = (finalTxt || interim).trim() || 'Speak now...';
  };
  recognition.onerror = (e) => {
    setMicUI(false);
    if (e.error === 'network' || e.error === 'service-not-allowed') {
      settings.forceWhisperMic = true; saveSettings();
      startWhisperRecording(micCallback);
    }
  };
  recognition.onend = () => { setMicUI(false); if (finalTxt.trim()) micCallback(finalTxt.trim()); };
  try { recognition.start(); } catch (_) { startWhisperRecording(micCallback); }
}

/* ==================== WAKE-WORD ("HEY JARVIS" / "JARVIS") ==================== */
function parseWake(t) {
  const norm = String(t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const m = /(?:^|\s)(?:hey\s+jarvis|ok\s+jarvis|jarvis|jarves|javis)(?:\s|$)/.exec(norm);
  return m ? { matched: true, remainder: norm.slice(m.index + m[0].length).trim() } : { matched: false, remainder: '' };
}

function updateWakeUI(state) {
  wakeState = state;
  if ($('wake-btn')) $('wake-btn').classList.toggle('armed', state === 'standby' || state === 'paused' || state === 'armed_command');
  if ($('wake-badge')) {
    const labels = { off: 'WAKE: OFF', standby: 'WAKE: JARVIS', armed_command: 'WAKE: SPEAK', paused: 'WAKE: PAUSED', blocked: 'WAKE: ALT+J' };
    $('wake-badge').textContent = labels[state] || 'WAKE: OFF';
    $('wake-badge').className = `hud-pill ${state === 'standby' ? 'armed' : state === 'armed_command' ? 'triggered' : state === 'blocked' ? 'blocked' : ''}`;
  }
}

function pauseWakeForTurn() {
  clearTimeout(wakeRestartTimer); clearTimeout(wakeCmdTimer);
  if (wakeRecognition) { try { wakeRecognition.onend = null; wakeRecognition.stop(); } catch (_) {} wakeRecognition = null; }
  if (settings.wakeWord && wakeState !== 'blocked') updateWakeUI('paused');
}

function scheduleWakeRestart(ms = 500) {
  clearTimeout(wakeRestartTimer);
  if (!settings.wakeWord || wakeState === 'blocked') return;
  wakeRestartTimer = setTimeout(() => {
    if (!settings.wakeWord || isStreaming || isListening || (ttsPlayer && ttsPlayer.playing)) return;
    startWakeListener();
  }, ms);
}

function startWakeListener() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { updateWakeUI('blocked'); showToast('Wake-word works in Chrome/Edge. Tap Mic or press Alt+J.'); return; }
  if (wakeRecognition) { try { wakeRecognition.onend = null; wakeRecognition.stop(); } catch (_) {} wakeRecognition = null; }
  if (isStreaming || isListening || (ttsPlayer && ttsPlayer.playing)) { updateWakeUI('paused'); return; }

  const sr = new SR();
  sr.lang = 'en-US'; sr.continuous = true; sr.interimResults = true;
  wakeRecognition = sr;
  sr.onstart = () => { if (wakeState !== 'armed_command') updateWakeUI('standby'); };
  sr.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const txt = (e.results[i]?.[0]?.transcript || '').trim();
      const isFinal = Boolean(e.results[i]?.isFinal);
      if (!txt) continue;
      if (wakeState === 'armed_command' && isFinal) { clearTimeout(wakeCmdTimer); pauseWakeForTurn(); sendMessage(txt); return; }
      const hit = parseWake(txt);
      if (hit.matched) {
        if (hit.remainder && isFinal) { playChime(); pauseWakeForTurn(); sendMessage(hit.remainder); return; }
        if (wakeState !== 'armed_command') {
          playChime();
          if (ttsPlayer && ttsPlayer.playing) ttsPlayer.stop();
          updateWakeUI('armed_command');
          speakUnified('Yes, sir?');
          wakeCmdTimer = setTimeout(() => { if (wakeState === 'armed_command') updateWakeUI('standby'); }, 7500);
        }
      }
    }
  };
  sr.onerror = (e) => {
    if (e.error === 'network' || e.error === 'service-not-allowed') {
      updateWakeUI('blocked'); wakeRecognition = null;
      showToast('Browser blocked background wake-word. Use Mic or Alt+J.');
    }
  };
  sr.onend = () => { wakeRecognition = null; if (settings.wakeWord && wakeState !== 'blocked') scheduleWakeRestart(500); };
  try { sr.start(); } catch (_) { scheduleWakeRestart(900); }
}

function toggleWakeWord(explicitOn) {
  const next = typeof explicitOn === 'boolean' ? explicitOn : !settings.wakeWord;
  settings.wakeWord = next; saveSettings();
  if ($('toggle-wake-word')) $('toggle-wake-word').checked = next;
  if (!next) { pauseWakeForTurn(); updateWakeUI('off'); showToast('Wake-Word OFF.'); return; }
  playChime(); updateWakeUI('standby'); startWakeListener();
  showToast('Say "Jarvis" or "Hey Jarvis" to wake me.');
}

/* ==================== INIT & RESTORE ==================== */
async function loadVoices() {
  const sel = $('voice-select');
  if (!sel) return;
  try {
    const r = await fetch(`${API}/voices`);
    const d = await r.json();
    sel.innerHTML = (d.voices || []).map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label)}</option>`).join('');
    sel.value = settings.voice;
  } catch (_) {}
}

async function checkHealth() {
  try {
    const r = await fetch(`${API}/health`);
    const d = await r.json();
    const ok = d && d.status === 'healthy';
    $('status-dot').classList.toggle('offline', !ok);
    $('status-text').textContent = ok ? `STARK CORE v4.0 // ${d.chat_model || 'ONLINE'}` : 'OFFLINE';
  } catch (_) {
    $('status-dot').classList.add('offline');
    $('status-text').textContent = 'OFFLINE';
  }
}

async function restorePersistentData() {
  const mirror = loadMirrorBackup();
  const metaAll = await JarvisVault.getAll('meta');
  const memRec = metaAll.find((m) => m.id === 'memory');
  memoryNotes = (memRec && memRec.text) || (mirror && mirror.memoryNotes) || '';
  if ($('memory-notes')) $('memory-notes').value = memoryNotes;

  const dbSched = await JarvisVault.getAll('schedule');
  scheduleItems = dbSched.length ? dbSched : ((mirror && mirror.scheduleItems) || []);

  const dbContacts = await JarvisVault.getAll('contacts');
  contactsCache = dbContacts.length ? dbContacts : ((mirror && mirror.contactsCache) || []);

  const sessions = (await JarvisVault.getAll('sessions')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (sessions.length) {
    currentSessionId = sessions[0].id;
    currentMessages = [...(sessions[0].messages || [])];
  } else if (mirror && mirror.currentMessages && mirror.currentMessages.length) {
    currentSessionId = mirror.currentSessionId || ('local-' + Date.now().toString(36));
    currentMessages = [...mirror.currentMessages];
  }
  if (currentMessages.length) {
    currentMessages.forEach((m) => appendMessageEl(m.role, m.content));
  }
}

async function init() {
  await JarvisVault.init();
  loadLocalConfig();
  await restorePersistentData();

  ttsPlayer = new TTSPlayer();
  ttsPlayer.enabled = settings.ttsEnabled;
  ttsPlayer.onDone = () => { if (settings.wakeWord && !isStreaming && !isListening) scheduleWakeRestart(450); };

  const h = new Date().getHours();
  if ($('welcome-title')) $('welcome-title').textContent = h < 12 ? 'GOOD MORNING, SIR.' : h < 17 ? 'GOOD AFTERNOON, SIR.' : 'GOOD EVENING, SIR.';

  // First user tap unlocks audio & triggers proactive greeting if enabled
  const onFirstGesture = () => {
    if (greetingDone) return;
    greetingDone = true;
    ttsPlayer.unlock();
    if (settings.proactiveGreeting && !currentMessages.length) {
      runProactiveBriefing();
    }
  };
  document.addEventListener('pointerdown', onFirstGesture, { once: true });

  // Navigation & Console
  document.querySelectorAll('.nav-tab[data-page]').forEach((b) => b.addEventListener('click', () => switchPage(b.dataset.page)));
  $('send-btn').addEventListener('click', () => sendMessage());
  $('stop-btn').addEventListener('click', stopActiveStream);
  $('mic-btn').addEventListener('click', () => toggleMic());
  $('wake-btn').addEventListener('click', () => toggleWakeWord());
  $('new-chat-btn').addEventListener('click', startNewChat);
  $('tts-btn').addEventListener('click', () => {
    settings.ttsEnabled = !settings.ttsEnabled;
    ttsPlayer.enabled = settings.ttsEnabled;
    if (!settings.ttsEnabled) ttsPlayer.stop();
    $('tts-btn').classList.toggle('tts-active', settings.ttsEnabled);
    saveSettings();
  });

  const sparkDebate = () => {
    switchPage('console');
    sendMessage('Pick a fascinating tech, science, or life topic and playfully challenge my opinion on it like a witty friend to start a fun debate.', { skipLocalCommands: true });
  };
  $('debate-quick-btn').addEventListener('click', sparkDebate);
  $('spark-debate-btn').addEventListener('click', sparkDebate);
  $('spark-news-btn').addEventListener('click', () => {
    switchPage('console');
    sendMessage('Tell me one fascinating real-world tech news item or mind-blowing fact today, then ask me what I think about it.', { forceMode: 'realtime', skipLocalCommands: true });
  });

  document.addEventListener('keydown', (e) => {
    if (e.altKey && (e.key === 'j' || e.key === 'J')) { e.preventDefault(); playChime(); switchPage('console'); toggleMic(); }
  });
  $('message-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } });
  $('message-input').addEventListener('input', (e) => { e.target.style.height = 'auto'; e.target.style.height = Math.min(e.target.scrollHeight, 100) + 'px'; });
  $('chat-messages').addEventListener('click', (e) => {
    if (e.target.classList.contains('copy-code-btn')) {
      const code = e.target.closest('.code-block-wrap')?.querySelector('code')?.textContent || '';
      navigator.clipboard.writeText(code).then(() => showToast('Code copied!'));
    }
  });
  document.querySelectorAll('.hud-chip').forEach((c) => {
    c.addEventListener('click', () => {
      if (c.dataset.action === 'open-vision') return switchPage('vision');
      if (c.dataset.action === 'brief-me') return runProactiveBriefing();
      if (c.dataset.action === 'start-debate') return sparkDebate();
      if (c.dataset.msg) sendMessage(c.dataset.msg);
    });
  });

  // Live Lens + Integrated Chat
  $('start-cam-btn').addEventListener('click', () => startWebcam().catch((e) => showToast('Camera error: ' + e.message)));
  $('flip-cam-btn').addEventListener('click', flipCamera);
  $('live-lens-btn').addEventListener('click', toggleLiveLens);
  $('start-screen-btn').addEventListener('click', startScreenShare);
  $('stop-feed-btn').addEventListener('click', stopVisualFeed);
  $('lens-ask-btn').addEventListener('click', () => askLensQuestion());
  $('lens-question-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') askLensQuestion(); });
  $('lens-mic-btn').addEventListener('click', () => toggleMic((spoken) => askLensQuestion(spoken)));
  $('clear-lens-chat-btn').addEventListener('click', () => { lensMessages = []; $('lens-chat-log').innerHTML = '<div class="empty-note">Lens conversation cleared.</div>'; });
  document.querySelectorAll('[data-vprompt]').forEach((b) => b.addEventListener('click', () => askLensQuestion(b.dataset.vprompt)));

  // Second Brain & Schedule
  $('add-sched-btn').addEventListener('click', async () => {
    const title = $('sched-title').value.trim();
    if (!title) { showToast('Enter a task or event name.'); return; }
    const dt = $('sched-time').value ? new Date($('sched-time').value).getTime() : null;
    await addScheduleItem(title, dt);
    $('sched-title').value = ''; $('sched-time').value = '';
    showToast('Added to schedule!');
  });
  $('save-memory-btn').addEventListener('click', async () => {
    memoryNotes = $('memory-notes').value.trim();
    await JarvisVault.put('meta', { id: 'memory', text: memoryNotes });
    saveMirrorBackup();
    showToast('Second Brain memory saved permanently on this device.');
  });
  $('toggle-proactive-greeting').addEventListener('change', (e) => { settings.proactiveGreeting = e.target.checked; saveSettings(); });
  $('toggle-debate-mode').addEventListener('change', (e) => { settings.debateMode = e.target.checked; saveSettings(); });

  // Hub (Mail, Calls, Security)
  $('test-mail-btn').addEventListener('click', testMailLink);
  $('summarize-inbox-btn').addEventListener('click', () => runInboxSummary(false));
  $('unread-alerts-btn').addEventListener('click', () => runInboxSummary(true));
  $('draft-mail-btn').addEventListener('click', runMailDraft);
  $('open-mail-app-btn').addEventListener('click', () => {
    if (!lastDraft) return;
    window.location.href = `mailto:${encodeURIComponent(lastDraft.to || '')}?subject=${encodeURIComponent(lastDraft.subject || '')}&body=${encodeURIComponent(lastDraft.body || '')}`;
  });
  $('copy-mail-btn').addEventListener('click', () => {
    if (!lastDraft) return;
    navigator.clipboard.writeText(`Subject: ${lastDraft.subject}\n\n${lastDraft.body}`).then(() => showToast('Email copied!'));
  });
  $('caller-lookup-btn').addEventListener('click', runCallerLookup);
  $('quick-call-btn').addEventListener('click', () => triggerCall());
  $('add-contact-btn').addEventListener('click', async () => {
    const name = $('contact-name').value.trim(), phone = $('contact-phone').value.trim();
    if (!name || !phone) { showToast('Enter name & phone.'); return; }
    const rec = { id: 'c-' + Date.now(), name, phone };
    contactsCache.push(rec);
    await JarvisVault.put('contacts', rec);
    saveMirrorBackup(); $('contact-name').value = ''; $('contact-phone').value = '';
    refreshContactsUI(); showToast(`Saved ${name}.`);
  });
  $('run-scan-btn').addEventListener('click', runThreatScan);
  $('refresh-shield-btn').addEventListener('click', () => refreshSecurityAudit(false));

  // Vault (Voice Studio, Auth Sync, Keys)
  $('voice-select').addEventListener('change', (e) => { settings.voice = e.target.value; saveSettings(); showToast('Locked voice updated everywhere!'); });
  $('tts-engine-select').addEventListener('change', (e) => { settings.ttsEngine = e.target.value; saveSettings(); });
  $('rate-slider').addEventListener('input', (e) => { settings.rate = Number(e.target.value); $('rate-val').textContent = formatRate(settings.rate); saveSettings(); });
  $('pitch-slider').addEventListener('input', (e) => { settings.pitch = Number(e.target.value); $('pitch-val').textContent = formatPitch(settings.pitch); saveSettings(); });
  $('toggle-wake-word').addEventListener('change', (e) => toggleWakeWord(e.target.checked));
  $('toggle-whisper-mic').addEventListener('change', (e) => { settings.forceWhisperMic = e.target.checked; saveSettings(); });
  $('toggle-voice-interrupt').addEventListener('change', (e) => { settings.voiceInterrupt = e.target.checked; saveSettings(); });
  $('test-voice-btn').addEventListener('click', () => { ttsPlayer.reset(); speakUnified('Good evening, sir. All Stark HUD systems are online and calibrated to your preferred voice.'); });

  $('auth-register-btn').addEventListener('click', () => doAuth('/auth/register'));
  $('auth-login-btn').addEventListener('click', () => doAuth('/auth/login'));
  $('auth-logout-btn').addEventListener('click', () => { auth = { username: '', token: '' }; localStorage.removeItem(AUTH_KEY); updateAuthUI(); showToast('Signed out.'); });
  $('sync-push-btn').addEventListener('click', pushVaultToCloud);
  $('sync-pull-btn').addEventListener('click', () => pullVaultFromCloud(false));

  $('save-byok-btn').addEventListener('click', () => {
    byok = {
      groq: $('byok-groq').value.trim(),
      tavily: $('byok-tavily').value.trim(),
      mailHost: $('mail-host').value.trim() || 'imap.gmail.com',
      mailUser: $('mail-user').value.trim(),
      mailPass: $('mail-pass').value.trim(),
    };
    localStorage.setItem(BYOK_KEY, JSON.stringify(byok));
    showToast('Mail Link & Keys saved on this device.');
  });
  $('clear-byok-btn').addEventListener('click', () => {
    byok = { groq: '', tavily: '', mailHost: 'imap.gmail.com', mailUser: '', mailPass: '' };
    ['byok-groq', 'byok-tavily', 'mail-user', 'mail-pass'].forEach((id) => { if ($(id)) $(id).value = ''; });
    localStorage.removeItem(BYOK_KEY);
    showToast('Cleared credentials from device.');
  });

  $('export-vault-btn').addEventListener('click', async () => {
    const sessions = await JarvisVault.getAll('sessions');
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), sessions, memoryNotes, scheduleItems, contactsCache }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `jarvis-v4-vault-${Date.now()}.json`; a.click();
  });
  $('import-vault-input').addEventListener('change', async (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    try {
      const p = JSON.parse(await f.text());
      for (const s of (p.sessions || [])) await JarvisVault.put('sessions', s);
      if (p.memoryNotes) { memoryNotes = p.memoryNotes; await JarvisVault.put('meta', { id: 'memory', text: memoryNotes }); $('memory-notes').value = memoryNotes; }
      if (p.scheduleItems) { scheduleItems = p.scheduleItems; for (const i of scheduleItems) await JarvisVault.put('schedule', i); }
      if (p.contactsCache) { contactsCache = p.contactsCache; for (const c of contactsCache) await JarvisVault.put('contacts', c); }
      saveMirrorBackup(); refreshSessionsUI(); renderScheduleUI(); refreshContactsUI();
      showToast('Vault restored!');
    } catch (_) { showToast('Invalid backup file.'); }
  });
  $('wipe-vault-btn').addEventListener('click', async () => {
    await Promise.all(['sessions', 'contacts', 'schedule', 'meta'].map((s) => JarvisVault.clear(s)));
    localStorage.removeItem(MIRROR_KEY);
    memoryNotes = ''; scheduleItems = []; contactsCache = [];
    if ($('memory-notes')) $('memory-notes').value = '';
    startNewChat(); refreshSessionsUI(); renderScheduleUI(); refreshContactsUI();
    showToast('Local data wiped.');
  });

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstallPrompt = e; if ($('install-pwa-btn')) $('install-pwa-btn').style.display = 'flex'; });
  if ($('install-pwa-btn')) {
    $('install-pwa-btn').addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt(); await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null; $('install-pwa-btn').style.display = 'none';
    });
  }

  startReminderWatcher();
  setInterval(() => refreshSecurityAudit(false), 60000);
  await Promise.all([checkHealth(), loadVoices(), refreshSecurityAudit(true)]);
}

document.addEventListener('DOMContentLoaded', init);
