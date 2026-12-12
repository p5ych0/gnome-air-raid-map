// SPDX-License-Identifier: MIT
// The oblast labels must not overlap (#8, #18), and each label point must be inside its
// oblast (#18). The boxes use the font and the text metrics of drawMap (core/render.js),
// at the sizes of tests/render-fixtures.js and at 1280x720 and 1366x768.
import GLib from 'gi://GLib';
import Cairo from 'cairo';
import {test, run, assertTrue, assertDeepEqual} from '../lib/assert.js';
import {project, prepareGeometry} from '../../core/mapdata.js';
import {mapTransform, toScreen} from '../../core/render.js';
import {Canvas2D} from '../../core/canvas.js';
import {pictureLayout, parseDisplayOverride} from '../../core/layout.js';

const SIZES = ['1280x720@1', '1366x768@1', '1920x1080@1', '2560x1080@1', '3840x2160@2', '1080x1920@1'];

// The label points (the centroid of the largest polygon) of four oblasts in the NEPTUN
// oblasts.geojson of 2026-12-12, and the corners of its map extent, as [lon, lat].
// The repository does not contain the NEPTUN boundaries, so each oblast here is a
// small square around its label point.
const POINTS = {'тернопільська': [25.6485, 49.4071], 'хмельницька': [26.9297, 49.5159],
    'волинська': [24.8701, 51.1962], 'рівненська': [26.3933, 51.0477]};
const NEPTUN_BOUNDS = [...project([22.1372, 52.3738]), ...project([40.2272, 44.3877])];

function squares(points) {
    const d = 0.001;
    return prepareGeometry({type: 'FeatureCollection', features: Object.entries(points).map(([key, [lon, lat]]) => ({
        type: 'Feature', properties: {key, region: `${key[0].toUpperCase()}${key.slice(1)} область`},
        geometry: {type: 'Polygon', coordinates: [[[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d],
            [lon - d, lat + d], [lon - d, lat - d]]]},
    }))});
}

// The ink box of each label as drawMap draws it, with half of the 3 px outline. The
// labels have one font, so the vertical offset of the text from its point is the same
// for each label, and the boxes leave it out.
function labelBoxes(regions, bounds, size) {
    const rect = pictureLayout(parseDisplayOverride(size)).monitors[0];
    const w = rect.width / rect.scale, h = rect.height / rect.scale;
    const surface = new Cairo.ImageSurface(Cairo.Format.RGB24, 1, 1);
    const cr = new Cairo.Context(surface);
    try {
        cr.scale(rect.scale, rect.scale);
        const ctx = new Canvas2D(cr);
        ctx.font = `600 ${Math.max(9, Math.min(17, w / 100))}px sans-serif`;
        const t = mapTransform(bounds, w, h);
        return regions.filter(r => r.key !== 'м. київ' && r.key !== 'севастополь').map(region => {
            const [x, y] = toScreen(t, region.center);
            const m = ctx.measureText(region.label);
            const left = x - m.width / 2;
            return {label: region.label, x0: left + m.ink.left - 1.5, x1: left + m.ink.right + 1.5,
                y0: y + m.ink.top - 1.5, y1: y + m.ink.bottom + 1.5};
        });
    } finally {
        cr.$dispose();
        surface.finish();
    }
}

function overlaps(boxes) {
    const found = [];
    for (let i = 0; i < boxes.length; ++i) {
        for (let j = i + 1; j < boxes.length; ++j) {
            const a = boxes[i], b = boxes[j];
            if (a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1)
                found.push(`${a.label} / ${b.label}`);
        }
    }
    return found;
}

test('the labels of Хмельницька and Тернопільська, and of Волинська and Рівненська, do not overlap', () => {
    const regions = squares(POINTS).regions;
    for (const size of SIZES) {
        const found = overlaps(labelBoxes(regions, NEPTUN_BOUNDS, size));
        assertTrue(found.length === 0, `${size}: ${found.join(', ')}`);
    }
});

// The centroid of the crescent of Одеська is outside the oblast. A fixed offset moves the
// label point into it; the real-geometry test below checks the result.
test('the label point of Одеська moves by its fixed offset', () => {
    const [moved] = squares({'одеська': [29.864, 46.7487]}).regions;
    const [plain] = squares({'test': [29.864, 46.7487]}).regions;
    const offset = [moved.center[0] - plain.center[0], moved.center[1] - plain.center[1]];
    assertDeepEqual(offset.map(v => Math.round(v * 1000) / 1000), [0.4, -0.4]);
});

// Even-odd test of a projected point against all rings of a region.
function inside(point, region) {
    let result = false;
    for (const polygon of region.polygons) {
        for (const ring of polygon) {
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                const a = ring[i], b = ring[j];
                if ((a[1] > point[1]) !== (b[1] > point[1])
                    && point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0])
                    result = !result;
            }
        }
    }
    return result;
}

// The real boundaries, if tests/leak/fetch-geometry.sh downloaded them.
test('no two oblast labels overlap on the NEPTUN map, and each label point is in its oblast', () => {
    const file = GLib.build_filenamev([GLib.path_get_dirname(GLib.path_get_dirname(
        GLib.filename_from_uri(import.meta.url)[0])), 'leak', '.cache', 'oblasts.geojson']);
    if (!GLib.file_test(file, GLib.FileTest.EXISTS)) {
        print('# skip: no tests/leak/.cache/oblasts.geojson (see tests/leak/fetch-geometry.sh)');
        return;
    }
    const geometry = prepareGeometry(JSON.parse(new TextDecoder().decode(GLib.file_get_contents(file)[1])));
    for (const region of geometry.regions)
        assertTrue(inside(region.center, region), `the label point of ${region.label} is outside it`);
    for (const size of SIZES) {
        const found = overlaps(labelBoxes(geometry.regions, geometry.bounds, size));
        assertTrue(found.length === 0, `${size}: ${found.join(', ')}`);
    }
});

await run();
