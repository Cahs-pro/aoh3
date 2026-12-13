'use strict';

const TAP_SLOP_PX = 14;
const LONG_PRESS_MS = 500;

const KEYCODES = {
  Backspace: 67, Enter: 66, ' ': 62, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22
};
const NAV = { back: 4, home: 3, recents: 187 };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const unit = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

/**
 * Turns browser input events into `adb shell` input commands.
 * Every number in a command is an integer computed here, and text is limited to [A-Za-z0-9],
 * so no client-supplied string ever reaches the device shell.
 *
 * Gestures are synthesized on pointer-up (tap / long-press / swipe): `input` cannot follow a finger
 * live. Only the first pointer is used (no multi-touch/pinch). See docs for the upgrade path.
 */
class InputMapper {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.active = null;
  }

  /** @returns {string[]} shell command lines (possibly empty) */
  handle(event, size) {
    if (!event || typeof event !== 'object') return [];
    if (event.kind === 'nav') return NAV[event.name] ? [`input keyevent ${NAV[event.name]}`] : [];
    if (event.kind === 'key') return this._key(event);
    if (event.kind === 'pointer') return this._pointer(event, size);
    return [];
  }

  _key(event) {
    if (event.action !== 'down' || typeof event.key !== 'string') return [];
    if (KEYCODES[event.key] !== undefined) return [`input keyevent ${KEYCODES[event.key]}`];
    if (/^[A-Za-z0-9]$/.test(event.key)) return [`input text ${event.key}`];
    return [];
  }

  _pointer(event, size) {
    const { width, height } = size;
    const pos = unit(event.x) && unit(event.y)
      ? { x: Math.round(event.x * (width - 1)), y: Math.round(event.y * (height - 1)) }
      : null;

    switch (event.action) {
      case 'down':
        if (this.active || !pos) return [];
        this.active = { id: event.id, x0: pos.x, y0: pos.y, x: pos.x, y: pos.y, t0: this.now() };
        return [];
      case 'move':
        if (this.active && this.active.id === event.id && pos) Object.assign(this.active, pos);
        return [];
      case 'up': {
        const a = this.active;
        if (!a || a.id !== event.id) return [];
        this.active = null;
        if (pos) Object.assign(a, pos);
        const dt = this.now() - a.t0;
        const dist = Math.hypot(a.x - a.x0, a.y - a.y0);
        if (dist <= TAP_SLOP_PX) {
          return dt >= LONG_PRESS_MS
            ? [`input swipe ${a.x0} ${a.y0} ${a.x0} ${a.y0} ${clamp(dt, LONG_PRESS_MS, 2000)}`]
            : [`input tap ${a.x0} ${a.y0}`];
        }
        return [`input swipe ${a.x0} ${a.y0} ${a.x} ${a.y} ${clamp(dt, 50, 2000)}`];
      }
      case 'cancel':
        this.active = null;
        return [];
      default:
        return [];
    }
  }
}

module.exports = { InputMapper };
