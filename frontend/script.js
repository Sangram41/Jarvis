/* J.A.R.V.I.S v3.0 // VOICE-FIRST TACTICAL HUD CORE
 * - Auto-Silence VAD Whisper Mic + Live Volume Meter (fixes mic not hearing / Brave / Mobile)
 * - Composed British J.A.R.V.I.S Voice (Edge Neural + Browser SpeechSynthesis Fallback)
 * - Live Lens Mode (Rear/Front Camera Flip + Real-Time Continuous Scan & Speak)
 * - Comms Hub: Local Contacts, 1-Tap Calling (tel:), Caller Intel Lookup, AI Email Writer & Opt-In Inbox Summarizer
 * - 100% On-Device Storage (IndexedDB + localStorage) — Zero Server Disk History
 */

const API = (typeof window !== 'undefined' && window.location.origin && window.location.origin !== 'null')
  ? window.location.origin
  : 'http://localhost:8000';

const CAM_BYPASS_TOKEN = 'TTCAMTOKENTT';
const PRE_STARTER_FILES = ['starter_1','starter_2','starter_3','starter_4','starter_5','starter_6','starter_7','starter_8','starter_9','starter_10'];
const PRE_STARTER_CACHE = {};

const SETTINGS_KEY = 'jarvis_v3_settings';
const BYOK_KEY = 'jarvis_v3_byok';

const DEFAULT_SETTINGS = {
  voice: 'en-GB-RyanNeural',
  ttsEngine: 'auto',
  browserVoice: '',
  rate: 8,
  pitch: -3,
  thinkingSounds: true,
  voiceInterrupt: true,
  forceWhisperMic: true,       // Smart Whisper + Auto-Silence VAD works everywhere (Brave, Android, iOS, Linux)
  wakeWord: false,
  wakePhrase: 'hey jarvis, jarvis, ok jarvis',
  autoRearmWake: true,
  localOnly: true,
  ttsEnabled: true,
};

let settings = { ...DEFAULT_SETTINGS };
let byok = { groq: '', tavily: '', mailHost: 'imap.gmail.com', mailUser: '', mailPass: '' };
let currentSessionId = null;
let currentMessages = [];
let isStreaming = false;
let activeController = null;

// Media, Voice & VAD State
let orb = null;
let ttsPlayer = null;
let preStarterPlayer = null;
let recognition = null;
let mediaRecorder = null;
let recordedChunks = [];
let isListening = false;
let vadAudioCtx = null;
let vadRaf = null;
let activeStream = null;
let camFacingMode = 'environment'; // Rear camera default on mobile (Google Lens style)
let liveLensTimer = null;
let liveLensRunning = false;
let deferredInstallPrompt = null;
let lastDraft = null;

// Wake-Word State
let wakeRecognition = null;
let wakeState = 'off';
let wakeRestartTimer = null;
let wakeCmdTimer = null;
let wakeErrorCount = 0;
let audioCtxForChime = null;

const $ = (id) => document.getElementById(id);

/* ==================== ON-DEVICE INDEXEDDB VAULT ==================== */
const JarvisVault = {
  db: null,
  async init() {
    return new Promise((resolve) => {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open('JarvisLocalVaultV3', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('snapshots')) db.createObjectStore('snapshots', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('contacts')) db.createObjectStore('contacts', { keyPath: 'id' });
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

/* ==================== AUDIO & VOICE PLAYERS ==================== */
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

function cleanTextForSpeech(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' Code block displayed on screen. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_#>~\[\]]+/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitForBrowserSpeech(text) {
  const clean = cleanTextForSpeech(text);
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
    if (l.startsWith('en-gb')) s += 55;
    else if (l.startsWith('en-au') || l.startsWith('en-in')) s += 30;
    else if (l.startsWith('en')) s += 20;
    else return -100;
    if (/(ryan|daniel|arthur|oliver|thomas|george|google uk english male|brian|natural|neural)/i.test(n)) s += 35;
    if (/male/i.test(n)) s += 10;
    if (/espeak|compact/i.test(n)) s -= 15;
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
    if (preStarterPlayer) preStarterPlayer.stop();
    this.hadOutput = true;
    updateVoiceBadge('EDGE');
    this.queue.push({ type: 'mp3', data: b64 });
    if (!this.playing) this._loop();
  }
  enqueueSpeech(text) {
    if (!this.enabled || this.stopped || !text || !('speechSynthesis' in window)) return;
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
    if ('speechSynthesis' in window) { try { window.speechSynthesis.cancel(); } catch (_) {} }
    this.queue = [];
    this.playing = false;
    if ($('orb-container')) $('orb-container').classList.remove('speaking');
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
    if ('speechSynthesis' in window) { try { window.speechSynthesis.cancel(); } catch (_) {} }
    this.queue = [];
    this.playing = false;
    this.stopped = false;
  }
  async _loop() {
    this.playing = true;
    if ($('orb-container')) $('orb-container').classList.add('speaking');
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
    if ($('orb-container')) $('orb-container').classList.remove('speaking');
    if (orb) orb.setActive(false);
    if (typeof this.onDone === 'function') this.onDone();
  }
  _speakBrowser(text) {
    return new Promise((resolve) => {
      if (!('speechSynthesis' in window) || this.stopped) return resolve();
      const utt = new SpeechSynthesisUtterance(text);
      const chosen = pickBestBrowserVoice(settings.browserVoice);
      if (chosen) utt.voice = chosen;
      utt.rate = Math.max(0.75, Math.min(1.4, 1 + (Number(settings.rate) || 0) / 100));
      utt.pitch = Math.max(0.7, Math.min(1.3, 1 + (Number(settings.pitch) || 0) / 25));
      let settled = false;
      const done = () => { if (settled) return; settled = true; clearTimeout(guard); resolve(); };
      const guard = setTimeout(done, Math.max(4000, text.length * 110));
      utt.onend = done;
      utt.onerror = done;
      try { window.speechSynthesis.speak(utt); } catch (_) { done(); }
    });
  }
}

function updateVoiceBadge(eng) {
  const el = $('voice-engine-badge');
  if (!el) return;
  const label = eng || (settings.ttsEngine || 'auto').toUpperCase();
  el.textContent = `VOICE: ${label}`;
  el.classList.toggle('fallback', label === 'BROWSER');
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
    osc.frequency.exponentialRampToValueAtTime(980, now + 0.13);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.11, now + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    osc.connect(gain);
    gain.connect(audioCtxForChime.destination);
    osc.start(now);
    osc.stop(now + 0.23);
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
      return `<div class="code-block-wrap"><div class="code-block-head"><span>${escapeHtml(lang.toUpperCase())}</span><button class="copy-code-btn" type="button">COPY</button></div><pre><code>${escapeHtml(code)}</code></pre></div>`;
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
  if (byok.mailHost) h['X-Mail-Host'] = byok.mailHost;
  if (byok.mailUser) h['X-Mail-User'] = byok.mailUser;
  if (byok.mailPass) h['X-Mail-Pass'] = byok.mailPass;
  h['X-Local-Only'] = settings.localOnly ? '1' : '0';
  return h;
}

function formatRate(v) { const n = Number(v) || 0; return (n >= 0 ? '+' : '') + n + '%'; }
function formatPitch(v) { const n = Number(v) || 0; return (n >= 0 ? '+' : '') + n + 'Hz'; }

/* ==================== SETTINGS & BYOK ==================== */
function loadLocalConfig() {
  try { settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; } catch (_) {}
  try { byok = { ...byok, ...JSON.parse(localStorage.getItem(BYOK_KEY) || '{}') }; } catch (_) {}

  if ($('tts-engine-select')) $('tts-engine-select').value = settings.ttsEngine || 'auto';
  if ($('rate-slider')) $('rate-slider').value = settings.rate;
  if ($('rate-val')) $('rate-val').textContent = formatRate(settings.rate);
  if ($('pitch-slider')) $('pitch-slider').value = settings.pitch;
  if ($('pitch-val')) $('pitch-val').textContent = formatPitch(settings.pitch);
  if ($('wake-phrase-input')) $('wake-phrase-input').value = settings.wakePhrase;
  if ($('toggle-wake-word')) $('toggle-wake-word').checked = Boolean(settings.wakeWord);
  if ($('toggle-wake-rearm')) $('toggle-wake-rearm').checked = settings.autoRearmWake !== false;
  if ($('toggle-whisper-mic')) $('toggle-whisper-mic').checked = settings.forceWhisperMic !== false;
  if ($('toggle-thinking-sounds')) $('toggle-thinking-sounds').checked = settings.thinkingSounds;
  if ($('toggle-voice-interrupt')) $('toggle-voice-interrupt').checked = settings.voiceInterrupt;
  if ($('toggle-local-only')) $('toggle-local-only').checked = settings.localOnly;
  if ($('byok-groq')) $('byok-groq').value = byok.groq || '';
  if ($('byok-tavily')) $('byok-tavily').value = byok.tavily || '';
  if ($('mail-host')) $('mail-host').value = byok.mailHost || 'imap.gmail.com';
  if ($('mail-user')) $('mail-user').value = byok.mailUser || '';
  if ($('mail-pass')) $('mail-pass').value = byok.mailPass || '';
  if ($('tts-btn')) $('tts-btn').classList.toggle('tts-active', settings.ttsEnabled);
  updateVoiceBadge((settings.ttsEngine || 'auto').toUpperCase());
}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
}

/* ==================== NAVIGATION ==================== */
function switchPage(pageName) {
  document.querySelectorAll('.hud-page').forEach((p) => p.classList.remove('active'));
  document.querySelectorAll('.nav-tab[data-page]').forEach((b) => b.classList.remove('active'));
  if ($(`page-${pageName}`)) $(`page-${pageName}`).classList.add('active');
  if ($(`nav-${pageName}`)) $(`nav-${pageName}`).classList.add('active');
  if (pageName === 'vault') refreshVaultUI();
  if (pageName === 'vision') refreshSnapshotsUI();
  if (pageName === 'comms') refreshContactsUI();
}

/* ==================== CHAT UI & VAULT ==================== */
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
  await JarvisVault.put('sessions', {
    id: currentSessionId,
    title: firstUser ? firstUser.content.slice(0, 48) : 'Session',
    updatedAt: Date.now(),
    messages: currentMessages,
  });
}

async function refreshVaultUI() {
  const sessions = (await JarvisVault.getAll('sessions')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if ($('vault-count')) $('vault-count').textContent = `${sessions.length} SESSIONS`;
  const container = $('session-list');
  if (!container) return;
  if (!sessions.length) { container.innerHTML = '<div class="empty-note">No saved local sessions yet.</div>'; return; }
  container.innerHTML = '';
  sessions.forEach((s) => {
    const row = document.createElement('div');
    row.className = 'session-row';
    row.innerHTML = `<div style="min-width:0;flex:1;"><div class="session-row-title">${escapeHtml(s.title || s.id)}</div><div class="session-row-meta">${s.messages.length} msgs</div></div><button class="hud-btn sm danger" data-del="${escapeHtml(s.id)}">DEL</button>`;
    row.addEventListener('click', (e) => {
      if (e.target.dataset.del) { e.stopPropagation(); JarvisVault.del('sessions', e.target.dataset.del).then(refreshVaultUI); return; }
      currentSessionId = s.id;
      currentMessages = [...(s.messages || [])];
      $('chat-messages').querySelectorAll('.message').forEach((m) => m.remove());
      currentMessages.forEach((m) => appendMessageEl(m.role, m.content));
      switchPage('console');
    });
    container.appendChild(row);
  });
}

function startNewChat() {
  stopActiveStream();
  currentSessionId = 'local-' + Date.now().toString(36);
  currentMessages = [];
  $('chat-messages').querySelectorAll('.message').forEach((m) => m.remove());
  if ($('welcome-screen')) $('welcome-screen').style.display = 'flex';
  switchPage('console');
}

/* ==================== HANDS-FREE VOICE COMMAND INTERCEPTOR ==================== */
async function tryLocalVoiceCommand(text) {
  const t = text.trim();
  const tl = t.toLowerCase();

  // 1. Call someone: "call mom" / "call 9876543210"
  const callMatch = tl.match(/^(?:please\s+)?(?:call|dial|phone)\s+(.+)$/i);
  if (callMatch) {
    const target = callMatch[1].trim();
    await triggerCall(target);
    return true;
  }

  // 2. Caller lookup: "who is calling 9876543210" / "lookup number ..."
  const lookupMatch = tl.match(/^(?:who is calling|caller lookup|lookup number|identify caller|check number)\s+(.+)$/i);
  if (lookupMatch) {
    switchPage('comms');
    $('caller-input').value = lookupMatch[1].trim();
    await runCallerLookup();
    return true;
  }

  // 3. Summarize / Read / Check Emails
  if (/(summarize|read|check|alert).*(mail|email|inbox)/i.test(tl)) {
    switchPage('comms');
    await runInboxSummary(/unread|alert/i.test(tl));
    return true;
  }

  // 4. Write an Email: "write an email to X about Y"
  const mailMatch = t.match(/^(?:write|draft|compose)\s+(?:an?\s+)?(?:e?mail)\s+(?:to\s+([^\s]+@[^\s]+|\S+)\s+)?(?:about\s+|saying\s+)?(.+)$/i);
  if (mailMatch) {
    switchPage('comms');
    $('mail-to').value = (mailMatch[1] && mailMatch[1].includes('@')) ? mailMatch[1] : '';
    $('mail-instruction').value = mailMatch[2] || t;
    await runMailDraft();
    return true;
  }

  // 5. Live Lens / Camera
  if (/(open live lens|start live lens|what is in front of me|scan with camera)/i.test(tl)) {
    switchPage('vision');
    await startWebcam();
    setTimeout(() => analyzeCurrentFrame('Identify what is directly in front of the camera in 1-2 crisp sentences.'), 900);
    return true;
  }

  return false;
}

/* ==================== COMMS HUB (CALLS, CALLER INTEL, MAIL) ==================== */
async function refreshContactsUI() {
  const list = $('contacts-list');
  if (!list) return;
  const contacts = await JarvisVault.getAll('contacts');
  if (!contacts.length) {
    list.innerHTML = '<div class="empty-note">Add contacts here so you can say "Call Mom" by voice.</div>';
    return;
  }
  list.innerHTML = '';
  contacts.forEach((c) => {
    const row = document.createElement('div');
    row.className = 'session-row';
    row.innerHTML = `<div><div class="session-row-title">${escapeHtml(c.name)}</div><div class="session-row-meta">${escapeHtml(c.phone)}</div></div>
      <div class="btn-row"><button class="hud-btn sm primary" data-dial="${escapeHtml(c.phone)}">CALL</button><button class="hud-btn sm danger" data-delc="${escapeHtml(c.id)}">X</button></div>`;
    row.addEventListener('click', (e) => {
      if (e.target.dataset.dial) { window.location.href = `tel:${e.target.dataset.dial.replace(/\s+/g, '')}`; return; }
      if (e.target.dataset.delc) { JarvisVault.del('contacts', e.target.dataset.delc).then(refreshContactsUI); }
    });
    list.appendChild(row);
  });
}

async function triggerCall(targetRaw) {
  const q = String(targetRaw || $('caller-input')?.value || '').trim();
  if (!q) { showToast('Enter a name or phone number to call.'); return; }
  const contacts = await JarvisVault.getAll('contacts');
  const match = contacts.find((c) => c.name.toLowerCase() === q.toLowerCase() || c.name.toLowerCase().includes(q.toLowerCase()));
  const phone = match ? match.phone : q.replace(/[^\d+]/g, '');
  if (!phone || phone.length < 3) {
    const msg = `I couldn't find "${q}" in your local contacts. Add them in COMMS > Local Contacts first.`;
    appendMessageEl('assistant', msg);
    if (ttsPlayer && settings.ttsEnabled) ttsPlayer.enqueueSpeech(msg);
    switchPage('comms');
    return;
  }
  const spoken = `Dialing ${match ? match.name : phone} now, sir.`;
  appendMessageEl('assistant', spoken);
  if (ttsPlayer && settings.ttsEnabled) ttsPlayer.enqueueSpeech(spoken);
  window.location.href = `tel:${phone.replace(/\s+/g, '')}`;
}

async function runCallerLookup() {
  const q = ($('caller-input')?.value || '').trim();
  if (!q) { showToast('Enter a phone number or caller name first.'); return; }
  $('caller-output').textContent = 'Checking local contacts & public web intel...';

  const contacts = await JarvisVault.getAll('contacts');
  const localHit = contacts.find((c) => c.phone.replace(/\D/g, '').endsWith(q.replace(/\D/g, '').slice(-7)) || c.name.toLowerCase().includes(q.toLowerCase()));
  if (localHit) {
    const msg = `Local Contact Match: ${localHit.name} (${localHit.phone}).`;
    $('caller-output').textContent = msg;
    if (ttsPlayer && settings.ttsEnabled) ttsPlayer.enqueueSpeech(msg);
    return;
  }

  try {
    const r = await fetch(`${API}/caller/lookup`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        query: q,
        tts: settings.ttsEnabled,
        tts_engine: settings.ttsEngine,
        voice: settings.voice,
        rate: formatRate(settings.rate),
        pitch: formatPitch(settings.pitch),
      }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    $('caller-output').textContent = d.brief || 'No public intel found.';
    if (d.audio && ttsPlayer && settings.ttsEnabled) ttsPlayer.enqueue(d.audio);
    else if (d.fallback && d.brief && ttsPlayer && settings.ttsEnabled) ttsPlayer.enqueueSpeech(d.brief);
  } catch (err) {
    $('caller-output').textContent = `Lookup error: ${err.message}`;
  }
}

async function runMailDraft() {
  const to = ($('mail-to')?.value || '').trim();
  const instruction = ($('mail-instruction')?.value || '').trim();
  if (!instruction) { showToast('Describe what the email should say.'); return; }
  $('mail-draft-output').textContent = 'Drafting email...';
  try {
    const r = await fetch(`${API}/mail/draft`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ to, instruction }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    lastDraft = d;
    $('mail-draft-output').textContent = `TO: ${d.to || '(choose recipient)'}\nSUBJECT: ${d.subject}\n\n${d.body}`;
    $('open-mail-app-btn').style.display = '';
    $('copy-mail-btn').style.display = '';
    if (ttsPlayer && settings.ttsEnabled) ttsPlayer.enqueueSpeech(`Email drafted with subject ${d.subject}. Tap Open Mail App to send.`);
  } catch (err) {
    $('mail-draft-output').textContent = `Draft error: ${err.message}`;
  }
}

async function runInboxSummary(unreadOnly = false) {
  $('mail-summary-output').textContent = unreadOnly ? 'Checking unread email alerts...' : 'Reading & summarizing recent emails...';
  try {
    const r = await fetch(`${API}/mail/summary`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        limit: 6,
        unread_only: unreadOnly,
        tts: settings.ttsEnabled,
        tts_engine: settings.ttsEngine,
        voice: settings.voice,
        rate: formatRate(settings.rate),
        pitch: formatPitch(settings.pitch),
      }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    $('mail-summary-output').textContent = d.summary || 'Done.';
    const list = $('mail-items-list');
    list.innerHTML = (d.emails || []).map((m) => `
      <div class="session-row" style="cursor:default;">
        <div style="min-width:0;">
          <div class="session-row-title">${escapeHtml(m.subject)}</div>
          <div class="session-row-meta">${escapeHtml(m.from)}</div>
        </div>
      </div>`).join('') || '<div class="empty-note">No emails returned.</div>';
    if (d.audio && ttsPlayer && settings.ttsEnabled) ttsPlayer.enqueue(d.audio);
    else if (d.fallback && d.summary && ttsPlayer && settings.ttsEnabled) ttsPlayer.enqueueSpeech(d.summary);
  } catch (err) {
    $('mail-summary-output').textContent = `Inbox error: ${err.message}`;
  }
}

/* ==================== STREAMING CHAT ENGINE ==================== */
function stopActiveStream() {
  if (activeController) { activeController.abort(); activeController = null; }
  if (ttsPlayer) ttsPlayer.stop();
  isStreaming = false;
  if ($('stop-btn')) $('stop-btn').style.display = 'none';
  if ($('send-btn')) $('send-btn').style.display = '';
  if ($('orb-container')) $('orb-container').classList.remove('active');
}

function pushTelemetry(act) {
  const list = $('activity-list');
  if (!list || !act) return;
  const empty = list.querySelector('.empty-note');
  if (empty) empty.remove();
  const item = document.createElement('div');
  item.className = 'tel-item';
  const detail = act.message || act.query || (act.query_type ? `${act.query_type} (${act.elapsed_ms ?? 0}ms)` : act.route || '');
  item.innerHTML = `<div class="tel-ev">${escapeHtml(act.event || 'EVENT')}</div><div class="tel-msg">${escapeHtml(detail)}</div>`;
  list.appendChild(item);
  list.scrollTop = list.scrollHeight;
}

function renderRadarResults(payload) {
  if (!payload) return;
  if ($('radar-query-tag')) $('radar-query-tag').textContent = (payload.query || 'LIVE').toUpperCase();
  if ($('search-results-answer') && payload.answer) $('search-results-answer').textContent = payload.answer;
  const list = $('search-results-list');
  if (!list) return;
  const results = payload.results || [];
  list.innerHTML = results.length
    ? results.map((r) => `<div class="source-card"><a href="${escapeHtml(r.url || '#')}" target="_blank" rel="noopener">${escapeHtml(r.title || 'Source')}</a><p>${escapeHtml((r.content || '').slice(0, 200))}</p></div>`).join('')
    : '<div class="empty-note">No live sources found.</div>';
}

function handleActions(actions) {
  if (!actions) return;
  const openSafe = (url) => {
    if (url && /^https?:\/\//i.test(url)) {
      const w = window.open(url, '_blank', 'noopener');
      if (!w) showToast('Popup blocked — allow popups for auto-launch.');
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
    card.innerHTML = `<div class="bg-task-row"><span>[BG] ${escapeHtml(task.type.toUpperCase())}</span><span class="bg-status">RUNNING...</span></div>`;
    contentEl.appendChild(card);
    const timer = setInterval(async () => {
      try {
        const r = await fetch(`${API}/tasks/${encodeURIComponent(task.task_id)}`);
        if (!r.ok) return;
        const d = await r.json();
        if (d.status === 'completed') {
          clearInterval(timer);
          card.classList.add('done');
          card.querySelector('.bg-status').textContent = 'READY';
          const btn = document.createElement('button');
          btn.className = 'hud-btn sm primary';
          btn.style.marginTop = '6px';
          btn.textContent = 'OPEN VIEWER';
          btn.onclick = () => window.open(`${API}/viewer.html?task_id=${encodeURIComponent(task.task_id)}`, '_blank');
          card.appendChild(btn);
        } else if (d.status === 'failed') {
          clearInterval(timer);
          card.querySelector('.bg-status').textContent = 'FAILED';
        }
      } catch (_) {}
    }, 1500);
  });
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

  // Check local hands-free phone/mail/lens commands first
  if (!opts.imgBase64 && !opts.silentConsole && !opts.skipLocalCommands) {
    const handled = await tryLocalVoiceCommand(text);
    if (handled) return;
  }

  const endpoint = opts.forceMode === 'realtime' && !opts.imgBase64 ? '/chat/realtime/stream' : '/chat/jarvis/stream';
  const payloadMsg = opts.imgBase64 ? `${text} ${CAM_BYPASS_TOKEN}` : text;
  const historyToSend = currentMessages.slice(-14).map((m) => ({ role: m.role, content: m.content }));

  if (!opts.silentConsole) {
    appendMessageEl('user', text);
    currentMessages.push({ role: 'user', content: text });
  }

  pauseWakeForTurn();
  isStreaming = true;
  activeController = new AbortController();
  if ($('stop-btn')) $('stop-btn').style.display = '';
  if ($('send-btn')) $('send-btn').style.display = 'none';
  if ($('orb-container')) $('orb-container').classList.add('active');
  if (ttsPlayer) { ttsPlayer.reset(); ttsPlayer.unlock(); }
  if (settings.ttsEnabled && settings.thinkingSounds && preStarterPlayer && !opts.silentConsole) preStarterPlayer.play();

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

    if (settings.ttsEnabled && !opts.disableTts && settings.ttsEngine !== 'edge' && ttsPlayer && !ttsPlayer.hadOutput && fullText.trim()) {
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
    if (settings.wakeWord && settings.autoRearmWake && !(ttsPlayer && ttsPlayer.playing)) scheduleWakeRestart(600);
  }
}

/* ==================== SMART VAD WHISPER MIC (FIXES "NOT HEARING ME") ==================== */
function setMicUI(active, label = 'LISTENING', hint = 'Speak now...') {
  isListening = active;
  if ($('mic-btn')) $('mic-btn').classList.toggle('listening', active);
  if ($('speech-widget')) $('speech-widget').classList.toggle('visible', active);
  if ($('speech-label')) $('speech-label').textContent = label;
  if ($('speech-widget-text')) $('speech-widget-text').textContent = hint;
  if (!active && $('mic-meter-fill')) $('mic-meter-fill').style.width = '0%';
}

function stopVadMonitor() {
  if (vadRaf) { cancelAnimationFrame(vadRaf); vadRaf = null; }
  if (vadAudioCtx) { try { vadAudioCtx.close(); } catch (_) {} vadAudioCtx = null; }
}

function pickSupportedAudioMime() {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const m of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

async function startWhisperRecording() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Microphone unavailable — open over HTTPS or localhost.');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    recordedChunks = [];
    const mime = pickSupportedAudioMime();
    const ext = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
    mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) recordedChunks.push(e.data); };
    mediaRecorder.onstop = async () => {
      stopVadMonitor();
      stream.getTracks().forEach((t) => t.stop());
      setMicUI(false);
      const blob = new Blob(recordedChunks, { type: mime || 'audio/webm' });
      if (blob.size < 450) { showToast('Audio too short — speak a bit louder or longer.'); return; }
      setMicUI(true, 'TRANSCRIBING', 'Processing your voice...');
      const fd = new FormData();
      fd.append('file', blob, `voice.${ext}`);
      try {
        const r = await fetch(`${API}/stt`, { method: 'POST', headers: buildAuthHeaders(), body: fd });
        const d = await r.json();
        setMicUI(false);
        if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
        if (d.text && d.text.trim()) sendMessage(d.text.trim());
        else showToast('Could not hear speech clearly — check mic volume & try again.');
      } catch (err) {
        setMicUI(false);
        showToast(`Voice STT error: ${err.message}`);
      }
    };

    mediaRecorder.start(250);
    if ($('mic-engine-badge')) $('mic-engine-badge').textContent = 'MIC: WHISPER VAD';
    setMicUI(true, 'LISTENING', 'Speak now — auto-sends when you pause...');

    // Real-time audio level meter + 1.6s auto-silence stop
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      vadAudioCtx = new AudioCtx();
      const src = vadAudioCtx.createMediaStreamSource(stream);
      const analyser = vadAudioCtx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const dataArr = new Uint8Array(analyser.fftSize);
      let heardSpeech = false;
      let silenceStart = 0;
      const startedAt = Date.now();

      const tick = () => {
        if (!mediaRecorder || mediaRecorder.state !== 'recording') return;
        analyser.getByteTimeDomainData(dataArr);
        let sum = 0;
        for (let i = 0; i < dataArr.length; i++) {
          const v = (dataArr[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / dataArr.length);
        const pct = Math.min(100, Math.round(rms * 420));
        if ($('mic-meter-fill')) $('mic-meter-fill').style.width = `${pct}%`;

        const now = Date.now();
        if (rms > 0.025) {
          heardSpeech = true;
          silenceStart = 0;
        } else if (heardSpeech) {
          if (!silenceStart) silenceStart = now;
          if (now - silenceStart > 1600) {
            stopWhisperRecording();
            return;
          }
        } else if (now - startedAt > 9000) {
          stopWhisperRecording();
          return;
        }
        vadRaf = requestAnimationFrame(tick);
      };
      vadRaf = requestAnimationFrame(tick);
    }
  } catch (err) {
    showToast('Mic permission denied: ' + err.message);
  }
}

function stopWhisperRecording() {
  stopVadMonitor();
  if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
  else setMicUI(false);
}

function toggleMic() {
  pauseWakeForTurn();
  if (settings.voiceInterrupt && ttsPlayer && ttsPlayer.playing) ttsPlayer.stop();
  if (isListening) {
    if (mediaRecorder && mediaRecorder.state === 'recording') stopWhisperRecording();
    else if (recognition) { try { recognition.stop(); } catch (_) {} setMicUI(false); }
    return;
  }

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (settings.forceWhisperMic || !SR) {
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
      settings.forceWhisperMic = true;
      saveSettings();
      showToast('Switched automatically to Smart Whisper Mic!');
      startWhisperRecording();
    }
  };
  recognition.onend = () => {
    setMicUI(false);
    if (finalTranscript.trim()) sendMessage(finalTranscript.trim());
  };
  try { recognition.start(); } catch (_) { startWhisperRecording(); }
}

/* ==================== WAKE-WORD ENGINE ==================== */
function getWakePhrases() {
  const raw = (settings.wakePhrase || 'hey jarvis, jarvis, ok jarvis')
    .split(',').map((p) => p.toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const s = new Set(raw);
  for (const p of raw) {
    if (p.includes('jarvis')) { s.add(p.replace('jarvis', 'jarves')); s.add(p.replace('jarvis', 'javis')); }
  }
  return [...s].sort((a, b) => b.length - a.length);
}

function parseWakePhrase(transcript) {
  const norm = String(transcript || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm) return { matched: false, remainder: '' };
  for (const phrase of getWakePhrases()) {
    const re = new RegExp(`(?:^|\\s)${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
    const m = re.exec(norm);
    if (m) return { matched: true, remainder: norm.slice(m.index + m[0].length).trim() };
  }
  return { matched: false, remainder: '' };
}

function updateWakeUI(state, label) {
  wakeState = state;
  if ($('wake-btn')) {
    $('wake-btn').classList.toggle('armed', state === 'standby' || state === 'paused');
    $('wake-btn').classList.toggle('triggered', state === 'armed_command');
  }
  if ($('wake-badge')) {
    const map = { off: 'WAKE: OFF', standby: 'WAKE: ARMED', armed_command: 'WAKE: CMD', paused: 'WAKE: PAUSED', blocked: 'WAKE: ALT+J' };
    $('wake-badge').textContent = label || map[state] || 'WAKE: OFF';
    $('wake-badge').className = `hud-pill ${state === 'standby' || state === 'paused' ? 'armed' : state === 'armed_command' ? 'triggered' : state === 'blocked' ? 'blocked' : ''}`;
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

function stopWakeWord() {
  settings.wakeWord = false; saveSettings();
  if ($('toggle-wake-word')) $('toggle-wake-word').checked = false;
  clearTimeout(wakeRestartTimer); clearTimeout(wakeCmdTimer);
  if (wakeRecognition) { try { wakeRecognition.onend = null; wakeRecognition.stop(); } catch (_) {} wakeRecognition = null; }
  updateWakeUI('off');
}

function startWakeListener() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { updateWakeUI('blocked', 'WAKE: ALT+J'); showToast('Wake-word needs Chrome/Edge. Tap Mic or press Alt+J.'); return; }
  if (wakeRecognition) { try { wakeRecognition.onend = null; wakeRecognition.stop(); } catch (_) {} wakeRecognition = null; }
  if (isStreaming || isListening || (ttsPlayer && ttsPlayer.playing)) { updateWakeUI('paused'); return; }

  const sr = new SR();
  sr.lang = 'en-US'; sr.continuous = true; sr.interimResults = true;
  wakeRecognition = sr;
  sr.onstart = () => { wakeErrorCount = 0; if (wakeState !== 'armed_command') updateWakeUI('standby'); };
  sr.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const text = (e.results[i]?.[0]?.transcript || '').trim();
      const isFinal = Boolean(e.results[i]?.isFinal);
      if (!text) continue;
      if (wakeState === 'armed_command' && isFinal) {
        clearTimeout(wakeCmdTimer); pauseWakeForTurn(); sendMessage(text); return;
      }
      const hit = parseWakePhrase(text);
      if (hit.matched) {
        if (hit.remainder && isFinal) { playWakeChime(); pauseWakeForTurn(); sendMessage(hit.remainder); return; }
        if (wakeState !== 'armed_command') {
          playWakeChime();
          if (settings.voiceInterrupt && ttsPlayer && ttsPlayer.playing) ttsPlayer.stop();
          updateWakeUI('armed_command');
          wakeCmdTimer = setTimeout(() => { if (wakeState === 'armed_command') updateWakeUI('standby'); }, 7000);
        }
      }
    }
  };
  sr.onerror = (e) => {
    if (e.error === 'network' || e.error === 'service-not-allowed') {
      updateWakeUI('blocked', 'WAKE: ALT+J');
      showToast('Browser blocked background wake-word. Use Mic or Alt+J!');
      wakeRecognition = null;
    } else if (e.error === 'not-allowed') {
      stopWakeWord();
    }
  };
  sr.onend = () => {
    wakeRecognition = null;
    if (!settings.wakeWord || wakeState === 'blocked' || isStreaming || isListening || (ttsPlayer && ttsPlayer.playing)) return;
    scheduleWakeRestart(Math.min(4000, 400 + wakeErrorCount * 500));
  };
  try { sr.start(); } catch (_) { scheduleWakeRestart(900); }
}

function toggleWakeWord(explicitOn) {
  const next = typeof explicitOn === 'boolean' ? explicitOn : !settings.wakeWord;
  if (!next) { stopWakeWord(); showToast('Wake-Word OFF.'); return; }
  settings.wakeWord = true; saveSettings();
  if ($('toggle-wake-word')) $('toggle-wake-word').checked = true;
  playWakeChime(); updateWakeUI('standby'); startWakeListener();
}

/* ==================== LIVE LENS (GOOGLE LENS REAL-TIME CAMERA) ==================== */
async function startWebcam() {
  stopVisualFeed();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Camera API unavailable.');
    return;
  }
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
  else showToast(`Camera set to ${camFacingMode === 'environment' ? 'REAR' : 'FRONT'}.`);
}

async function startScreenShare() {
  stopVisualFeed();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    showToast('Screen share is supported on desktop browsers.');
    return;
  }
  try {
    activeStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    $('cam-video').srcObject = activeStream;
    $('video-placeholder').style.display = 'none';
    $('vision-feed-status').textContent = 'SCREEN LIVE';
    activeStream.getVideoTracks()[0].onended = stopVisualFeed;
  } catch (_) { showToast('Screen capture canceled.'); }
}

function stopLiveLens() {
  liveLensRunning = false;
  clearInterval(liveLensTimer);
  liveLensTimer = null;
  if ($('live-lens-btn')) $('live-lens-btn').textContent = 'LIVE LENS: OFF';
  if ($('lens-scan-line')) $('lens-scan-line').classList.remove('active');
}

async function toggleLiveLens() {
  if (liveLensRunning) {
    stopLiveLens();
    showToast('Live Lens stopped.');
    return;
  }
  if (!activeStream) await startWebcam();
  liveLensRunning = true;
  if ($('live-lens-btn')) $('live-lens-btn').textContent = 'LIVE LENS: ON';
  if ($('lens-scan-line')) $('lens-scan-line').classList.add('active');
  showToast('Live Lens active — scanning what is in front of you every 5s.');
  const runTick = () => {
    if (!liveLensRunning || isStreaming || (ttsPlayer && ttsPlayer.playing)) return;
    analyzeCurrentFrame('Briefly tell me what is directly in front of the camera right now in 1 short spoken sentence.');
  };
  setTimeout(runTick, 800);
  liveLensTimer = setInterval(runTick, 5500);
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
  if (!video || !activeStream || video.videoWidth < 32) return null;
  const scale = Math.min(1, 960 / video.videoWidth);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.82);
}

async function analyzeCurrentFrame(promptOverride) {
  const dataUrl = captureFrameBase64();
  if (!dataUrl) { showToast('Start Camera or Screen Share first!'); return; }
  const prompt = (promptOverride || $('vision-prompt').value || 'Describe what is in front of the camera clearly in 1-2 sentences.').trim();
  $('vision-output').textContent = 'Scanning frame...';
  if (!liveLensRunning) {
    await JarvisVault.put('snapshots', { id: 'snap-' + Date.now(), createdAt: Date.now(), prompt, dataUrl });
    refreshSnapshotsUI();
  }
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
  grid.innerHTML = snaps.length
    ? snaps.slice(0, 12).map((s) => `<div class="snap-card"><img src="${s.dataUrl}" alt="Snapshot" /><div class="snap-meta">${escapeHtml((s.prompt || '').slice(0, 32))}</div></div>`).join('')
    : '<div class="empty-note">No local snapshots yet.</div>';
}

/* ==================== HEALTH, VOICES & PRELOAD ==================== */
async function checkHealth() {
  try {
    const r = await fetch(`${API}/health`);
    const d = await r.json();
    const ok = d && d.status === 'healthy';
    $('status-dot').classList.toggle('offline', !ok);
    $('status-text').textContent = ok ? `ONLINE // ${d.chat_model || 'CORE'}` : 'OFFLINE';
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
  sel.innerHTML = '<option value="">Auto (Best British / English Voice)</option>' +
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
    sel.innerHTML = '<option value="en-GB-RyanNeural">J.A.R.V.I.S (Ryan — Composed British Male)</option>';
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

/* ==================== INIT ==================== */
async function init() {
  await JarvisVault.init();
  loadLocalConfig();

  ttsPlayer = new TTSPlayer();
  ttsPlayer.enabled = settings.ttsEnabled;
  ttsPlayer.onDone = () => {
    if (settings.wakeWord && settings.autoRearmWake && !isStreaming && !isListening) scheduleWakeRestart(450);
  };
  preStarterPlayer = new PreStarterPlayer();
  if ('speechSynthesis' in window) {
    populateBrowserVoices();
    window.speechSynthesis.onvoiceschanged = populateBrowserVoices;
  }

  const h = new Date().getHours();
  if ($('welcome-title')) {
    $('welcome-title').textContent = h < 12 ? 'GOOD MORNING, SIR.' : h < 17 ? 'GOOD AFTERNOON, SIR.' : 'GOOD EVENING, SIR.';
  }

  if (typeof OrbRenderer !== 'undefined' && $('orb-container')) {
    try { orb = new OrbRenderer($('orb-container'), { hue: 0, hoverIntensity: 0.35, backgroundColor: [0.02, 0.07, 0.08] }); } catch (_) {}
  }

  document.querySelectorAll('.nav-tab[data-page]').forEach((b) => b.addEventListener('click', () => switchPage(b.dataset.page)));
  $('send-btn').addEventListener('click', () => sendMessage());
  $('stop-btn').addEventListener('click', stopActiveStream);
  $('mic-btn').addEventListener('click', toggleMic);
  $('wake-btn').addEventListener('click', () => toggleWakeWord());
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

  document.addEventListener('keydown', (e) => {
    if (e.altKey && (e.key === 'j' || e.key === 'J')) {
      e.preventDefault(); playWakeChime(); switchPage('console'); toggleMic();
    }
  });

  $('message-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  });
  $('message-input').addEventListener('input', (e) => {
    e.target.style.height = 'auto';
    e.target.style.height = Math.min(e.target.scrollHeight, 100) + 'px';
    $('char-count').textContent = e.target.value.length > 80 ? `${e.target.value.length} CHARS` : '';
  });

  $('chat-messages').addEventListener('click', (e) => {
    if (e.target.classList.contains('copy-code-btn')) {
      const code = e.target.closest('.code-block-wrap')?.querySelector('code')?.textContent || '';
      navigator.clipboard.writeText(code).then(() => showToast('Code copied!'));
    }
  });

  document.querySelectorAll('.hud-chip').forEach((c) => {
    c.addEventListener('click', () => {
      if (c.dataset.action === 'open-vision') return switchPage('vision');
      if (c.dataset.action === 'open-comms') return switchPage('comms');
      if (c.dataset.msg) sendMessage(c.dataset.msg);
    });
  });

  // Live Lens
  $('start-cam-btn').addEventListener('click', () => startWebcam().catch((e) => showToast('Camera error: ' + e.message)));
  $('flip-cam-btn').addEventListener('click', flipCamera);
  $('live-lens-btn').addEventListener('click', toggleLiveLens);
  $('start-screen-btn').addEventListener('click', startScreenShare);
  $('stop-feed-btn').addEventListener('click', stopVisualFeed);
  $('analyze-frame-btn').addEventListener('click', () => analyzeCurrentFrame());
  $('clear-snaps-btn').addEventListener('click', async () => { await JarvisVault.clear('snapshots'); refreshSnapshotsUI(); });
  document.querySelectorAll('[data-vprompt]').forEach((b) => b.addEventListener('click', () => { $('vision-prompt').value = b.dataset.vprompt; }));

  // Comms Hub
  $('caller-lookup-btn').addEventListener('click', runCallerLookup);
  $('quick-call-btn').addEventListener('click', () => triggerCall());
  $('add-contact-btn').addEventListener('click', async () => {
    const name = $('contact-name').value.trim();
    const phone = $('contact-phone').value.trim();
    if (!name || !phone) { showToast('Enter both name and phone number.'); return; }
    await JarvisVault.put('contacts', { id: 'c-' + Date.now(), name, phone });
    $('contact-name').value = ''; $('contact-phone').value = '';
    refreshContactsUI(); showToast(`Saved ${name} on device.`);
  });
  $('draft-mail-btn').addEventListener('click', runMailDraft);
  $('open-mail-app-btn').addEventListener('click', () => {
    if (!lastDraft) return;
    window.location.href = `mailto:${encodeURIComponent(lastDraft.to || '')}?subject=${encodeURIComponent(lastDraft.subject || '')}&body=${encodeURIComponent(lastDraft.body || '')}`;
  });
  $('copy-mail-btn').addEventListener('click', () => {
    if (!lastDraft) return;
    navigator.clipboard.writeText(`Subject: ${lastDraft.subject}\n\n${lastDraft.body}`).then(() => showToast('Email copied!'));
  });
  $('summarize-inbox-btn').addEventListener('click', () => runInboxSummary(false));
  $('unread-alerts-btn').addEventListener('click', () => runInboxSummary(true));

  // Radar
  const runRadar = async () => {
    const q = $('radar-input').value.trim();
    if (!q) return;
    $('search-results-answer').textContent = 'Scanning live web...';
    const reply = await sendMessage(q, { forceMode: 'realtime', silentConsole: true, onChunk: (t) => { $('search-results-answer').textContent = t; } });
    if (reply) $('search-results-answer').textContent = reply;
  };
  $('radar-scan-btn').addEventListener('click', runRadar);
  $('radar-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') runRadar(); });

  // Voice Studio & Settings
  $('tts-engine-select').addEventListener('change', (e) => { settings.ttsEngine = e.target.value; updateVoiceBadge(settings.ttsEngine.toUpperCase()); saveSettings(); });
  $('voice-select').addEventListener('change', (e) => { settings.voice = e.target.value; saveSettings(); });
  $('browser-voice-select').addEventListener('change', (e) => { settings.browserVoice = e.target.value; saveSettings(); });
  $('wake-phrase-input').addEventListener('change', (e) => { settings.wakePhrase = e.target.value.trim() || 'hey jarvis'; saveSettings(); });
  $('rate-slider').addEventListener('input', (e) => { settings.rate = Number(e.target.value); $('rate-val').textContent = formatRate(settings.rate); saveSettings(); });
  $('pitch-slider').addEventListener('input', (e) => { settings.pitch = Number(e.target.value); $('pitch-val').textContent = formatPitch(settings.pitch); saveSettings(); });
  $('toggle-wake-word').addEventListener('change', (e) => toggleWakeWord(e.target.checked));
  $('toggle-wake-rearm').addEventListener('change', (e) => { settings.autoRearmWake = e.target.checked; saveSettings(); });
  $('toggle-whisper-mic').addEventListener('change', (e) => { settings.forceWhisperMic = e.target.checked; saveSettings(); });
  $('toggle-thinking-sounds').addEventListener('change', (e) => { settings.thinkingSounds = e.target.checked; saveSettings(); });
  $('toggle-voice-interrupt').addEventListener('change', (e) => { settings.voiceInterrupt = e.target.checked; saveSettings(); });
  $('toggle-local-only').addEventListener('change', (e) => { settings.localOnly = e.target.checked; saveSettings(); });

  $('test-voice-btn').addEventListener('click', async () => {
    ttsPlayer.reset(); ttsPlayer.unlock();
    const sample = 'All systems online, sir. J.A.R.V.I.S tactical interface is at your service.';
    if (settings.ttsEngine === 'browser') { ttsPlayer.enqueueSpeech(sample); return; }
    try {
      const r = await fetch(`${API}/tts/test`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: sample, voice: settings.voice, rate: formatRate(settings.rate), pitch: formatPitch(settings.pitch), tts_engine: settings.ttsEngine }),
      });
      const d = await r.json();
      if (d.audio) ttsPlayer.enqueue(d.audio);
      else if (d.fallback && settings.ttsEngine !== 'edge') ttsPlayer.enqueueSpeech(d.text || sample);
    } catch (_) { if (settings.ttsEngine !== 'edge') ttsPlayer.enqueueSpeech(sample); }
  });

  // BYOK & Mail Link
  $('save-byok-btn').addEventListener('click', () => {
    byok.groq = $('byok-groq').value.trim();
    byok.tavily = $('byok-tavily').value.trim();
    byok.mailHost = $('mail-host').value.trim() || 'imap.gmail.com';
    byok.mailUser = $('mail-user').value.trim();
    byok.mailPass = $('mail-pass').value.trim();
    localStorage.setItem(BYOK_KEY, JSON.stringify(byok));
    showToast('Keys & Mail Link saved locally on this device.');
  });
  $('clear-byok-btn').addEventListener('click', () => {
    byok = { groq: '', tavily: '', mailHost: 'imap.gmail.com', mailUser: '', mailPass: '' };
    ['byok-groq', 'byok-tavily', 'mail-user', 'mail-pass'].forEach((id) => { if ($(id)) $(id).value = ''; });
    localStorage.removeItem(BYOK_KEY);
    showToast('Cleared all keys from this device.');
  });

  // Permissions & Launcher
  $('perm-mic-btn').addEventListener('click', async () => {
    try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach((t) => t.stop()); showToast('Mic GRANTED.'); }
    catch (e) { showToast('Mic denied: ' + e.message); }
  });
  $('perm-cam-btn').addEventListener('click', async () => {
    try { const s = await navigator.mediaDevices.getUserMedia({ video: true }); s.getTracks().forEach((t) => t.stop()); showToast('Camera GRANTED.'); }
    catch (e) { showToast('Camera denied: ' + e.message); }
  });
  $('perm-notif-btn').addEventListener('click', async () => {
    if ('Notification' in window) showToast('Notifications: ' + (await Notification.requestPermission()).toUpperCase());
  });
  document.querySelectorAll('[data-launch]').forEach((b) => b.addEventListener('click', () => window.open(b.dataset.launch, '_blank', 'noopener')));

  // Vault Export / Import / Wipe
  $('export-vault-btn').addEventListener('click', async () => {
    const sessions = await JarvisVault.getAll('sessions');
    const contacts = await JarvisVault.getAll('contacts');
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), sessions, contacts }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `jarvis-v3-vault-${Date.now()}.json`; a.click();
  });
  $('import-vault-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0]; if (!file) return;
    try {
      const p = JSON.parse(await file.text());
      for (const s of (p.sessions || [])) await JarvisVault.put('sessions', s);
      for (const c of (p.contacts || [])) await JarvisVault.put('contacts', c);
      refreshVaultUI(); refreshContactsUI(); showToast('Vault imported!');
    } catch (_) { showToast('Invalid JSON file.'); }
  });
  $('wipe-vault-btn').addEventListener('click', async () => {
    await JarvisVault.clear('sessions'); await JarvisVault.clear('snapshots'); await JarvisVault.clear('contacts');
    startNewChat(); refreshVaultUI(); refreshContactsUI(); showToast('Device vault wiped.');
  });

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); deferredInstallPrompt = e;
    if ($('install-pwa-btn')) $('install-pwa-btn').style.display = 'flex';
  });
  if ($('install-pwa-btn')) {
    $('install-pwa-btn').addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt(); await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null; $('install-pwa-btn').style.display = 'none';
    });
  }

  await Promise.all([checkHealth(), loadVoices(), preloadStarterAudio()]);
}

document.addEventListener('DOMContentLoaded', init);
