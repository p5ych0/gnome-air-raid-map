// SPDX-License-Identifier: MIT
import GLib from 'gi://GLib';
import {test, run, assertEqual, assertDeepEqual, assertTrue} from '../lib/assert.js';
import {removeTree} from '../lib/files.js';
import {startServer} from '../lib/fixture-server.js';
import {syntheticCollection, syntheticThreats} from '../lib/fixtures.js';
import {emptyFeed} from '../../core/view.js';
import {createSession} from '../../updater/net.js';
import {isFeed, poll} from '../../updater/poll.js';
import {loadGeometry} from '../../updater/store.js';

const now = Date.UTC(2026, 9, 23, 14, 5, 30);
const ALERTS = {oblasts: [{key: 'test'}], raions: []};
const THREATS = {threats: syntheticThreats()};
const GEOJSON = JSON.stringify(syntheticCollection());

const routes = () => ({
    '/oblasts.geojson': {body: GEOJSON, etag: '"o1"'},
    '/raions.geojson': {body: GEOJSON, etag: '"r1"'},
    '/api/v1/alerts': {body: JSON.stringify(ALERTS)},
    '/api/v1/threats': {body: JSON.stringify(THREATS)},
});

// Runs fn with a fixture server and a new cache folder. once(options) is one poll
// that starts with empty feeds; options replace any of its values.
async function withPoll(fn) {
    const server = startServer(routes());
    const dir = GLib.dir_make_tmp('air-raid-poll-XXXXXX');
    const session = createSession({timeout: 5});
    const once = (options = {}) => poll({
        session, base: server.base, loadBoundaries: () => loadGeometry(session, server.base, dir, now),
        now, alerts: emptyFeed(), threats: emptyFeed(), ...options,
    });
    try {
        await fn({server, once});
    } finally {
        server.stop();
        removeTree(dir);
    }
}

test('a good poll gives both feeds and the boundaries', () => withPoll(async ({once}) => {
    const result = await once();
    for (const [name, payload] of [['alerts', ALERTS], ['threats', THREATS]]) {
        assertTrue(isFeed(result[name]), `${name} is not a feed`);
        assertDeepEqual(result[name].payload, payload, name);
        assertEqual(result[name].lastSuccess, now, name);
        assertEqual(result[name].error, '', name);
    }
    assertEqual(result.geometry.oblasts.regions[0].key, 'test');
    const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, GEOJSON, -1);
    assertEqual(result.geometryVersion, `${hash}|${hash}`);
    assertDeepEqual(result.warnings, []);
}));

test('a failed alerts request keeps the last alerts and warns', () => withPoll(async ({server, once}) => {
    const {alerts, threats} = await once();
    server.setRoute('/api/v1/alerts', {status: 500});
    const result = await once({now: now + 30000, alerts, threats});
    assertDeepEqual(result.alerts, {...alerts, error: 'HTTP 500'});
    assertEqual(result.threats.error, '');
    assertDeepEqual(result.warnings, ['alerts: HTTP 500']);
}));

test('a poll without boundaries gives no geometry and warns', () => withPoll(async ({once}) => {
    const result = await once({loadBoundaries: async () => {
        throw new Error('no map');
    }});
    assertEqual(result.geometry, null);
    assertEqual(result.geometryVersion, null);
    const warnings = result.warnings.filter(warning => warning.startsWith('boundaries: '));
    assertDeepEqual(warnings, ['boundaries: no map']);
}));

test('the boundaries and both feeds load at the same time', () => withPoll(async ({server, once}) => {
    for (const [path, route] of Object.entries(routes()))
        server.setRoute(path, {...route, delayMs: 300});
    await once();
    // Two boundary files and two feeds.
    assertEqual(server.maxWaiting, 4);
}));

await run();
