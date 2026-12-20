/* J.A.R.V.I.S v2 // TACTICAL HUD CORE SCRIPT
 * - 100% On-Device History & Vision Snapshots (IndexedDB)
 * - Dual-Engine Voice Input (Web Speech API + Automatic Groq Whisper /stt Fallback for Brave/Mobile)
 * - Sentence-Streamed Low-Latency Neural TTS with Voice Studio
 * - Multi-Page HUD (Console, Vision Lab, Realtime Radar, Vault/Sys)
 * - BYOK Device-Only API Keys for Friend Sharing + Installable PWA
 */

const API = (typeof window !== 'undefined' && window.location.origin && window.location.origin !== 'null')
  ? window.location.origin
  : 'http://localhost:8000';

const CAM_BYPASS_TOKEN = 'TTCAMTOKENTT';
const PRE_STARTER_FILES = ['starter_1','starter_2','starter_3','starter_4','starter_5','starter_6','starter_7','starter_8','starter_9','starter_10'];
const PRE_STARTER_CACHE = {};

const SETTINGS_KEY = 'jarvis_v2_settings';
const BYOK_KEY = 'jarvis_v2_byok';

const DEFAULT_SETTINGS = {
  voice: 'en-GB-RyanNeural',
  ttsEngine: 'auto',          // 'auto' | 'browser' | 'edge'
  browserVoice: '',           // empty = auto-pick best English/British voice
  rate: 15,
  pitch: -2,
  thinkingSounds: true,
  voiceInterrupt: true,
  forceWhisperMic: false,
  wakeWord: false,
  wakePhrase: 'hey jarvis, jarvis, ok jarvis',
  autoRearmWake: true,
  localOnly: true,
  ttsEnabled: true,
};

let settings = { ...DEFAULT_SETTINGS };
let byok = { groq: '', tavily: '' };
let currentMode = 'jarvis';
let currentSessionId = null;
let currentMessages = [];
let isStreaming = false;
let activeController = null;

// Media & Voice State
let orb = null;
let ttsPlayer = null;
let preStarterPlayer = null;
let recognition = null;
let mediaRecorder = null;
let recordedChunks = [];
let isListening = false;
let whisperFallbackActive = false;
let activeStream = null;
let deferredInstallPrompt = null;

// Wake-Word Engine State
let wakeRecognition = null;
let wakeState = 'off'; // 'off' | 'standby' | 'armed_command' | 'paused' | 'blocked'
let wakeRestartTimer = null;
let wakeCmdTimer = null;
let wakeErrorCount = 0;
let wakeLockRef = null;
let audioCtxForChime = null;

const $ = (id) => document.getElementById(id);

/* ==================== ON-DEVICE INDEXEDDB VAULT ==================== */
const JarvisVault = {
  db: null,
  async init() {
    return new Promise((resolve) => {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open('JarvisLocalVaultV2', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('sessions')) {
          db.createObjectStore('sessions', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('snapshots')) {
          db.createObjectStore('snapshots', { keyPath: 'id' });
        }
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

/* ==================== AUDIO PLAYERS ==================== */
class PreStarterPlayer {
  constructor() {
    this.audio = document.createElement('audio');
    this.audio.preload = 'auto';
  }
  play() {
    const loaded = PRE_STARTER_FILES.filter((f) => PRE_STARTER_CACHE[f]);
    if (!loaded.length) return;
    const pick = loaded[Math.floor(Math.random() * loaded.length)];
    this.audio.src = 'data:audio/mp3;base64,' + PRE_STARTER_CACHE[pick];
    this.audio.currentTime = 0;
    const p = this.audio.play();
    if (p) p.catch(() => {});
  }
  stop() {
    this.audio.pause();
    this.audio.currentTime = 0;
  }
}

function cleanTextForBrowserSpeech(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' Code block displayed on screen. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_#>~\[\]]+/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitForBrowserSpeech(text) {
  const clean = cleanTextForBrowserSpeech(text);
  if (!clean) return [];
  const raw = clean.match(/[^.!?\n]+[.!?\n]*/g) || [clean];
  const chunks = [];
  let acc = '';
  for (const part of raw) {
    const p = part.trim();
    if (!p) continue;
    if ((acc + ' ' + p).trim().length > 180 && acc) {
      chunks.push(acc.trim());
      acc = p;
    } else {
      acc = (acc + ' ' + p).trim();
    }
  }
  if (acc.trim()) chunks.push(acc.trim());
  return chunks;
}

function pickBestBrowserVoice(preferredName = '') {
  if (!('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices() || [];
  if (!voices.length) return null;
  if (preferredName) {
    const exact = voices.find((v) => v.name === preferredName);
    if (exact) return exact;
  }
  const score = (v) => {
    const n = (v.name || '').toLowerCase();
    const l = (v.lang || '').toLowerCase();
    let s = 0;
    if (l.startsWith('en-gb')) s += 50;
    else if (l.startsWith('en-au') || l.startsWith('en-in')) s += 32;
    else if (l.startsWith('en')) s += 20;
    else return -100;
    if (/(ryan|daniel|arthur|oliver|thomas|george|google uk english male|brian|libby|natural|neural)/i.test(n)) s += 30;
    if (/male/i.test(n)) s += 10;
    if (/espeak|compact/i.test(n)) s -= 12;
    if (v.localService) s += 4;
    return s;
  };
  return [...voices].sort((a, b) => score(b) - score(a))[0] || null;
}

class TTSPlayer {
  constructor() {
    this.queue = []; // entries: { type: 'mp3', data } | { type: 'speech', text }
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
    if (preStarterPlayer) preStarterPlayer.stop();
    this.hadOutput = true;
    updateVoiceBadge('EDGE');
    this.queue.push({ type: 'mp3', data: b64 });
    if (!this.playing) this._loop();
  }
  enqueueSpeech(text) {
    if (!this.enabled || this.stopped || !text) return;
    if (!('speechSynthesis' in window)) return;
    const parts = splitForBrowserSpeech(text);
    if (!parts.length) return;
    if (preStarterPlayer) preStarterPlayer.stop();
    this.hadOutput = true;
    updateVoiceBadge('BROWSER');
    parts.forEach((chunk) => this.queue.push({ type: 'speech', text: chunk }));
    if (!this.playing) this._loop();
  }
  stop() {
    this.stopped = true;
    if (preStarterPlayer) preStarterPlayer.stop();
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
    this.queue = [];
    this.playing = false;
    const orbEl = $('orb-container');
    if (orbEl) orbEl.classList.remove('speaking');
    if (orb) orb.setActive(false);
    if (typeof this.onDone === 'function') this.onDone();
  }
  reset() {
    this.stopped = true;
    this.hadOutput = false;
    if (preStarterPlayer) preStarterPlayer.stop();
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
    this.queue = [];
    this.playing = false;
    this.stopped = false;
  }
  async _loop() {
    this.playing = true;
    const orbEl = $('orb-container');
    if (orbEl) orbEl.classList.add('speaking');
    if (orb) orb.setActive(true);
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
      } else if (seg.type === 'speech') {
        await this._speakBrowser(seg.text);
      }
    }
    this.playing = false;
    if (orbEl) orbEl.classList.remove('speaking');
    if (orb) orb.setActive(false);
    if (typeof this.onDone === 'function') this.onDone();
  }
  _speakBrowser(text) {
    return new Promise((resolve) => {
      if (!('speechSynthesis' in window) || this.stopped) return resolve();
      const utt = new SpeechSynthesisUtterance(text);
      const chosen = pickBestBrowserVoice(settings.browserVoice);
      if (chosen) utt.voice = chosen;
      utt.rate = Math.max(0.7, Math.min(1.5, 1 + (Number(settings.rate) || 0) / 100));
      utt.pitch = Math.max(0.6, Math.min(1.4, 1 + (Number(settings.pitch) || 0) / 25));
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolve();
      };
      const guard = setTimeout(done, Math.max(4000, text.length * 110));
      utt.onend = done;
      utt.onerror = done;
      try {
        window.speechSynthesis.speak(utt);
      } catch (_) {
        done();
      }
    });
  }
}

function updateVoiceBadge(activeEngine) {
  const el = $('voice-engine-badge');
  if (!el) return;
  const eng = activeEngine || (settings.ttsEngine || 'auto').toUpperCase();
  el.textContent = `VOICE: ${eng}`;
  el.classList.toggle('fallback', eng === 'BROWSER');
}

function playWakeChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioCtxForChime) audioCtxForChime = new AudioCtx();
    if (audioCtxForChime.state === 'suspended') audioCtxForChime.resume().catch(() => {});
    const now = audioCtxForChime.currentTime;
    const osc = audioCtxForChime.createOscillator();
    const gain = audioCtxForChime.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(540, now);
    osc.frequency.exponentialRampToValueAtTime(980, now + 0.14);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.11, now + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);
    osc.connect(gain);
    gain.connect(audioCtxForChime.destination);
    osc.start(now);
    osc.stop(now + 0.25);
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
  const text = String(raw || '');
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts.map((part) => {
    if (part.startsWith('```') && part.endsWith('```')) {
      const inner = part.slice(3, -3);
      const nl = inner.indexOf('\n');
      const lang = nl > -1 ? inner.slice(0, nl).trim() || 'code' : 'code';
      const code = nl > -1 ? inner.slice(nl + 1) : inner;
      const safeCode = escapeHtml(code);
      return `<div class="code-block-wrap"><div class="code-block-head"><span>${escapeHtml(lang.toUpperCase())}</span><button class="copy-code-btn" type="button">COPY</button></div><pre><code>${safeCode}</code></pre></div>`;
    }
    let html = escapeHtml(part);
    html = html.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\n/g, '<br>');
    return html;
  }).join('');
}

function buildAuthHeaders(extra = {}) {
  const h = { ...extra };
  if (byok.groq) h['X-Groq-Key'] = byok.groq;
  if (byok.tavily) h['X-Tavily-Key'] = byok.tavily;
  h['X-Local-Only'] = settings.localOnly ? '1' : '0';
  return h;
}

function formatRate(val) {
  const n = Number(val) || 0;
  return (n >= 0 ? '+' : '') + n + '%';
}
function formatPitch(val) {
  const n = Number(val) || 0;
  return (n >= 0 ? '+' : '') + n + 'Hz';
}

/* ==================== SETTINGS & BYOK ==================== */
function loadLocalConfig() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    settings = { ...DEFAULT_SETTINGS, ...s };
  } catch (_) {}
  try {
    const k = JSON.parse(localStorage.getItem(BYOK_KEY) || '{}');
    byok = { groq: k.groq || '', tavily: k.tavily || '' };
  } catch (_) {}

  if ($('rate-slider')) $('rate-slider').value = settings.rate;
  if ($('rate-val')) $('rate-val').textContent = formatRate(settings.rate);
  if ($('pitch-slider')) $('pitch-slider').value = settings.pitch;
  if ($('pitch-val')) $('pitch-val').textContent = formatPitch(settings.pitch);
  if ($('toggle-thinking-sounds')) $('toggle-thinking-sounds').checked = settings.thinkingSounds;
  if ($('toggle-voice-interrupt')) $('toggle-voice-interrupt').checked = settings.voiceInterrupt;
  if ($('toggle-whisper-mic')) $('toggle-whisper-mic').checked = settings.forceWhisperMic;
  if ($('toggle-local-only')) $('toggle-local-only').checked = settings.localOnly;
  if ($('byok-groq')) $('byok-groq').value = byok.groq;
  if ($('byok-tavily')) $('byok-tavily').value = byok.tavily;
  if ($('tts-engine-select')) $('tts-engine-select').value = settings.ttsEngine || 'auto';
  if ($('wake-phrase-input')) $('wake-phrase-input').value = settings.wakePhrase || 'hey jarvis, jarvis, ok jarvis';
  if ($('toggle-wake-word')) $('toggle-wake-word').checked = Boolean(settings.wakeWord);
  if ($('toggle-wake-rearm')) $('toggle-wake-rearm').checked = settings.autoRearmWake !== false;
  if ($('tts-btn')) $('tts-btn').classList.toggle('tts-active', settings.ttsEnabled);
  updateVoiceBadge((settings.ttsEngine || 'auto').toUpperCase());
  updatePrivacyBadge();
}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
  updatePrivacyBadge();
}

function updatePrivacyBadge() {
  const pill = $('privacy-pill');
  if (!pill) return;
  pill.innerHTML = settings.localOnly
    ? '<span class="dot-cyan"></span> LOCAL VAULT'
    : '<span class="dot-cyan"></span> SERVER SYNC';
}

/* ==================== PAGE NAVIGATION ==================== */
function switchPage(pageName) {
  document.querySelectorAll('.hud-page').forEach((p) => p.classList.remove('active'));
  document.querySelectorAll('.nav-tab[data-page]').forEach((b) => b.classList.remove('active'));
  const target = $(`page-${pageName}`);
  const btn = $(`nav-${pageName}`);
  if (target) target.classList.add('active');
  if (btn) btn.classList.add('active');
  if (pageName === 'vault') refreshVaultUI();
  if (pageName === 'vision') refreshSnapshotsUI();
}

function setMode() {
  currentMode = 'jarvis';
  if ($('mode-label')) $('mode-label').textContent = 'CORE: UNIFIED AUTO-ROUTE';
}

/* ==================== CHAT UI & LOCAL VAULT SYNC ==================== */
function hideWelcome() {
  const w = $('welcome-screen');
  if (w) w.style.display = 'none';
}

function appendMessageEl(role, rawText, metaLabel) {
  hideWelcome();
  const list = $('chat-messages');
  const wrap = document.createElement('div');
  wrap.className = `message ${role}`;
  const avatar = document.createElement('div');
  avatar.className = 'msg-avatar';
  avatar.textContent = role === 'assistant' ? 'AI' : 'OP';
  const body = document.createElement('div');
  body.className = 'msg-body';
  const label = document.createElement('div');
  label.className = 'msg-label';
  label.textContent = metaLabel || (role === 'assistant' ? 'J.A.R.V.I.S' : 'OPERATOR');
  const content = document.createElement('div');
  content.className = 'msg-content';
  content.innerHTML = renderMarkdownSafe(rawText);
  body.appendChild(label);
  body.appendChild(content);
  wrap.appendChild(avatar);
  wrap.appendChild(body);
  list.appendChild(wrap);
  list.scrollTop = list.scrollHeight;
  return content;
}

async function persistCurrentSession() {
  if (!currentMessages.length) return;
  if (!currentSessionId) currentSessionId = 'local-' + Date.now().toString(36);
  const firstUser = currentMessages.find((m) => m.role === 'user');
  const title = firstUser ? firstUser.content.slice(0, 48) : 'Untitled Session';
  await JarvisVault.put('sessions', {
    id: currentSessionId,
    title,
    updatedAt: Date.now(),
    messages: currentMessages,
  });
}

async function refreshVaultUI() {
  const sessions = (await JarvisVault.getAll('sessions')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if ($('vault-count')) $('vault-count').textContent = `${sessions.length} SESSIONS`;
  const container = $('session-list');
  if (!container) return;
  if (!sessions.length) {
    container.innerHTML = '<div class="empty-note">No saved local sessions yet.</div>';
    return;
  }
  container.innerHTML = '';
  sessions.forEach((s) => {
    const row = document.createElement('div');
    row.className = 'session-row';
    row.innerHTML = `
      <div style="min-width:0;flex:1;">
        <div class="session-row-title">${escapeHtml(s.title || s.id)}</div>
        <div class="session-row-meta">${s.messages.length} msgs // ${new Date(s.updatedAt).toLocaleString()}</div>
      </div>
      <button class="hud-btn sm danger" data-del="${escapeHtml(s.id)}">DEL</button>`;
    row.addEventListener('click', (e) => {
      if (e.target.dataset.del) {
        e.stopPropagation();
        JarvisVault.del('sessions', e.target.dataset.del).then(refreshVaultUI);
        return;
      }
      loadSessionToConsole(s);
    });
    container.appendChild(row);
  });
}

function loadSessionToConsole(session) {
  currentSessionId = session.id;
  currentMessages = [...(session.messages || [])];
  const list = $('chat-messages');
  list.querySelectorAll('.message').forEach((m) => m.remove());
  currentMessages.forEach((m) => appendMessageEl(m.role, m.content));
  switchPage('console');
  showToast('Loaded session from local device vault.');
}

function startNewChat() {
  stopActiveStream();
  currentSessionId = 'local-' + Date.now().toString(36);
  currentMessages = [];
  const list = $('chat-messages');
  list.querySelectorAll('.message').forEach((m) => m.remove());
  const w = $('welcome-screen');
  if (w) w.style.display = 'flex';
  if ($('activity-list')) $('activity-list').innerHTML = '<div class="empty-note">New session initialized.</div>';
  switchPage('console');
}

/* ==================== TELEMETRY & RADAR ==================== */
function pushTelemetry(act) {
  const list = $('activity-list');
  if (!list || !act) return;
  const empty = list.querySelector('.empty-note');
  if (empty) empty.remove();
  const item = document.createElement('div');
  const route = act.route || act.query_type || '';
  item.className = `tel-item ${route === 'realtime' ? 'realtime' : route === 'vision' || route === 'camera' ? 'vision' : ''}`;
  const detail = act.message || act.query || (act.query_type ? `${act.query_type} (${act.elapsed_ms ?? 0}ms)` : act.route || '');
  item.innerHTML = `<div class="tel-ev">${escapeHtml(act.event || 'EVENT')}</div><div class="tel-msg">${escapeHtml(detail)}</div>`;
  list.appendChild(item);
  list.scrollTop = list.scrollHeight;
}

function renderRadarResults(payload) {
  if (!payload) return;
  if ($('radar-query-tag')) $('radar-query-tag').textContent = (payload.query || 'LIVE').toUpperCase();
  if ($('search-results-answer') && payload.answer) {
    $('search-results-answer').textContent = payload.answer;
  }
  const list = $('search-results-list');
  if (!list) return;
  const results = payload.results || [];
  if (!results.length) {
    list.innerHTML = '<div class="empty-note">No web sources returned (add Tavily key in Vault > BYOK Keys).</div>';
    return;
  }
  list.innerHTML = results.map((r) => {
    const score = r.score != null ? `RELEVANCE: ${Math.round(r.score * 100)}%` : 'SOURCE';
    const url = (r.url || '').startsWith('http') ? r.url : '';
    return `<div class="source-card">
      <a href="${escapeHtml(url || '#')}" target="_blank" rel="noopener">${escapeHtml(r.title || url || 'Source')}</a>
      <p>${escapeHtml((r.content || '').slice(0, 220))}</p>
      <span class="tag-mono">${score}</span>
    </div>`;
  }).join('');
}

/* ==================== ACTIONS & BACKGROUND TASKS ==================== */
function handleActions(actions) {
  if (!actions) return;
  const openSafe = (url) => {
    if (url && /^https?:\/\//i.test(url)) {
      const w = window.open(url, '_blank', 'noopener');
      if (!w) showToast('Popup blocked — allow popups for this HUD to auto-launch links.');
    }
  };
  (actions.wopens || []).forEach(openSafe);
  (actions.plays || []).forEach(openSafe);
  (actions.googlesearches || []).forEach(openSafe);
  (actions.youtubesearches || []).forEach(openSafe);
  if (actions.cam) {
    if (actions.cam.action === 'open' || actions.cam.action === 'open_and_capture') {
      switchPage('vision');
      startWebcam().then(() => {
        if (actions.cam.action === 'open_and_capture') {
          setTimeout(() => analyzeCurrentFrame(actions.cam.resend_message || 'What do you see?'), 900);
        }
      }).catch(() => {});
    } else if (actions.cam.action === 'close') {
      stopVisualFeed();
    }
  }
}

function handleBackgroundTasks(tasks, contentEl) {
  if (!tasks || !tasks.length || !contentEl) return;
  tasks.forEach((task) => {
    const card = document.createElement('div');
    card.className = 'bg-task-card';
    card.innerHTML = `<div class="bg-task-row"><span>[BG TASK] ${escapeHtml(task.type.toUpperCase())}</span><span class="bg-status">RUNNING...</span></div><div style="color:var(--text-dim);margin-top:4px;">${escapeHtml(task.label || '')}</div>`;
    contentEl.appendChild(card);
    const timer = setInterval(async () => {
      try {
        const r = await fetch(`${API}/tasks/${encodeURIComponent(task.task_id)}`);
        if (!r.ok) return;
        const data = await r.json();
        if (data.status === 'completed') {
          clearInterval(timer);
          card.classList.add('done');
          card.querySelector('.bg-status').textContent = 'READY';
          const btn = document.createElement('button');
          btn.className = 'hud-btn sm primary';
          btn.style.marginTop = '8px';
          btn.textContent = 'OPEN VIEWER';
          btn.onclick = () => window.open(`${API}/viewer.html?task_id=${encodeURIComponent(task.task_id)}`, '_blank');
          card.appendChild(btn);
          showToast('Background task ready! Click OPEN VIEWER.');
        } else if (data.status === 'failed') {
          clearInterval(timer);
          card.classList.add('failed');
          card.querySelector('.bg-status').textContent = 'FAILED';
        }
      } catch (_) {}
    }, 1500);
  });
}

/* ==================== STREAMING CHAT ENGINE ==================== */
function stopActiveStream() {
  if (activeController) {
    activeController.abort();
    activeController = null;
  }
  if (ttsPlayer) ttsPlayer.stop();
  isStreaming = false;
  if ($('stop-btn')) $('stop-btn').style.display = 'none';
  if ($('send-btn')) $('send-btn').style.display = '';
  if ($('orb-container')) $('orb-container').classList.remove('active');
}

async function sendMessage(textOverride, opts = {}) {
  const input = $('message-input');
  const text = (textOverride !== undefined ? textOverride : input.value).trim();
  if (!text || isStreaming) return;

  if (textOverride === undefined) {
    input.value = '';
    input.style.height = 'auto';
    if ($('char-count')) $('char-count').textContent = '';
  }

  const endpoint = opts.forceMode === 'realtime' && !opts.imgBase64
    ? '/chat/realtime/stream'
    : '/chat/jarvis/stream';

  const displayMsg = text;
  const payloadMsg = opts.imgBase64 ? `${text} ${CAM_BYPASS_TOKEN}` : text;

  const historyToSend = currentMessages.slice(-16).map((m) => ({ role: m.role, content: m.content }));
  if (!opts.silentConsole) {
    appendMessageEl('user', displayMsg);
    currentMessages.push({ role: 'user', content: displayMsg });
  }

  pauseWakeForTurn();
  isStreaming = true;
  activeController = new AbortController();
  if ($('stop-btn')) $('stop-btn').style.display = '';
  if ($('send-btn')) $('send-btn').style.display = 'none';
  if ($('orb-container')) $('orb-container').classList.add('active');
  if (ttsPlayer) { ttsPlayer.reset(); ttsPlayer.unlock(); }
  if (settings.ttsEnabled && settings.thinkingSounds && preStarterPlayer && !opts.silentConsole) {
    preStarterPlayer.play();
  }

  const contentEl = opts.silentConsole ? null : appendMessageEl('assistant', '...', 'J.A.R.V.I.S');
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
        voice: settings.voice,
        rate: formatRate(settings.rate),
        pitch: formatPitch(settings.pitch),
        local_only: settings.localOnly,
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
        if (data.activity) pushTelemetry(data.activity);
        if (data.search_results) renderRadarResults(data.search_results);
        if (data.actions) handleActions(data.actions);
        if (data.background_tasks && contentEl) handleBackgroundTasks(data.background_tasks, contentEl);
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
          ttsPlayer.enqueueSpeech(data.text);
        }
        if (data.error) throw new Error(data.error);
      }
    }

    // Safety net: if edge-tts stayed completely silent on Render/offline, speak via browser speechSynthesis
    if (
      settings.ttsEnabled &&
      !opts.disableTts &&
      settings.ttsEngine !== 'edge' &&
      ttsPlayer &&
      !ttsPlayer.hadOutput &&
      fullText.trim()
    ) {
      ttsPlayer.enqueueSpeech(fullText);
    }
    if (!opts.silentConsole) {
      currentMessages.push({ role: 'assistant', content: fullText || '(No response)' });
      await persistCurrentSession();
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
    if ($('orb-container')) $('orb-container').classList.remove('active');
    if (settings.wakeWord && settings.autoRearmWake && !(ttsPlayer && ttsPlayer.playing)) {
      scheduleWakeRestart(600);
    }
  }
}

/* ==================== DUAL-ENGINE MIC (FIXES BRAVE & MOBILE) ==================== */
function setMicUI(active, label = 'LISTENING', hint = 'Speak your command...') {
  isListening = active;
  if ($('mic-btn')) $('mic-btn').classList.toggle('listening', active);
  if ($('speech-widget')) $('speech-widget').classList.toggle('visible', active);
  if ($('speech-label')) $('speech-label').textContent = label;
  if ($('speech-widget-text')) $('speech-widget-text').textContent = hint;
}

async function startWhisperRecording() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Microphone API unavailable in this browser.');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recordedChunks = [];
    const mime = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
    mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) recordedChunks.push(e.data); };
    mediaRecorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      setMicUI(false);
      const blob = new Blob(recordedChunks, { type: mime || 'audio/webm' });
      if (blob.size < 400) return;
      showToast('Transcribing audio via Whisper...');
      const fd = new FormData();
      fd.append('file', blob, 'voice.webm');
      try {
        const r = await fetch(`${API}/stt`, { method: 'POST', headers: buildAuthHeaders(), body: fd });
        const d = await r.json();
        if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
        if (d.text) sendMessage(d.text);
        else showToast('No speech detected — try speaking closer to the mic.');
      } catch (err) {
        showToast(`Whisper STT error: ${err.message}`);
      }
    };
    mediaRecorder.start();
    if ($('mic-engine-badge')) $('mic-engine-badge').textContent = 'MIC: WHISPER';
    setMicUI(true, 'RECORDING (WHISPER)', 'Speak now, then click mic again to send...');
  } catch (err) {
    showToast('Mic permission denied: ' + err.message);
  }
}

function stopWhisperRecording() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  } else {
    setMicUI(false);
  }
}

function toggleMic() {
  pauseWakeForTurn();
  if (settings.voiceInterrupt && ttsPlayer && ttsPlayer.playing) {
    ttsPlayer.stop();
  }
  if (isListening) {
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      stopWhisperRecording();
    } else if (recognition) {
      try { recognition.stop(); } catch (_) {}
      setMicUI(false);
    }
    return;
  }

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || settings.forceWhisperMic || whisperFallbackActive) {
    startWhisperRecording();
    return;
  }

  recognition = new SR();
  recognition.lang = 'en-US';
  recognition.interimResults = true;
  recognition.continuous = false;
  let finalTranscript = '';

  recognition.onstart = () => {
    if ($('mic-engine-badge')) $('mic-engine-badge').textContent = 'MIC: WEB SPEECH';
    setMicUI(true, 'LISTENING', 'Speak now...');
  };
  recognition.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) finalTranscript += e.results[i][0].transcript;
      else interim += e.results[i][0].transcript;
    }
    if ($('speech-widget-text')) $('speech-widget-text').textContent = (finalTranscript || interim).trim() || 'Speak now...';
  };
  recognition.onerror = (e) => {
    setMicUI(false);
    if (e.error === 'network' || e.error === 'service-not-allowed') {
      // Brave blocks Google cloud STT — seamlessly switch to Groq Whisper!
      whisperFallbackActive = true;
      showToast('Browser blocked Web Speech — switched automatically to Whisper Mic!');
      startWhisperRecording();
    } else if (e.error !== 'no-speech' && e.error !== 'aborted') {
      showToast(`Voice error: ${e.error}`);
    }
  };
  recognition.onend = () => {
    setMicUI(false);
    if (finalTranscript.trim()) sendMessage(finalTranscript.trim());
  };

  try {
    recognition.start();
  } catch (_) {
    startWhisperRecording();
  }
}


/* ==================== WAKE-WORD ENGINE ("HEY JARVIS") ==================== */
function getWakePhrases() {
  const raw = (settings.wakePhrase || 'hey jarvis, jarvis, ok jarvis')
    .split(',')
    .map((p) => p.toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const expanded = new Set(raw);
  // Add gentle phonetic STT variants for "jarvis"
  for (const p of raw) {
    if (p.includes('jarvis')) {
      expanded.add(p.replace('jarvis', 'jarves'));
      expanded.add(p.replace('jarvis', 'javis'));
    }
  }
  return [...expanded].sort((a, b) => b.length - a.length);
}

function parseWakePhrase(transcript) {
  const norm = String(transcript || '')
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return { matched: false, remainder: '' };
  for (const phrase of getWakePhrases()) {
    const re = new RegExp(`(?:^|\\s)${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
    const m = re.exec(norm);
    if (m) {
      const after = norm.slice(m.index + m[0].length).trim();
      return { matched: true, remainder: after };
    }
  }
  return { matched: false, remainder: '' };
}

function updateWakeUI(state, label) {
  wakeState = state;
  const btn = $('wake-btn');
  const badge = $('wake-badge');
  const hud = $('speech-widget');
  if (btn) {
    btn.classList.toggle('armed', state === 'standby' || state === 'paused');
    btn.classList.toggle('triggered', state === 'armed_command');
    btn.classList.toggle('blocked', state === 'blocked');
  }
  if (badge) {
    const map = {
      off: 'WAKE: OFF',
      standby: 'WAKE: ARMED',
      armed_command: 'WAKE: CMD...',
      paused: 'WAKE: PAUSED',
      blocked: 'WAKE: ALT+J',
    };
    badge.textContent = label || map[state] || 'WAKE: OFF';
    badge.className = state === 'standby' || state === 'paused' ? 'armed'
      : state === 'armed_command' ? 'triggered'
      : state === 'blocked' ? 'blocked' : '';
  }
  if (hud && state === 'armed_command') {
    hud.classList.add('visible', 'wake-armed');
    if ($('speech-label')) $('speech-label').textContent = 'AWAITING COMMAND';
    if ($('speech-widget-text')) $('speech-widget-text').textContent = 'Yes? Go ahead...';
  } else if (hud && state !== 'armed_command' && !isListening) {
    hud.classList.remove('visible', 'wake-armed');
  }
}

async function acquireWakeLock() {
  if (!('wakeLock' in navigator) || wakeLockRef) return;
  try { wakeLockRef = await navigator.wakeLock.request('screen'); } catch (_) {}
}

function releaseWakeLock() {
  if (wakeLockRef) {
    try { wakeLockRef.release(); } catch (_) {}
    wakeLockRef = null;
  }
}

function pauseWakeForTurn() {
  clearTimeout(wakeRestartTimer);
  clearTimeout(wakeCmdTimer);
  if (wakeRecognition) {
    try { wakeRecognition.onend = null; wakeRecognition.stop(); } catch (_) {}
    wakeRecognition = null;
  }
  if (settings.wakeWord && wakeState !== 'blocked') {
    updateWakeUI('paused');
  }
}

function scheduleWakeRestart(delayMs = 450) {
  clearTimeout(wakeRestartTimer);
  if (!settings.wakeWord || wakeState === 'blocked') return;
  wakeRestartTimer = setTimeout(() => {
    if (!settings.wakeWord || isStreaming || isListening || (ttsPlayer && ttsPlayer.playing)) return;
    startWakeListener();
  }, delayMs);
}

function stopWakeWord(keepSetting = false) {
  if (!keepSetting) {
    settings.wakeWord = false;
    saveSettings();
    if ($('toggle-wake-word')) $('toggle-wake-word').checked = false;
  }
  clearTimeout(wakeRestartTimer);
  clearTimeout(wakeCmdTimer);
  if (wakeRecognition) {
    try { wakeRecognition.onend = null; wakeRecognition.stop(); } catch (_) {}
    wakeRecognition = null;
  }
  releaseWakeLock();
  updateWakeUI('off');
}

function startWakeListener() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    updateWakeUI('blocked', 'WAKE: UNSUPPORTED');
    showToast('Wake-word requires Chrome, Edge, or Android Chrome. Use Alt+J or the Mic button here!', 5000);
    return;
  }
  if (wakeRecognition) {
    try { wakeRecognition.onend = null; wakeRecognition.stop(); } catch (_) {}
    wakeRecognition = null;
  }
  if (isStreaming || isListening || (ttsPlayer && ttsPlayer.playing)) {
    updateWakeUI('paused');
    return;
  }

  const sr = new SR();
  sr.lang = 'en-US';
  sr.continuous = true;
  sr.interimResults = true;
  sr.maxAlternatives = 1;
  wakeRecognition = sr;

  sr.onstart = () => {
    wakeErrorCount = 0;
    if (wakeState !== 'armed_command') updateWakeUI('standby');
  };

  sr.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      const text = (res && res[0] ? res[0].transcript : '').trim();
      const isFinal = Boolean(res && res.isFinal);
      if (!text) continue;

      if (wakeState === 'armed_command') {
        if ($('speech-widget-text')) $('speech-widget-text').textContent = text;
        if (isFinal) {
          clearTimeout(wakeCmdTimer);
          const cmd = text.trim();
          pauseWakeForTurn();
          if (cmd) sendMessage(cmd);
        }
        continue;
      }

      const hit = parseWakePhrase(text);
      if (hit.matched) {
        if (hit.remainder && isFinal) {
          playWakeChime();
          pauseWakeForTurn();
          sendMessage(hit.remainder);
          return;
        }
        if (wakeState !== 'armed_command') {
          playWakeChime();
          if (settings.voiceInterrupt && ttsPlayer && ttsPlayer.playing) ttsPlayer.stop();
          updateWakeUI('armed_command');
          clearTimeout(wakeCmdTimer);
          wakeCmdTimer = setTimeout(() => {
            if (wakeState === 'armed_command') {
              updateWakeUI('standby');
            }
          }, 7000);
        }
        if (hit.remainder && !isFinal) {
          if ($('speech-widget-text')) $('speech-widget-text').textContent = hit.remainder;
        }
      }
    }
  };

  sr.onerror = (e) => {
    const err = String(e.error || '');
    if (err === 'network' || err === 'service-not-allowed') {
      wakeErrorCount++;
      updateWakeUI('blocked', 'WAKE: ALT+J');
      showToast('This browser blocks background Web Speech (common on Brave). Press Alt+J anytime for instant Whisper voice!', 6000);
      if (wakeRecognition) {
        try { wakeRecognition.onend = null; } catch (_) {}
        wakeRecognition = null;
      }
      return;
    }
    if (err === 'not-allowed' || err === 'audio-capture') {
      stopWakeWord(false);
      showToast('Microphone access denied for Wake-Word mode.');
      return;
    }
    if (err !== 'no-speech' && err !== 'aborted') {
      wakeErrorCount++;
    }
  };

  sr.onend = () => {
    wakeRecognition = null;
    if (!settings.wakeWord || wakeState === 'blocked' || isStreaming || isListening || (ttsPlayer && ttsPlayer.playing)) return;
    const backoff = Math.min(5000, 350 + wakeErrorCount * 600);
    scheduleWakeRestart(backoff);
  };

  try {
    sr.start();
    acquireWakeLock();
  } catch (_) {
    scheduleWakeRestart(900);
  }
}

function toggleWakeWord(explicitOn) {
  const next = typeof explicitOn === 'boolean' ? explicitOn : !settings.wakeWord;
  if (!next) {
    stopWakeWord(false);
    showToast('Wake-Word mode turned OFF.');
    return;
  }
  settings.wakeWord = true;
  saveSettings();
  if ($('toggle-wake-word')) $('toggle-wake-word').checked = true;
  wakeErrorCount = 0;
  playWakeChime();
  updateWakeUI('standby');
  showToast('Wake-Word armed! Say "Hey Jarvis" (or press Alt+J anytime).');
  startWakeListener();
}

/* ==================== VISION LAB (WEBCAM + SCREEN CAPTURE) ==================== */
async function startWebcam() {
  stopVisualFeed();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Camera API not supported in this browser.');
    return;
  }
  activeStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
  $('cam-video').srcObject = activeStream;
  $('video-placeholder').style.display = 'none';
  $('vision-feed-status').textContent = 'WEBCAM LIVE';
}

async function startScreenShare() {
  stopVisualFeed();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    showToast('Screen capture is only supported on desktop browsers.');
    return;
  }
  try {
    activeStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    $('cam-video').srcObject = activeStream;
    $('video-placeholder').style.display = 'none';
    $('vision-feed-status').textContent = 'SCREEN LIVE';
    activeStream.getVideoTracks()[0].onended = stopVisualFeed;
  } catch (err) {
    showToast('Screen capture canceled.');
  }
}

function stopVisualFeed() {
  if (activeStream) {
    activeStream.getTracks().forEach((t) => t.stop());
    activeStream = null;
  }
  if ($('cam-video')) $('cam-video').srcObject = null;
  if ($('video-placeholder')) $('video-placeholder').style.display = '';
  if ($('vision-feed-status')) $('vision-feed-status').textContent = 'STANDBY';
}

function captureFrameBase64() {
  const video = $('cam-video');
  const canvas = $('cam-canvas');
  if (!video || !activeStream || video.videoWidth < 32) return null;
  const maxW = 1024;
  const scale = Math.min(1, maxW / video.videoWidth);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85);
}

async function analyzeCurrentFrame(promptOverride) {
  const dataUrl = captureFrameBase64();
  if (!dataUrl) {
    showToast('Start Webcam or Screen Share first!');
    return;
  }
  const prompt = (promptOverride || $('vision-prompt').value || 'Describe what you see clearly.').trim();
  $('vision-output').textContent = 'Analyzing optical frame...';
  await JarvisVault.put('snapshots', { id: 'snap-' + Date.now(), createdAt: Date.now(), prompt, dataUrl });
  refreshSnapshotsUI();
  const reply = await sendMessage(prompt, {
    imgBase64: dataUrl.split(',')[1],
    silentConsole: true,
    onChunk: (txt) => { $('vision-output').textContent = txt; },
  });
  if (reply) $('vision-output').textContent = reply;
}

async function refreshSnapshotsUI() {
  const snaps = (await JarvisVault.getAll('snapshots')).sort((a, b) => b.createdAt - a.createdAt);
  const grid = $('snapshot-grid');
  if (!grid) return;
  if (!snaps.length) {
    grid.innerHTML = '<div class="empty-note">No local snapshots yet.</div>';
    return;
  }
  grid.innerHTML = snaps.slice(0, 12).map((s) => `
    <div class="snap-card">
      <img src="${s.dataUrl}" alt="Snapshot" />
      <div class="snap-meta">${escapeHtml((s.prompt || '').slice(0, 36))}</div>
    </div>`).join('');
}

/* ==================== HEALTH, VOICES & PRELOAD ==================== */
async function checkHealth() {
  try {
    const r = await fetch(`${API}/health`);
    const d = await r.json();
    const ok = d && d.status === 'healthy';
    $('status-dot').classList.toggle('offline', !ok);
    $('status-text').textContent = ok ? 'ONLINE' : 'OFFLINE';
    if (ok && !d.server_has_groq_key && !byok.groq) {
      showToast('Add your free Groq API key in VAULT / SYS > BYOK Keys to begin!', 6000);
    }
  } catch (_) {
    $('status-dot').classList.add('offline');
    $('status-text').textContent = 'OFFLINE';
  }
}


function populateBrowserVoices() {
  const sel = $('browser-voice-select');
  if (!sel || !('speechSynthesis' in window)) return;
  const voices = window.speechSynthesis.getVoices() || [];
  const english = voices.filter((v) => /^en/i.test(v.lang || ''));
  const list = english.length ? english : voices;
  sel.innerHTML = '<option value="">Auto (Best English / British Voice)</option>' +
    list.map((v) => `<option value="${escapeHtml(v.name)}">${escapeHtml(v.name)} (${escapeHtml(v.lang)})</option>`).join('');
  sel.value = settings.browserVoice || '';
}

async function loadVoices() {
  const sel = $('voice-select');
  if (!sel) return;
  try {
    const r = await fetch(`${API}/voices`);
    const d = await r.json();
    sel.innerHTML = (d.voices || []).map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label)}</option>`).join('');
    sel.value = settings.voice;
  } catch (_) {
    sel.innerHTML = '<option value="en-GB-RyanNeural">J.A.R.V.I.S Classic (Ryan — British Male)</option>';
  }
}

async function preloadStarterAudio() {
  for (const file of PRE_STARTER_FILES) {
    try {
      const r = await fetch(`${API}/audio/${file}.mp3`);
      if (!r.ok) continue;
      const blob = await r.blob();
      const b64 = await new Promise((res) => {
        const fr = new FileReader();
        fr.onloadend = () => res((fr.result || '').split(',')[1] || '');
        fr.readAsDataURL(blob);
      });
      if (b64) PRE_STARTER_CACHE[file] = b64;
    } catch (_) {}
  }
}

/* ==================== INIT & EVENT BINDING ==================== */
async function init() {
  await JarvisVault.init();
  loadLocalConfig();

  ttsPlayer = new TTSPlayer();
  ttsPlayer.enabled = settings.ttsEnabled;
  ttsPlayer.onDone = () => {
    if (settings.wakeWord && settings.autoRearmWake && !isStreaming && !isListening) {
      scheduleWakeRestart(450);
    }
  };
  preStarterPlayer = new PreStarterPlayer();
  if ('speechSynthesis' in window) {
    populateBrowserVoices();
    window.speechSynthesis.onvoiceschanged = populateBrowserVoices;
  }

  // Greeting
  const h = new Date().getHours();
  if ($('welcome-title')) {
    $('welcome-title').textContent = h < 12 ? 'GOOD MORNING.' : h < 17 ? 'GOOD AFTERNOON.' : 'GOOD EVENING.';
  }

  // WebGL Orb
  if (typeof OrbRenderer !== 'undefined' && $('orb-container')) {
    try { orb = new OrbRenderer($('orb-container'), { hue: 0, hoverIntensity: 0.35, backgroundColor: [0.01, 0.03, 0.05] }); } catch (_) {}
  }

  // Sub-page navigation
  document.querySelectorAll('.nav-tab[data-page]').forEach((btn) => {
    btn.addEventListener('click', () => switchPage(btn.dataset.page));
  });
  // Unified single-mode console — J.A.R.V.I.S routes automatically

  // Console controls
  $('send-btn').addEventListener('click', () => sendMessage());
  $('stop-btn').addEventListener('click', stopActiveStream);
  $('mic-btn').addEventListener('click', toggleMic);
  $('wake-btn').addEventListener('click', () => toggleWakeWord());
  // Global instant wake hotkey: Alt+J (works in Brave, Chrome, Edge without conflicting with OS Ctrl+Space)
  document.addEventListener('keydown', (e) => {
    if (e.altKey && (e.key === 'j' || e.key === 'J')) {
      e.preventDefault();
      playWakeChime();
      switchPage('console');
      if (ttsPlayer && ttsPlayer.playing) ttsPlayer.stop();
      toggleMic();
    }
  });
  $('quick-cam-btn').addEventListener('click', () => switchPage('vision'));
  $('new-chat-btn').addEventListener('click', startNewChat);
  $('telemetry-toggle').addEventListener('click', () => $('activity-panel').classList.toggle('open'));
  $('activity-close').addEventListener('click', () => $('activity-panel').classList.remove('open'));
  $('tts-btn').addEventListener('click', () => {
    settings.ttsEnabled = !settings.ttsEnabled;
    ttsPlayer.enabled = settings.ttsEnabled;
    if (!settings.ttsEnabled) ttsPlayer.stop();
    $('tts-btn').classList.toggle('tts-active', settings.ttsEnabled);
    saveSettings();
  });

  $('message-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  });
  $('message-input').addEventListener('input', (e) => {
    e.target.style.height = 'auto';
    e.target.style.height = Math.min(e.target.scrollHeight, 120) + 'px';
    $('char-count').textContent = e.target.value.length > 80 ? `${e.target.value.length} CHARS` : '';
  });

  // Delegate Copy Code button clicks
  $('chat-messages').addEventListener('click', (e) => {
    if (e.target.classList.contains('copy-code-btn')) {
      const code = e.target.closest('.code-block-wrap')?.querySelector('code')?.textContent || '';
      navigator.clipboard.writeText(code).then(() => showToast('Code copied to clipboard!'));
    }
  });

  // Quick chips
  document.querySelectorAll('.hud-chip').forEach((c) => {
    c.addEventListener('click', () => {
      if (c.dataset.action === 'open-vision') return switchPage('vision');
      if (c.dataset.msg) sendMessage(c.dataset.msg);
    });
  });

  // Vision Lab controls
  $('start-cam-btn').addEventListener('click', () => startWebcam().catch((e) => showToast('Camera error: ' + e.message)));
  $('start-screen-btn').addEventListener('click', startScreenShare);
  $('stop-feed-btn').addEventListener('click', stopVisualFeed);
  $('analyze-frame-btn').addEventListener('click', () => analyzeCurrentFrame());
  $('clear-snaps-btn').addEventListener('click', async () => { await JarvisVault.clear('snapshots'); refreshSnapshotsUI(); showToast('Local snapshots wiped.'); });
  document.querySelectorAll('[data-vprompt]').forEach((b) => {
    b.addEventListener('click', () => { $('vision-prompt').value = b.dataset.vprompt; });
  });

  // Realtime Radar controls
  const runRadar = async () => {
    const q = $('radar-input').value.trim();
    if (!q) return;
    $('search-results-answer').textContent = 'Scanning live web sources...';
    const reply = await sendMessage(q, {
      forceMode: 'realtime',
      silentConsole: true,
      disableTts: false,
      onChunk: (txt) => { $('search-results-answer').textContent = txt; },
    });
    if (reply) $('search-results-answer').textContent = reply;
  };
  $('radar-scan-btn').addEventListener('click', runRadar);
  $('radar-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') runRadar(); });

  // Voice Studio & Wake-Word controls
  $('tts-engine-select').addEventListener('change', (e) => {
    settings.ttsEngine = e.target.value;
    updateVoiceBadge(settings.ttsEngine.toUpperCase());
    saveSettings();
  });
  $('voice-select').addEventListener('change', (e) => { settings.voice = e.target.value; saveSettings(); });
  $('browser-voice-select').addEventListener('change', (e) => { settings.browserVoice = e.target.value; saveSettings(); });
  $('wake-phrase-input').addEventListener('change', (e) => { settings.wakePhrase = e.target.value.trim() || 'hey jarvis'; saveSettings(); });
  $('toggle-wake-word').addEventListener('change', (e) => { toggleWakeWord(e.target.checked); });
  $('toggle-wake-rearm').addEventListener('change', (e) => { settings.autoRearmWake = e.target.checked; saveSettings(); });
  $('rate-slider').addEventListener('input', (e) => { settings.rate = Number(e.target.value); $('rate-val').textContent = formatRate(settings.rate); saveSettings(); });
  $('pitch-slider').addEventListener('input', (e) => { settings.pitch = Number(e.target.value); $('pitch-val').textContent = formatPitch(settings.pitch); saveSettings(); });
  $('toggle-thinking-sounds').addEventListener('change', (e) => { settings.thinkingSounds = e.target.checked; saveSettings(); });
  $('toggle-voice-interrupt').addEventListener('change', (e) => { settings.voiceInterrupt = e.target.checked; saveSettings(); });
  $('toggle-whisper-mic').addEventListener('change', (e) => { settings.forceWhisperMic = e.target.checked; saveSettings(); });
  $('toggle-local-only').addEventListener('change', (e) => { settings.localOnly = e.target.checked; saveSettings(); });

  $('test-voice-btn').addEventListener('click', async () => {
    ttsPlayer.reset(); ttsPlayer.unlock();
    const sample = 'All systems online. J.A.R.V.I.S voice synthesis and wake-word module ready.';
    if (settings.ttsEngine === 'browser') {
      ttsPlayer.enqueueSpeech(sample);
      showToast('Playing via on-device Browser Voice.');
      return;
    }
    try {
      const r = await fetch(`${API}/tts/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: sample,
          voice: settings.voice,
          rate: formatRate(settings.rate),
          pitch: formatPitch(settings.pitch),
          tts_engine: settings.ttsEngine || 'auto',
        }),
      });
      const d = await r.json();
      if (d.audio) {
        ttsPlayer.enqueue(d.audio);
      } else if (d.fallback && settings.ttsEngine !== 'edge') {
        ttsPlayer.enqueueSpeech(d.text || sample);
        showToast('Edge neural unavailable — switched to Browser Voice fallback!');
      } else {
        showToast('Voice test failed.');
      }
    } catch (err) {
      if (settings.ttsEngine !== 'edge') {
        ttsPlayer.enqueueSpeech(sample);
        showToast('Server unreachable — speaking via Browser Voice fallback.');
      } else {
        showToast('Voice test error: ' + err.message);
      }
    }
  });

  // BYOK controls
  $('save-byok-btn').addEventListener('click', () => {
    byok.groq = $('byok-groq').value.trim();
    byok.tavily = $('byok-tavily').value.trim();
    localStorage.setItem(BYOK_KEY, JSON.stringify(byok));
    showToast('BYOK keys saved locally on this device.');
  });
  $('clear-byok-btn').addEventListener('click', () => {
    byok = { groq: '', tavily: '' };
    $('byok-groq').value = '';
    $('byok-tavily').value = '';
    localStorage.removeItem(BYOK_KEY);
    showToast('BYOK keys cleared from this device.');
  });

  // Browser Permissions Hub
  $('perm-mic-btn').addEventListener('click', async () => {
    try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach((t) => t.stop()); showToast('Microphone permission GRANTED.'); }
    catch (e) { showToast('Microphone denied: ' + e.message); }
  });
  $('perm-cam-btn').addEventListener('click', async () => {
    try { const s = await navigator.mediaDevices.getUserMedia({ video: true }); s.getTracks().forEach((t) => t.stop()); showToast('Camera permission GRANTED.'); }
    catch (e) { showToast('Camera denied: ' + e.message); }
  });
  $('perm-notif-btn').addEventListener('click', async () => {
    if (!('Notification' in window)) return showToast('Notifications unsupported.');
    const res = await Notification.requestPermission();
    showToast('Notifications: ' + res.toUpperCase());
  });
  $('perm-clip-btn').addEventListener('click', () => {
    navigator.clipboard.writeText('J.A.R.V.I.S HUD Clipboard Link Active').then(() => showToast('Clipboard write verified!')).catch(() => showToast('Clipboard blocked.'));
  });
  document.querySelectorAll('[data-launch]').forEach((b) => {
    b.addEventListener('click', () => window.open(b.dataset.launch, '_blank', 'noopener'));
  });

  // Local Vault export/import/wipe
  $('export-vault-btn').addEventListener('click', async () => {
    const sessions = await JarvisVault.getAll('sessions');
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), sessions }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `jarvis-local-vault-${Date.now()}.json`;
    a.click();
    showToast('Exported local history JSON.');
  });
  $('import-vault-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      for (const s of (parsed.sessions || [])) await JarvisVault.put('sessions', s);
      refreshVaultUI();
      showToast('Imported local sessions into device vault.');
    } catch (_) { showToast('Invalid JSON backup file.'); }
  });
  $('wipe-vault-btn').addEventListener('click', async () => {
    await JarvisVault.clear('sessions');
    await JarvisVault.clear('snapshots');
    startNewChat();
    refreshVaultUI();
    showToast('All on-device history & snapshots wiped.');
  });

  // PWA Service Worker & Install Prompt
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if ($('install-pwa-btn')) $('install-pwa-btn').style.display = 'flex';
  });
  if ($('install-pwa-btn')) {
    $('install-pwa-btn').addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      $('install-pwa-btn').style.display = 'none';
    });
  }

  setMode('jarvis');
  if (settings.wakeWord) {
    updateWakeUI('paused', 'WAKE: TAP TO ARM');
  }
  await Promise.all([checkHealth(), loadVoices(), preloadStarterAudio()]);
}

document.addEventListener('DOMContentLoaded', init);
