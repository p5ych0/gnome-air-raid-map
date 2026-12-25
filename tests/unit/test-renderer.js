// SPDX-License-Identifier: MIT
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';
import {test, run, assertEqual, assertDeepEqual, assertTrue, assertRejects} from '../lib/assert.js';
import {removeTree} from '../lib/files.js';
import {startServer} from '../lib/fixture-server.js';
import {syntheticCollection, syntheticGeometry, syntheticThreats} from '../lib/fixtures.js';
import {parseDisplayOverride} from '../../core/layout.js';
import {acceptAlerts, acceptThreats, emptyFeed} from '../../core/view.js';
import {Loop} from '../../renderer/loop.js';
import {readJson, writeJsonAtomic} from '../../updater/store.js';

Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async', 'read_line_finish_utf8');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async');

const NOW = Date.UTC(2026, 9, 23, 14, 5, 0);
const HOUR = 3600000;
const ALERTS = {oblasts: [{key: 'test'}], raions: []};
const NO_ALERTS = {oblasts: [], raions: []};
const THREATS = {threats: syntheticThreats()};
const geometry = syntheticGeometry();
const boundaries = {geometry, version: 'v1'};

// The feeds of a good poll at `now`.
const goodFeeds = (now = NOW) => ({
    alerts: acceptAlerts(emptyFeed(), ALERTS, geometry, now),
    threats: acceptThreats(emptyFeed(), THREATS, now),
});

// Lets the promises and the idle callbacks that are ready run.
// What waits for a gate or for shown stays.
const settle = () => new Promise(resolve => {
    GLib.idle_add(GLib.PRIORITY_LOW, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});

// A promise and the function that ends it.
function gate() {
    let open;
    const promise = new Promise(resolve => {
        open = resolve;
    });
    return {promise, open};
}

// Runs fn with a Loop and fakes. The fields of h change what the fakes do. h.events has
// what the Loop did, in order; take() returns the new events.
async function withLoop(fn) {
    const h = {
        now: NOW, display: '320x200@1', alerts: ALERTS, warnings: [], version: 'v1',
        // The gates of the next polls and loads: without a gate, each one ends at once.
        gates: [], loadGates: [],
        autoShown: true,
        // Error messages, or '' for no error.
        loadError: '', checked: true, saveError: '', writeError: '',
        events: [], views: [], maps: [], plans: [], saved: [], printed: [], timers: [], loads: 0,
        take: () => h.events.splice(0),
    };
    const failWith = message => {
        if (message) throw new Error(message);
    };
    h.loop = new Loop({
        poll: async ({now, alerts, threats, loadBoundaries}) => {
            h.events.push('poll');
            const held = h.gates.shift();
            const warnings = [...h.warnings];
            const loaded = await loadBoundaries().catch(e => {
                warnings.push(`boundaries: ${e.message}`);
                return {geometry: null, version: null, warnings: []};
            });
            await held?.promise;
            return {
                alerts: acceptAlerts(alerts, h.alerts, loaded.geometry, now),
                threats: acceptThreats(threats, THREATS, now),
                geometry: loaded.geometry, geometryVersion: loaded.version,
                warnings: [...warnings, ...loaded.warnings],
            };
        },
        loadGeometry: async () => {
            ++h.loads;
            const {version, checked, loadError} = h;
            await h.loadGates.shift()?.promise;
            failWith(loadError);
            return {geometry, version, checked, warnings: []};
        },
        readDisplay: () => {
            h.events.push('layout');
            if (!h.display) throw new Error('Mutter is not running');
            return parseDisplayOverride(h.display);
        },
        frames: {
            write: (entry, usedGeometry, view) => {
                failWith(h.writeError);
                h.events.push(`write ${entry.width}x${entry.height}`);
                h.views.push(view);
                h.maps.push(usedGeometry);
                return {path: `${entry.width}x${entry.height}`};
            },
            keepOnly: plan => h.plans.push(plan.map(entry => `${entry.width}x${entry.height}`)),
        },
        send: message => {
            h.events.push(message.path ? `send ${message.path}` : '{}');
            if (message.path && h.autoShown) h.loop.shown();
        },
        save: feeds => {
            failWith(h.saveError);
            h.saved.push(feeds);
        },
        now: () => h.now,
        warn: text => h.printed.push(text),
    });
    // The timers of the Loop go to h.timers, and the test runs them.
    const {timeout_add: timeoutAdd} = GLib;
    GLib.timeout_add = (priority, ms, callback) => h.timers.push({ms, callback});
    // A Loop that waits forever fails the test and does not stop the suite.
    let limit;
    const expired = new Promise((resolve, reject) => {
        limit = timeoutAdd.call(GLib, GLib.PRIORITY_DEFAULT, 5000, () => {
            reject(new Error('the Loop still waits after 5 s'));
            return GLib.SOURCE_CONTINUE;
        });
    });
    try {
        await Promise.race([fn(h), expired]);
    } finally {
        GLib.source_remove(limit);
        GLib.timeout_add = timeoutAdd;
    }
}

const PICTURE = ['write 320x200', 'send 320x200'];

test('start draws the saved data with stale marks before the first poll', () => withLoop(async h => {
    const first = gate();
    h.gates.push(first);
    // The saved data is new, but this helper did not confirm it.
    const started = h.loop.start({...goodFeeds(), boundaries});
    await settle();
    assertDeepEqual(h.take(), ['layout', ...PICTURE, 'poll']);
    const [view] = h.views;
    assertDeepEqual([view.alertsStale, view.threatsStale], [true, true]);
    assertEqual(view.alerts.count, 1, 'the picture has the saved alerts');
    assertTrue(view.threats.count > 0, 'the picture has the saved threats');
    first.open();
    await started;
    assertDeepEqual(h.take(), [...PICTURE, '{}']);
    assertDeepEqual([h.views[1].alertsStale, h.views[1].threatsStale], [false, false]);
}));

test('the stale marks of the first draw are not saved', () => withLoop(async h => {
    // An answer that is not valid: the feed gets a new error text and keeps the payload.
    h.alerts = {};
    const saved = goodFeeds();
    await h.loop.start({...saved, boundaries});
    assertDeepEqual(h.saved, [{alerts: {...saved.alerts, error: 'Invalid alert response'}, threats: saved.threats}]);
}));

// The computer can suspend during a poll.
test('an answer that comes 90 s after the start of its poll has stale marks', () => withLoop(async h => {
    const held = gate();
    h.gates.push(held);
    const started = h.loop.start({...goodFeeds(), boundaries: null});
    await settle();
    h.take();
    h.now += 90000;
    held.open();
    await started;
    assertDeepEqual(h.take(), [...PICTURE, '{}']);
    const [view] = h.views;
    assertDeepEqual([view.alertsStale, view.threatsStale], [true, true]);
    assertEqual(h.saved[0].alerts.lastSuccess, NOW, 'the time of the data');
}));

// The computer can suspend while the Shell shows a picture.
test('a shown that comes 90 s late gives a new picture with stale marks before {}', () => withLoop(async h => {
    h.autoShown = false;
    const started = h.loop.start({...goodFeeds(), boundaries: null});
    await settle();
    assertDeepEqual(h.take(), ['layout', 'poll', ...PICTURE]);
    h.now += 90000;
    h.loop.shown();
    await settle();
    assertDeepEqual(h.take(), PICTURE, 'the picture again');
    assertDeepEqual(h.views.map(view => view.alertsStale), [false, true]);
    h.loop.shown();
    await started;
    assertDeepEqual(h.take(), ['{}']);
}));

test('start with saved boundaries and no feeds draws the map', () => withLoop(async h => {
    await h.loop.start({alerts: emptyFeed(), threats: emptyFeed(), boundaries});
    assertDeepEqual(h.take(), ['layout', ...PICTURE, 'poll', ...PICTURE, '{}']);
}));

test('start without saved boundaries draws after the first poll', () => withLoop(async h => {
    await h.loop.start({...goodFeeds(), boundaries: null});
    assertDeepEqual(h.take(), ['layout', 'poll', ...PICTURE, '{}']);
}));

test('a poll draws only if the view or the boundaries changed', () => withLoop(async h => {
    await h.loop.start({...goodFeeds(), boundaries: null});
    h.take();
    h.now += 30000;
    await h.loop.tick();
    assertDeepEqual(h.take(), ['poll', '{}'], 'the same data');
    h.now += 10000;
    h.alerts = NO_ALERTS;
    await h.loop.tick();
    assertDeepEqual(h.take(), ['poll', ...PICTURE, '{}'], 'other alerts');
    // The same clock time on the next day, so the view is the same.
    h.now += 24 * HOUR;
    await h.loop.tick();
    assertDeepEqual(h.take(), ['poll', '{}'], 'the same view on the next day');
    h.now += 24 * HOUR;
    h.version = 'v2';
    await h.loop.tick();
    assertDeepEqual(h.take(), ['poll', ...PICTURE, '{}'], 'other boundaries');
}));

test('each picture waits for the shown of the one before, and {} for the last shown', () => withLoop(async h => {
    h.display = '320x200@1,640x400@1';
    h.autoShown = false;
    const started = h.loop.start({...goodFeeds(), boundaries: null});
    await settle();
    assertDeepEqual(h.take(), ['layout', 'poll', ...PICTURE]);
    h.loop.shown();
    await settle();
    assertDeepEqual(h.take(), ['write 640x400', 'send 640x400']);
    h.loop.shown();
    await started;
    assertDeepEqual(h.take(), ['{}']);
}));

test('a tick during a wait for shown does nothing', () => withLoop(async h => {
    h.autoShown = false;
    const started = h.loop.start({...goodFeeds(), boundaries: null});
    await settle();
    h.take();
    h.now += 30000;
    h.loop.tick();
    await settle();
    assertDeepEqual(h.take(), []);
    h.loop.shown();
    await started;
    assertDeepEqual(h.take(), ['{}']);
}));

test('redraw reads the layout and sends every picture before its poll', () => withLoop(async h => {
    await h.loop.start({...goodFeeds(), boundaries: null});
    h.take();
    h.display = '320x200@1,640x400@1';
    h.now += 30000;
    await h.loop.redraw();
    // The view did not change, so the poll sends no picture.
    assertDeepEqual(h.take(), ['layout', ...PICTURE, 'write 640x400', 'send 640x400', 'poll', '{}']);
    assertDeepEqual(h.plans.at(-1), ['320x200', '640x400'], 'the files that stay');
    assertEqual(h.views.at(-1).alertsStale, false, 'data that is not old');
    h.now += 90000;
    await h.loop.redraw();
    const [view] = h.views.slice(3);
    assertDeepEqual([view.alertsStale, view.threatsStale], [true, true], 'old data');
}));

test('a redraw during a poll cancels the rest of that poll', () => withLoop(async h => {
    const first = gate(), second = gate();
    h.gates.push(first, second);
    const started = h.loop.start({...goodFeeds(), boundaries});
    await settle();
    h.take();
    h.now += 6000;
    const redrawn = h.loop.redraw();
    await settle();
    assertDeepEqual(h.take(), ['layout', ...PICTURE, 'poll']);
    first.open();
    await started;
    assertDeepEqual(h.take(), [], 'the first poll ended');
    assertEqual(h.saved.length, 0, 'saves');
    // The round of the redraw still runs.
    await h.loop.tick();
    assertDeepEqual(h.take(), [], 'a tick');
    second.open();
    await redrawn;
    assertDeepEqual(h.take(), [...PICTURE, '{}']);
}));

test('a late result of a cancelled poll is dropped', () => withLoop(async h => {
    const poll = gate(), load = gate();
    h.gates.push(poll);
    h.loadGates.push(load);
    h.version = 'old';
    h.warnings = ['late'];
    const started = h.loop.start({...goodFeeds(), boundaries});
    await settle();
    h.version = 'new';
    h.warnings = [];
    h.now += 6000;
    await h.loop.redraw();
    const saved = [...h.saved];
    h.take();
    load.open();
    poll.open();
    await started;
    assertDeepEqual(h.take(), []);
    assertDeepEqual(h.saved, saved);
    assertDeepEqual(h.printed, []);
    // The next poll has the newer feeds and boundaries, so its picture is the same.
    h.now += 30000;
    await h.loop.tick();
    assertDeepEqual(h.take(), ['poll', '{}']);
}));

test('a redraw during a wait for shown starts after that shown', () => withLoop(async h => {
    h.display = '320x200@1,640x400@1';
    h.autoShown = false;
    const started = h.loop.start({...goodFeeds(), boundaries: null});
    await settle();
    h.take();
    h.now += 30000;
    const redrawn = h.loop.redraw();
    await settle();
    assertDeepEqual(h.take(), [], 'before shown');
    h.autoShown = true;
    h.loop.shown();
    await Promise.all([started, redrawn]);
    assertDeepEqual(h.take(), ['layout', ...PICTURE, 'write 640x400', 'send 640x400', 'poll', '{}']);
}));

test('two redraws during a wait for shown send the pictures once', () => withLoop(async h => {
    h.autoShown = false;
    const rounds = [h.loop.start({...goodFeeds(), boundaries: null})];
    await settle();
    h.take();
    h.now += 30000;
    rounds.push(h.loop.redraw(), h.loop.redraw());
    h.loop.shown();
    await settle();
    assertDeepEqual(h.take(), ['layout', ...PICTURE]);
    h.loop.shown();
    await Promise.all(rounds);
    assertDeepEqual(h.take(), ['poll', '{}']);
}));

test('two redraws in 5 s start one poll, 5 s after the last poll', () => withLoop(async h => {
    await h.loop.start({...goodFeeds(), boundaries: null});
    h.take();
    h.now += 2000;
    const redraws = [h.loop.redraw()];
    await settle();
    h.now += 1000;
    redraws.push(h.loop.redraw());
    await settle();
    assertDeepEqual(h.take(), ['layout', ...PICTURE, 'layout', ...PICTURE]);
    assertDeepEqual(h.timers.map(({ms}) => ms), [3000, 2000]);
    h.now += 2000;
    for (const {callback} of h.timers) callback();
    await Promise.all(redraws);
    assertDeepEqual(h.take(), ['poll', '{}']);
}));

test('a clock that goes back delays a poll by 5 s at most', () => withLoop(async h => {
    await h.loop.start({...goodFeeds(), boundaries: null});
    h.now -= HOUR;
    const ticked = h.loop.tick();
    await settle();
    assertDeepEqual(h.timers.map(({ms}) => ms), [5000]);
    h.timers[0].callback();
    await ticked;
}));

test('without boundaries each poll loads them, with them after one hour', () => withLoop(async h => {
    h.loadError = 'no map';
    await h.loop.start({...goodFeeds(), boundaries: null});
    h.now += 30000;
    await h.loop.tick();
    assertEqual(h.loads, 2, 'loads without boundaries');
    h.loadError = '';
    h.now += 30000;
    await h.loop.tick();
    assertEqual(h.loads, 3, 'the first good load');
    h.now += HOUR - 1;
    await h.loop.tick();
    assertEqual(h.loads, 3, 'loads before one hour');
    h.now += 5001;
    await h.loop.tick();
    assertEqual(h.loads, 4, 'loads after one hour');
}));

test('the first poll checks the saved boundaries', () => withLoop(async h => {
    await h.loop.start({...goodFeeds(), boundaries});
    assertEqual(h.loads, 1);
}));

test('a failed check keeps the boundaries in memory and comes again at the next poll', () => withLoop(async h => {
    await h.loop.start({...goodFeeds(), boundaries: null});
    h.loadError = 'no map';
    h.now += 24 * HOUR;
    h.take();
    await h.loop.tick();
    assertDeepEqual(h.take(), ['poll', '{}'], 'the same picture');
    assertDeepEqual(h.printed, ['no map']);
    h.now += 30000;
    h.alerts = NO_ALERTS;
    await h.loop.tick();
    assertEqual(h.loads, 3);
    assertDeepEqual(h.take(), ['poll', ...PICTURE, '{}'], 'other alerts');
    assertTrue(h.maps.at(-1) === geometry, 'the picture has no map');
    assertEqual(h.views.at(-1).alertsStale, false);
    assertDeepEqual(h.printed, ['no map']);
}));

// loadGeometry gives the cached boundaries when the network fails.
test('boundaries that the server did not confirm are used and load again at the next poll', () => withLoop(async h => {
    h.checked = false;
    await h.loop.start({...goodFeeds(), boundaries: null});
    assertTrue(h.maps[0] === geometry, 'the picture has no map');
    h.now += 30000;
    await h.loop.tick();
    assertEqual(h.loads, 2, 'one load for each poll');
    h.checked = true;
    h.now += 30000;
    await h.loop.tick();
    h.now += 30000;
    await h.loop.tick();
    assertEqual(h.loads, 3, 'loads after an answer');
}));

test('the same warning in two polls is printed once', () => withLoop(async h => {
    h.warnings = ['alerts: HTTP 500', 'threats: HTTP 500'];
    await h.loop.start({...goodFeeds(), boundaries: null});
    h.now += 30000;
    await h.loop.tick();
    assertDeepEqual(h.printed, ['alerts: HTTP 500', 'threats: HTTP 500']);
    h.warnings = ['alerts: HTTP 502', 'threats: HTTP 500'];
    h.now += 30000;
    await h.loop.tick();
    assertDeepEqual(h.printed.slice(2), ['alerts: HTTP 502']);
}));

test('a failed save is a warning', () => withLoop(async h => {
    h.saveError = 'disk full';
    await h.loop.start({...goodFeeds(), boundaries: null});
    assertDeepEqual(h.printed, ['saved data: disk full']);
    assertEqual(h.take().at(-1), '{}');
}));

test('a write that throws makes start, tick and redraw reject', () => withLoop(async h => {
    h.writeError = 'disk full';
    await assertRejects(h.loop.start({...goodFeeds(), boundaries}), /disk full/);
    await assertRejects(h.loop.tick(), /disk full/);
    await assertRejects(h.loop.redraw(), /disk full/);
}));

test('without a monitor layout start rejects and does not poll', () => withLoop(async h => {
    h.display = '';
    await assertRejects(h.loop.start({...goodFeeds(), boundaries: null}), /No monitor layout: Mutter is not running/);
    assertDeepEqual(h.take(), ['layout']);
}));

// The tests from here on run renderer/main.js in a new process.
const MAIN = GLib.filename_from_uri(
    GLib.uri_resolve_relative(import.meta.url, '../../renderer/main.js', GLib.UriFlags.NONE))[0];
const UUID = 'test@example.org';
const GEOJSON = JSON.stringify(syntheticCollection());
const DAY_MS = 86400000;
// Less than the 15 s deadline of a request, so a helper that waits for its requests fails.
// The time has the start of GJS and GTK in it, which can be slow on a busy machine.
const LIMIT_MS = 10000;

const routes = () => ({
    '/oblasts.geojson': {body: GEOJSON},
    '/raions.geojson': {body: GEOJSON},
    '/api/v1/alerts': {body: JSON.stringify(ALERTS)},
    '/api/v1/threats': {body: JSON.stringify(THREATS)},
});
// Every request waits.
const hangingRoutes = () => Object.fromEntries(
    Object.keys(routes()).map(path => [path, {status: 504, delayMs: DAY_MS}]));

// Runs fn with a fixture server and new folders. spawn(env) starts the helper.
async function withHelper(serverRoutes, fn) {
    const server = startServer(serverRoutes);
    const dir = GLib.dir_make_tmp('air-raid-renderer-XXXXXX');
    const runtimeDir = `${dir}/run/${UUID}`, cacheDir = `${dir}/cache/${UUID}`;
    const helpers = [];
    const spawn = (env = {}) => {
        const helper = startHelper({
            XDG_RUNTIME_DIR: `${dir}/run`, XDG_CACHE_HOME: `${dir}/cache`, AIR_RAID_MAP_DISPLAY: '320x200@1',
            AIR_RAID_MAP_API_BASE: server.base, AIR_RAID_MAP_POLL_SECONDS: '', ...env,
        });
        helpers.push(helper);
        return helper;
    };
    const fillCache = () => {
        GLib.mkdir_with_parents(cacheDir, 0o700);
        for (const name of ['oblasts', 'raions']) GLib.file_set_contents(`${cacheDir}/${name}.geojson`, GEOJSON);
    };
    try {
        await fn({server, dir, runtimeDir, spawn, fillCache});
    } finally {
        for (const helper of helpers) await helper.kill();
        server.stop();
        removeTree(dir);
    }
}

function startHelper(env) {
    // GJS 1.80 can refuse callbacks during a garbage collection (see spawn in test-run.js).
    System.gc();
    const {STDIN_PIPE, STDOUT_PIPE, STDERR_PIPE} = Gio.SubprocessFlags;
    const launcher = new Gio.SubprocessLauncher({flags: STDIN_PIPE | STDOUT_PIPE | STDERR_PIPE});
    for (const [name, value] of Object.entries(env)) launcher.setenv(name, value, true);
    const process = launcher.spawnv(['gjs', '-m', MAIN, UUID]);
    const lines = pipe => {
        const stream = new Gio.DataInputStream({base_stream: pipe});
        return async () => (await stream.read_line_async(GLib.PRIORITY_DEFAULT, null))[0];
    };
    const stdout = process.get_stdout_pipe();
    const readOutput = lines(stdout), readError = lines(process.get_stderr_pipe());
    // A helper that sends nothing fails the test and does not stop the suite.
    const limit = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20000, () => {
        process.force_exit();
        return GLib.SOURCE_CONTINUE;
    });
    const say = text => process.get_stdin_pipe().write_all(new TextEncoder().encode(`${text}\n`), null);
    return {
        process, stdout, say, readError,
        // The next message.
        next: async () => JSON.parse(await readOutput()),
        // Answers each picture until {} comes. Returns the pictures.
        async untilEnd() {
            const pictures = [];
            for (;;) {
                const message = await this.next();
                if (!message.path) return pictures;
                pictures.push(message);
                say('shown');
            }
        },
        closeInput: () => process.get_stdin_pipe().close(null),
        // Ends the process if it still runs, and the time limit.
        async kill() {
            process.force_exit();
            await process.wait_async(null);
            GLib.source_remove(limit);
        },
        // Waits for the end. Returns the exit status (null after a signal) and the rest of stderr.
        async end() {
            await process.wait_async(null);
            const errors = [];
            for (let line = await readError(); line !== null; line = await readError()) errors.push(line);
            return {status: process.get_if_exited() ? process.get_exit_status() : null, errors};
        },
    };
}

const exists = path => GLib.file_test(path, GLib.FileTest.EXISTS);

function frameFiles(runtimeDir) {
    const names = [];
    const children = Gio.File.new_for_path(runtimeDir).enumerate_children('standard::name',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    for (let info = children.next_file(null); info; info = children.next_file(null)) names.push(info.get_name());
    children.close(null);
    return names.filter(name => name.startsWith('frame-'));
}

const sleep = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});

async function waitFor(condition, text) {
    for (let i = 0; i < 500; ++i) {
        if (condition()) return;
        await sleep(20);
    }
    throw new Error(`no ${text} in 10 s`);
}

test('the helper sends a picture, then {}, and saves the data', () => withHelper(routes(), async ({runtimeDir, spawn}) => {
    const helper = spawn();
    const message = await helper.next();
    assertDeepEqual(message, {
        path: `${runtimeDir}/frame-${helper.process.get_identifier()}-320x200@1.rgb`,
        width: 320, height: 200, stride: 960, monitors: [{x: 0, y: 0, width: 320, height: 200}],
    });
    assertEqual(GLib.file_get_contents(message.path)[1].length, 960 * 200);
    helper.say('shown');
    assertDeepEqual(await helper.next(), {});
    const saved = readJson(`${runtimeDir}/feeds.json`, null);
    assertDeepEqual(Object.keys(saved), ['version', 'alerts', 'threats']);
    assertEqual(saved.version, 1);
    assertDeepEqual([saved.alerts.payload, saved.threats.payload], [ALERTS, THREATS]);
    helper.closeInput();
    assertDeepEqual(await helper.end(), {status: 0, errors: []});
}));

for (const [name, stop] of [
    ['a closed standard input', helper => helper.closeInput()],
    ['SIGTERM', helper => helper.process.send_signal(15)],
]) {
    test(`${name} stops the helper during a request`, () => withHelper(hangingRoutes(), async context => {
        context.fillCache();
        const helper = context.spawn();
        const {path} = await helper.next();
        assertTrue(exists(path), 'no picture file');
        helper.say('shown');
        await waitFor(() => context.server.hits.get('/api/v1/alerts') === 1, 'request');
        const start = GLib.get_monotonic_time();
        stop(helper);
        assertDeepEqual(await helper.end(), {status: 0, errors: []});
        const ms = (GLib.get_monotonic_time() - start) / 1000;
        assertTrue(ms < LIMIT_MS, `the helper stopped after ${ms} ms`);
        assertDeepEqual(frameFiles(context.runtimeDir), []);
    }));
}

test('a closed standard output stops the helper', () => withHelper(routes(), async ({runtimeDir, spawn}) => {
    const helper = spawn();
    await helper.next();
    helper.stdout.close(null);
    helper.say('shown');
    assertDeepEqual(await helper.end(), {status: 0, errors: []});
    assertDeepEqual(frameFiles(runtimeDir), []);
}));

test('a runtime folder that cannot be written gives status 1', () => withHelper(routes(), async ({dir, spawn}) => {
    // A file and not a read-only folder: root can write in a read-only folder.
    GLib.file_set_contents(`${dir}/file`, '');
    const {status, errors} = await spawn({XDG_RUNTIME_DIR: `${dir}/file`}).end();
    assertEqual(status, 1);
    assertEqual(errors.length, 1, errors.join('\n'));
    assertTrue(errors[0].includes('Cannot create the folder'), errors[0]);
}));

test('a full disk gives status 1 and leaves no picture', () => withHelper(routes(), async ({runtimeDir, spawn}) => {
    const helper = spawn({AIR_RAID_MAP_DISPLAY: '320x200@1,640x400@1'});
    const [, {path}] = await helper.untilEnd();
    GLib.unlink(path);
    Gio.File.new_for_path(path).make_symbolic_link('/dev/full', null);
    helper.say('redraw');
    await helper.next();
    helper.say('shown');
    const {status, errors} = await helper.end();
    assertEqual(status, 1);
    assertEqual(errors.length, 1, errors.join('\n'));
    assertDeepEqual(frameFiles(runtimeDir), []);
}));

test('with the server down, the saved data gives a picture', () => withHelper({}, async context => {
    context.server.stop();
    context.fillCache();
    const feeds = goodFeeds(Date.now());
    writeJsonAtomic(`${context.runtimeDir}/feeds.json`, {version: 1, ...feeds});
    // The temporary file of a helper that was killed during a save.
    const temporary = `${context.runtimeDir}/.goutputstream-A1B2C3`;
    GLib.file_set_contents(temporary, 'x');
    const start = GLib.get_monotonic_time();
    const helper = context.spawn();
    const {path} = await helper.next();
    const ms = (GLib.get_monotonic_time() - start) / 1000;
    assertTrue(exists(path), 'no picture file');
    assertTrue(ms < LIMIT_MS, `the picture came after ${ms} ms`);
    assertTrue(!exists(temporary), 'the old temporary file is still there');
    helper.say('shown');
    await helper.untilEnd();
    // A failed poll keeps the data that the helper read.
    const saved = readJson(`${context.runtimeDir}/feeds.json`, null);
    for (const name of ['alerts', 'threats']) {
        assertTrue(saved[name].error.startsWith('Network error'), saved[name].error);
        assertDeepEqual({...saved[name], error: ''}, feeds[name]);
    }
}));

test('an unknown line and a wrong poll period give one warning each', () => withHelper(routes(), async ({spawn}) => {
    const helper = spawn({AIR_RAID_MAP_POLL_SECONDS: '4'});
    helper.say('hello');
    helper.say('hello');
    await helper.untilEnd();
    helper.closeInput();
    const {status, errors} = await helper.end();
    assertEqual(status, 0);
    assertDeepEqual(errors, [
        'gnome-air-raid-map: warning: AIR_RAID_MAP_POLL_SECONDS=4 is not a number of 5 or more; using 30',
        'gnome-air-raid-map: warning: unknown message: hello',
    ]);
}));

// The times of the alerts requests go to `times`, in ms. The first request can come late, so
// the tests accept a gap that is shorter than 5 s.
const timedRoutes = (times, delayMs) => ({...routes(), '/api/v1/alerts': () => {
    times.push(GLib.get_monotonic_time() / 1000);
    return {...routes()['/api/v1/alerts'], delayMs};
}});

test('the poll period goes from start to start', () => {
    const times = [];
    return withHelper(timedRoutes(times, 2500), async ({spawn}) => {
        const helper = spawn({AIR_RAID_MAP_POLL_SECONDS: '5'});
        await helper.untilEnd();
        await waitFor(() => times.length === 2, 'second poll');
        const ms = times[1] - times[0];
        assertTrue(ms > 4000 && ms < 7400, `the second poll came after ${ms} ms`);
    });
});

test('redraw sends the picture again, and its poll waits for the 5 s', () => {
    const times = [];
    return withHelper(timedRoutes(times, 0), async ({spawn}) => {
        const helper = spawn();
        await helper.untilEnd();
        helper.say('redraw');
        assertTrue((await helper.next()).path, 'the first message is a picture');
        assertEqual(times.length, 1, 'polls before the picture');
        helper.say('shown');
        await helper.untilEnd();
        const ms = times[1] - times[0];
        assertTrue(ms > 4000, `the second poll came after ${ms} ms`);
    });
});

await run();
