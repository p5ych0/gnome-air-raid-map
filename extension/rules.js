// SPDX-License-Identifier: MIT
// When the banner comes, when the helper must die, and when a new one starts
// (2026-12-24-shell-extension-design.md, section 5.5). All times are in ms.

// A helper that sends nothing for this time must die.
const HELPER_LIMIT_MS = 90000;
const FIRST_DELAY_MS = 5000;
const MAX_DELAY_MS = 300000;
// After this time of work, a stop of the helper counts as the first one again.
const STABLE_MS = 300000;

export class Rules {
    // silenceMs: the banner comes after this time without {}.
    constructor(now, silenceMs = 90000) {
        this._silenceMs = silenceMs;
        this._lastCurrent = now;
        this._startedAt = null;
        this._lastMessage = null; // null: no helper runs.
        this._delay = FIRST_DELAY_MS;
    }

    // The helper sent a picture. The other monitors can still show an old one.
    message(now) {
        this._lastMessage = now;
    }

    // The helper sent {}: every picture is current.
    current(now) {
        this._lastMessage = now;
        this._lastCurrent = now;
    }

    started(now) {
        this._startedAt = now;
        this._lastMessage = now;
    }

    // Returns the time to wait before the next start.
    stopped(now) {
        this._lastMessage = null;
        if (now - this._startedAt >= STABLE_MS) this._delay = FIRST_DELAY_MS;
        const delay = this._delay;
        this._delay = Math.min(delay * 2, MAX_DELAY_MS);
        return delay;
    }

    // The clock of the banner.
    silent(now) {
        return now - this._lastCurrent >= this._silenceMs;
    }

    // The clock of the helper that runs now.
    mustKill(now) {
        return this._lastMessage !== null && now - this._lastMessage >= HELPER_LIMIT_MS;
    }
}
