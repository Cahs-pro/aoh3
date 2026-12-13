'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { EmulatorProvider } = require('./provider');
const { InputMapper } = require('./input');
const { publicCheck, reasonsFromChecks } = require('./environment');
const { PACKAGE_RE, ACTIVITY_RE } = require('../apk/inspector');

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const t = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(abortError());
      }, { once: true });
    }
    return undefined;
  });

const abortError = () => Object.assign(new Error('aborted'), { code: 'ABORTED' });
const fail = (code, publicMessage, detail) => Object.assign(new Error(detail || publicMessage), { code, publicMessage });

const INSTALL_MESSAGES = {
  INSTALL_FAILED_NO_MATCHING_ABIS: "The APK's native libraries do not match this emulator's CPU (probably ARM-only). Use an Android 11+ x86_64 Google image (has ARM translation) or an arm64 host.",
  INSTALL_FAILED_OLDER_SDK: 'This APK needs a newer Android version than the emulator image provides.',
  INSTALL_FAILED_INSUFFICIENT_STORAGE: 'The emulator ran out of storage while installing. Increase diskMb in config/emulator.json.',
  INSTALL_FAILED_INVALID_APK: 'Android rejected the file as an invalid APK.',
  INSTALL_FAILED_UPDATE_INCOMPATIBLE: 'Android rejected the APK because of a signature conflict.'
};

function readPngSize(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47];
  if (buf.length < 24 || sig.some((b, i) => buf[i] !== b)) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function setIniValues(file, values) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l !== '');
  for (const [k, v] of Object.entries(values)) {
    const i = lines.findIndex((l) => l.startsWith(`${k}=`));
    if (i >= 0) lines[i] = `${k}=${v}`;
    else lines.push(`${k}=${v}`);
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
}

/**
 * Real Android runtime: Android Emulator + ADB, one emulator per session.
 *
 * Security: the APK is only ever passed to `adb install`; every process is started with an argument
 * array (no shell); a private ADB server on config.emulator.adbPort is used (never exposed by us);
 * emulator console/ADB ports are the emulator's own loopback ports. Package/activity names come from
 * aapt2 and are re-validated before reaching `adb shell`.
 *
 * NOTE: written against the documented behaviour of the Android SDK tools and exercised with
 * scripted fakes in the test-suite, but NOT yet verified against a real emulator. See yapilacaklar.md.
 */
class AdbEmulatorProvider extends EmulatorProvider {
  constructor({ config, probe, uploads, logger, spawn = childProcess.spawn, execFile = childProcess.execFile }) {
    super();
    this.config = config;
    this.probe = probe;
    this.uploads = uploads;
    this.logger = logger;
    this.spawn = spawn;
    this.execFile = execFile;
    this.name = 'adb-emulator';
    this.runs = new Map(); // sessionId -> run
    this.avdReady = null;
  }

  async describe() {
    const env = await this.probe.get();
    const canStart = env.ok;
    return {
      name: this.name,
      canStart,
      reasons: reasonsFromChecks(env.checks),
      checks: env.checks.map(publicCheck),
      features: { upload: canStart, streaming: canStart, input: canStart }
    };
  }

  /* ------------------------------------------------------------------ lifecycle */
  async start({ sessionId, apk, signal, onState }) {
    if (this.runs.has(sessionId)) throw fail('ALREADY_RUNNING', 'An emulator already exists for this session.');
    if (!apk || !PACKAGE_RE.test(apk.packageName) || (apk.launchActivity && !ACTIVITY_RE.test(apk.launchActivity))) {
      throw fail('APK_INVALID', 'The uploaded APK is missing or has no valid package information.');
    }
    const env = await this.probe.get();
    const tools = { adb: this._tool(env, 'adb'), emulator: this._tool(env, 'emulator'), avdmanager: this._tool(env, 'avdmanager'), sdk: this._tool(env, 'sdk') };
    const slot = this._allocateSlot();
    const port = this.config.emulator.basePort + slot * 2;
    const run = { sessionId, slot, port, serial: `emulator-${port}`, tools, proc: null, exited: false, log: [], ready: false, size: null, shell: null, mapper: new InputMapper(), stopping: null };
    this.runs.set(sessionId, run);
    const t = this.config.emulator.timeouts;

    await this._ensureAvd(tools, signal);
    await this._adbGlobal(run, ['start-server'], 15000);

    onState('booting');
    this._spawnEmulator(run);
    await this._waitBoot(run, signal, t.bootSec * 1000);

    onState('installing');
    await this._install(run, apk, t.installSec * 1000);

    onState('launching');
    await this._launch(run, apk, t.launchSec * 1000, signal);

    run.ready = true;
    this.logger.info(`Session ${sessionId}: ${apk.packageName} is running on ${run.serial}`);
  }

  /** Idempotent. Kills the emulator, the input shell and releases the slot. */
  async stop(sessionId) {
    const run = this.runs.get(sessionId);
    if (!run) return;
    if (!run.stopping) run.stopping = this._teardown(run);
    await run.stopping;
  }

  async _teardown(run) {
    run.ready = false;
    if (run.shell) {
      try { run.shell.stdin.end(); run.shell.kill(); } catch { /* already gone */ }
      run.shell = null;
    }
    if (run.proc && !run.exited) {
      try { await this._adb(run, ['emu', 'kill'], { timeout: 5000 }); } catch { /* console may be down */ }
      await this._killProc(run);
    }
    this.runs.delete(run.sessionId);
    if (this.runs.size === 0) {
      try { await this._adbGlobal(run, ['kill-server'], 5000); } catch { /* nothing to stop */ }
    }
  }

  _killProc(run) {
    return new Promise((resolve) => {
      if (run.exited) return resolve();
      const timer = setTimeout(() => { try { run.proc.kill('SIGKILL'); } catch { /* gone */ } }, 8000);
      run.proc.once('exit', () => { clearTimeout(timer); resolve(); });
      try { run.proc.kill('SIGTERM'); } catch { resolve(); }
      return undefined;
    });
  }

  /* ------------------------------------------------------------------ frames & input */
  async captureFrame(sessionId) {
    const run = this._readyRun(sessionId);
    const png = await this._adb(run, ['exec-out', 'screencap', '-p'], { timeout: 10000, binary: true });
    const size = readPngSize(png);
    if (!size) throw fail('BAD_FRAME', 'The emulator returned an invalid screenshot.');
    run.size = size;
    return { png, ...size };
  }

  async sendInput(sessionId, event) {
    const run = this._readyRun(sessionId);
    const size = run.size || this.config.emulator.screen;
    const lines = run.mapper.handle(event, size);
    for (const line of lines) this._shell(run).stdin.write(`${line}\n`);
  }

  _shell(run) {
    if (!run.shell) {
      const shell = this.spawn(run.tools.adb, ['-P', String(this.config.emulator.adbPort), '-s', run.serial, 'shell'], { stdio: ['pipe', 'ignore', 'ignore'] });
      shell.on('exit', () => { if (run.shell === shell) run.shell = null; });
      shell.on('error', (err) => this.logger.warn('input shell error:', err.message));
      shell.stdin.on('error', () => {});
      run.shell = shell;
    }
    return run.shell;
  }

  /* ------------------------------------------------------------------ internals */
  _tool(env, id) {
    const c = env.checks.find((x) => x.id === id);
    return c && c.path;
  }

  _readyRun(sessionId) {
    const run = this.runs.get(sessionId);
    if (!run || !run.ready) throw fail('NOT_RUNNING', 'The emulator is not running.');
    return run;
  }

  _allocateSlot() {
    const used = new Set([...this.runs.values()].map((r) => r.slot));
    for (let i = 0; i < this.config.emulator.maxConcurrent; i += 1) if (!used.has(i)) return i;
    throw fail('CAPACITY_REACHED', 'No free emulator slot.');
  }

  _env(tools) {
    return { ...process.env, ANDROID_SDK_ROOT: tools.sdk, ANDROID_ADB_SERVER_PORT: String(this.config.emulator.adbPort) };
  }

  _exec(file, args, { timeout, binary = false, env, input } = {}) {
    return new Promise((resolve, reject) => {
      const child = this.execFile(file, args, { timeout, env, encoding: binary ? 'buffer' : 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        if (err) {
          const e = new Error(`${path.basename(file)} ${args.slice(0, 4).join(' ')}: ${String(stderr || err.message).slice(0, 300)}`);
          e.stdout = stdout;
          e.stderr = String(stderr || '');
          return reject(e);
        }
        return resolve(stdout);
      });
      if (input !== undefined && child && child.stdin) child.stdin.end(input);
    });
  }

  _adbGlobal(run, args, timeout) {
    return this._exec(run.tools.adb, ['-P', String(this.config.emulator.adbPort), ...args], { timeout, env: this._env(run.tools) });
  }

  _adb(run, args, { timeout = 15000, binary = false } = {}) {
    return this._exec(run.tools.adb, ['-P', String(this.config.emulator.adbPort), '-s', run.serial, ...args], { timeout, binary, env: this._env(run.tools) });
  }

  async _ensureAvd(tools, signal) {
    if (!this.avdReady) {
      this.avdReady = this._createAvd(tools).catch((err) => { this.avdReady = null; throw err; });
    }
    await this.avdReady;
    if (signal && signal.aborted) throw abortError();
  }

  async _createAvd(tools) {
    const { avd, screen } = this.config.emulator;
    const env = { ...process.env, ANDROID_SDK_ROOT: tools.sdk };
    const list = await this._exec(tools.avdmanager, ['list', 'avd', '-c'], { timeout: 60000, env });
    if (!list.split(/\r?\n/).map((s) => s.trim()).includes(avd.name)) {
      try {
        await this._exec(tools.avdmanager, ['create', 'avd', '-n', avd.name, '-k', avd.systemImage, '-d', avd.device, '--force'], { timeout: 120000, env, input: 'no\n' });
      } catch (err) {
        throw fail('AVD_CREATE_FAILED', `Could not create the Android virtual device. Install the system image first: sdkmanager "${avd.systemImage}".`, err.message);
      }
    }
    const home = process.env.ANDROID_AVD_HOME || path.join(process.env.ANDROID_USER_HOME || path.join(os.homedir(), '.android'), 'avd');
    const ini = path.join(home, `${avd.name}.avd`, 'config.ini');
    if (fs.existsSync(ini)) {
      setIniValues(ini, {
        'hw.ramSize': avd.ramMb, 'hw.cpu.ncore': avd.cores, 'vm.heapSize': avd.heapMb,
        'disk.dataPartition.size': `${avd.diskMb}M`, 'hw.lcd.width': screen.width, 'hw.lcd.height': screen.height, 'hw.lcd.density': screen.density
      });
    } else {
      this.logger.warn(`AVD config.ini not found at ${ini}; using the device defaults.`);
    }
  }

  _spawnEmulator(run) {
    const { avd } = this.config.emulator;
    const args = ['-avd', avd.name, '-port', String(run.port), '-read-only', '-no-snapshot', '-no-boot-anim', '-gpu', avd.gpu, '-memory', String(avd.ramMb), '-cores', String(avd.cores)];
    if (avd.headless) args.push('-no-window');
    if (avd.noAudio) args.push('-no-audio');
    const proc = this.spawn(run.tools.emulator, args, { env: this._env(run.tools), stdio: ['ignore', 'pipe', 'pipe'] });
    run.proc = proc;
    const keep = (chunk) => {
      run.log.push(...String(chunk).split(/\r?\n/).filter(Boolean));
      if (run.log.length > 60) run.log.splice(0, run.log.length - 60);
    };
    proc.stdout.on('data', keep);
    proc.stderr.on('data', keep);
    proc.on('exit', (code) => { run.exited = true; run.exitCode = code; });
    proc.on('error', (err) => { run.exited = true; run.log.push(err.message); });
  }

  async _waitBoot(run, signal, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal.aborted) throw abortError();
      if (run.exited) {
        this.logger.error('Emulator exited early. Last output:\n' + run.log.slice(-15).join('\n'));
        throw fail('EMULATOR_EXITED', 'The emulator stopped during startup. Check hardware virtualization (KVM) and the server log.');
      }
      if (Date.now() > deadline) throw fail('BOOT_TIMEOUT', 'The emulator did not finish booting in time.');
      try {
        const out = await this._adb(run, ['shell', 'getprop', 'sys.boot_completed'], { timeout: 5000 });
        if (String(out).trim() === '1') {
          if (run.exited) throw fail('EMULATOR_EXITED', 'The emulator stopped during startup. Check hardware virtualization (KVM) and the server log.');
          return;
        }
      } catch (err) {
        if (err.code === 'EMULATOR_EXITED') throw err;
      }
      await sleep(this._pollMs || 2000, signal);
    }
  }

  async _install(run, apk, timeout) {
    const record = this.uploads.get(run.sessionId);
    if (!record || record.id !== apk.id) throw fail('APK_NOT_FOUND', 'The uploaded APK is no longer available. Upload it again.');
    let out;
    try {
      out = String(await this._adb(run, ['install', '-r', '-t', record.path], { timeout }));
    } catch (err) {
      out = `${err.stdout || ''}\n${err.stderr || err.message}`;
    }
    if (/^\s*Success/m.test(out)) return;
    const code = (/\[(INSTALL_[A-Z_]+)/.exec(out) || [])[1] || 'INSTALL_FAILED';
    throw fail(code, INSTALL_MESSAGES[code] || `Android refused to install the APK (${code}).`, out.slice(0, 300));
  }

  async _launch(run, apk, timeout, signal) {
    const args = apk.launchActivity
      ? ['shell', 'am', 'start', '-n', `${apk.packageName}/${apk.launchActivity}`]
      : ['shell', 'monkey', '-p', apk.packageName, '-c', 'android.intent.category.LAUNCHER', '1'];
    const out = String(await this._adb(run, args, { timeout: 20000 }));
    if (/Error type|Error:|Exception/i.test(out)) throw fail('LAUNCH_FAILED', 'Android could not launch the game after installing it.', out.slice(0, 300));

    const deadline = Date.now() + timeout;
    for (;;) {
      try {
        const pid = String(await this._adb(run, ['shell', 'pidof', apk.packageName], { timeout: 5000 })).trim();
        if (/^\d+/.test(pid)) return;
      } catch { /* process not there yet (pidof exits 1) */ }
      if (Date.now() > deadline) throw fail('LAUNCH_TIMEOUT', 'The game did not start (no process appeared). It may have crashed on launch.');
      await sleep(this._pollMs || 1000, signal);
    }
  }
}

module.exports = { AdbEmulatorProvider, readPngSize, setIniValues };
