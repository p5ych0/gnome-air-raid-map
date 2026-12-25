// SPDX-License-Identifier: MIT
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {test, run, assertEqual, assertDeepEqual, assertTrue, assertRejects} from '../lib/assert.js';
import {removeTree} from '../lib/files.js';
import {startServer} from '../lib/fixture-server.js';
import {createSession} from '../../updater/net.js';
import {cachedGeometry, loadGeometry, readJson, writeJsonAtomic} from '../../updater/store.js';

const STORE_URL = GLib.Uri.resolve_relative(import.meta.url, '../../updater/store.js', GLib.UriFlags.NONE);

// GJS reads some XDG folders when it starts, so appPaths runs in a new process
// with the given environment (null removes a variable).
function appPathsWith(env) {
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_PIPE});
    for (const [name, value] of Object.entries(env)) {
        if (value === null) launcher.unsetenv(name);
        else launcher.setenv(name, value, true);
    }
    const script = `import('${STORE_URL}').then(m => m.appPaths())
        .then(paths => print(JSON.stringify(paths)), e => print(JSON.stringify({error: e.message})))`;
    const [, stdout] = launcher.spawnv(['gjs', '-c', script]).communicate_utf8(null, null);
    return JSON.parse(stdout);
}

test('app paths come from the XDG variables', () => assertDeepEqual(appPathsWith({
    XDG_RUNTIME_DIR: '/x/run', XDG_CACHE_HOME: '/x/cache', XDG_STATE_HOME: '/x/state', XDG_DATA_HOME: '/x/data',
}), {
    runtimeDir: '/x/run/gnome-air-raid-map',
    cacheDir: '/x/cache/gnome-air-raid-map',
    stateDir: '/x/state/gnome-air-raid-map',
    dataDir: '/x/data/gnome-air-raid-map',
    statePath: '/x/run/gnome-air-raid-map/state.json',
}));

test('missing XDG_RUNTIME_DIR is an error', () =>
    assertDeepEqual(appPathsWith({XDG_RUNTIME_DIR: null}), {error: 'XDG_RUNTIME_DIR is not set'}));

function square(key, prop, name) {
    return {type: 'Feature', properties: {key, [prop]: name}, geometry: {
        type: 'Polygon', coordinates: [[[29, 49], [31, 49], [31, 51], [29, 51], [29, 49]]]}};
}
const collection = (prop, key) =>
    JSON.stringify({type: 'FeatureCollection', features: [square(key, prop, 'Test')]});
const sha256 = text => GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, text, -1);
// The SHA-256 of each cached boundary file, as its metadata entry holds it.
const O1 = sha256(collection('region', 'o1'));
const R1 = sha256(collection('rayon', 'r1'));
// The version of each boundary file is the SHA-256 of its text.
const version = (oblasts = 'o1', raions = 'r1') =>
    `${sha256(collection('region', oblasts))}|${sha256(collection('rayon', raions))}`;

// Runs fn with a fixture server and a new cache folder. Stops the server and
// deletes the folder when fn is done, also when it fails.
async function withFixture(fn) {
    const server = startServer({
        '/oblasts.geojson': {body: collection('region', 'o1'), etag: '"o1"'},
        '/raions.geojson': {body: collection('rayon', 'r1'), etag: '"r1"'},
    });
    const dir = GLib.dir_make_tmp('air-raid-store-XXXXXX');
    try {
        await fn({server, dir, session: createSession({timeout: 5})});
    } finally {
        server.stop();
        removeTree(dir);
    }
}
const path = (dir, name) => GLib.build_filenamev([dir, name]);

test('first load downloads and caches', () => withFixture(async ({server, dir, session}) => {
    const result = await loadGeometry(session, server.base, dir, 1000000);
    assertEqual(server.hits.get('/oblasts.geojson'), 1);
    assertEqual(server.hits.get('/raions.geojson'), 1);
    assertTrue(GLib.file_test(path(dir, 'oblasts.geojson'), GLib.FileTest.EXISTS));
    assertTrue(GLib.file_test(path(dir, 'raions.geojson'), GLib.FileTest.EXISTS));
    assertEqual(result.version, version());
    assertEqual(result.geometry.oblasts.regions[0].key, 'o1');
}));

test('fresh cache makes no request', () => withFixture(async ({server, dir, session}) => {
    await loadGeometry(session, server.base, dir, 1000000);
    const result = await loadGeometry(session, server.base, dir, 1060000);
    assertEqual(server.hits.get('/oblasts.geojson'), 1);
    assertEqual(server.hits.get('/raions.geojson'), 1);
    assertEqual(result.version, version());
}));

test('old cache revalidates with etag', () => withFixture(async ({server, dir, session}) => {
    await loadGeometry(session, server.base, dir, 1000000);
    const before = readJson(path(dir, 'oblasts.geojson'), null);
    const later = 1000000 + 3600001;
    const result = await loadGeometry(session, server.base, dir, later);
    assertEqual(server.hits.get('/oblasts.geojson'), 2);
    assertEqual(server.notModified.get('/oblasts.geojson'), 1);
    assertEqual(server.notModified.get('/raions.geojson'), 1);
    assertDeepEqual(readJson(path(dir, 'oblasts.geojson'), null), before);
    assertEqual(readJson(path(dir, 'geometry.json'), null).oblasts.checkedAt, later);
    assertEqual(result.version, version());
}));

test('changed server copy is downloaded', () => withFixture(async ({server, dir, session}) => {
    await loadGeometry(session, server.base, dir, 1000000);
    server.setRoute('/oblasts.geojson', {body: collection('region', 'o2'), etag: '"o2"'});
    const result = await loadGeometry(session, server.base, dir, 1000000 + 3600001);
    assertEqual(result.version, version('o2'));
    assertEqual(result.geometry.oblasts.regions[0].key, 'o2');
    assertEqual(readJson(path(dir, 'oblasts.geojson'), null).features[0].properties.key, 'o2');
}));

test('corrupt cache is downloaded again', () => withFixture(async ({server, dir, session}) => {
    await loadGeometry(session, server.base, dir, 1000000);
    const file = path(dir, 'oblasts.geojson');
    const [, data] = GLib.file_get_contents(file);
    GLib.file_set_contents(file, data.slice(0, 20));
    const result = await loadGeometry(session, server.base, dir, 1060000);
    assertEqual(server.hits.get('/oblasts.geojson'), 2);
    assertEqual(result.geometry.oblasts.regions[0].key, 'o1');
    assertDeepEqual(readJson(file, null), JSON.parse(collection('region', 'o1')));
}));

test('304 without a known etag keeps the cache', () => withFixture(async ({server, dir, session}) => {
    await loadGeometry(session, server.base, dir, 1000000);
    GLib.unlink(path(dir, 'geometry.json'));
    server.setRoute('/oblasts.geojson', {status: 304});
    server.setRoute('/raions.geojson', {status: 304});
    const result = await loadGeometry(session, server.base, dir, 1060000);
    assertEqual(server.hits.get('/oblasts.geojson'), 2);
    assertEqual(result.geometry.oblasts.regions[0].key, 'o1');
    assertEqual(result.geometry.raions.regions[0].key, 'r1');
}));

test('boundaries load at the same time', () => withFixture(async ({server, dir, session}) => {
    server.setRoute('/oblasts.geojson', {body: collection('region', 'o1'), etag: '"o1"', delayMs: 300});
    server.setRoute('/raions.geojson', {body: collection('rayon', 'r1'), etag: '"r1"', delayMs: 300});
    const result = await loadGeometry(session, server.base, dir, 1000000);
    assertEqual(server.maxWaiting, 2);
    assertEqual(result.version, version());
}));

test('offline with valid cache uses the cache', () => withFixture(async ({server, dir, session}) => {
    await loadGeometry(session, server.base, dir, 1000000);
    server.stop();
    const result = await loadGeometry(session, server.base, dir, 1000000 + 7200000);
    assertEqual(result.geometry.raions.regions[0].key, 'r1');
    assertEqual(result.version, version());
    // A network error with a valid cache is not a warning.
    assertDeepEqual(result.warnings, []);
}));

// The helper of the extension asks again at each poll until the server confirms the boundaries.
test('confirmed tells if the server confirmed both files', () => withFixture(async ({server, dir, session}) => {
    const load = now => loadGeometry(session, server.base, dir, now);
    const hits = () => ['/oblasts.geojson', '/raions.geojson'].map(name => server.hits.get(name));
    const hour = 3600000;
    assertEqual((await load(hour)).confirmed, true, 'a download');
    assertEqual((await load(hour + 60000)).confirmed, true, 'a fresh cache');
    assertEqual((await load(2 * hour)).confirmed, true, 'a 304');
    assertDeepEqual(hits(), [2, 2]);
    server.setRoute('/oblasts.geojson', {status: 503});
    assertEqual((await load(3 * hour)).confirmed, false, 'one failed request');
    assertDeepEqual(hits(), [3, 3]);
    assertEqual((await load(3 * hour + 30000)).confirmed, false, 'the next failed request');
    assertDeepEqual(hits(), [4, 3], 'one more request, only for the failed file');
    server.setRoute('/oblasts.geojson', {body: 'not JSON'});
    assertEqual((await load(3 * hour + 60000)).confirmed, false, 'invalid JSON');
    server.setRoute('/raions.geojson', {body: '{}'});
    assertEqual((await load(4 * hour)).confirmed, false, 'invalid boundaries');
}));

test('a download that the cache cannot keep is confirmed', () => withFixture(async ({server, dir, session}) => {
    // A folder at the path of a file: the write fails, also for root.
    for (const name of ['oblasts', 'raions']) GLib.mkdir_with_parents(`${path(dir, `${name}.geojson`)}/x`, 0o700);
    const result = await loadGeometry(session, server.base, dir, 1000000);
    assertEqual(result.warnings.length, 2);
    assertEqual(result.confirmed, true);
}));

// Boundary routes without an ETag, like the directory fixture server.
function withoutEtags(server) {
    server.setRoute('/oblasts.geojson', {body: collection('region', 'o1')});
    server.setRoute('/raions.geojson', {body: collection('rayon', 'r1')});
}
test('without etags changed content changes the version', () => withFixture(async ({server, dir, session}) => {
    withoutEtags(server);
    const first = await loadGeometry(session, server.base, dir, 1000000);
    server.setRoute('/oblasts.geojson', {body: collection('region', 'o2')});
    const changed = await loadGeometry(session, server.base, dir, 1000000 + 3600001);
    assertEqual(server.hits.get('/oblasts.geojson'), 2);
    assertEqual(changed.geometry.oblasts.regions[0].key, 'o2');
    assertTrue(changed.version !== first.version, 'changed content keeps the version');
    assertEqual(first.version, version());
}));

test('without etags the same content keeps the version', () => withFixture(async ({server, dir, session}) => {
    withoutEtags(server);
    const first = await loadGeometry(session, server.base, dir, 1000000);
    const again = await loadGeometry(session, server.base, dir, 1000000 + 3600001);
    assertEqual(server.hits.get('/oblasts.geojson'), 2);
    assertEqual(again.version, first.version);
}));

test('without etags a fresh cache returns the version of the cached file', () => withFixture(async ({server, dir, session}) => {
    withoutEtags(server);
    const first = await loadGeometry(session, server.base, dir, 1000000);
    const result = await loadGeometry(session, server.base, dir, 1060000);
    assertEqual(server.hits.get('/oblasts.geojson'), 1);
    // The metadata only revalidates; it holds no version.
    assertDeepEqual(readJson(path(dir, 'geometry.json'), null).oblasts, {etag: '', checkedAt: 1000000, sha256: O1});
    assertEqual(result.version, version());
    assertEqual(result.version, first.version);
}));

test('the version comes from the cached file, not from the metadata', () => withFixture(async ({server, dir, session}) => {
    const first = await loadGeometry(session, server.base, dir, 1000000);
    // The file changes after the metadata was written for the old content.
    GLib.file_set_contents(path(dir, 'oblasts.geojson'), collection('region', 'o2'));
    server.stop();
    const result = await loadGeometry(session, server.base, dir, 1060000);
    assertEqual(result.geometry.oblasts.regions[0].key, 'o2');
    assertEqual(result.version, version('o2'));
    assertTrue(result.version !== first.version, 'the changed file keeps the old version');
}));

test('304 to a request without an etag does not renew the cache time', () => withFixture(async ({server, dir, session}) => {
    withoutEtags(server);
    await loadGeometry(session, server.base, dir, 1000000);
    server.setRoute('/oblasts.geojson', {status: 304});
    server.setRoute('/raions.geojson', {status: 304});
    const later = 1000000 + 3600001;
    const result = await loadGeometry(session, server.base, dir, later);
    assertEqual(server.hits.get('/oblasts.geojson'), 2);
    assertEqual(result.geometry.oblasts.regions[0].key, 'o1');
    assertEqual(readJson(path(dir, 'geometry.json'), null).oblasts.checkedAt, 1000000);
    await loadGeometry(session, server.base, dir, later + 60000);
    assertEqual(server.hits.get('/oblasts.geojson'), 3, 'the next load does not request again');
}));

test('metadata entries hold only the etag, the check time and the hash', () => withFixture(async ({server, dir, session}) => {
    await loadGeometry(session, server.base, dir, 1000000);
    // A file with extra fields, one stale entry (revalidated) and one fresh entry (kept).
    writeJsonAtomic(path(dir, 'geometry.json'), {
        oblasts: {etag: '"o1"', checkedAt: 1000000, sha256: O1, version: 'old'},
        raions: {etag: '"r1"', checkedAt: 4990000, sha256: R1, version: 'old'},
    });
    await loadGeometry(session, server.base, dir, 5000000);
    assertEqual(server.hits.get('/oblasts.geojson'), 2);
    assertEqual(server.hits.get('/raions.geojson'), 1);
    assertDeepEqual(readJson(path(dir, 'geometry.json'), null), {
        oblasts: {etag: '"o1"', checkedAt: 5000000, sha256: O1},
        raions: {etag: '"r1"', checkedAt: 4990000, sha256: R1},
    });
}));

// A new boundary file without its metadata entry: the metadata write failed, or the
// process stopped between the two writes (#14). The entry of the old file must not apply.
test('a cache file that differs from its metadata hash gets an unconditional request', () =>
    withFixture(async ({server, dir, session}) => {
        await loadGeometry(session, server.base, dir, 1000000);
        const file = path(dir, 'oblasts.geojson');
        GLib.file_set_contents(file, collection('region', 'o2'));
        // The check time of the old file is not used: the load asks the server.
        const fresh = await loadGeometry(session, server.base, dir, 1060000);
        assertEqual(server.hits.get('/oblasts.geojson'), 2, 'no request for a file that its entry does not describe');
        assertEqual(fresh.geometry.oblasts.regions[0].key, 'o1');
        // The ETag of the old file is not sent: the server copy is "o1" again, and a 304
        // must not renew the o2 file.
        GLib.file_set_contents(file, collection('region', 'o2'));
        const stale = await loadGeometry(session, server.base, dir, 1060000 + 3600001);
        assertEqual(server.notModified.get('/oblasts.geojson') ?? 0, 0, 'a 304 renewed a file whose hash does not match');
        assertEqual(stale.geometry.oblasts.regions[0].key, 'o1');
        assertEqual(readJson(path(dir, 'geometry.json'), null).oblasts.sha256, O1);
    }));

// The same stop between the two writes, with an expired check time (#14). The request
// must not send the ETag of the old file, and a 304 must not renew the new file.
test('an expired cache file that differs from its metadata hash sends no ETag', () =>
    withFixture(async ({server, dir, session}) => {
        await loadGeometry(session, server.base, dir, 1000000);
        GLib.file_set_contents(path(dir, 'oblasts.geojson'), collection('region', 'o2'));
        // This server answers 304 to each request.
        server.setRoute('/oblasts.geojson', {status: 304});
        const later = 1000000 + 3600001;
        const result = await loadGeometry(session, server.base, dir, later);
        assertDeepEqual(server.ifNoneMatch.get('/oblasts.geojson'), [null, null], 'the request sent the ETag of the old file');
        assertEqual(result.geometry.oblasts.regions[0].key, 'o2');
        // The 304 did not renew the entry: the entry describes the o2 file, with no ETag and
        // no check time, so the next load asks the server again.
        assertDeepEqual(readJson(path(dir, 'geometry.json'), null).oblasts,
            {etag: '', checkedAt: 0, sha256: sha256(collection('region', 'o2'))});
        await loadGeometry(session, server.base, dir, later + 60000);
        assertEqual(server.hits.get('/oblasts.geojson'), 3, 'a 304 renewed a file whose hash does not match');
    }));

// An entry of an older format has no hash. It gets one unconditional request, and then a hash.
test('metadata without a hash gets an unconditional request once', () => withFixture(async ({server, dir, session}) => {
    await loadGeometry(session, server.base, dir, 1000000);
    // A fresh entry of an older format: no hash.
    writeJsonAtomic(path(dir, 'geometry.json'), {
        oblasts: {etag: '"o1"', checkedAt: 1000000},
        raions: {etag: '"r1"', checkedAt: 1000000},
    });
    const result = await loadGeometry(session, server.base, dir, 1060000);
    assertEqual(server.hits.get('/oblasts.geojson'), 2, 'no request for an entry without a hash');
    assertEqual(server.hits.get('/raions.geojson'), 2, 'no request for an entry without a hash');
    assertEqual(server.notModified.get('/oblasts.geojson') ?? 0, 0, 'the request sent the ETag');
    assertEqual(result.version, version());
    assertDeepEqual(readJson(path(dir, 'geometry.json'), null), {
        oblasts: {etag: '"o1"', checkedAt: 1060000, sha256: O1},
        raions: {etag: '"r1"', checkedAt: 1060000, sha256: R1},
    });
    // The entry has a hash now: the next load makes no request.
    await loadGeometry(session, server.base, dir, 1120000);
    assertEqual(server.hits.get('/oblasts.geojson'), 2, 'the entry did not get a hash');
}));

// An invalid 200 answer keeps the valid cache. The check time moves to now, so the
// next run within MAX_CACHE_AGE_MS does not download again (#2).
// The invalid answer is a warning: the server sends bad data, and the cache hides it.
for (const [name, body, warning] of [
    ['invalid boundaries', JSON.stringify({a: 1}), 'Invalid map boundaries'],
    ['a body that is not JSON', '<html>not JSON</html>', 'Invalid JSON'],
]) {
    test(`${name} in a 200 answer renew the check time of the cache`, () =>
        withFixture(async ({server, dir, session}) => {
            await loadGeometry(session, server.base, dir, 1000000);
            server.setRoute('/oblasts.geojson', {body});
            const later = 1000000 + 3600001;
            const result = await loadGeometry(session, server.base, dir, later);
            assertEqual(server.hits.get('/oblasts.geojson'), 2);
            assertEqual(result.geometry.oblasts.regions[0].key, 'o1');
            assertEqual(result.version, version());
            assertDeepEqual(result.warnings, [warning]);
            assertDeepEqual(readJson(path(dir, 'geometry.json'), null).oblasts, {etag: '"o1"', checkedAt: later, sha256: O1});
            await loadGeometry(session, server.base, dir, later + 60000);
            assertEqual(server.hits.get('/oblasts.geojson'), 2, 'the next load requests again');
        }));
}

// A full or read-only cache folder. A cache folder that is a file makes every
// write fail, also for root (the GNOME images run the tests as root).
test('a cache that cannot be written returns the download and warns', () =>
    withFixture(async ({server, dir, session}) => {
        const cacheDir = path(dir, 'cache');
        GLib.file_set_contents(cacheDir, 'not a folder');
        const result = await loadGeometry(session, server.base, cacheDir, 1000000);
        assertEqual(result.geometry.oblasts.regions[0].key, 'o1');
        assertEqual(result.geometry.raions.regions[0].key, 'r1');
        assertEqual(result.version, version());
        assertEqual(result.warnings.length, 2, JSON.stringify(result.warnings));
        assertTrue(result.warnings[0].includes('oblasts.geojson'), result.warnings[0]);
        assertTrue(result.warnings[1].includes('raions.geojson'), result.warnings[1]);
    }));

// The metadata must describe the file on disk. If the new file cannot be written,
// the metadata must not record its ETag: a later 304 would then keep old content.
test('a boundary file that cannot be written gets no new metadata entry', () =>
    withFixture(async ({server, dir, session}) => {
        // A folder in place of the file makes its write fail.
        GLib.mkdir_with_parents(path(dir, 'oblasts.geojson'), 0o700);
        const result = await loadGeometry(session, server.base, dir, 1000000);
        assertEqual(result.geometry.oblasts.regions[0].key, 'o1');
        assertEqual(result.warnings.length, 1, JSON.stringify(result.warnings));
        assertDeepEqual(readJson(path(dir, 'geometry.json'), null), {
            oblasts: {etag: '', checkedAt: 0, sha256: ''},
            raions: {etag: '"r1"', checkedAt: 1000000, sha256: R1},
        });
    }));

test('a metadata file that cannot be written is a warning', () => withFixture(async ({server, dir, session}) => {
    GLib.mkdir_with_parents(path(dir, 'geometry.json'), 0o700);
    const result = await loadGeometry(session, server.base, dir, 1000000);
    assertEqual(result.version, version());
    assertEqual(result.warnings.length, 1, JSON.stringify(result.warnings));
    assertTrue(result.warnings[0].includes('geometry.json'), result.warnings[0]);
}));

test('a load with a writable cache has no warnings', () => withFixture(async ({server, dir, session}) => {
    const result = await loadGeometry(session, server.base, dir, 1000000);
    assertDeepEqual(result.warnings, []);
}));

test('offline without cache rejects', () => withFixture(async ({server, dir, session}) => {
    server.stop();
    await assertRejects(loadGeometry(session, server.base, dir, 1000000));
}));

test('an empty cache has no cached geometry', () => withFixture(async ({dir}) => {
    assertEqual(cachedGeometry(dir), null);
}));

test('one damaged file gives no cached geometry', () => withFixture(async ({server, dir, session}) => {
    await loadGeometry(session, server.base, dir, 1000000);
    for (const name of ['oblasts.geojson', 'raions.geojson']) {
        const file = path(dir, name);
        const [, data] = GLib.file_get_contents(file);
        GLib.file_set_contents(file, data.slice(0, 20));
        assertEqual(cachedGeometry(dir), null, name);
        GLib.file_set_contents(file, data);
    }
}));

test('cached geometry is that of the last load', () =>
    withFixture(async ({server, dir, session}) => {
        const loaded = await loadGeometry(session, server.base, dir, 1000000);
        const cached = cachedGeometry(dir);
        assertEqual(cached.version, loaded.version);
        assertEqual(cached.geometry.oblasts.regions[0].key, 'o1');
        assertEqual(cached.geometry.raions.regions[0].key, 'r1');
    }));

test('atomic json round trip', () => {
    const dir = GLib.dir_make_tmp('air-raid-json-XXXXXX');
    try {
        const file = path(dir, 'sub/x.json');
        writeJsonAtomic(file, {a: [1, 2], b: 'c'});
        assertDeepEqual(readJson(file, null), {a: [1, 2], b: 'c'});
        assertDeepEqual(readJson(path(dir, 'missing.json'), 'fb'), 'fb');
    } finally {
        removeTree(dir);
    }
});

await run();
