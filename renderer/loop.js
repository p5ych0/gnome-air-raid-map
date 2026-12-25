// SPDX-License-Identifier: MIT
// The order of the polls, the pictures and the messages of the helper
// (2026-12-24-shell-extension-design.md, sections 5.1 and 5.2).
import GLib from 'gi://GLib';
import {buildView, failFeed, renderKey} from '../core/view.js';
import {messageOf} from '../updater/poll.js';
import {VERSION} from '../updater/version.js';
import {framePlan} from './frames.js';

const MIN_POLL_GAP_MS = 5000;
const BOUNDARIES_MAX_AGE_MS = 3600000;

const sleep = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});

// One round is: the pictures of a redraw (not for a tick), a poll, its new pictures, {}.
// poll({now, alerts, threats, loadBoundaries}) is poll of updater/poll.js, and
// loadGeometry(now) is loadGeometry of updater/store.js, both without the session.
// readDisplay() returns the monitor layout. frames is a FrameStore. send(message) gives a
// message to the Shell. save({alerts, threats}) keeps the feeds for the next helper.
// now() is the time in ms. warn(text) prints a warning.
export class Loop {
    constructor({poll, loadGeometry, readDisplay, frames, send, save, now, warn}) {
        this._poll = poll;
        this._loadGeometry = loadGeometry;
        this._readDisplay = readDisplay;
        this._frames = frames;
        this._send = send;
        this._save = save;
        this._now = now;
        this._warn = warn;
        this._plan = null;
        this._key = '';
        // {geometry, version, warnings: []}, or null.
        this._boundaries = null;
        this._loadedAt = -Infinity;
        this._lastPoll = -Infinity;
        this._warnings = [];
        // The round that runs now, or null. A new round cancels the one before.
        this._round = null;
        // Ends when the Shell does not read a picture file.
        this._idle = Promise.resolve();
        this._endWait = () => {};
    }

    // saved is {alerts, threats, boundaries}: the feeds of the last helper, and the result
    // of cachedGeometry (updater/store.js). Like the methods below, it rejects only on an
    // error of the helper: no monitor layout, or a picture that cannot be drawn or written.
    async start({alerts, threats, boundaries}) {
        // No poll of this helper confirmed the data, so the first picture has the stale
        // marks. The first poll replaces these errors before the feeds are saved.
        this._alerts = failFeed(alerts, 'Not confirmed');
        this._threats = failFeed(threats, 'Not confirmed');
        if (boundaries) this._boundaries = {...boundaries, warnings: []};
        await this._run(boundaries !== null);
    }

    // The poll of the timer. It does nothing while a round runs.
    async tick() {
        if (!this._round) await this._run(false);
    }

    async redraw() {
        await this._run(true);
    }

    // The Shell does not need the last picture file now.
    shown() {
        this._endWait();
    }

    async _run(redraw) {
        const round = this._round = {};
        const cancelled = () => this._round !== round;
        try {
            // Never write a file that the Shell can read now.
            await this._idle;
            if (cancelled()) return;
            // The Shell asks for a redraw when the monitors change. Without a layout, the
            // helper does not poll the server.
            if (redraw || !this._plan) this._readPlan();
            if (redraw) await this._draw(cancelled);
            // The clock can go back, so limit the wait.
            const wait = Math.min(this._lastPoll + MIN_POLL_GAP_MS - this._now(), MIN_POLL_GAP_MS);
            if (wait > 0) await sleep(wait);
            if (cancelled()) return;

            const now = this._lastPoll = this._now();
            const {alerts, threats, warnings} = await this._poll({now, alerts: this._alerts, threats: this._threats,
                loadBoundaries: () => this._loadBoundaries(cancelled, now)});
            // A late result must not replace newer data. The requests of a cancelled poll go on
            // until their deadline, for 15 s at most.
            if (cancelled()) return;
            this._alerts = alerts;
            this._threats = threats;
            try {
                this._save({alerts, threats});
            } catch (e) {
                warnings.push(`saved data: ${messageOf(e)}`);
            }
            // A long outage gives the same warnings at each poll.
            for (const text of warnings)
                if (!this._warnings.includes(text)) this._warn(text);
            this._warnings = warnings;
            await this._draw(cancelled);
            if (!cancelled()) this._send({});
        } finally {
            if (!cancelled()) this._round = null;
        }
    }

    _readPlan() {
        try {
            this._plan = framePlan(this._readDisplay());
        } catch (e) {
            throw new Error(`No monitor layout: ${messageOf(e)}`);
        }
        this._frames.keepOnly(this._plan);
        // The next draw sends every picture.
        this._key = '';
    }

    // Sends each picture after the shown of the one before. Sends nothing if nothing changed.
    // The view has the time of the draw, not of the poll: the computer can suspend during a
    // poll, and the answer is then old. The data can also become old during a wait for shown,
    // so this ends only when the pictures agree with a new view.
    async _draw(cancelled) {
        const {geometry, version} = this._boundaries ?? {geometry: null, version: null};
        for (;;) {
            const view = buildView(this._alerts, this._threats, geometry, this._now(), 'updated');
            const key = renderKey(view, this._plan, version, VERSION);
            if (key === this._key) return;
            this._key = key;
            for (const entry of this._plan) {
                const message = this._frames.write(entry, geometry, view);
                this._idle = new Promise(resolve => {
                    this._endWait = resolve;
                });
                this._send(message);
                await this._idle;
                if (cancelled()) return;
            }
        }
    }

    // Boundaries stay in memory. The next load comes one hour after the last load with
    // an answer of the server, and then at each poll until the server answers.
    async _loadBoundaries(cancelled, now) {
        // The clock can go back.
        if (Math.abs(now - this._loadedAt) < BOUNDARIES_MAX_AGE_MS) return this._boundaries;
        try {
            const loaded = await this._loadGeometry(now);
            if (!cancelled()) {
                this._boundaries = {...loaded, warnings: []};
                if (loaded.checked) this._loadedAt = now;
            }
            return loaded;
        } catch (e) {
            if (!this._boundaries) throw e;
            return {...this._boundaries, warnings: [messageOf(e)]};
        }
    }
}
