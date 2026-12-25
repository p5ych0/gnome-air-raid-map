// SPDX-License-Identifier: MIT
// The watcher of the helper, with small GJS scripts as helpers.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';
import {test, run, assertEqual, assertDeepEqual, assertTrue} from '../lib/assert.js';
import {removeTree} from '../lib/files.js';
import {Renderer, parseMessage} from '../../extension/renderer.js';

// The start of each helper script. The helper adds a line to the file "log" for each of
// its events: the PID at the start, and then "<monotonic time in ms> <line from the Shell>".
const PRELUDE = `
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
const dir = ARGV[0];
const pid = new Gio.Credentials().get_unix_pid();
const output = Gio.File.new_for_path('/dev/stdout').append_to(Gio.FileCreateFlags.NONE, null);
const input = new Gio.DataInputStream({base_stream: Gio.File.new_for_path('/dev/stdin').read(null)});
const log = text => Gio.File.new_for_path(dir + '/log').append_to(Gio.FileCreateFlags.NONE, null)
    .write_all(text + '\\n', null);
const write = text => output.write_all(text, null);
const picture = JSON.stringify({path: dir + '/run/frame-' + pid + '-2x1.rgb', width: 2, height: 1, stride: 8,
    monitors: [{x: 0, y: 0, width: 2, height: 1}]}) + '\\n';
// Waits for a line from the Shell. Returns false when the Shell closed the pipe.
const receive = () => {
    const [line] = input.read_line_utf8(null);
    if (line !== null) log(GLib.get_monotonic_time() / 1000 + ' ' + line);
    return line !== null;
};
const receiveAll = () => { while (receive()); };
GLib.file_set_contents(dir + '/run/frame-' + pid + '-2x1.rgb', '12345678');
log(String(pid));
`;

// The log lines of the current test: the warnings of the Renderer, and errors of GJS and GLib.
const warnings = [];
GLib.log_set_writer_func((level, fields) => {
    // GIO also writes debug lines.
    if (level > GLib.LogLevelFlags.LEVEL_WARNING) return GLib.LogWriterOutput.HANDLED;
    const text = new TextDecoder().decode(fields.MESSAGE);
    if (!text.includes('the map helper stopped')) print(`# ${text}`);
    warnings.push(text);
    return GLib.LogWriterOutput.HANDLED;
});

const sleep = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

// Runs fn after the current callback, before all timers that are due: a slow machine
// does not change the order.
const next = fn => GLib.idle_add(GLib.PRIORITY_HIGH, () => {
    fn();
    return GLib.SOURCE_REMOVE;
});

const {get_monotonic_time: realTime} = GLib;

async function until(condition, what) {
    const end = realTime() + 8e6;
    while (!condition()) {
        if (realTime() > end) throw new Error(`timeout: ${what}`);
        await sleep(5);
    }
}

const isRunning = pid => GLib.file_test(`/proc/${pid}`, GLib.FileTest.EXISTS);
const signal = (pid, name) => Gio.Subprocess.new(['kill', `-${name}`, pid], Gio.SubprocessFlags.NONE).wait(null);

function names(path) {
    return [...Gio.File.new_for_path(path).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null)]
        .map(info => info.get_name()).sort();
}

// The number of open pipes of this process.
const pipes = () => names('/proc/self/fd').filter(fd => {
    try {
        return GLib.file_read_link(`/proc/self/fd/${fd}`).startsWith('pipe:');
    } catch (e) {
        return false; // The folder stream of names().
    }
}).length;
const PIPES = pipes();

// Runs fn with a Renderer for the helper script and a clock that only the test moves.
// t.events has the callbacks to the owner. Every timer that the Renderer makes is in t.timers.
// A second of its timers is 50 ms here.
async function withRenderer(script, fn, options = {}) {
    // The reason is in spawn() of test-run.js (#7).
    System.gc();
    const dir = GLib.dir_make_tmp('air-raid-renderer-XXXXXX');
    GLib.mkdir_with_parents(`${dir}/run`, 0o700);
    GLib.file_set_contents(`${dir}/helper.js`, PRELUDE + script);
    const t = {dir, now: 0, events: [], warnings, timers: [], checkTimers: [],
        lines: () => GLib.file_test(`${dir}/log`, GLib.FileTest.EXISTS)
            ? new TextDecoder().decode(GLib.file_get_contents(`${dir}/log`)[1]).trim().split('\n') : [],
        pids: () => t.lines().filter(line => /^\d+$/.test(line)),
        received: () => t.lines().filter(line => line.includes(' ')).map(line => line.split(' ')[1]),
        count: event => t.events.filter(e => e === event).length,
        activeTimers: () => t.timers.filter(id => GLib.MainContext.default().find_source_by_id(id)).length};
    const event = name => (...args) => {
        t.events.push(name);
        return options[name]?.(t, ...args) ?? true;
    };
    const renderer = t.renderer = new Renderer({argv: options.argv ?? ['gjs', '-m', `${dir}/helper.js`, dir],
        runtimeDir: `${dir}/run`, clock: () => t.now,
        onFrame: event('onFrame'), onSilent: event('onSilent'), onCurrent: event('onCurrent'),
        onStopped: event('onStopped')});
    const {timeout_add, timeout_add_seconds} = GLib;
    warnings.length = 0;
    // Only the timers that the code of the Renderer makes: sleep() makes its own.
    const record = original => (...args) => {
        const id = original(...args);
        if (new Error().stack.split('\n')[1].includes('extension/renderer.js')) t.timers.push(id);
        return id;
    };
    GLib.timeout_add = record(timeout_add);
    GLib.timeout_add_seconds = record((priority, seconds, fn) => {
        const id = timeout_add(priority, seconds * 50, fn);
        if (seconds === 1) t.checkTimers.push(id);
        return id;
    });
    try {
        renderer.start();
        await fn(t);
    } finally {
        renderer.stop();
        Object.assign(GLib, {timeout_add, timeout_add_seconds});
        await until(() => !t.pids().some(isRunning), 'the end of the helpers');
        await until(() => pipes() === PIPES, 'the close of all pipes');
        // removeTree fails if the Renderer deletes a file at the same moment.
        await until(() => !names(`${dir}/run`).some(name => t.pids().some(pid => name.startsWith(`frame-${pid}-`))),
            'the delete of all pixel files');
        removeTree(dir);
    }
    // A remove of a timer that is gone gives this error of GLib.
    assertDeepEqual(warnings.filter(text => text.includes('Source ID')), []);
}

// Moves the clock and waits until the Renderer looked at it.
async function moveTo(t, now) {
    t.now = now;
    await sleep(200);
}

const DIR = '/run/user/1000/map';
const GOOD = {path: `${DIR}/frame-1-2x1.rgb`, width: 2, height: 1, stride: 8,
    monitors: [{x: 0, y: 0, width: 2, height: 1}, {x: 2, y: -5, width: 2, height: 1}]};

test('reads the two messages of the helper', () => {
    assertDeepEqual(parseMessage('{}', DIR), {});
    assertDeepEqual(parseMessage(JSON.stringify(GOOD), DIR), GOOD);
});

test('refuses every other line', () => {
    const {width, ...noWidth} = GOOD;
    const monitor = GOOD.monitors[0];
    const bad = ['', 'x', '{', 'null', '1', '"{}"', '[]', '{"":1}', JSON.stringify(noWidth)];
    for (const change of [{more: 1}, {path: 1}, {path: null},
        {path: '/etc/passwd'}, {path: DIR}, {path: `${DIR}/`}, {path: `${DIR}/.`}, {path: `${DIR}/..`},
        {path: `${DIR}/a/b`}, {path: `${DIR}/../b`}, {path: `${DIR}-2/b`},
        {width: 0}, {width: -1}, {width: 1.5}, {width: '2'}, {width: null}, {width: 2 ** 31, stride: 2 ** 31 - 1},
        {height: 0}, {height: 1.5}, {height: 2 ** 31}, {stride: 5}, {stride: 8.5}, {stride: 2 ** 31},
        {monitors: null}, {monitors: {}}, {monitors: [null]}, {monitors: [{...monitor, scale: 1}]},
        {monitors: [monitor, {x: 0, y: 0, width: 2}]}, {monitors: [{...monitor, x: 0.5}]},
        {monitors: [{...monitor, y: '0'}]}, {monitors: [{...monitor, x: -(2 ** 31) - 1}]},
        {monitors: [{...monitor, width: 0}]}, {monitors: [{...monitor, height: 0}]}])
        bad.push(JSON.stringify({...GOOD, ...change}));
    for (const line of bad) assertEqual(parseMessage(line, DIR), null, line);
});

test('each picture goes to onFrame, and "shown" goes back 50 ms or more later', () => {
    const times = [], messages = [];
    return withRenderer('write(picture); receive(); write(picture); receive(); write("{}\\n"); receiveAll();', async t => {
        await until(() => t.count('onCurrent') === 1, 'onCurrent');
        assertDeepEqual(t.events, ['onFrame', 'onFrame', 'onCurrent']);
        assertDeepEqual(t.received(), ['shown', 'shown']);
        assertEqual(messages[0].path, `${t.dir}/run/frame-${t.pids()[0]}-2x1.rgb`);
        t.lines().slice(1).forEach((line, i) => {
            const pause = parseFloat(line) - times[i];
            assertTrue(pause >= 50, `shown came after ${pause} ms`);
        });
        assertDeepEqual(t.warnings, []);
    }, {onFrame: (_t, message) => {
        messages.push(message);
        times.push(GLib.get_monotonic_time() / 1000);
        return true;
    }});
});

test('redraw goes out at once, also in the pause before "shown"', () =>
    withRenderer('write(picture); receiveAll();', async t => {
        await until(() => t.received().length === 3, 'three lines');
        assertDeepEqual(t.received(), ['redraw', 'redraw', 'shown']);
    }, {onFrame: t => {
        t.renderer.redraw();
        next(() => t.renderer.redraw()); // In the pause.
        return true;
    }}));

test('a write to a helper that closed its input does not throw', () =>
    withRenderer('', async t => {
        await until(() => t.count('onCurrent') === 1, 'onCurrent');
        t.renderer.redraw();
        assertDeepEqual(t.warnings, []);
    }, {argv: ['bash', '-c', 'exec 0<&-; echo "{}"; exec sleep 30']}));

test('redraw does not wait for a helper that does not read', () =>
    withRenderer('write("{}\\n"); GLib.usleep(3e7);', async t => {
        await until(() => t.count('onCurrent') === 1, 'onCurrent');
        // More than a pipe can hold (64 KiB). A write that waits stops this test.
        for (let i = 0; i < 20000; ++i) t.renderer.redraw();
    }));

for (const [name, script, options] of [
    ['an invalid line', 'write("x\\n"); receiveAll();'],
    ['a line that is not UTF-8', 'write(new Uint8Array([0xff, 10])); receiveAll();'],
    ['a line without an end', 'for (;;) write("x".repeat(4096));'],
    ['onFrame that returns false', 'write(picture); receiveAll();', {onFrame: () => false}],
]) {
    test(`${name} kills the helper, and a new one starts after 5 s`, () =>
        withRenderer(script, async t => {
            await until(() => t.warnings.length === 1, 'the warning');
            const [pid] = t.pids();
            await until(() => !isRunning(pid), 'the kill');
            await until(() => names(`${t.dir}/run`).length === 0, 'the delete');
            await moveTo(t, 4999);
            assertEqual(t.pids().length, 1);
            assertEqual(t.count('onStopped'), 1);
            t.now = 5000;
            await until(() => t.pids().length === 2, 'the new helper');
            assertDeepEqual(t.received(), []);
        }, options));
}

test('a helper that stops starts again, each time later', () =>
    withRenderer('', async t => {
        await until(() => t.warnings.length === 1, 'the first stop');
        t.now = 5000;
        await until(() => t.warnings.length === 2, 'the second stop');
        await moveTo(t, 14999);
        assertEqual(t.pids().length, 2);
        assertDeepEqual(t.events, ['onStopped', 'onStopped']);
        t.now = 15000;
        await until(() => t.pids().length === 3, 'the third helper');
    }));

test('the files of a helper that ended by itself go, also with stop() before the restart', () =>
    withRenderer('', async t => {
        await until(() => t.count('onStopped') === 1, 'onStopped');
        t.renderer.stop();
        await until(() => names(`${t.dir}/run`).length === 0, 'the delete');
        await moveTo(t, 1e6);
        assertEqual(t.pids().length, 1);
        assertDeepEqual(t.events, ['onStopped']);
    }));

test('a helper that hangs dies at 90 s, and onSilent runs once', () =>
    withRenderer('write("{}\\n"); receiveAll();', async t => {
        await until(() => t.count('onCurrent') === 1, 'onCurrent');
        const [pid] = t.pids();
        signal(pid, 'STOP');
        await moveTo(t, 89999);
        assertTrue(isRunning(pid), 'killed too early');
        assertEqual(t.count('onSilent'), 0);
        t.now = 90000;
        await until(() => !isRunning(pid), 'the kill');
        await moveTo(t, 94999);
        assertEqual(t.count('onSilent'), 1);
        assertEqual(t.warnings.length, 1);
        t.now = 95000;
        await until(() => t.count('onCurrent') === 2, 'the new helper');
        // The new {} starts a new silence.
        t.now = 185000;
        await until(() => t.count('onSilent') === 2, 'the second silence');
        // This took longer than the time of the guard.
        assertEqual(t.checkTimers.length, 1, 'the guard ran');
    }));

// GJS 1.80 can drop a timer: see _watch() in renderer.js.
const loseCheckTimer = t => t.checkTimers.forEach(id => GLib.MainContext.default().find_source_by_id(id)?.destroy());

test('a lost check timer comes back, and a helper that dies starts again', () =>
    withRenderer('write("{}\\n"); receiveAll();', async t => {
        await until(() => t.count('onCurrent') === 1, 'onCurrent');
        loseCheckTimer(t);
        assertEqual(t.activeTimers(), 1, 'only the guard');
        signal(t.pids()[0], 'KILL');
        await until(() => t.count('onStopped') === 1, 'onStopped');
        t.now = 5000;
        await until(() => t.pids().length === 2, 'the new helper');
        assertEqual(t.activeTimers(), 2);
        t.renderer.stop();
        assertEqual(t.activeTimers(), 0);
    }));

test('a lost check timer comes back, and a helper that hangs dies', () =>
    withRenderer('write("{}\\n"); receiveAll();', async t => {
        await until(() => t.count('onCurrent') === 1, 'onCurrent');
        signal(t.pids()[0], 'STOP');
        loseCheckTimer(t);
        t.now = 90000;
        await until(() => t.count('onSilent') === 1, 'onSilent');
        await until(() => t.count('onStopped') === 1, 'the kill');
    }));

test('an error in onSilent does not stop the restart, and onSilent runs again until it works', () =>
    withRenderer('receiveAll();', async t => {
        await until(() => t.pids().length === 1, 'the helper');
        t.now = 90000;
        await until(() => t.count('onStopped') === 1, 'the kill');
        await until(() => t.count('onSilent') === 3, 'onSilent without an error');
        t.now = 95000;
        await until(() => t.pids().length === 2, 'the new helper');
        // More time than the guard needs.
        await sleep(700);
        assertEqual(t.count('onSilent'), 3);
    }, {onSilent: t => {
        if (t.count('onSilent') < 3) throw new Error('test');
    }}));

test('an error in onCurrent does not end the reads', () =>
    withRenderer('write("{}\\n"); write(picture); receive(); write("{}\\n"); receiveAll();', async t => {
        await until(() => t.count('onCurrent') === 2, 'the second {}');
        assertDeepEqual(t.events, ['onCurrent', 'onFrame', 'onCurrent']);
        assertDeepEqual(t.received(), ['shown']);
        assertEqual(t.pids().length, 1);
    }, {onCurrent: t => {
        if (t.count('onCurrent') === 1) throw new Error('test');
    }}));

test('stop() works in onCurrent', () =>
    withRenderer('write("{}\\n"); receiveAll();', async t => {
        await until(() => t.count('onCurrent') === 1, 'onCurrent');
        await until(() => !t.pids().some(isRunning), 'the end of the helper');
        assertDeepEqual(t.events, ['onCurrent']);
        assertDeepEqual(t.warnings, []);
        assertEqual(t.activeTimers(), 0);
    }, {onCurrent: t => t.renderer.stop()}));

test('stop() after a lost check timer leaves no timer', () =>
    withRenderer('receiveAll();', t => {
        loseCheckTimer(t);
        assertEqual(t.activeTimers(), 1, 'the guard runs from the start');
        t.renderer.stop();
        assertEqual(t.activeTimers(), 0);
    }));

test('redraw without a helper starts one, and the next delay does not change', () =>
    withRenderer('', async t => {
        // Stops after 0, 5, 15, 35, 75, and 155 s. The delay after the last one is 160 s.
        for (const [i, second] of [0, 5, 15, 35, 75, 155].entries()) {
            t.now = second * 1000;
            await until(() => t.count('onStopped') === i + 1, `stop ${i + 1}`);
        }
        t.now = 156000;
        t.renderer.redraw();
        await until(() => t.count('onStopped') === 7, 'the helper after redraw');
        await moveTo(t, 455999);
        assertEqual(t.pids().length, 7, 'the delay is 300 s');
        t.now = 456000;
        await until(() => t.pids().length === 8, 'the next helper');
    }));

test('a helper that writes without a pause does not keep the Shell from painting', () =>
    withRenderer('for (;;) write("{}\\n".repeat(10000));', async t => {
        await until(() => t.count('onCurrent') > 0, 'onCurrent');
        let painted = false;
        // The priority of the redraw of Clutter.
        const id = GLib.idle_add(GLib.PRIORITY_HIGH_IDLE + 50, () => {
            painted = true;
            return GLib.SOURCE_REMOVE;
        });
        await until(() => painted, 'the idle call').finally(() => painted || GLib.source_remove(id));
    }));

test('a picture message keeps the helper, but does not end the silence', () =>
    withRenderer('receive(); write(picture); receiveAll();', async t => {
        await until(() => t.pids().length === 1, 'the helper');
        t.now = 60000;
        t.renderer.redraw();
        await until(() => t.received().includes('shown'), 'shown');
        await moveTo(t, 90000);
        assertEqual(t.count('onSilent'), 1);
        assertTrue(isRunning(t.pids()[0]), 'killed');
        assertDeepEqual(t.warnings, []);
    }));

test('a helper that cannot start gives warnings and the silence', () =>
    withRenderer('', async t => {
        assertEqual(t.warnings.length, 1);
        t.renderer.redraw();
        t.now = 5000;
        await until(() => t.warnings.length === 2, 'the second try');
        t.now = 90000;
        await until(() => t.count('onSilent') === 1, 'onSilent');
        assertDeepEqual(t.events, ['onSilent'], 'no helper ran, so no onStopped');
    }, {argv: ['/nonexistent/gjs']}));

for (const hung of [false, true]) {
    test(`stop() ends a helper that ${hung ? 'hangs' : 'works'} and leaves nothing`, () =>
        withRenderer('write("{}\\n"); receive(); write(picture); receiveAll();', async t => {
            await until(() => t.count('onCurrent') === 1, 'onCurrent');
            const [pid] = t.pids();
            const others = [`frame-${pid}0-2x1.rgb`, 'frame-1-2x1.rgb', `x-frame-${pid}-2x1.rgb`].sort();
            for (const name of others) GLib.file_set_contents(`${t.dir}/run/${name}`, '');
            // The answer to this line can be on its way when stop() runs.
            t.renderer.redraw();
            if (hung) signal(pid, 'STOP');
            else GLib.usleep(100000);
            t.renderer.stop();
            assertEqual(t.activeTimers(), 0, 'timers');
            t.renderer.stop();
            t.renderer.redraw();
            await until(() => !isRunning(pid), 'the kill');
            await until(() => names(`${t.dir}/run`).length === others.length, 'the delete');
            await moveTo(t, 1e6);
            assertDeepEqual(names(`${t.dir}/run`), others);
            assertDeepEqual(t.events, ['onCurrent']);
            assertDeepEqual(t.warnings, []);
            assertEqual(t.pids().length, 1);
        }));
}

test('stop() in the pause before "shown" removes the timer', () => {
    const counts = [];
    return withRenderer('write(picture); receiveAll();', async t => {
        await until(() => counts.length > 0, 'the pause');
        assertDeepEqual(counts, [3, 0]);
    }, {onFrame: t => {
        next(() => {
            counts.push(t.activeTimers());
            t.renderer.stop();
            counts.push(t.activeTimers());
        });
        return true;
    }});
});

for (const [name, script] of [
    ['onFrame', 'write(picture + picture + "{}\\n"); receiveAll();'],
    ['onCurrent', 'write("{}\\n" + picture + "{}\\n"); receiveAll();'],
    ['onStopped', ''],
]) {
    test(`stop() works in ${name}`, () =>
        withRenderer(script, async t => {
            await until(() => t.events.length > 0, name);
            assertEqual(t.activeTimers(), 0, 'timers');
            await moveTo(t, 1e6);
            assertDeepEqual(t.events, [name]);
            assertEqual(t.warnings.length, name === 'onStopped' ? 1 : 0);
            assertEqual(t.pids().length, 1);
        }, {[name]: t => {
            t.renderer.stop();
            return true;
        }}));
}

// The first helper stops at once. The restart and onSilent then come in the same check. A
// helper that starts after stop() would run forever.
test('stop() works in onSilent', () =>
    withRenderer('if (GLib.mkdir(dir + "/second", 0o700) !== 0) receiveAll();', async t => {
        await until(() => t.count('onStopped') === 1, 'the stop of the first helper');
        t.now = 90000;
        await until(() => t.count('onSilent') === 1, 'onSilent');
        assertEqual(t.activeTimers(), 0, 'timers');
        await moveTo(t, 1e6);
        assertDeepEqual(t.events, ['onStopped', 'onSilent']);
        assertEqual(t.warnings.length, 1);
    }, {onSilent: t => t.renderer.stop()}));

// The kill at 90 s and onSilent come in the same check, so the process ends after stop().
for (const again of [false, true]) {
    test(`no onStopped for a killed helper that ends after stop()${again ? ' and start()' : ''}`, () =>
        withRenderer('receiveAll();', async t => {
            await until(() => t.pids().length === 1, 'the helper');
            const [pid] = t.pids();
            t.now = 90000;
            await until(() => !isRunning(pid), 'the kill');
            await until(() => t.pids().length === (again ? 2 : 1), 'the second helper');
            await sleep(300);
            assertDeepEqual(t.events, ['onSilent']);
            assertEqual(t.warnings.length, 1);
        }, {onSilent: t => {
            t.renderer.stop();
            if (again) t.renderer.start();
        }}));
}

test('stop() ends the read, also if a child of the helper keeps the pipe open', () =>
    withRenderer('', async t => {
        await until(() => t.count('onCurrent') === 1, 'onCurrent');
        t.renderer.stop();
        // The child runs longer than until() waits.
        await until(() => pipes() === PIPES, 'the close of all pipes');
    }, {argv: ['bash', '-c', 'sleep 9 & echo "{}"; wait']}));

test('start() works after stop() in a callback, while the old helper stops', () =>
    withRenderer('write(picture); receive(); write("{}\\n"); receiveAll();', async t => {
        await until(() => t.count('onCurrent') === 1, 'onCurrent');
        const [first, second] = t.pids();
        await until(() => !isRunning(first), 'the kill');
        await moveTo(t, 80000);
        assertTrue(isRunning(second), 'the new helper');
        assertEqual(t.pids().length, 2);
        assertDeepEqual(t.events, ['onFrame', 'onFrame', 'onCurrent']);
        assertDeepEqual(t.received(), ['shown']);
        assertDeepEqual(names(`${t.dir}/run`), [`frame-${second}-2x1.rgb`]);
        assertDeepEqual(t.warnings, []);
        assertEqual(t.activeTimers(), 2);
    }, {onFrame: t => {
        if (t.count('onFrame') === 1) {
            t.renderer.stop();
            t.renderer.start();
            t.renderer.start(); // Does nothing.
        }
        return true;
    }}));

// The monotonic clock stops during suspend, so a resume does not kill the helper.
test('the default clock is the monotonic time', async () => {
    let now = 1e12, silences = 0;
    const renderer = new Renderer({argv: ['true'], runtimeDir: '/nonexistent',
        onSilent: () => ++silences, onStopped: () => {}});
    warnings.length = 0;
    GLib.get_monotonic_time = () => now;
    try {
        renderer.start();
        await until(() => warnings.length === 1, 'the first stop');
        now += 89e6;
        await until(() => warnings.length === 2, 'the second stop');
        assertEqual(silences, 0);
        now += 1e6;
        await until(() => silences === 1, 'onSilent');
    } finally {
        GLib.get_monotonic_time = realTime;
        renderer.stop();
    }
});

run();
