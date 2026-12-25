// SPDX-License-Identifier: MIT
// Starts, watches, and restarts the helper process that draws the map
// (2026-12-24-shell-extension-design.md, sections 5.2 and 5.5).
// This code runs in gnome-shell, so no call here waits for a file or for the helper.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Rules} from './rules.js';

// The Shell can paint about three frames between two uploads.
const SHOWN_DELAY_MS = 50;
// How often the rules look at the clock.
const CHECK_SECONDS = 1;
const GUARD_SECONDS = 10;
// A message has less than 100 bytes for each monitor.
const MAX_LINE_BYTES = 65536;
const MAX_INT = 2 ** 31 - 1;

// This clock stops during suspend, so a resume does not count as silence. The Shell sends
// "redraw" after a resume, and the first pictures then have the stale marks. Only a helper
// that hangs at that moment leaves an old map without the banner, for 90 s at most.
const monotonicMs = () => GLib.get_monotonic_time() / 1000;

// GLib logs an error for the remove of a timer that is gone, and GJS can drop a timer
// (see _watch).
function removeTimer(id) {
    if (id && GLib.MainContext.default().find_source_by_id(id)) GLib.source_remove(id);
}

const isInt = (value, min) => Number.isInteger(value) && value >= min && value <= MAX_INT;

function hasFields(value, names) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

const isMonitor = value => hasFields(value, ['x', 'y', 'width', 'height']) &&
    isInt(value.x, -MAX_INT) && isInt(value.y, -MAX_INT) && isInt(value.width, 1) && isInt(value.height, 1);

const isPicture = (value, runtimeDir) =>
    hasFields(value, ['path', 'width', 'height', 'stride', 'monitors']) &&
    typeof value.path === 'string' &&
    Gio.File.new_for_path(value.path).get_parent()?.equal(Gio.File.new_for_path(runtimeDir)) &&
    isInt(value.width, 1) && isInt(value.height, 1) && isInt(value.stride, value.width * 3) &&
    Array.isArray(value.monitors) && value.monitors.every(isMonitor);

// Returns the message of the line: {} or a picture. null: the line is not a message.
export function parseMessage(line, runtimeDir) {
    let value;
    try {
        value = JSON.parse(line);
    } catch (e) {
        return null;
    }
    return hasFields(value, []) || isPicture(value, runtimeDir) ? value : null;
}

// Deletes the pixel files of a helper that is gone.
async function deleteFrames(runtimeDir, pid) {
    const children = await new Promise((resolve, reject) => {
        Gio.File.new_for_path(runtimeDir).enumerate_children_async('standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT, null, (folder, result) => {
                try {
                    resolve(folder.enumerate_children_finish(result));
                } catch (e) {
                    reject(e);
                }
            });
    });
    for await (const info of children) {
        if (!info.get_name().startsWith(`frame-${pid}-`)) continue;
        children.get_child(info).delete_async(GLib.PRIORITY_DEFAULT, null, (file, result) => {
            try {
                file.delete_finish(result);
            } catch (e) {
                // The next helper deletes the files of dead helpers.
            }
        });
    }
}

export class Renderer {
    // onFrame(message) returns true if the picture is shown or not needed, and false for a
    // bad file. onSilent() runs once after silenceMs without {}. onCurrent() runs at each {}.
    // onStopped() runs after each end of a helper process, but not after stop().
    // Each of them can call stop(). clock() returns the time in ms.
    constructor({argv, runtimeDir, onFrame, onSilent, onCurrent, onStopped, clock = monotonicMs,
        silenceMs = 90000}) {
        this._argv = argv;
        this._runtimeDir = runtimeDir;
        this._onFrame = onFrame;
        this._onSilent = onSilent;
        this._onCurrent = onCurrent;
        this._onStopped = onStopped;
        this._clock = clock;
        this._silenceMs = silenceMs;
        this._rules = null; // null: stopped.
        this._helper = null;
        this._checkTimer = 0;
        this._guardTimer = 0;
        this._shownTimer = 0;
    }

    start() {
        if (this._checkTimer) return;
        this._rules = new Rules(this._clock(), this._silenceMs);
        this._isSilent = false;
        this._watch();
        this._spawn();
    }

    // The helper draws all pictures again. A new helper does that without a request, so
    // without a helper the next check starts one: a helper stops when there is no monitor,
    // and the restart delay can be 5 minutes when the monitors come back.
    redraw() {
        if (this._helper) this._send('redraw');
        else this._restartAt = this._clock();
    }

    stop() {
        if (!this._checkTimer) return;
        removeTimer(this._checkTimer);
        removeTimer(this._guardTimer);
        this._checkTimer = 0;
        this._rules = null;
        if (this._helper) this._kill();
    }

    // Makes the check timer and its guard. GJS 1.80 (GNOME 46) refuses a callback while a
    // garbage collection is in progress, and that ends a timer. An error in onSilent also
    // ends it. Each check renews the guard, so the guard runs only if the check timer is
    // gone. It then makes both again.
    _watch() {
        removeTimer(this._checkTimer);
        this._checkTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CHECK_SECONDS, () => {
            this._renewGuard();
            this._check();
            return GLib.SOURCE_CONTINUE;
        });
        this._renewGuard();
    }

    _renewGuard() {
        removeTimer(this._guardTimer);
        this._guardTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, GUARD_SECONDS, () => {
            this._watch();
            return GLib.SOURCE_REMOVE;
        });
    }

    _check() {
        const now = this._clock();
        if (this._rules.mustKill(now)) this._stopped('no message for 90 s');
        else if (!this._helper && now >= this._restartAt) this._spawn();
        // The last step, because onSilent can call stop().
        if (!this._isSilent && this._rules.silent(now)) {
            this._isSilent = true;
            try {
                this._onSilent();
            } catch (e) {
                // No banner came. The error ends the check timer, and the first check after
                // the guard tries again.
                this._isSilent = false;
                throw e;
            }
        }
    }

    _spawn() {
        const rules = this._rules;
        rules.started(this._clock());
        let process;
        try {
            // The errors of the helper go to the journal of the Shell.
            process = Gio.Subprocess.new(this._argv,
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
        } catch (e) {
            this._stopped(e.message);
            return;
        }
        // The process has no number after its end.
        const pid = process.get_identifier();
        const lines = new Gio.DataInputStream({base_stream: process.get_stdout_pipe(), buffer_size: MAX_LINE_BYTES});
        // The stream makes its buffer larger, without a limit, when a line does not fit.
        const growSignal = lines.connect('notify::buffer-size', () => this._stopped('a line is too long'));
        const helper = {process, lines, growSignal, cancellable: new Gio.Cancellable(), reading: false};
        this._helper = helper;
        // This wait goes on after stop(): the files can go only after the process.
        process.wait_async(null, (_process, result) => {
            process.wait_finish(result);
            if (this._helper === helper) this._stopped('the process ended');
            deleteFrames(this._runtimeDir, pid).catch(() => {}); // No folder, so no files.
            // Each start() makes new rules. The last step, because onStopped can call stop().
            if (this._rules === rules) this._onStopped();
        });
        this._read(helper);
    }

    // Ends the helper and everything that waits for it. A helper that hangs ignores the
    // closed input and SIGTERM, so this is SIGKILL.
    _kill() {
        const {process, lines, growSignal, cancellable, reading} = this._helper;
        this._helper = null;
        removeTimer(this._shownTimer);
        this._shownTimer = 0;
        lines.disconnect(growSignal);
        // First the kill: a helper that sees a closed pipe writes errors to the journal.
        process.force_exit();
        cancellable.cancel();
        // GLib can abort the Shell if a stream closes during a read, or if a read starts
        // after the close. So a read that runs closes the stream in its callback.
        if (!reading) lines.close(null);
        process.get_stdin_pipe().close(null);
    }

    // The helper stopped, or it must stop. _check() starts the next one.
    _stopped(reason) {
        console.warn(`gnome-air-raid-map: the map helper stopped: ${reason}`);
        if (this._helper) this._kill();
        const now = this._clock();
        this._restartAt = now + this._rules.stopped(now);
    }

    _send(word) {
        try {
            // This call never waits: it fails if the pipe is full or closed.
            this._helper.process.get_stdin_pipe().write_nonblocking(new TextEncoder().encode(`${word}\n`), null);
        } catch (e) {
            // The helper is gone or hangs. The end of the process or the 90 s limit comes next.
        }
    }

    _read(helper) {
        helper.reading = true;
        // Below the redraw of Clutter: a helper that writes without a pause must not stop it.
        helper.lines.read_line_async(GLib.PRIORITY_DEFAULT_IDLE, helper.cancellable, (lines, result) => {
            helper.reading = false;
            let line;
            try {
                [line] = lines.read_line_finish_utf8(result);
            } catch (e) {
                line = ''; // Cancelled, or not UTF-8.
            }
            if (this._helper !== helper) lines.close(null);
            // null: the helper closed its output. The end of the process comes next.
            else if (line !== null) this._receive(helper, line);
        });
    }

    // Reads the next line only when this one is done, and after "shown" for a picture.
    _receive(helper, line) {
        const message = parseMessage(line, this._runtimeDir);
        if (!message) {
            this._stopped('a message is not valid');
            return;
        }
        if (!message.path) {
            this._rules.current(this._clock());
            this._isSilent = false;
            this._onCurrent();
            if (this._helper === helper) this._read(helper);
            return;
        }
        this._rules.message(this._clock());
        const shown = this._onFrame(message);
        // onFrame can call stop() and start(). Then this read must end here.
        if (this._helper !== helper) return;
        if (!shown) {
            this._stopped('a picture file is not valid');
            return;
        }
        this._shownTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SHOWN_DELAY_MS, () => {
            this._shownTimer = 0;
            this._send('shown');
            this._read(helper);
            return GLib.SOURCE_REMOVE;
        });
    }
}
