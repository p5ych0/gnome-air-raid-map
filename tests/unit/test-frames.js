// SPDX-License-Identifier: MIT
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import {test, run, assertEqual, assertDeepEqual, assertTrue, assertThrows} from '../lib/assert.js';
import {removeTree} from '../lib/files.js';
import {syntheticGeometry, syntheticView} from '../lib/fixtures.js';
import {parseDisplayOverride, pictureLayout, PIXEL_CAP} from '../../core/layout.js';
import {renderPicture} from '../../core/render.js';
import {framePlan, FrameStore} from '../../renderer/frames.js';

const PID = new Gio.Credentials().get_unix_pid();
const geometry = syntheticGeometry();
const view = syntheticView();
const staleView = syntheticView({alertsStale: true});

const plan = text => framePlan(parseDisplayOverride(text));
const rect = (x, y, width, height) => ({x, y, width, height});

function withDir(fn) {
    const dir = GLib.dir_make_tmp('air-raid-frames-XXXXXX');
    try {
        fn(dir);
    } finally {
        GLib.chmod(dir, 0o700);
        removeTree(dir);
    }
}

function listDir(dir) {
    const names = [];
    const children = Gio.File.new_for_path(dir).enumerate_children('standard::name',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    for (let info = children.next_file(null); info; info = children.next_file(null))
        names.push(info.get_name());
    children.close(null);
    return names.sort();
}

// Runs fn, which must throw a Gio error with this code.
function assertIOError(fn, code) {
    try {
        fn();
    } catch (e) {
        if (e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, code)) return;
        throw new Error(`another error: ${e}`);
    }
    throw new Error('expected an error');
}

// Runs fn while each close of a stream closes it and then throws.
function withFailingClose(fn) {
    const {close} = Gio.IOStream.prototype;
    Gio.IOStream.prototype.close = function (...args) {
        close.apply(this, args);
        throw new Error('close failed');
    };
    try {
        fn();
    } finally {
        Gio.IOStream.prototype.close = close;
    }
}

// The pixels of the PNG of the same picture, as a pixbuf.
function expectedPixbuf(entry, shownView) {
    const path = GLib.build_filenamev([GLib.get_tmp_dir(), `air-raid-frames-${GLib.uuid_string_random()}.png`]);
    const surface = renderPicture(entry.layout, geometry, shownView);
    try {
        surface.writeToPNG(path);
        return GdkPixbuf.Pixbuf.new_from_file(path);
    } finally {
        surface.finish();
        GLib.unlink(path);
    }
}

function assertPixels(bytes, stride, pixbuf) {
    const want = pixbuf.get_pixels(), wantStride = pixbuf.get_rowstride(), channels = pixbuf.get_n_channels();
    for (let y = 0; y < pixbuf.get_height(); ++y) {
        for (let x = 0; x < pixbuf.get_width(); ++x) {
            const i = y * stride + x * 3, j = y * wantStride + x * channels;
            if (bytes[i] !== want[j] || bytes[i + 1] !== want[j + 1] || bytes[i + 2] !== want[j + 2])
                throw new Error(`different pixel at ${x},${y}`);
        }
    }
}

test('one monitor gives one entry', () => {
    const monitor = {x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true};
    const display = {mode: 'logical', monitors: [monitor]};
    assertDeepEqual(framePlan(display), [{
        width: 1920, height: 1080, scale: 1, layout: pictureLayout(display), monitors: [rect(0, 0, 1920, 1080)],
    }]);
});

test('two equal monitors share one entry', () => {
    const entries = plan('1920x1080@1,1920x1080@1');
    assertEqual(entries.length, 1);
    assertDeepEqual(entries[0].monitors, [rect(0, 0, 1920, 1080), rect(1920, 0, 1920, 1080)]);
    assertEqual(entries[0].layout.monitors.length, 1, 'the picture has one map');
});

test('equal pictures with different scales give two entries', () => {
    const entries = plan('1920x1080@1,1920x1080@2');
    assertDeepEqual(entries.map(e => [e.width, e.height, e.scale]), [[1920, 1080, 1], [1920, 1080, 2]]);
    assertDeepEqual(entries.map(e => e.monitors), [[rect(0, 0, 1920, 1080)], [rect(1920, 0, 960, 540)]]);
});

test('logical mode: the picture has physical pixels and the rectangle has logical ones', () => {
    const [entry] = plan('3840x2160@2');
    assertDeepEqual([entry.width, entry.height, entry.scale], [3840, 2160, 2]);
    assertDeepEqual(entry.monitors, [rect(0, 0, 1920, 1080)]);
});

test('physical mode: the scale does not change the picture size', () => {
    const [entry] = framePlan({mode: 'physical', monitors: [{x: 0, y: 0, width: 3840, height: 2160, scale: 2}]});
    assertDeepEqual([entry.width, entry.height, entry.scale], [3840, 2160, 2]);
    assertDeepEqual(entry.monitors, [rect(0, 0, 3840, 2160)]);
});

test('the cap applies to each monitor', () => {
    const [big, small] = plan('7680x4320@1,1920x1080@1');
    assertTrue(big.width * big.height <= PIXEL_CAP && big.width * big.height > PIXEL_CAP * 0.99,
        `${big.width} x ${big.height}`);
    assertDeepEqual(big.monitors, [rect(0, 0, 7680, 4320)]);
    assertDeepEqual([small.width, small.height], [1920, 1080]);
});

// The cap makes pictures of one size from these two, but with another text size.
test('two capped monitors of different sizes do not share a picture', () => {
    const entries = plan('7680x4320@1,15360x8640@1');
    assertDeepEqual(entries.map(e => [e.width, e.height]), [[5432, 3055], [5432, 3055]]);
    assertTrue(entries[0].scale !== entries[1].scale, 'the file names differ');
});

for (const [width, height, stride] of [[1920, 1080, 5760], [1366, 768, 4100]]) {
    test(`the file of ${width}x${height} has the pixels of the picture and full rows`, () => withDir(dir => {
        const [entry] = plan(`${width}x${height}@1`);
        const message = new FrameStore(dir, PID).write(entry, geometry, view);
        assertDeepEqual(message, {
            path: `${dir}/frame-${PID}-${width}x${height}@1.rgb`, width, height, stride,
            monitors: [rect(0, 0, width, height)],
        });
        const [, bytes] = GLib.file_get_contents(message.path);
        assertEqual(bytes.length, stride * height);
        assertPixels(bytes, stride, expectedPixbuf(entry, view));
    }));
}

test('a second write shows in a map of the file made before it', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    const [entry] = plan('1366x768@1');
    const {path, stride} = store.write(entry, geometry, view);
    const mapped = GLib.MappedFile.new(path, false);
    assertEqual(store.write(entry, geometry, staleView).path, path);
    assertPixels(mapped.get_bytes().toArray(), stride, expectedPixbuf(entry, staleView));
}));

// The Shell can have the file in its memory map: a shorter file would stop it.
test('a write never makes the file shorter', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    const path = `${dir}/frame-${PID}-320x200@1.rgb`;
    const longer = 320 * 200 * 3 + 5000;
    GLib.file_set_contents(path, new Uint8Array(longer));
    store.write(plan('320x200@1')[0], geometry, view);
    const [, bytes] = GLib.file_get_contents(path);
    assertTrue(bytes.some(byte => byte !== 0), 'the picture is in the file');
    assertTrue(bytes.length >= longer, `${bytes.length} bytes`);
}));

test('a failure while drawing leaves no file', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    const [entry] = plan('320x200@1');
    store.write(entry, geometry, view);
    assertThrows(() => store.write(entry, geometry, null));
    assertDeepEqual(listDir(dir), []);
}));

test('a write in a folder without write permission throws and leaves no file', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    GLib.chmod(dir, 0o500);
    // root can write in a read-only folder (the GNOME images run the tests as root).
    if (GLib.access(dir, 2) === 0) {
        print('# skip: root can write in a read-only folder');
        return;
    }
    assertIOError(() => store.write(plan('320x200@1')[0], geometry, view), Gio.IOErrorEnum.PERMISSION_DENIED);
    assertDeepEqual(listDir(dir), []);
}));

test('a write on a full disk throws and leaves no file', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    const name = `frame-${PID}-320x200@1.rgb`;
    Gio.File.new_for_path(`${dir}/${name}`).make_symbolic_link('/dev/full', null);
    const write = () => store.write(plan('320x200@1')[0], geometry, view);
    assertIOError(write, Gio.IOErrorEnum.NO_SPACE);
    assertDeepEqual(listDir(dir), []);
}));

test('an error of close does not hide the write error', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    Gio.File.new_for_path(`${dir}/frame-${PID}-320x200@1.rgb`).make_symbolic_link('/dev/full', null);
    withFailingClose(() => assertIOError(() => store.write(plan('320x200@1')[0], geometry, view),
        Gio.IOErrorEnum.NO_SPACE));
}));

test('an error of close after a good write throws and leaves no file', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    withFailingClose(() => assertThrows(() => store.write(plan('320x200@1')[0], geometry, view)));
    assertDeepEqual(listDir(dir), []);
}));

// A folder at the path of the file: neither the write nor the delete can work.
test('a failed delete does not hide the write error', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    GLib.mkdir_with_parents(`${dir}/frame-${PID}-320x200@1.rgb`, 0o700);
    assertIOError(() => store.write(plan('320x200@1')[0], geometry, view), Gio.IOErrorEnum.IS_DIRECTORY);
}));

// A disk that gets full during a write takes the first bytes and gives no error.
// The file size limit of a process does the same, if the process ignores SIGXFSZ.
test('a short write throws and leaves no file', () => withDir(dir => {
    const url = path => JSON.stringify(GLib.uri_resolve_relative(import.meta.url, path, GLib.UriFlags.NONE));
    const script = `${dir}/short.js`;
    GLib.file_set_contents(script, `
        import {parseDisplayOverride} from ${url('../../core/layout.js')};
        import {framePlan, FrameStore} from ${url('../../renderer/frames.js')};
        const store = new FrameStore(${JSON.stringify(`${dir}/run`)}, ${PID});
        const [entry] = framePlan(parseDisplayOverride('320x200@1'));
        const view = {alerts: null, threats: null, alertsStale: false, threatsStale: false, statusLines: []};
        try {
            store.write(entry, null, view);
            print('no error');
        } catch (e) {
            print(e.message);
        }`);
    const child = Gio.Subprocess.new(
        ['bash', '-c', 'trap "" XFSZ; ulimit -f 100; exec gjs -m "$1"', 'bash', script],
        Gio.SubprocessFlags.STDOUT_PIPE);
    const [, output] = child.communicate_utf8(null, null);
    assertTrue(output.includes('is incomplete'), output);
    assertDeepEqual(listDir(`${dir}/run`), []);
}));

// The helper runs for days, and each write makes 14 MB of pixels outside the JS heap.
function assertFlatMemory(write) {
    const residentMb = () => Number(/VmRSS:\s+(\d+)/.exec(
        new TextDecoder().decode(GLib.file_get_contents('/proc/self/status')[1]))[1]) / 1024;
    write();
    const before = residentMb();
    for (let i = 0; i < 12; ++i) write();
    const growth = residentMb() - before;
    assertTrue(growth < 60, `the memory grew by ${growth} MB`);
}

test('many writes do not keep the pixels in memory', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    const [entry] = plan('1920x1080@1');
    assertFlatMemory(() => store.write(entry, geometry, view));
}));

test('many failed writes do not keep the pixels in memory', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    const [entry] = plan('1920x1080@1');
    assertFlatMemory(() => {
        // The failed write deletes the link.
        Gio.File.new_for_path(`${dir}/frame-${PID}-1920x1080@1.rgb`).make_symbolic_link('/dev/full', null);
        assertThrows(() => store.write(entry, geometry, view));
    });
}));

test('a new store makes the folder with mode 0700', () => withDir(dir => {
    const modeOf = path => (Gio.File.new_for_path(path)
        .query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null)
        .get_attribute_uint32('unix::mode') & 0o777).toString(8);
    new FrameStore(`${dir}/new/run`, PID);
    assertEqual(modeOf(`${dir}/new/run`), '700');
    GLib.chmod(`${dir}/new/run`, 0o755);
    new FrameStore(`${dir}/new/run`, PID);
    assertEqual(modeOf(`${dir}/new/run`), '700', 'a folder that exists');
}));

test('a new store deletes only the files of processes that do not run', () => withDir(dir => {
    // cat waits for its input, so it still runs when the test reads its number.
    const child = Gio.Subprocess.new(['cat'], Gio.SubprocessFlags.STDIN_PIPE);
    const dead = child.get_identifier();
    child.force_exit();
    child.wait(null);
    // Process 1 always runs.
    const kept = ['feeds.json', 'frame-1-8x4@1.rgb', `frame-${PID}-8x4@1.rgb`];
    for (const name of [...kept, `frame-${dead}-8x4@1.rgb`, `frame-${dead}-8x4@2.rgb`])
        GLib.file_set_contents(`${dir}/${name}`, 'x');
    new FrameStore(dir, PID);
    assertDeepEqual(listDir(dir), kept.sort());
}));

test('keepOnly deletes the files that are not in the plan, clear deletes all files of the process', () => withDir(dir => {
    const store = new FrameStore(dir, PID);
    // The name of another process can start with the same digits.
    const others = ['feeds.json', 'frame-1-320x200@1.rgb', `frame-${PID}0-320x200@1.rgb`];
    for (const name of others) GLib.file_set_contents(`${dir}/${name}`, 'x');
    const entries = plan('320x200@1,640x400@1,640x400@2');
    for (const entry of entries) store.write(entry, geometry, view);
    store.keepOnly([entries[2]]);
    assertDeepEqual(listDir(dir), [...others, `frame-${PID}-640x400@2.rgb`].sort());
    store.clear();
    assertDeepEqual(listDir(dir), others.sort());
}));

await run();
