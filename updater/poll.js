// SPDX-License-Identifier: MIT
// The poll of one run: the boundaries and both feeds (spec 5.4).
import {acceptAlerts, acceptThreats, failFeed} from '../core/view.js';
import {getJson} from './net.js';

export const messageOf = e => (e && e.message !== undefined ? e.message : String(e));

export const isFeed = feed => feed !== null && typeof feed === 'object' && 'payload' in feed &&
    typeof feed.lastSuccess === 'number' && typeof feed.lastChange === 'number' &&
    typeof feed.digest === 'string' && typeof feed.error === 'string';

// A failed request or an invalid response keeps the last valid data and makes it
// stale. It is never a run error (spec 5.4, step 4).
function applyResponse(feed, settled, accept) {
    if (settled.status === 'rejected') return failFeed(feed, messageOf(settled.reason));
    // The feed requests send no If-None-Match, so a 304 is not a valid answer.
    if (settled.value.status !== 200) return failFeed(feed, `Unexpected HTTP ${settled.value.status}`);
    return accept(settled.value.json);
}

// Returns {alerts, threats, geometry, geometryVersion, warnings}. alerts and threats are
// the new feeds; the parameters are the feeds of the last poll. loadBoundaries is an async
// function that returns what loadGeometry (store.js) returns. Without boundaries, geometry
// and geometryVersion are null. warnings has one line for each failed request and for each
// fallback. A failed request never makes it reject.
export async function poll({session, base, loadBoundaries, now, alerts: lastAlerts, threats: lastThreats}) {
    const warnings = [];
    // All requests start at the same time, so the slowest request sets the network
    // time: one 15-second deadline, not two in a row (TimeoutStartSec=25s, spec 5.7).
    const [boundaries, alertsResponse, threatsResponse] = await Promise.allSettled([
        loadBoundaries(),
        getJson(session, `${base}/api/v1/alerts`),
        getJson(session, `${base}/api/v1/threats`),
    ]);
    // Without boundaries the picture shows the loading message, and the alerts are
    // checked only for their shape. This is not a run error.
    const loaded = boundaries.status === 'fulfilled';
    const geometry = loaded ? boundaries.value.geometry : null;
    const geometryVersion = loaded ? boundaries.value.version : null;
    if (!loaded) warnings.push(`boundaries: ${messageOf(boundaries.reason)}`);
    else for (const warning of boundaries.value.warnings) warnings.push(`boundary cache: ${warning}`);
    const alerts = applyResponse(lastAlerts, alertsResponse,
        payload => acceptAlerts(lastAlerts, payload, geometry, now));
    const threats = applyResponse(lastThreats, threatsResponse,
        payload => acceptThreats(lastThreats, payload, now));
    if (alerts.error) warnings.push(`alerts: ${alerts.error}`);
    if (threats.error) warnings.push(`threats: ${threats.error}`);
    return {alerts, threats, geometry, geometryVersion, warnings};
}
