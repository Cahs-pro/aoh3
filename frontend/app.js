/*
 * AoH3 Cloud Emulator - frontend
 *
 * Talks to the backend over:
 *   REST      /api/health, /api/session, /api/emulator/*, /api/upload (raw APK body)
 *   WebSocket /ws   status pushes, binary PNG screen frames (drawn on a canvas), input events
 *
 * Honesty rule: this file never draws a fake game screen. What is shown is whatever the server
 * reports. If the server has no emulator, the page says so and lists why.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const els = {
    stageWrap: $('stage-wrap'), stage: $('stage'), screen: $('screen'),
    overlay: $('overlay'), overlayTitle: $('overlay-title'), overlayText: $('overlay-text'),
    overlayReasons: $('overlay-reasons'), overlayAction: $('overlay-action'), spinner: $('spinner'),
    pillConn: $('pill-connection'), pillConnText: $('pill-connection-text'),
    pillEmu: $('pill-emulator'), pillEmuText: $('pill-emulator-text'),
    btnStart: $('btn-start'), btnStop: $('btn-stop'), btnFs: $('btn-fullscreen'), btnFsText: $('btn-fullscreen-text'),
    timer: $('session-timer'), timerText: $('session-timer-text'),
    apkInput: $('apk-input'), dropzone: $('dropzone'), maxSize: $('max-size'),
    fileInfo: $('file-info'), fileName: $('file-name'), fileMeta: $('file-meta'), btnClearFile: $('btn-clear-file'),
    uploadMsg: $('upload-msg'), progress: $('progress'), progressBar: $('progress-bar'), btnUpload: $('btn-upload'),
    steps: $('steps'),
    kvServer: $('kv-server'), kvSession: $('kv-session'), kvApk: $('kv-apk'), btnBack: $('btn-back'), kvEmulator: $('kv-emulator'), kvStreaming: $('kv-streaming'),
    checks: $('checks'),
    btnSettings: $('btn-settings'), btnInstructions: $('btn-instructions'),
    dlgSettings: $('dlg-settings'), dlgInstructions: $('dlg-instructions'), dlgAccess: $('dlg-access'),
    setBackend: $('set-backend'), setScale: $('set-scale'), setKeyboard: $('set-keyboard'),
    settingsMsg: $('settings-msg'), btnSettingsSave: $('btn-settings-save'), btnSettingsReset: $('btn-settings-reset'),
    formAccess: $('form-access'), accessCode: $('access-code'), accessMsg: $('access-msg'),
    toasts: $('toasts')
  };

  /* ------------------------------------------------------------------ storage */
  const memory = {};
  const storage = (kind) => ({
    get(key) {
      try { return window[kind].getItem(key); } catch { return memory[kind + key] ?? null; }
    },
    set(key, value) {
      try { window[kind].setItem(key, value); } catch { memory[kind + key] = value; }
    },
    remove(key) {
      try { window[kind].removeItem(key); } catch { delete memory[kind + key]; }
    }
  });
  const local = storage('localStorage');
  const session = storage('sessionStorage');

  const DEFAULT_SETTINGS = { backend: '', scale: 'contain', keyboard: true };
  function loadSettings() {
    try { return { ...DEFAULT_SETTINGS, ...JSON.parse(local.get('aoh3.settings') || '{}') }; } catch { return { ...DEFAULT_SETTINGS }; }
  }
  let settings = loadSettings();

  /* ------------------------------------------------------------------ state */
  const state = {
    health: null,
    token: null,
    sessionInfo: null,
    accessCode: null,
    conn: 'connecting', // connecting | connected | reconnecting | offline | auth
    emu: null,
    ws: null,
    wsOpen: false,
    wsAttempt: 0,
    wsTimer: null,
    lastWsMessage: 0,
    retryTimer: null,
    file: null,
    fileError: null,
    validating: false,
    uploading: false,
    apk: null,
    busy: false,
    xhr: null,
    streaming: false,
    hasFrame: false
  };

  const ctx = els.screen.getContext('2d');
  let latestFrame = null;
  let decoding = false;

  const apiBase = () => {
    const raw = settings.backend || (window.AOH3_CONFIG && window.AOH3_CONFIG.API_BASE) || '';
    return raw.replace(/\/+$/, '');
  };
  const tokenKey = () => `aoh3.token.${apiBase() || 'same-origin'}`;
  function wsUrl() {
    const base = apiBase();
    if (!base) return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
    const u = new URL(base);
    return `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}/ws`;
  }

  /* ------------------------------------------------------------------ helpers */
  function fmtBytes(n) {
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
  }
  function fmtClock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
    const sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${m}:${sec}` : `${m}:${sec}`;
  }
  function toast(message, tone = '') {
    const t = document.createElement('div');
    t.className = `toast ${tone}`.trim();
    t.textContent = message;
    els.toasts.appendChild(t);
    setTimeout(() => t.remove(), 6000);
  }
  function setMsg(el, text, tone = 'error') {
    if (!text) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.className = `msg ${tone}`;
    el.textContent = text;
  }
  function openDialog(dlg) {
    if (typeof dlg.showModal === 'function') { if (!dlg.open) dlg.showModal(); } else dlg.setAttribute('open', '');
  }
  function closeDialog(dlg) {
    if (typeof dlg.close === 'function') dlg.close(); else dlg.removeAttribute('open');
  }

  /* ------------------------------------------------------------------ API */
  class ApiError extends Error {
    constructor(status, code, message, details) {
      super(message);
      this.status = status;
      this.code = code;
      this.details = details;
    }
  }

  async function request(path, { method = 'GET', body, auth = true, timeoutMs = 10000 } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && state.token) headers.Authorization = `Bearer ${state.token}`;
    let res;
    try {
      res = await fetch(apiBase() + path, {
        method, headers, cache: 'no-store', signal: ctrl.signal,
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
    } catch (err) {
      throw new ApiError(0, 'NETWORK', err.name === 'AbortError' ? 'The server did not respond in time.' : 'Cannot reach the server.');
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 204) return null;
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON error page */ }
    if (!res.ok) {
      const e = data && data.error;
      throw new ApiError(res.status, (e && e.code) || `HTTP_${res.status}`, (e && e.message) || `Request failed (${res.status}).`, e && e.details);
    }
    return data;
  }

  /** Authenticated call that transparently opens a fresh session once if the old one expired. */
  async function authed(path, opts) {
    try {
      return await request(path, opts);
    } catch (err) {
      if (err.status === 401 && err.code === 'SESSION_INVALID') {
        await ensureSession(true);
        if (state.token) return request(path, opts);
      }
      throw err;
    }
  }

  /* ------------------------------------------------------------------ connection */
  function setConn(conn) {
    state.conn = conn;
    render();
  }

  async function refreshHealth() {
    state.health = await request('/api/health', { auth: false });
    if (state.health.limits) els.maxSize.textContent = fmtBytes(state.health.limits.maxUploadBytes);
  }

  async function connect() {
    clearTimeout(state.retryTimer);
    setConn('connecting');
    try {
      await refreshHealth();
    } catch (err) {
      state.health = null;
      setConn('offline');
      state.retryTimer = setTimeout(connect, 5000);
      return;
    }
    await ensureSession(false);
  }

  async function ensureSession(forceNew) {
    closeWs();
    if (forceNew) {
      state.token = null;
      state.sessionInfo = null;
      session.remove(tokenKey());
    } else {
      const saved = session.get(tokenKey());
      if (saved) {
        state.token = saved;
        try {
          const res = await request('/api/session');
          state.sessionInfo = res.session;
          openWs();
          return;
        } catch (err) {
          if (err.status === 0) { setConn('offline'); state.retryTimer = setTimeout(connect, 5000); return; }
          state.token = null;
          session.remove(tokenKey());
        }
      }
    }

    if (state.health && state.health.auth.accessCodeRequired && !state.accessCode) {
      setConn('auth');
      setMsg(els.accessMsg, '');
      openDialog(els.dlgAccess);
      els.accessCode.focus();
      return;
    }

    try {
      const res = await request('/api/session', { method: 'POST', auth: false, body: state.accessCode ? { accessCode: state.accessCode } : {} });
      state.token = res.token;
      state.sessionInfo = res.session;
      session.set(tokenKey(), res.token);
      closeDialog(els.dlgAccess);
      openWs();
    } catch (err) {
      if (err.code === 'ACCESS_CODE_INVALID' || err.code === 'ACCESS_CODE_REQUIRED') {
        state.accessCode = null;
        setConn('auth');
        setMsg(els.accessMsg, err.message);
        openDialog(els.dlgAccess);
        return;
      }
      toast(err.message, 'error');
      setConn(err.status === 0 ? 'offline' : 'reconnecting');
      state.retryTimer = setTimeout(connect, err.status === 429 ? 15000 : 5000);
    }
  }

  /* ------------------------------------------------------------------ WebSocket */
  function closeWs() {
    clearTimeout(state.wsTimer);
    state.wsOpen = false;
    state.streaming = false;
    state.hasFrame = false;
    if (state.ws) {
      const ws = state.ws;
      state.ws = null;
      ws.onclose = null;
      try { ws.close(); } catch { /* already closed */ }
    }
  }

  function openWs() {
    closeWs();
    if (!state.token) return;
    let ws;
    try { ws = new WebSocket(wsUrl()); } catch { scheduleWsReconnect(); return; }
    state.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: state.token }));
    ws.onmessage = (ev) => {
      state.lastWsMessage = Date.now();
      if (ev.data instanceof ArrayBuffer) { handleFrame(ev.data); return; }
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleWsMessage(msg);
    };
    ws.onclose = (ev) => {
      if (state.ws !== ws) return;
      state.ws = null;
      state.wsOpen = false;
      state.streaming = false;
      state.hasFrame = false;
      if (ev.code === 4401 || ev.code === 4403) {
        toast('Your session ended. Starting a new one…');
        ensureSession(true);
        return;
      }
      setConn('reconnecting');
      scheduleWsReconnect();
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  function scheduleWsReconnect() {
    clearTimeout(state.wsTimer);
    const delay = Math.min(15000, 1000 * 2 ** state.wsAttempt) + Math.random() * 500;
    state.wsAttempt += 1;
    state.wsTimer = setTimeout(async () => {
      try { await refreshHealth(); } catch { setConn('offline'); scheduleWsReconnect(); return; }
      openWs();
    }, delay);
  }

  function handleWsMessage(msg) {
    switch (msg.type) {
      case 'ready':
        state.wsOpen = true;
        state.wsAttempt = 0;
        state.emu = msg.status;
        setConn('connected');
        break;
      case 'status':
        state.emu = msg.status;
        render();
        break;
      case 'frame-info':
        if (els.screen.width !== msg.width || els.screen.height !== msg.height) { els.screen.width = msg.width; els.screen.height = msg.height; }
        break;
      case 'session-ended':
        toast(msg.reason === 'idle-timeout' ? 'Session ended after being idle.' : 'Session ended.');
        break;
      case 'error':
        if (msg.code !== 'NOT_IMPLEMENTED' && msg.code !== 'NOT_RUNNING') toast(msg.message || 'Server error.', 'error');
        break;
      default:
        break; // hello, pong
    }
  }

  /** Binary frame: byte 0 = 1 (PNG), rest = image. Only the newest undecoded frame is kept. */
  function handleFrame(buf) {
    if (buf.byteLength < 2 || new Uint8Array(buf, 0, 1)[0] !== 1) return;
    latestFrame = buf.slice(1);
    if (!decoding) decodeFrames();
  }

  async function decodeFrames() {
    decoding = true;
    while (latestFrame) {
      const data = latestFrame;
      latestFrame = null;
      try {
        const bitmap = await createImageBitmap(new Blob([data], { type: 'image/png' }));
        if (els.screen.width !== bitmap.width || els.screen.height !== bitmap.height) { els.screen.width = bitmap.width; els.screen.height = bitmap.height; }
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        if (!state.hasFrame) { state.hasFrame = true; render(); }
      } catch { /* skip a corrupt frame */ }
    }
    decoding = false;
  }

  /** Ask for frames only while the game is running and the socket is up. */
  function syncStream() {
    const want = Boolean(state.wsOpen && state.emu && state.emu.state === 'running');
    if (want && !state.streaming) { wsSend({ type: 'stream-start' }); state.streaming = true; }
    if (!want && state.streaming) {
      wsSend({ type: 'stream-stop' });
      state.streaming = false;
      state.hasFrame = false;
      latestFrame = null;
    }
  }

  function wsSend(obj) {
    if (state.ws && state.wsOpen) state.ws.send(JSON.stringify(obj));
  }

  // Keep-alive and dead-connection detection.
  setInterval(() => {
    if (!state.wsOpen) return;
    if (Date.now() - state.lastWsMessage > 60000) { state.ws.close(); return; }
    wsSend({ type: 'ping', t: Date.now() });
  }, 20000);

  // Fallback polling while the socket is down; slow health refresh otherwise.
  let tick = 0;
  setInterval(async () => {
    if (document.hidden || state.conn === 'offline' || state.conn === 'auth') return;
    tick += 1;
    try {
      if (tick % 3 === 0) await refreshHealth();
      if (!state.wsOpen && state.token) {
        state.emu = await request('/api/emulator/status');
        state.sessionInfo = state.emu.session;
      }
      render();
    } catch { /* connection handling is done by the socket and connect() */ }
  }, 5000);

  /* ------------------------------------------------------------------ emulator actions */
  const canAct = () => Boolean(state.token) && (state.conn === 'connected' || state.conn === 'reconnecting');

  async function startGame() {
    if (state.busy) return;
    state.busy = true;
    render();
    try {
      state.emu = await authed('/api/emulator/start', { method: 'POST', body: state.apk ? { apkId: state.apk.id } : {} });
    } catch (err) {
      toast(err.message, 'error');
      try { state.emu = await authed('/api/emulator/status'); } catch { /* keep previous */ }
    } finally {
      state.busy = false;
      render();
    }
  }

  async function stopGame() {
    if (state.busy) return;
    state.busy = true;
    render();
    try {
      state.emu = await authed('/api/emulator/stop', { method: 'POST' });
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busy = false;
      render();
    }
  }

  /* ------------------------------------------------------------------ APK selection & upload */
  const maxUploadBytes = () => (state.health && state.health.limits.maxUploadBytes) || 300 * 1024 * 1024;
  const uploadEnabled = () => Boolean(state.health && state.health.features.upload);

  async function validateApk(file) {
    if (!/\.apk$/i.test(file.name)) return 'That is not an .apk file.';
    if (file.size === 0) return 'The file is empty.';
    if (file.size > maxUploadBytes()) return `The file is ${fmtBytes(file.size)}; the limit is ${fmtBytes(maxUploadBytes())}.`;
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
    if (!isZip) return 'This does not look like a valid APK (it is not a ZIP-based package).';
    return null; // The server performs the authoritative validation (manifest, package, ABI).
  }

  async function selectFile(file) {
    if (!file) return;
    state.file = file;
    state.fileError = null;
    state.apk = null;
    state.validating = true;
    els.progress.hidden = true;
    render();
    try {
      state.fileError = await validateApk(file);
    } catch {
      state.fileError = 'Could not read the file.';
    }
    state.validating = false;
    render();
  }

  function clearFile() {
    if (state.xhr) state.xhr.abort();
    state.file = null;
    state.fileError = null;
    state.apk = null;
    state.uploading = false;
    els.apkInput.value = '';
    els.progress.hidden = true;
    render();
  }

  function uploadApk(file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      state.xhr = xhr;
      xhr.open('POST', `${apiBase()}/api/upload?name=${encodeURIComponent(file.name)}`);
      xhr.setRequestHeader('Content-Type', 'application/vnd.android.package-archive');
      xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
      xhr.responseType = 'json';
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) { resolve(xhr.response); return; }
        const e = xhr.response && xhr.response.error;
        reject(new ApiError(xhr.status, (e && e.code) || `HTTP_${xhr.status}`, (e && e.message) || `Upload failed (${xhr.status}).`, e && e.details));
      };
      xhr.onerror = () => reject(new ApiError(0, 'NETWORK', 'Upload failed: the connection was lost.'));
      xhr.onabort = () => reject(new ApiError(0, 'ABORTED', 'Upload cancelled.'));
      xhr.send(file); // raw body: streamed to disk by the server, real progress events here
    });
  }

  async function doUpload() {
    if (!state.file || state.fileError || state.uploading || !uploadEnabled()) return;
    state.uploading = true;
    els.progress.hidden = false;
    els.progressBar.style.width = '0%';
    setMsg(els.uploadMsg, '');
    render();
    try {
      const res = await uploadApk(state.file, (p) => { els.progressBar.style.width = `${Math.round(p * 100)}%`; });
      state.apk = res.apk;
      els.progressBar.style.width = '100%';
      const a = state.apk;
      const warn = a.warnings && a.warnings.length ? ` Warning: ${a.warnings.join(' ')}` : '';
      setMsg(els.uploadMsg, `Ready: ${a.label || a.packageName}${a.versionName ? ` v${a.versionName}` : ''} (${a.packageName}). Press Start Game.${warn}`, warn ? 'info' : 'ok');
    } catch (err) {
      if (err.code !== 'ABORTED') setMsg(els.uploadMsg, err.message, 'error');
      els.progress.hidden = true;
    } finally {
      state.uploading = false;
      state.xhr = null;
      render();
    }
  }

  function computeSteps() {
    const s = { validate: 'idle', upload: 'idle', install: 'idle', launch: 'idle' };
    if (state.file) s.validate = state.validating ? 'active' : state.fileError ? 'error' : 'done';
    if (state.uploading) s.upload = 'active';
    else if (state.apk) s.upload = 'done';
    const e = state.emu && state.emu.state;
    if (e === 'installing') s.install = 'active';
    if (e === 'launching') { s.install = 'done'; s.launch = 'active'; }
    if (e === 'running') { s.install = 'done'; s.launch = 'done'; }
    if (e === 'error') s[state.apk ? 'install' : 'launch'] = 'error';
    return s;
  }

  /* ------------------------------------------------------------------ rendering */
  const BUSY_STATES = { starting: 'Starting the emulator…', booting: 'Booting Android…', installing: 'Installing the APK…', launching: 'Launching the game…', stopping: 'Shutting down…' };
  const CONN = {
    connecting: ['warn', 'Connecting…'], connected: ['good', 'Connected'], reconnecting: ['warn', 'Reconnecting…'],
    offline: ['bad', 'Offline'], auth: ['warn', 'Access code needed']
  };
  let overlayAction = null;

  function emulatorPill() {
    const h = state.health;
    const e = state.emu;
    if (!h || state.conn === 'offline') return ['idle', 'Unknown'];
    if (e && BUSY_STATES[e.state]) return ['busy', e.state[0].toUpperCase() + e.state.slice(1) + '…'];
    if (e && e.state === 'running') return ['good', 'Running'];
    if (e && e.state === 'error') return ['bad', 'Error'];
    return h.emulator.available ? ['good', 'Ready'] : ['bad', 'Unavailable'];
  }

  function overlayModel() {
    const h = state.health;
    const e = state.emu;
    if (state.conn === 'offline') {
      return { tone: 'bad', title: 'Cannot reach the server', text: `No response from ${apiBase() || location.origin}. Start the backend (see the README) or set its address in Settings.`, action: 'Retry now', run: connect };
    }
    if (state.conn === 'auth') {
      return { tone: 'warn', title: 'Access code required', text: 'This server is private.', action: 'Enter access code', run: () => openDialog(els.dlgAccess) };
    }
    if (!h || state.conn === 'connecting') return { spinner: true, title: 'Connecting…', text: 'Contacting the emulator server.' };
    if (e && BUSY_STATES[e.state]) return { spinner: true, title: BUSY_STATES[e.state], text: 'This can take a minute on the first start.' };
    if (e && e.state === 'error') {
      return { tone: 'bad', title: 'The emulator hit an error', text: (e.error && e.error.message) || 'Something went wrong.', action: 'Reset', run: stopGame };
    }
    if (e && e.state === 'running') {
      if (h.features.streaming) return { spinner: true, title: 'Waiting for the first frame…', text: '' };
      return { tone: 'warn', title: 'Emulator running, but streaming is not available', text: 'This server cannot stream the screen, so nothing can be shown.' };
    }
    if (!h.emulator.available) {
      return {
        tone: 'bad',
        title: 'No Android emulator on this server',
        text: 'The website works, but the game cannot run here. Nothing is simulated or faked. See the environment checks for what is missing.',
        reasons: h.emulator.reasons.map((r) => r.message)
      };
    }
    return {
      tone: 'good',
      title: 'Ready',
      text: state.apk ? 'Press Start Game to boot Android and launch your APK.' : 'Upload your Age of History 3 APK, then press Start Game.'
    };
  }

  function renderOverlay() {
    const m = overlayModel();
    const showVideo = Boolean(state.emu && state.emu.state === 'running' && state.hasFrame);
    els.overlay.hidden = showVideo;
    els.screen.hidden = !showVideo;
    els.stage.classList.toggle('running', showVideo);
    els.overlay.dataset.tone = m.tone || '';
    els.spinner.hidden = !m.spinner;
    els.overlayTitle.textContent = m.title;
    els.overlayText.textContent = m.text || '';
    els.overlayText.hidden = !m.text;

    els.overlayReasons.textContent = '';
    els.overlayReasons.hidden = !(m.reasons && m.reasons.length);
    for (const r of m.reasons || []) {
      const li = document.createElement('li');
      li.textContent = r;
      els.overlayReasons.appendChild(li);
    }
    overlayAction = m.run || null;
    els.overlayAction.hidden = !m.action;
    if (m.action) els.overlayAction.textContent = m.action;
  }

  function renderSide() {
    const h = state.health;
    els.kvServer.textContent = h ? `${h.name} v${h.version} · phase ${h.phase}` : '–';
    els.kvSession.textContent = state.sessionInfo ? `${state.sessionInfo.id.slice(0, 8)}…` : '–';
    const e = state.emu;
    els.kvEmulator.textContent = !h ? '–' : e && e.state !== 'idle' ? e.state : h.emulator.available ? 'idle (ready)' : 'unavailable';
    els.kvApk.textContent = state.apk ? (state.apk.packageName || state.apk.name) : '–';
    els.kvStreaming.textContent = !h ? '–' : h.features.streaming ? 'available (PNG frames over WebSocket)' : 'unavailable on this server';

    els.checks.textContent = '';
    const checks = (h && h.emulator.checks) || [];
    if (!checks.length) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = h ? 'No checks reported.' : 'Waiting for the server…';
      els.checks.appendChild(li);
    }
    for (const c of checks) {
      const li = document.createElement('li');
      if (c.ok) li.className = 'ok';
      const dot = document.createElement('span');
      dot.className = 'dot';
      const body = document.createElement('span');
      body.textContent = c.label;
      if (!c.ok) {
        const hint = document.createElement('small');
        hint.textContent = c.hint;
        body.appendChild(hint);
      }
      li.append(dot, body);
      els.checks.appendChild(li);
    }
    if (h && !h.emulator.available && !checks.some((c) => !c.ok)) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = h.emulator.reasons.map((r) => r.message).join(' ');
      els.checks.appendChild(li);
    }

    const steps = computeSteps();
    for (const li of els.steps.children) li.dataset.state = steps[li.dataset.step];
  }

  function renderUpload() {
    const f = state.file;
    els.fileInfo.hidden = !f;
    if (f) {
      els.fileName.textContent = f.name;
      els.fileMeta.textContent = state.validating ? 'Checking…' : `${fmtBytes(f.size)}${state.fileError ? '' : ' · looks like a valid APK'}`;
    }
    if (!state.uploading && !state.apk) {
      if (state.fileError) setMsg(els.uploadMsg, state.fileError, 'error');
      else if (f && !state.validating && !uploadEnabled()) {
        setMsg(els.uploadMsg, 'The file passed local checks, but this server cannot accept uploads (no Android tools). Nothing was sent.', 'info');
      } else if (!f) setMsg(els.uploadMsg, '');
      else if (!els.uploadMsg.classList.contains('ok')) setMsg(els.uploadMsg, '');
    }
    els.btnUpload.disabled = !(f && !state.fileError && !state.validating && !state.uploading && !state.apk && uploadEnabled() && canAct());
    els.btnUpload.textContent = state.uploading ? 'Uploading…' : state.apk ? 'Uploaded' : 'Upload & install';
  }

  function render() {
    if (state.emu && state.emu.apk && !state.apk) state.apk = state.emu.apk;
    syncStream();
    const [connTone, connText] = CONN[state.conn];
    els.pillConn.dataset.tone = connTone;
    els.pillConnText.textContent = connText;
    const [emuTone, emuText] = emulatorPill();
    els.pillEmu.dataset.tone = emuTone;
    els.pillEmuText.textContent = emuText;

    const s = state.emu && state.emu.state;
    els.btnStart.disabled = state.busy || !canAct() || !(s === 'idle' || s === 'error' || !s);
    els.btnStop.disabled = state.busy || !canAct() || !s || s === 'idle';

    els.btnBack.disabled = !inputActive();
    renderOverlay();
    renderSide();
    renderUpload();
    renderTimer();
  }

  function renderTimer() {
    const info = state.sessionInfo;
    els.timer.hidden = !(info && state.token);
    if (info) els.timerText.textContent = fmtClock(info.hardExpiresAt - Date.now());
  }
  setInterval(renderTimer, 1000);

  /* ------------------------------------------------------------------ fullscreen */
  const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
  const isFullscreen = () => Boolean(fsElement()) || els.stageWrap.classList.contains('pseudo-fullscreen');

  async function toggleFullscreen() {
    const wrap = els.stageWrap;
    if (isFullscreen()) {
      wrap.classList.remove('pseudo-fullscreen');
      document.body.classList.remove('no-scroll');
      if (fsElement()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      syncFullscreen();
      return;
    }
    const req = wrap.requestFullscreen || wrap.webkitRequestFullscreen;
    if (req) {
      try {
        await req.call(wrap);
        try { await screen.orientation.lock('landscape'); } catch { /* not supported or not allowed */ }
        return;
      } catch { /* fall through to the CSS fallback */ }
    }
    // iPhone Safari has no element fullscreen: fill the viewport with CSS instead.
    wrap.classList.add('pseudo-fullscreen');
    document.body.classList.add('no-scroll');
    syncFullscreen();
  }

  function syncFullscreen() {
    const on = isFullscreen();
    els.btnFs.setAttribute('aria-pressed', String(on));
    els.btnFsText.textContent = on ? 'Exit fullscreen' : 'Fullscreen';
    if (!on) { try { screen.orientation.unlock(); } catch { /* ignore */ } }
  }
  document.addEventListener('fullscreenchange', syncFullscreen);
  document.addEventListener('webkitfullscreenchange', syncFullscreen);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.stageWrap.classList.contains('pseudo-fullscreen')) toggleFullscreen();
  });

  /* ------------------------------------------------------------------ input forwarding */
  const inputActive = () => Boolean(state.wsOpen && state.emu && state.emu.state === 'running' && state.health && state.health.features.input);

  function contentRect() {
    const box = els.screen.getBoundingClientRect();
    const vw = els.screen.width;
    const vh = els.screen.height;
    if (!vw || !vh || settings.scale === 'fill') return box;
    const k = settings.scale === 'cover' ? Math.max(box.width / vw, box.height / vh) : Math.min(box.width / vw, box.height / vh);
    const w = vw * k;
    const h = vh * k;
    return { left: box.left + (box.width - w) / 2, top: box.top + (box.height - h) / 2, width: w, height: h };
  }

  function normalize(ev) {
    const r = contentRect();
    const x = (ev.clientX - r.left) / r.width;
    const y = (ev.clientY - r.top) / r.height;
    return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
  }

  const pendingMoves = new Map();
  let moveFrame = 0;
  function flushMoves() {
    moveFrame = 0;
    for (const msg of pendingMoves.values()) wsSend(msg);
    pendingMoves.clear();
  }

  function onPointer(action) {
    return (ev) => {
      if (!inputActive()) return;
      const p = normalize(ev);
      if (!p && action !== 'up' && action !== 'cancel') return;
      ev.preventDefault();
      if (action === 'down') els.stage.setPointerCapture(ev.pointerId);
      const msg = { type: 'input', kind: 'pointer', action, id: ev.pointerId, ...(p || {}) };
      if (action === 'move') {
        pendingMoves.set(ev.pointerId, msg); // coalesce to one message per frame
        if (!moveFrame) moveFrame = requestAnimationFrame(flushMoves);
      } else {
        flushMoves();
        wsSend(msg);
      }
    };
  }
  els.stage.addEventListener('pointerdown', onPointer('down'));
  els.stage.addEventListener('pointermove', onPointer('move'));
  els.stage.addEventListener('pointerup', onPointer('up'));
  els.stage.addEventListener('pointercancel', onPointer('cancel'));
  els.stage.addEventListener('contextmenu', (e) => { if (inputActive()) e.preventDefault(); });

  function onKey(action) {
    return (ev) => {
      if (!settings.keyboard || !inputActive() || ev.key === 'Tab' || ev.key === 'Escape') return;
      ev.preventDefault();
      wsSend({ type: 'input', kind: 'key', action, code: ev.code, key: ev.key });
    };
  }
  els.btnBack.addEventListener('click', () => { if (inputActive()) wsSend({ type: 'input', kind: 'nav', name: 'back' }); });
  els.stage.addEventListener('keydown', onKey('down'));
  els.stage.addEventListener('keyup', onKey('up'));

  /* ------------------------------------------------------------------ settings */
  function applySettings() {
    els.screen.classList.toggle('scale-cover', settings.scale === 'cover');
    els.screen.classList.toggle('scale-fill', settings.scale === 'fill');
  }

  function openSettings() {
    els.setBackend.value = settings.backend;
    els.setScale.value = settings.scale;
    els.setKeyboard.checked = settings.keyboard;
    setMsg(els.settingsMsg, '');
    openDialog(els.dlgSettings);
  }

  function saveSettings() {
    let backend = els.setBackend.value.trim();
    if (backend) {
      try {
        const u = new URL(backend);
        if (!/^https?:$/.test(u.protocol)) throw new Error('protocol');
        backend = u.origin;
      } catch {
        setMsg(els.settingsMsg, 'Backend URL must start with http:// or https://', 'error');
        return;
      }
    }
    const backendChanged = backend !== settings.backend;
    settings = { backend, scale: els.setScale.value, keyboard: els.setKeyboard.checked };
    local.set('aoh3.settings', JSON.stringify(settings));
    applySettings();
    closeDialog(els.dlgSettings);
    if (backendChanged) { state.token = null; state.sessionInfo = null; state.emu = null; state.accessCode = null; closeWs(); connect(); }
    render();
  }

  /* ------------------------------------------------------------------ wiring */
  els.btnStart.addEventListener('click', startGame);
  els.btnStop.addEventListener('click', stopGame);
  els.btnFs.addEventListener('click', toggleFullscreen);
  els.overlayAction.addEventListener('click', () => { if (overlayAction) overlayAction(); });
  els.btnSettings.addEventListener('click', openSettings);
  els.btnInstructions.addEventListener('click', () => openDialog(els.dlgInstructions));
  els.btnSettingsSave.addEventListener('click', saveSettings);
  els.btnSettingsReset.addEventListener('click', () => {
    els.setBackend.value = '';
    els.setScale.value = DEFAULT_SETTINGS.scale;
    els.setKeyboard.checked = DEFAULT_SETTINGS.keyboard;
  });

  els.formAccess.addEventListener('submit', (ev) => {
    ev.preventDefault();
    state.accessCode = els.accessCode.value;
    els.accessCode.value = '';
    ensureSession(true);
  });

  els.apkInput.addEventListener('change', () => selectFile(els.apkInput.files[0]));
  els.btnClearFile.addEventListener('click', clearFile);
  els.btnUpload.addEventListener('click', doUpload);
  els.dropzone.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); els.apkInput.click(); }
  });
  ['dragenter', 'dragover'].forEach((type) => els.dropzone.addEventListener(type, (ev) => {
    ev.preventDefault();
    els.dropzone.classList.add('drag');
  }));
  ['dragleave', 'drop'].forEach((type) => els.dropzone.addEventListener(type, (ev) => {
    ev.preventDefault();
    els.dropzone.classList.remove('drag');
  }));
  els.dropzone.addEventListener('drop', (ev) => selectFile(ev.dataTransfer.files[0]));
  // A file dropped outside the drop zone must not navigate away from the page.
  window.addEventListener('dragover', (ev) => ev.preventDefault());
  window.addEventListener('drop', (ev) => ev.preventDefault());

  window.addEventListener('online', () => { if (state.conn !== 'connected') connect(); });

  applySettings();
  render();
  connect();
})();
