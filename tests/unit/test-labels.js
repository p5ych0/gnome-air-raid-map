// SPDX-License-Identifier: MIT
// The oblast labels must not overlap (#8, #18), and each label point must be inside its
// oblast (#18). The boxes use the font and the text metrics of drawMap (core/render.js),
// at the sizes of tests/render-fixtures.js and at 1280x720 and 1366x768.
import GLib from 'gi://GLib';
import Cairo from 'cairo';
import {test, run, assertEqual, assertTrue, assertDeepEqual} from '../lib/assert.js';
import {project, prepareGeometry} from '../../core/mapdata.js';
import {mapTransform, toScreen, LABEL_OUTLINE_JOIN} from '../../core/render.js';
import {Canvas2D} from '../../core/canvas.js';
import {pictureLayout, parseDisplayOverride} from '../../core/layout.js';

const SIZES = ['1280x720@1', '1366x768@1', '1920x1080@1', '2560x1080@1', '3840x2160@2', '1080x1920@1'];

// The label points (the centroid of the largest polygon) of the 25 oblasts with a label
// in the NEPTUN oblasts.geojson of 2026-12-12, as [lon, lat, label], and the corners of
// its map extent. The repository does not contain the NEPTUN boundaries, so each oblast
// here is a small square around its label point. drawMap draws no label for м. Київ and
// Севастополь.
const POINTS = {
    'автономна республіка крим': [34.3486, 45.3120, 'Крим'],
    'вінницька': [28.6842, 48.9263, 'Вінницька'],
    'волинська': [24.8701, 51.1962, 'Волинська'],
    'дніпропетровська': [34.8463, 48.3058, 'Дніпропетровська'],
    'донецька': [37.6737, 48.0556, 'Донецька'],
    'житомирська': [28.4752, 50.6487, 'Житомирська'],
    'закарпатська': [23.2736, 48.4062, 'Закарпатська'],
    'запорізька': [35.7034, 47.2760, 'Запорізька'],
    'івано-франківська': [24.6190, 48.7046, 'Івано-Франківська'],
    'кіровоградська': [32.0834, 48.4753, 'Кіровоградська'],
    'луганська': [39.0162, 48.9941, 'Луганська'],
    'львівська': [23.9213, 49.7238, 'Львівська'],
    'миколаївська': [31.7767, 47.4521, 'Миколаївська'],
    'одеська': [29.8641, 46.7487, 'Одеська'],
    'полтавська': [33.7767, 49.7377, 'Полтавська'],
    'рівненська': [26.3933, 51.0477, 'Рівненська'],
    'сумська': [34.1197, 51.1158, 'Сумська'],
    'тернопільська': [25.6485, 49.4071, 'Тернопільська'],
    'харківська': [36.5042, 49.6210, 'Харківська'],
    'хмельницька': [26.9297, 49.5159, 'Хмельницька'],
    'черкаська': [31.3551, 49.2641, 'Черкаська'],
    'чернівецька': [25.9801, 48.2697, 'Чернівецька'],
    'чернігівська': [32.0034, 51.3631, 'Чернігівська'],
    'херсонська': [33.5614, 46.7041, 'Херсонська'],
    'київська': [30.4574, 50.3118, 'Київська'],
};
const NEPTUN_BOUNDS = [...project([22.1372, 52.3738]), ...project([40.2272, 44.3877])];

// A quadrilateral inside Одеська, as [lon, lat]. Each edge was checked against the NEPTUN
// boundary of 2026-12-12. The centroid of the crescent of Одеська is outside it.
const INSIDE_ODESA = [[29.9, 46.85], [30.6, 46.85], [30.6, 47.25], [29.9, 47.25]];

function squares(points) {
    const d = 0.001;
    return prepareGeometry({type: 'FeatureCollection', features: Object.entries(points).map(([key, [lon, lat, label]]) => ({
        type: 'Feature', properties: {key, region: label ?? `${key[0].toUpperCase()}${key.slice(1)} область`},
        geometry: {type: 'Polygon', coordinates: [[[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d],
            [lon - d, lat + d], [lon - d, lat - d]]]},
    }))});
}

// The ink box of each label as drawMap draws it, with half of the 3 px outline. Half the
// line width is the reach of the outline only with round joins (see the test below). The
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

test('the label outline has round joins', () => {
    assertEqual(LABEL_OUTLINE_JOIN, 'round');
});

test('no two oblast labels overlap at the recorded label points', () => {
    const regions = squares(POINTS).regions;
    for (const size of SIZES) {
        const found = overlaps(labelBoxes(regions, NEPTUN_BOUNDS, size));
        assertTrue(found.length === 0, `${size}: ${found.join(', ')}`);
    }
});

// Only three label points move (#8, #18): Хмельницька and Волинська, so that their labels
// do not overlap a neighbor, and Одеська, whose crescent has its centroid outside the
// oblast. Each key gets the same square here, so each key has the same centroid; every
// other oblast key must keep it.
const MOVED = {'хмельницька': [0, -0.3], 'волинська': [0, -0.1], 'одеська': [0.4, -0.4]};
const UNMOVED = ['автономна республіка крим', 'вінницька', 'дніпропетровська', 'донецька', 'житомирська',
    'закарпатська', 'запорізька', 'івано-франківська', 'кіровоградська', 'луганська', 'львівська',
    'миколаївська', 'полтавська', 'рівненська', 'сумська', 'тернопільська', 'харківська', 'черкаська',
    'чернівецька', 'чернігівська', 'херсонська', 'київська', 'севастополь', 'м. київ'];

test('only Хмельницька, Волинська and Одеська move, by their fixed offsets', () => {
    const keys = [...Object.keys(MOVED), ...UNMOVED, 'test'];
    const regions = squares(Object.fromEntries(keys.map(key => [key, [29.864, 46.7487]]))).regions;
    const centroid = regions.find(r => r.key === 'test').center;
    for (const region of regions) {
        const delta = [region.center[0] - centroid[0], region.center[1] - centroid[1]];
        assertDeepEqual(delta.map(v => Math.round(v * 1e9) / 1e9 + 0), MOVED[region.key] ?? [0, 0], region.key);
    }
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

test('the label point of Одеська is inside Одеська', () => {
    const odesa = squares({'одеська': POINTS['одеська']}).regions[0];
    assertTrue(inside(odesa.center, {polygons: [[INSIDE_ODESA.map(project)]]}), 'the label point is outside');
});

// The real boundaries, if tests/leak/fetch-geometry.sh downloaded them. With
// REQUIRE_GEOMETRY=1 (tests/check-labels.sh), a missing file is a failure.
test('no two oblast labels overlap on the NEPTUN map, and each label point is in its oblast', () => {
    const file = GLib.build_filenamev([GLib.path_get_dirname(GLib.path_get_dirname(
        GLib.filename_from_uri(import.meta.url)[0])), 'leak', '.cache', 'oblasts.geojson']);
    if (!GLib.file_test(file, GLib.FileTest.EXISTS)) {
        if (GLib.getenv('REQUIRE_GEOMETRY') === '1')
            throw new Error('no tests/leak/.cache/oblasts.geojson, and REQUIRE_GEOMETRY=1');
        print('# skip: no tests/leak/.cache/oblasts.geojson (see tests/check-labels.sh)');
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
