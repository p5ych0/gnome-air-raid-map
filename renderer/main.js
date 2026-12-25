// SPDX-License-Identifier: MIT
// The helper process of the extension: gjs -m renderer/main.js <uuid>
// (2026-12-24-shell-extension-design.md, sections 5.1 and 5.2). GNOME Shell starts it.
// Standard output has only messages. Standard input has `shown` and `redraw`.
// Exit 0: the Shell closed standard input or standard output, or SIGTERM.
// Exit 1: an error, with one line on stderr.
// Variables for tests: AIR_RAID_MAP_POLL_SECONDS (30, or another number of 5 or more), and
// the variables of display.js (AIR_RAID_MAP_DISPLAY) and net.js (AIR_RAID_MAP_API_BASE).
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import GLibUnix from 'gi://GLibUnix';
import System from 'system';
import {emptyFeed} from '../core/view.js';
import {currentDisplay} from '../updater/display.js';
import {apiBase, createSession} from '../updater/net.js';
import {isFeed, messageOf, poll} from '../updater/poll.js';
import {cachedGeometry, loadGeometry, readJson, writeJsonAtomic} from '../updater/store.js';
import {removeFile} from '../updater/writer.js';
import {FrameStore} from './frames.js';
import {Loop} from './loop.js';

Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async');

const NAME = 'gnome-air-raid-map';
const SAVED_VERSION = 1;
const DEFAULT_POLL_SECONDS = 30;
const MIN_POLL_SECONDS = 5;
const SIGTERM = 15;

const oneLine = text => String(text).replace(/\s*\n\s*/g, ' ');
const warn = text => printerr(`${NAME}: warning: ${oneLine(text)}`);

const mainLoop = GLib.MainLoop.new(null, false);
let status = null;
let frames = null;

// The first call sets the exit status.
function stop(code) {
    status ??= code;
    mainLoop.quit();
}

function fail(e) {
    if (status === null) printerr(`${NAME}: ${oneLine(messageOf(e))}`);
    stop(1);
}

function pollSeconds() {
    const value = GLib.getenv('AIR_RAID_MAP_POLL_SECONDS');
    if (!value) return DEFAULT_POLL_SECONDS;
    if (/^\d+$/.test(value) && Number(value) >= MIN_POLL_SECONDS) return Number(value);
    warn(`AIR_RAID_MAP_POLL_SECONDS=${value} is not a number of ${MIN_POLL_SECONDS} or more; using ${DEFAULT_POLL_SECONDS}`);
    return DEFAULT_POLL_SECONDS;
}

// The feeds of the last helper. Missing or damaged data gives empty feeds.
function readFeeds(path) {
    const saved = readJson(path, null);
    const feed = name => saved?.version === SAVED_VERSION && isFeed(saved[name]) ? saved[name] : emptyFeed();
    return {alerts: feed('alerts'), threats: feed('threats')};
}

// The Shell can kill a helper while it saves the feeds. The temporary file of the save
// (GIO replace_contents) then stays in RAM.
function removeTemporaryFiles(dir) {
    const children = Gio.File.new_for_path(dir).enumerate_children('standard::name',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    for (let info = children.next_file(null); info; info = children.next_file(null)) {
        if (info.get_name().startsWith('.goutputstream-'))
            removeFile(GLib.build_filenamev([dir, info.get_name()]));
    }
    children.close(null);
}

const output = GioUnix.OutputStream.new(1, false);

// GJS ignores SIGPIPE, so a closed standard output gives an error here.
function send(message) {
    try {
        output.write_all(new TextEncoder().encode(`${JSON.stringify(message)}\n`), null);
    } catch (e) {
        stop(0);
    }
}

// Reads the messages of the Shell until it closes standard input.
async function readMessages(loop) {
    const input = new Gio.DataInputStream({base_stream: GioUnix.InputStream.new(0, false)});
    let unknown = null;
    for (;;) {
        const [bytes] = await input.read_line_async(GLib.PRIORITY_DEFAULT, null);
        if (bytes === null) return;
        const line = new TextDecoder().decode(bytes);
        if (line === 'shown') {
            loop.shown();
        } else if (line === 'redraw') {
            loop.redraw().catch(fail);
        } else if (line !== unknown) {
            unknown = line;
            warn(`unknown message: ${line}`);
        }
    }
}

function main() {
    // GLib 2.80 has only the second name. Later versions warn about it.
    const addSignal = GLibUnix.signal_add ?? GLibUnix.signal_add_full;
    addSignal(GLib.PRIORITY_DEFAULT, SIGTERM, () => {
        stop(0);
        return GLib.SOURCE_CONTINUE;
    });

    const [uuid] = System.programArgs;
    if (!uuid) throw new Error('usage: main.js <uuid>');
    const runtime = GLib.getenv('XDG_RUNTIME_DIR');
    if (!runtime) throw new Error('XDG_RUNTIME_DIR is not set');
    const runtimeDir = GLib.build_filenamev([runtime, uuid]);
    const cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), uuid]);
    const feedsPath = GLib.build_filenamev([runtimeDir, 'feeds.json']);
    const periodMs = pollSeconds() * 1000;
    const base = apiBase();
    const session = createSession({base});
    frames = new FrameStore(runtimeDir, new Gio.Credentials().get_unix_pid());
    removeTemporaryFiles(runtimeDir);

    let timer = 0;
    const loop = new Loop({
        poll: feeds => {
            // The period goes from start to start, also for the poll of a redraw.
            if (timer) GLib.source_remove(timer);
            timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, periodMs, () => {
                loop.tick().catch(fail);
                return GLib.SOURCE_CONTINUE;
            });
            return poll({...feeds, session, base});
        },
        loadGeometry: now => loadGeometry(session, base, cacheDir, now),
        readDisplay: currentDisplay,
        frames,
        send,
        save: feeds => writeJsonAtomic(feedsPath, {version: SAVED_VERSION, ...feeds}),
        now: Date.now,
        warn,
    });
    // A read error is the same as a closed standard input.
    readMessages(loop).catch(() => {}).finally(() => stop(0));
    loop.start({...readFeeds(feedsPath), boundaries: cachedGeometry(cacheDir)}).catch(fail);
}

// Soup and the reader of standard input work in the GLib main loop. An error of main()
// comes in the main loop too: a quit before the start of the loop has no effect.
(async () => main())().catch(fail);
mainLoop.run();
try {
    frames?.clear();
} catch (e) {
    // The Shell deletes the files of a helper that stopped.
}
System.exit(status);
