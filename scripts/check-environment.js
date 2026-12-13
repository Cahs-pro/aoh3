#!/usr/bin/env node
'use strict';

/**
 * Reports whether THIS machine can run the Android emulator part of the project.
 *   node scripts/check-environment.js          (from the repo root)
 * Exit code 0 = every required component found, 1 = something is missing.
 * Run it before Phase 4. It only inspects; it never installs or starts anything.
 */

const path = require('node:path');
const { loadConfig } = require(path.join(__dirname, '..', 'backend', 'src', 'config'));
const { detectEnvironment } = require(path.join(__dirname, '..', 'backend', 'src', 'emulator', 'environment'));

(async () => {
  const config = loadConfig({ loadFiles: true });
  const env = await detectEnvironment(config);

  console.log(`Platform: ${env.platform}/${env.arch}   Node: ${process.version}\n`);
  for (const c of env.checks) {
    const mark = c.ok ? (c.skipped ? '~' : 'OK  ') : 'MISS';
    console.log(`[${mark}] ${c.label}`);
    console.log(`       ${c.detail}`);
    if (!c.ok) console.log(`       -> ${c.hint}`);
  }

  console.log('');
  if (env.ok) {
    console.log('All required Android components were found. (This build still needs Phase 4 to drive them.)');
  } else {
    console.log('Missing components: the website and API will run, but no game can be started on this machine.');
    console.log('See docs/ANDROID_SDK_SETUP.md.');
  }
  process.exit(env.ok ? 0 : 1);
})().catch((err) => {
  console.error('Environment check failed:', err.message);
  process.exit(2);
});
